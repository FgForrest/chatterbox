"use client";

import { useCallback, useEffect, useRef } from "react";

const EVENT_REFRESH_MS = 300;
/** Events that follow each other closely delay the refresh at most this long. */
const EVENT_REFRESH_MAX_MS = 1_000;
const EVENT_REFRESH_GAP_MS = 5_000;

/**
 * Page refreshes for live events, beside the caller's own immediate refresh. A burst of events makes
 * one refresh, events that keep coming (a backlog being processed) one every few seconds, an immediate
 * refresh covers the events before it, and a hidden tab waits until it is shown again.
 */
export function useEventRefresh(refreshNow: () => void) {
    const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
    /** When the first event came that no refresh has covered yet. */
    const dueSince = useRef<number>(undefined);
    const lastEventRefresh = useRef(Number.NEGATIVE_INFINITY);
    const latest = useRef(refreshNow);
    latest.current = refreshNow;
    const refresh = useCallback(() => {
        clearTimeout(timer.current);
        dueSince.current = undefined;
        latest.current();
    }, []);
    const scheduleRefresh = useCallback(() => {
        clearTimeout(timer.current);
        const now = Date.now();
        dueSince.current ??= now;
        if (document.visibilityState === "hidden") return;
        const at = Math.max(
            Math.min(
                now + EVENT_REFRESH_MS,
                dueSince.current + EVENT_REFRESH_MAX_MS,
            ),
            lastEventRefresh.current + EVENT_REFRESH_GAP_MS,
        );
        timer.current = setTimeout(() => {
            lastEventRefresh.current = Date.now();
            refresh();
        }, at - now);
    }, [refresh]);
    useEffect(() => {
        const onVisibility = () => {
            if (dueSince.current === undefined) return;
            // Waiting while hidden is no reason to hurry now.
            dueSince.current = Date.now();
            scheduleRefresh();
        };
        document.addEventListener("visibilitychange", onVisibility);
        return () => {
            document.removeEventListener("visibilitychange", onVisibility);
            clearTimeout(timer.current);
        };
    }, [scheduleRefresh]);
    return { refresh, scheduleRefresh };
}
