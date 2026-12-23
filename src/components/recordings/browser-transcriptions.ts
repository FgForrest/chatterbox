"use client";

import { useSyncExternalStore } from "react";
import { startWork } from "@/lib/work-in-progress";

const running = new Set<string>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/** Observe a browser transcription even when its original pane has closed. */
export function useBrowserTranscribing(recordingId: string) {
    return useSyncExternalStore(
        subscribe,
        () => running.has(recordingId),
        () => false,
    );
}

/** Claim one browser run per recording until its save settles. */
export function startBrowserTranscription(recordingId: string) {
    if (running.has(recordingId)) return null;
    running.add(recordingId);
    const endWork = startWork();
    for (const listener of listeners) listener();
    return () => {
        running.delete(recordingId);
        endWork();
        for (const listener of listeners) listener();
    };
}
