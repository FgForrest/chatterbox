"use client";

import { useExtracted } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useFolderRefusal } from "@/hooks/use-folder-refusal";
import { useShareRefusal } from "@/hooks/use-share-refusal";
import { subscribeEvents } from "@/lib/events/client";
import { startWork } from "@/lib/work-in-progress";
import { hasColleagueAgendaChange } from "./agenda-changes";
import { meetingRequest, meetingUrl, takePrewarmedAgenda } from "./api";
import type { MeetingDetail } from "./types";

export function useAgenda(
    id: string,
    initial?: MeetingDetail,
    {
        active = true,
        pollEnabled = true,
        userId,
    }: { active?: boolean; pollEnabled?: boolean; userId?: string } = {},
) {
    const i18n = useExtracted();
    const folderRefusal = useFolderRefusal();
    const shareRefusal = useShareRefusal();
    const [detail, setDetail] = useState<MeetingDetail | null>(initial ?? null);
    const [error, setError] = useState<string | null>(null);
    const [pending, setPending] = useState(0);
    const [pendingPaths, setPendingPaths] = useState<string[]>([]);
    const [colleagueChange, setColleagueChange] = useState(false);
    const loadError = i18n("Could not load the agenda");
    const loading = useRef(false);
    const reconcilePending = useRef(false);
    const [conflict, setConflict] = useState(false);
    const current = useRef(detail);
    const revision = useRef(0);
    const outstanding = useRef(0);
    const base = useRef(detail);
    const overlays = useRef<
        {
            token: object;
            path: string;
            apply: (value: MeetingDetail) => MeetingDetail;
        }[]
    >([]);
    const mounted = useRef(true);
    const seeded = useRef(Boolean(initial));
    const queue = useRef(Promise.resolve());
    current.current = detail;
    const reload = useCallback(
        async (signal?: AbortSignal, poll = false): Promise<void> => {
            const before = revision.current;
            if (outstanding.current || loading.current) {
                if (poll && loading.current) reconcilePending.current = true;
                return;
            }
            loading.current = true;
            try {
                const cursor =
                    poll && current.current
                        ? `?since=${encodeURIComponent(current.current.cursor ?? String(current.current.version))}`
                        : "";
                const warmed =
                    !poll && !current.current ? takePrewarmedAgenda(id) : null;
                const next = warmed
                    ? await warmed
                    : await meetingRequest<
                          MeetingDetail | { unchanged: true; version: number }
                      >(meetingUrl(id, cursor), "GET", undefined, signal);
                if (
                    before !== revision.current ||
                    signal?.aborted ||
                    next.unchanged
                )
                    return;
                if (
                    poll &&
                    current.current &&
                    hasColleagueAgendaChange(current.current, next, userId)
                )
                    setColleagueChange(true);
                base.current = next;
                current.current = next;
                setDetail(next);
                setError(null);
            } catch (error) {
                if (
                    error instanceof Error &&
                    "status" in error &&
                    error.status === 404
                ) {
                    base.current = null;
                    current.current = null;
                    setDetail(null);
                    setError(loadError);
                }
                throw error;
            } finally {
                loading.current = false;
                if (reconcilePending.current) {
                    reconcilePending.current = false;
                    if (!signal?.aborted)
                        void reload(signal, true).catch(() => {});
                }
            }
        },
        [id, loadError, userId],
    );
    useEffect(() => {
        mounted.current = true;
        const controller = new AbortController();
        if (active && seeded.current) seeded.current = false;
        else if (active)
            void reload(controller.signal).catch(() => {
                if (!controller.signal.aborted) setError(loadError);
            });
        const streamEnabled = active && typeof EventSource !== "undefined";
        let events: EventSource | null = null;
        let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
        let reconnectDelay = 1000;
        const poll = () => {
            if (
                active &&
                (pollEnabled || streamEnabled) &&
                document.visibilityState === "visible"
            )
                void reload(controller.signal, true).catch(() => {});
        };
        const unsubscribe = active
            ? subscribeEvents((event) => {
                  if (event.type === "share" || event.type === "resync")
                      void reload(controller.signal).catch(() => {});
              })
            : undefined;
        const connect = () => {
            if (controller.signal.aborted) return;
            const source = new EventSource(meetingUrl(id, "/events"));
            events = source;
            const reconcile = () => {
                void reload(controller.signal, true).catch(() => {});
            };
            source.onmessage = reconcile;
            source.addEventListener("connected", () => {
                reconnectDelay = 1000;
                reconcile();
            });
            source.onerror = () => {
                if (events !== source) return;
                source.close();
                events = null;
                if (controller.signal.aborted) return;
                reconnectTimer = setTimeout(connect, reconnectDelay);
                reconnectDelay = Math.min(reconnectDelay * 2, 60000);
            };
        };
        if (streamEnabled) connect();
        const timer =
            active && (pollEnabled || streamEnabled)
                ? setInterval(poll, pollEnabled ? 15000 : 60000)
                : null;
        const textRefresh = (event: Event) => {
            if (event instanceof CustomEvent && event.detail === id)
                void reload(controller.signal).catch(() => {});
        };
        if (active) window.addEventListener("agenda-text-saved", textRefresh);
        if (timer !== null) document.addEventListener("visibilitychange", poll);
        return () => {
            mounted.current = false;
            controller.abort();
            unsubscribe?.();
            events?.close();
            clearTimeout(reconnectTimer);
            window.removeEventListener("agenda-text-saved", textRefresh);
            if (timer !== null) clearInterval(timer);
            document.removeEventListener("visibilitychange", poll);
        };
    }, [active, reload, pollEnabled, loadError, id]);
    const mutate = useCallback(
        (
            path: string,
            method: string,
            body: unknown | ((value: MeetingDetail) => unknown),
            optimistic: (value: MeetingDetail) => MeetingDetail,
            onSaved?: (result: unknown) => void,
        ) => {
            const token = {};
            const endWork = startWork();
            revision.current++;
            outstanding.current++;
            overlays.current.push({ token, path, apply: optimistic });
            setPendingPaths(overlays.current.map((entry) => entry.path));
            setPending(outstanding.current);
            setDetail((value) => (value ? optimistic(value) : value));
            const operation = queue.current.then(async () => {
                let saved = false;
                let staleSuggestion = false;
                let returnedAgenda: MeetingDetail | undefined;
                try {
                    const payload =
                        typeof body === "function" && base.current
                            ? body(base.current)
                            : body;
                    const result = await meetingRequest<
                        { agenda?: MeetingDetail } | undefined
                    >(
                        path.startsWith("/api/") ? path : meetingUrl(id, path),
                        method,
                        payload,
                    );
                    if (result?.agenda?.unchanged === false)
                        returnedAgenda = result.agenda;
                    saved = true;
                    onSaved?.(result);
                    if (mounted.current) setConflict(false);
                } catch (err) {
                    if (mounted.current) {
                        const conflicted =
                            err instanceof Error &&
                            "status" in err &&
                            err.status === 409;
                        staleSuggestion =
                            err instanceof Error &&
                            "code" in err &&
                            err.code === "STALE_AGENDA_SUGGESTION";
                        const failure =
                            err instanceof Error && "code" in err
                                ? {
                                      code: String(err.code),
                                      error: err.message,
                                      details:
                                          "details" in err
                                              ? (err.details as Record<
                                                    string,
                                                    unknown
                                                >)
                                              : undefined,
                                  }
                                : null;
                        const refusal =
                            failure?.code === "AGENDA_MEETING_LIVE"
                                ? i18n(
                                      "The meeting is in progress. End it to change the agenda structure.",
                                  )
                                : failure
                                  ? (folderRefusal(failure) ??
                                    shareRefusal(failure)?.message)
                                  : null;
                        setConflict(conflicted && !staleSuggestion && !refusal);
                        const message =
                            refusal ??
                            (staleSuggestion
                                ? i18n(
                                      "This suggestion is no longer available. Suggestions have been refreshed.",
                                  )
                                : conflicted
                                  ? i18n(
                                        "Someone else changed this agenda. Your input is kept. Review their changes and try again.",
                                    )
                                  : i18n("Could not save the agenda"));
                        if (failure?.code === "AGENDA_MEETING_LIVE")
                            toast.error(message, { id: `agenda-live:${id}` });
                        else toast.error(message);
                    }
                }
                if (returnedAgenda) {
                    base.current = returnedAgenda;
                } else {
                    try {
                        const next = await meetingRequest<
                            MeetingDetail | { unchanged: true; version: number }
                        >(
                            meetingUrl(
                                id,
                                base.current && !staleSuggestion
                                    ? `?since=${encodeURIComponent(base.current.cursor ?? String(base.current.version))}`
                                    : "",
                            ),
                        );
                        if (!next.unchanged) base.current = next;
                        else if (saved)
                            base.current = await meetingRequest<MeetingDetail>(
                                meetingUrl(id),
                            );
                    } catch {
                        if (saved && base.current)
                            base.current = optimistic(base.current);
                        if (mounted.current)
                            setError(i18n("Could not reload the agenda"));
                    }
                }
                overlays.current = overlays.current.filter(
                    (entry) => entry.token !== token,
                );
                outstanding.current--;
                revision.current++;
                if (mounted.current) {
                    setPending(outstanding.current);
                    setPendingPaths(
                        overlays.current.map((entry) => entry.path),
                    );
                    const confirmed = base.current;
                    const next = confirmed
                        ? overlays.current.reduce(
                              (value, entry) => entry.apply(value),
                              confirmed,
                          )
                        : confirmed;
                    current.current = next;
                    setDetail(next);
                }
                return saved;
            });
            queue.current = operation.then(
                () => {},
                () => {},
            );
            void queue.current.then(endWork);
            return operation;
        },
        [id, i18n, folderRefusal, shareRefusal],
    );
    return {
        detail,
        error,
        pending,
        pendingPaths,
        colleagueChange,
        conflict,
        dismissChange: () => setColleagueChange(false),
        reload,
        mutate,
    };
}
export type AgendaController = ReturnType<typeof useAgenda>;
