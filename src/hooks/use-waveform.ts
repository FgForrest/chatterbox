"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
    AUTO_DECODE_MAX_MS,
    DEFAULT_BUCKETS,
    decodePeaks,
} from "@/lib/audio/waveform";
import { recordingAudioUrl } from "@/lib/recordings/read-identity";

type Status = "idle" | "decoding" | "ready" | "error" | "skipped";

interface UseWaveformArgs {
    recordingId: string;
    audioMd5?: string;
    identity?: string;
    cutAt?: string | null;
    durationMs: number;
    /** Undefined while pending, null for a confirmed cache miss. */
    cachedPeaks: number[] | null | undefined;
    /**
     * When false, decode does not auto-start regardless of duration.
     * Used while the user has the manual button visible for long
     * recordings.
     */
    autoStart?: boolean;
}

interface UseWaveformResult {
    peaks: number[] | null;
    status: Status;
    /** Trigger decode manually (long recordings or after a prior failure). */
    decode: () => void;
}

function readPeaks(value: unknown): number[] {
    if (
        !value ||
        typeof value !== "object" ||
        !("peaks" in value) ||
        !Array.isArray(value.peaks) ||
        !value.peaks.every(
            (peak) =>
                typeof peak === "number" &&
                Number.isFinite(peak) &&
                peak >= 0 &&
                peak <= 1,
        )
    ) {
        throw new Error("Waveform service returned invalid peaks");
    }
    return value.peaks;
}

/** Decode and cache peaks after a confirmed miss for the current audio identity. */
export function useWaveform({
    recordingId,
    cutAt = null,
    durationMs,
    audioMd5,
    identity = JSON.stringify([recordingId, audioMd5, cutAt]),
    cachedPeaks,
    autoStart = true,
}: UseWaveformArgs): UseWaveformResult {
    const [generated, setGenerated] = useState<{
        identity: string;
        peaks: number[] | null;
        status: Status;
    }>();
    const current = useRef({ identity, cachedPeaks });
    current.current = { identity, cachedPeaks };
    const active = useRef<{ identity: string; controller: AbortController }>(
        null,
    );

    useEffect(
        () => () => {
            if (active.current?.identity === identity)
                active.current.controller.abort();
        },
        [identity],
    );
    const canDecode = cachedPeaks === null;
    useEffect(() => {
        if (canDecode) return;
        active.current?.controller.abort();
        setGenerated(undefined);
    }, [canDecode]);

    const runDecode = useCallback(async () => {
        if (
            current.current.identity !== identity ||
            current.current.cachedPeaks !== null
        )
            return;
        const controller = new AbortController();
        active.current?.controller.abort();
        active.current = { identity, controller };
        const isCurrent = () =>
            !controller.signal.aborted &&
            current.current.identity === identity &&
            current.current.cachedPeaks === null;

        setGenerated({ identity, peaks: null, status: "decoding" });
        const peaksUrl = `/api/recordings/${encodeURIComponent(recordingId)}/peaks`;
        try {
            const res = await fetch(
                recordingAudioUrl(recordingId, cutAt, audioMd5),
                {
                    signal: controller.signal,
                },
            );
            if (!res.ok) throw new Error(`Audio fetch failed: ${res.status}`);
            const audioCutAt = res.headers?.get("X-Recording-Cut-At") || null;
            const decodedMd5 = res.headers?.get("X-Audio-Md5");
            if (audioCutAt !== cutAt || (audioMd5 && decodedMd5 !== audioMd5))
                throw new Error("Recording audio changed");
            const buf = await res.arrayBuffer();
            if (!isCurrent()) return;

            let decoded: number[];
            let shouldPersist = true;
            try {
                ({ peaks: decoded } = await decodePeaks(buf, DEFAULT_BUCKETS));
            } catch (decodeError) {
                if (!isCurrent()) return;
                shouldPersist = false;
                console.warn(
                    "Browser waveform decode failed; using server fallback:",
                    decodeError,
                );
                const fallback = await fetch(peaksUrl, {
                    method: "PUT",
                    signal: controller.signal,
                    headers: {
                        "X-Recording-Cut-At": audioCutAt ?? "",
                        ...(decodedMd5 ? { "X-Audio-Md5": decodedMd5 } : {}),
                    },
                });
                if (!fallback.ok) {
                    throw new Error(
                        `Server waveform generation failed: ${fallback.status}`,
                    );
                }
                decoded = readPeaks(await fallback.json());
            }
            if (!isCurrent()) return;
            setGenerated({ identity, peaks: decoded, status: "ready" });

            if (shouldPersist && decodedMd5) {
                // Let the save finish after view changes because the server checks audio identity.
                void fetch(peaksUrl, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        peaks: decoded,
                        audioCutAt,
                        audioMd5: decodedMd5,
                    }),
                })
                    .then((response) => {
                        if (
                            isCurrent() &&
                            (response.status === 409 || response.status === 410)
                        )
                            setGenerated({
                                identity,
                                peaks: null,
                                status: "error",
                            });
                    })
                    .catch(() => {});
            }
        } catch (err) {
            if (!isCurrent()) return;
            console.warn("Waveform decode failed:", err);
            setGenerated({ identity, peaks: null, status: "error" });
        }
    }, [recordingId, cutAt, audioMd5, identity]);

    const local = generated?.identity === identity ? generated : undefined;
    const peaks = (canDecode ? local?.peaks : cachedPeaks) ?? null;
    let status: Status = "idle";
    if (peaks) status = "ready";
    else if (canDecode) {
        status =
            local?.status ??
            (durationMs > AUTO_DECODE_MAX_MS ? "skipped" : "idle");
    }

    useEffect(() => {
        if (autoStart && canDecode && status === "idle") void runDecode();
    }, [autoStart, canDecode, status, runDecode]);

    return { peaks, status, decode: runDecode };
}
