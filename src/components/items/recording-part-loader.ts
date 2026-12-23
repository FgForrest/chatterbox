"use client";

import {
    ITEM_PART_READ_MS,
    readItemPart,
    readWithDeadline,
} from "@/hooks/use-item-part-fetch";
import { recordingCorrectionScope } from "@/lib/recordings/read-identity";
import type { RecordingScreenshot } from "@/lib/recordings/screenshot-metadata";
import type { TranscriptVariant } from "@/lib/recordings/transcript-variants";
import { type RecordingView, withRecordingView } from "@/lib/sharing/view";
import type { Recording } from "@/types/recording";

export interface RecordingContent {
    variants: TranscriptVariant[];
    cutAt: string | null;
    transcriptReapedAt: string | null;
    correctionScope?: RecordingView;
    receivedCorrectionScope?: RecordingView;
    preferredSource?: string;
    correctionVersions?: Record<string, string>;
    screenshots?: RecordingScreenshot[];
    screenshotsVersion?: string;
    canDeleteScreenshots?: boolean;
}

export interface RecordingPeaks {
    peaks: number[] | null;
    audioMd5?: string | null;
    cutAt: string | null;
    audioReapedAt: string | null;
}

interface Parts {
    content: RecordingContent;
    peaks: RecordingPeaks;
}
type Part = keyof Parts;
type Surface = "list" | "palette";

interface WarmRead {
    itemId: string;
    part: Part;
    controller: AbortController;
    response: Promise<unknown>;
    settled: boolean;
    expiryTimer: ReturnType<typeof setTimeout>;
    expiresAt: number;
    deadline: number;
}

interface Hover {
    keys: readonly [string, string];
    itemId: string;
    timer?: ReturnType<typeof setTimeout>;
}

const HOVER_DWELL_MS = 150;
const WARM_TTL_MS = 15_000;
const MAX_WARM_PARTS = 16;
const RECORDING_PARTS = ["content", "peaks"] as const;

export function recordingPartUrl(row: Recording, part: Part) {
    const base = `/api/recordings/${encodeURIComponent(row.id)}`;
    return part === "content"
        ? withRecordingView(`${base}?content=1`, row.view)
        : `${base}/peaks`;
}

export function recordingPartIdentity(
    viewerId: string | undefined,
    row: Recording,
    shared: boolean,
    part: Part,
) {
    const view = row.view ?? "private";
    const base = [viewerId, row.id, part, row.cutAt ?? null];
    if (part === "peaks")
        return JSON.stringify([
            ...base,
            row.audioMd5,
            row.audioReapedAt ?? null,
        ]);
    return JSON.stringify([
        ...base,
        view,
        recordingCorrectionScope(view, shared),
        row.receivedShare?.id,
        row.receivedShare?.version,
        row.transcriptReapedAt ?? null,
    ]);
}

/** Dwell and read reuse for one dashboard viewer. Selection takes ownership of warmed requests. */
export class RecordingPartLoader {
    private readonly warm = new Map<string, WarmRead>();
    private readonly active = new Map<string, AbortSignal>();
    private readonly retained = new Map<
        string,
        { itemId: string; part: Part; data: Parts[Part] }
    >();
    private readonly hovers = new Map<Surface, Hover>();
    private readonly focusReads = new Map<string, number>();

    constructor(readonly viewerId: string | undefined) {}

    private removeWarmRead(key: string, abort = true) {
        const entry = this.warm.get(key);
        if (!entry) return;
        this.warm.delete(key);
        clearTimeout(entry.expiryTimer);
        if (abort) entry.controller.abort();
    }

    private pruneExpiredReads() {
        const now = Date.now();
        for (const [key, entry] of this.warm) {
            if (entry.expiresAt <= now) this.removeWarmRead(key);
        }
    }

    private partKeys(row: Recording, shared: boolean) {
        return [
            recordingPartIdentity(this.viewerId, row, shared, "content"),
            recordingPartIdentity(this.viewerId, row, shared, "peaks"),
        ] as const;
    }

    private clearHover(surface: Surface, hover: Hover) {
        if (hover.timer !== undefined) clearTimeout(hover.timer);
        this.hovers.delete(surface);
    }

