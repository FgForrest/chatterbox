"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

type FetchStatus = "loading" | "ready" | "error";

interface PartRequest {
    identity: string;
    url: string | null;
    revision: number;
    refreshKey: string | number | undefined;
}

interface PartState<T> {
    request: PartRequest;
    data: T | null | undefined;
    status: FetchStatus;
    lastOk: boolean;
    denied?: boolean;
    timedOut?: boolean;
}

interface PartFetchOptions<T> {
    cachedData?: T | null;
    reuseCached?: boolean;
    adoptCachedOnIdentityChange?: boolean;
    revalidateOnResume?: boolean;
    retainOnPause?: boolean;
    warmDeadline?: () => number | undefined;
    paused?: boolean;
    refreshKey?: string | number;
    fallbackRevision?: string | number;
    acceptScope?: (data: T) => boolean;
    refreshScope?: () => void | Promise<void>;
    onLoad?: (data: T, signal: AbortSignal) => void;
    load?: (
        url: string,
        signal: AbortSignal,
        showWarm: (data: T) => void,
    ) => Promise<T>;
    clearOnAccessLoss?: boolean;
}

class ItemPartHttpError extends Error {
    constructor(readonly status: number) {
        super(String(status));
    }
}

/** Read one item part with the caller's cancellation signal. */
export async function readItemPart<T>(url: string, signal: AbortSignal) {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new ItemPartHttpError(response.status);
    return (await response.json()) as T;
}

export const ITEM_PART_READ_MS = 30_000;

/** Settle the read on timeout or cancellation, including readers that ignore abort. */
export function readWithDeadline<T>(
    signal: AbortSignal,
    read: (signal: AbortSignal) => Promise<T>,
    deadline = Date.now() + ITEM_PART_READ_MS,
): Promise<T> {
    const timeout = new AbortController();
    const cancellation = AbortSignal.any([signal, timeout.signal]);
    const timer = setTimeout(
        () =>
            timeout.abort(
                new DOMException("Item read timed out", "TimeoutError"),
            ),
        Math.max(0, deadline - Date.now()),
    );
    let abort: () => void;
    return new Promise<T>((resolve, reject) => {
        abort = () => reject(cancellation.reason);
        if (cancellation.aborted) {
            abort();
            return;
        }
        cancellation.addEventListener("abort", abort, { once: true });
        void read(cancellation).then(resolve, reject);
    }).finally(() => {
        clearTimeout(timer);
        cancellation.removeEventListener("abort", abort);
    });
}

interface PartRead<T> {
    request: PartRequest;
    controller: AbortController;
    result: Promise<T | null>;
    deadline: number;
    settled: boolean;
}

function dataFor<T>(
    state: PartState<T>,
    request: PartRequest,
    cachedData: T | null | undefined,
) {
    if (!request.url) return undefined;
    return state.request.identity === request.identity
        ? state.data
        : cachedData;
}

/** Adopt the first server version for this read scope without invalidating its read. */
export function useItemPartReadRevision(
    url: string | null,
    identity: string,
    version: string | undefined,
    fallbackRevision?: string | number,
) {
    const [previous, setPrevious] = useState({
        url,
        identity,
        version,
        fallbackRevision,
        revision: 0,
    });
    if (previous.url !== url || previous.identity !== identity) {
        setPrevious({ url, identity, version, fallbackRevision, revision: 0 });
        return 0;
    }

    const knownVersion = version ?? previous.version;
    const fallback =
        knownVersion === undefined
            ? fallbackRevision
            : previous.fallbackRevision;
    if (
        knownVersion === previous.version &&
        fallback === previous.fallbackRevision
    )
        return previous.revision;

    const adoptVersion =
        previous.version === undefined && knownVersion !== undefined;
    const revision = adoptVersion ? previous.revision : previous.revision + 1;
    setPrevious({
        url,
        identity,
        version: knownVersion,
        fallbackRevision: fallback,
        revision,
    });
    return revision;
}

