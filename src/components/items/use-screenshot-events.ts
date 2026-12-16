"use client";

import { useEffect } from "react";
import { type ConnectionState, subscribeEvents } from "@/lib/events/client";
import type { RecordingView } from "@/lib/sharing/view";

const FALLBACK_MS = 30_000;

export type ScreenshotRevalidation = "hint" | "background" | "reconnect";

/** Revalidate the visible screenshot set on live hints or while its stream is down. */
export function useScreenshotEvents(
    recordingId: string | undefined,
    view: RecordingView | undefined,
    active: boolean,
    revalidate: (reason?: ScreenshotRevalidation) => void,
) {
    useEffect(() => {
        if (!active || !recordingId) return;
        let state: ConnectionState = "connecting";
        let missedEvents = false;
        let timer: ReturnType<typeof setInterval> | undefined;
        const ifVisible = () => {
            if (document.visibilityState !== "hidden") revalidate("background");
        };
        const updateTimer = () => {
            if (state === "open" || document.visibilityState === "hidden") {
                clearInterval(timer);
                timer = undefined;
            } else if (timer === undefined) {
                timer = setInterval(ifVisible, FALLBACK_MS);
            }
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
                state = next;
                updateTimer();
                if (next === "error" || next === "unavailable")
                    missedEvents = true;
                if (next === "open" && missedEvents) {
                    missedEvents = false;
                    revalidate("reconnect");
                }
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