    enter(surface: Surface, row: Recording, shared: boolean) {
        if (row.kind === "mail") return;
        const keys = this.partKeys(row, shared);
        const previous = this.hovers.get(surface);
        if (
            previous?.keys[0] === keys[0] &&
            previous.keys[1] === keys[1] &&
            (previous.timer !== undefined ||
                keys.every(
                    (key) => this.warm.has(key) || this.retained.has(key),
                ))
        )
            return;

        if (previous) {
            this.clearHover(surface, previous);
            for (const key of previous.keys) {
                if (
                    !keys.includes(key) &&
                    this.warm.get(key)?.settled === false &&
                    ![...this.hovers.values()].some((hover) =>
                        hover.keys.includes(key),
                    )
                )
                    this.removeWarmRead(key);
            }
        }

        const hover: Hover = { keys, itemId: row.id };
        this.hovers.set(surface, hover);
        hover.timer = setTimeout(() => {
            hover.timer = undefined;
            this.pruneExpiredReads();
            for (const [index, part] of RECORDING_PARTS.entries()) {
                const key = keys[index];
                if (
                    this.warm.has(key) ||
                    this.retained.has(key) ||
                    this.active.get(key)?.aborted === false
                )
                    continue;
                for (const oldest of this.warm.keys()) {
                    if (this.warm.size < MAX_WARM_PARTS) break;
                    this.removeWarmRead(oldest);
                }
                const controller = new AbortController();
                const deadline = Date.now() + ITEM_PART_READ_MS;
                const response = readWithDeadline(
                    controller.signal,
                    (signal) =>
                        readItemPart(recordingPartUrl(row, part), signal),
                    deadline,
                );
                const read: WarmRead = {
                    itemId: row.id,
                    part,
                    controller,
                    response,
                    deadline,
                    settled: false,
                    expiresAt: Date.now() + WARM_TTL_MS,
                    expiryTimer: setTimeout(
                        () => this.removeWarmRead(key),
                        WARM_TTL_MS,
                    ),
                };
                this.warm.set(key, read);
                void response.then(
                    () => {
                        read.settled = true;
                    },
                    () => {
                        if (this.warm.get(key) === read)
                            this.removeWarmRead(key);
                    },
                );
            }
        }, HOVER_DWELL_MS);
    }

    leave(surface: Surface) {
        const hover = this.hovers.get(surface);
        if (hover?.timer !== undefined) this.clearHover(surface, hover);
    }

    invalidate(itemId?: string, part?: Part, keepRetained = false) {
        const matchesPart = (entry: { itemId: string; part: Part }) =>
            (itemId === undefined || entry.itemId === itemId) &&
            (part === undefined || entry.part === part);
        for (const [surface, hover] of this.hovers) {
            if (itemId !== undefined && hover.itemId !== itemId) continue;
            this.clearHover(surface, hover);
        }
        for (const [key, entry] of this.warm) {
            if (matchesPart(entry)) this.removeWarmRead(key);
        }
        if (keepRetained) return;
        for (const [key, entry] of this.retained) {
            if (matchesPart(entry)) this.retained.delete(key);
        }
    }

    pruneForRows(rows: readonly Recording[], sharedIds: ReadonlySet<string>) {
        if (
            this.warm.size === 0 &&
            this.hovers.size === 0 &&
            this.retained.size === 0
        )
            return;
        const items = new Set(
            [
                ...this.warm.values(),
                ...this.hovers.values(),
                ...this.retained.values(),
            ].map(({ itemId }) => itemId),
        );
        const allowed = new Set(
            rows
                .filter(({ id }) => items.has(id))
                .flatMap((row) => this.partKeys(row, sharedIds.has(row.id))),
        );
        for (const [surface, hover] of this.hovers) {
            if (hover.keys.every((key) => allowed.has(key))) continue;
            this.clearHover(surface, hover);
        }
        for (const key of this.warm.keys()) {
            if (!allowed.has(key)) this.removeWarmRead(key);
        }
        for (const key of this.retained.keys()) {
            if (!allowed.has(key)) this.retained.delete(key);
        }
    }

    getRetained<P extends Part>(key: string, part: P): Parts[P] | undefined {
        const entry = this.retained.get(key);
        return entry?.part === part ? (entry.data as Parts[P]) : undefined;
    }

    remember<P extends Part>(
        itemId: string,
        key: string,
        part: P,
        data: Parts[P],
    ) {
        this.retained.delete(key);
        this.retained.set(key, { itemId, part, data });
        for (const oldest of this.retained.keys()) {
            if (this.retained.size <= MAX_WARM_PARTS) break;
            this.retained.delete(oldest);
        }
    }

    allowFocusRead(itemId: string) {
        const now = Date.now();
        for (const [id, at] of this.focusReads) {
            if (now - at >= ITEM_PART_READ_MS) this.focusReads.delete(id);
        }
        if (this.focusReads.has(itemId)) return false;
        this.focusReads.set(itemId, now);
        return true;
    }

    warmDeadline(key: string) {
        this.pruneExpiredReads();
        const warm = this.warm.get(key);
        return warm && !warm.settled ? warm.deadline : undefined;
    }

    async read<P extends Part>(
        key: string,
        part: P,
        url: string,
        signal: AbortSignal,
        showWarm?: (data: Parts[P]) => void,
    ): Promise<Parts[P]> {
        this.pruneExpiredReads();
        for (const [surface, hover] of this.hovers) {
            if (hover.keys.includes(key)) this.leave(surface);
        }
        this.active.set(key, signal);
        const forget = () => {
            if (this.active.get(key) === signal) this.active.delete(key);
        };
        signal.addEventListener("abort", forget, { once: true });
        const warm = this.warm.get(key);
        try {
            if (!warm || warm.part !== part)
                return await readItemPart<Parts[P]>(url, signal);
            this.removeWarmRead(key, false);
            const abort = () => warm.controller.abort();
            signal.addEventListener("abort", abort, { once: true });
            if (signal.aborted) abort();
            try {
                if (showWarm) {
                    void warm.response.then(
                        (data) => showWarm(data as Parts[P]),
                        () => {},
                    );
                    return await readItemPart<Parts[P]>(url, signal);
                }
                return (await warm.response) as Parts[P];
            } finally {
                signal.removeEventListener("abort", abort);
                if (showWarm) abort();
            }
        } finally {
            signal.removeEventListener("abort", forget);
            forget();
        }
    }
}