/** Refetch an item part by URL and version, retaining data for the same identity. */
export function useItemPartFetch<T>(
    url: string | null,
    version: string | undefined,
    identity: string,
    options?: PartFetchOptions<T>,
) {
    const paused = options?.paused ?? false;
    const refreshKey = options?.refreshKey;
    const revision = useItemPartReadRevision(
        url,
        identity,
        version,
        options?.fallbackRevision,
    );
    const request = useMemo(
        () => ({ identity, url, revision, refreshKey }),
        [identity, url, revision, refreshKey],
    );
    const reuseCached =
        options?.reuseCached === true && options.cachedData !== undefined;
    const [state, setState] = useState<PartState<T>>({
        request,
        data: options?.cachedData,
        status: reuseCached ? "ready" : "loading",
        lastOk: reuseCached,
    });
    const currentState = useRef(state);
    const updateState = useCallback((next: PartState<T>) => {
        currentState.current = next;
        setState(next);
    }, []);
    const currentRequest = useRef(request);
    currentRequest.current = request;
    const pausedRef = useRef(paused);
    pausedRef.current = paused;
    const currentOptions = useRef(options);
    currentOptions.current = options;
    const pending = useRef<PartRead<T> | null>(null);
    const scopeRecovery = useRef<
        { identity: string; retry?: PartRequest } | undefined
    >(undefined);
    const [scopeRetry, setScopeRetry] = useState<{
        request: PartRequest;
        signal: AbortSignal;
    }>();

    const startRead = useCallback(
        (target: PartRequest) => {
            pending.current?.controller.abort();
            const recovery = scopeRecovery.current;
            if (recovery?.identity === target.identity) recovery.retry = target;
            else scopeRecovery.current = undefined;
            const controller = new AbortController();
            const previous = currentState.current;
            const sameIdentity = previous.request.identity === target.identity;
            const reader = currentOptions.current?.load ?? readItemPart<T>;
            const deadline =
                currentOptions.current?.warmDeadline?.() ??
                Date.now() + ITEM_PART_READ_MS;
            updateState({
                request: target,
                data: dataFor(
                    previous,
                    target,
                    currentOptions.current?.cachedData,
                ),
                status: "loading",
                denied: sameIdentity && previous.denied,
                lastOk: sameIdentity && previous.lastOk,
            });

            const isCurrent = () =>
                !controller.signal.aborted &&
                !pausedRef.current &&
                currentRequest.current === target;
            const load = async () => {
                const url = target.url;
                if (!url || pausedRef.current) return null;
                try {
                    const data = await readWithDeadline(
                        controller.signal,
                        (signal) =>
                            reader(url, signal, (warm) => {
                                const current = currentState.current;
                                if (
                                    !signal.aborted &&
                                    isCurrent() &&
                                    current.status === "loading" &&
                                    !current.denied &&
                                    current.data == null
                                )
                                    updateState({ ...current, data: warm });
                            }),
                        deadline,
                    );
                    if (!isCurrent()) return null;
                    if (currentOptions.current?.acceptScope?.(data) === false) {
                        if (!scopeRecovery.current) {
                            scopeRecovery.current = {
                                identity: target.identity,
                            };
                            await currentOptions.current.refreshScope?.();
                            if (isCurrent())
                                setScopeRetry({
                                    request: target,
                                    signal: controller.signal,
                                });
                        }
                        throw new Error("Item part scope changed");
                    }
                    scopeRecovery.current = undefined;
                    updateState({
                        request: target,
                        data,
                        status: "ready",
                        lastOk: true,
                    });
                    currentOptions.current?.onLoad?.(data, controller.signal);
                    return data;
                } catch (error) {
                    if (isCurrent()) {
                        const denied =
                            currentOptions.current?.clearOnAccessLoss &&
                            error instanceof ItemPartHttpError &&
                            [401, 403, 404].includes(error.status);
                        updateState({
                            ...currentState.current,
                            ...(denied ? { denied, data: null } : {}),
                            status: "error",
                            lastOk: false,
                            timedOut:
                                error instanceof DOMException &&
                                error.name === "TimeoutError",
                        });
                    }
                    return null;
                }
            };

            const read: PartRead<T> = {
                request: target,
                controller,
                deadline,
                result: load().finally(() => {
                    read.settled = true;
                }),
                settled: false,
            };
            pending.current = read;
            return read;
        },
        [updateState],
    );

    const initiallyCached = useRef(reuseCached);
    const lastActiveRequest = useRef<PartRequest | null>(null);
    const revalidateOnResume = options?.revalidateOnResume === true;
    const retainOnPause = options?.retainOnPause === true;
    useEffect(() => {
        if (paused || !request.url) return;
        const previousRequest = lastActiveRequest.current;
        lastActiveRequest.current = request;
        const state = currentState.current;
        if (scopeRecovery.current?.retry === request) {
            if (state.status === "loading")
                updateState({ ...state, status: "error", lastOk: false });
            return;
        }
        const canReuse = previousRequest
            ? retainOnPause && previousRequest === request
            : initiallyCached.current;
        if (
            state.request === request &&
            state.status !== "loading" &&
            canReuse &&
            !revalidateOnResume
        )
            return;
        const cached = currentOptions.current?.cachedData;
        if (
            previousRequest?.identity !== request.identity &&
            currentOptions.current?.adoptCachedOnIdentityChange &&
            cached !== undefined &&
            !revalidateOnResume
        ) {
            updateState({
                request,
                data: cached,
                status: "ready",
                lastOk: true,
            });
            return;
        }
        startRead(request);
        return () => {
            const read = pending.current;
            if (read?.request === request) {
                read.controller.abort();
                pending.current = null;
            }
        };
    }, [
        paused,
        request,
        retainOnPause,
        revalidateOnResume,
        startRead,
        updateState,
    ]);

    useEffect(() => {
        if (
            paused ||
            scopeRetry?.request !== request ||
            scopeRetry.signal.aborted
        )
            return;
        const retry = startRead(request);
        return () => retry.controller.abort();
    }, [paused, request, scopeRetry, startRead]);

    const matchesScope = useCallback(
        (target: PartRequest) =>
            target.identity === identity && target.url === url,
        [identity, url],
    );
    const cancel = useCallback(() => {
        if (matchesScope(currentRequest.current))
            pending.current?.controller.abort();
    }, [matchesScope]);

    const reading = useCallback(() => {
        const read = pending.current;
        return Boolean(
            read &&
                matchesScope(read.request) &&
                !read.settled &&
                Date.now() < read.deadline &&
                !read.controller.signal.aborted,
        );
    }, [matchesScope]);

    const pastDeadline = useCallback(() => {
        const state = currentState.current;
        if (
            state.request === currentRequest.current &&
            state.timedOut &&
            matchesScope(state.request)
        )
            return true;
        const read = pending.current;
        return Boolean(
            read &&
                matchesScope(read.request) &&
                !read.controller.signal.aborted &&
                Date.now() >= read.deadline &&
                !read.settled,
        );
    }, [matchesScope]);

    const reload = useCallback(async () => {
        if (!url || pausedRef.current || !matchesScope(currentRequest.current))
            return null;
        let read: PartRead<T> | null = startRead(currentRequest.current);
        while (read && matchesScope(read.request)) {
            const data = await read.result;
            if (!matchesScope(currentRequest.current)) return null;
            if (pending.current === read) return data;
            read = pending.current;
        }
        return null;
    }, [matchesScope, startRead, url]);

    const getData = useCallback(
        () =>
            dataFor(
                currentState.current,
                currentRequest.current,
                currentOptions.current?.cachedData,
            ),
        [],
    );

    const setData = useCallback(
        (
            data: T | null,
            options?: Partial<Pick<PartState<T>, "status" | "lastOk">>,
        ) => {
            const current = currentRequest.current;
            if (!matchesScope(current)) return false;
            cancel();
            const previous = currentState.current;
            const sameIdentity = previous.request.identity === current.identity;
            updateState({
                request: current,
                data,
                status:
                    options?.status ??
                    (sameIdentity && previous.status === "error"
                        ? "error"
                        : "ready"),
                lastOk: options?.lastOk ?? (sameIdentity && previous.lastOk),
            });
            return true;
        },
        [cancel, matchesScope, updateState],
    );

    const discard = useCallback(() => {
        if (!matchesScope(currentRequest.current)) return;
        cancel();
        updateState({
            ...currentState.current,
            data: undefined,
            lastOk: false,
        });
    }, [cancel, matchesScope, updateState]);

    const sameIdentity = !!url && state.request.identity === identity;
    return {
        data: dataFor(state, request, options?.cachedData) ?? null,
        status: state.request === request ? state.status : "loading",
        lastOk: sameIdentity && state.lastOk,
        denied: sameIdentity && state.denied === true,
        cancel,
        discard,
        reading,
        pastDeadline,
        reload,
        getData,
        setData,
    };
}
