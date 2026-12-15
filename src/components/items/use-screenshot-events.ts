"use client";

import { useEffect } from "react";
import { type ConnectionState, subscribeEvents } from "@/lib/events/client";
import type { RecordingView } from "@/lib/sharing/view";

const FALLBACK_MS = 30_000;

/** Revalidate the visible screenshot set on live hints or while its stream is down. */
export function useScreenshotEvents(
    recordingId: string | undefined,
    view: RecordingView | undefined,
    active: boolean,
    revalidate: (clear?: boolean) => void,
) {
    useEffect(() => {
        if (!active || !recordingId) return;
        let state: ConnectionState = "connecting";
        let timer: ReturnType<typeof setInterval> | undefined;
        const ifVisible = () => {
            if (document.visibilityState !== "hidden") revalidate(false);
        };
        const updateTimer = () => {
            clearInterval(timer);
            if (state !== "open" && document.visibilityState !== "hidden")
                timer = setInterval(ifVisible, FALLBACK_MS);
        };
        const unsubscribe = subscribeEvents(
            (event) => {
                if (
                    (event.type === "screenshots" &&
                        event.recordingId === recordingId) ||
                    (view !== undefined &&
                        view !== "private" &&
                        event.type === "recording" &&
                        event.screenshots &&
                        event.recordingId === recordingId) ||
                    (event.type === "tree" &&
                        (view === "org" || view === "received")) ||
                    (event.type === "share" && view === "received")
                )
                    revalidate();
            },
            (next) => {
                const reopened = next === "open" && state !== "open";
                state = next;
                updateTimer();
                if (reopened) ifVisible();
            },
        );
        const visibilityChanged = () => {
            updateTimer();
            ifVisible();
        };
        window.addEventListener("focus", ifVisible);
        document.addEventListener("visibilitychange", visibilityChanged);
        return () => {
            clearInterval(timer);
            unsubscribe();
            window.removeEventListener("focus", ifVisible);
            document.removeEventListener("visibilitychange", visibilityChanged);
        };
    }, [active, recordingId, revalidate, view]);
}
