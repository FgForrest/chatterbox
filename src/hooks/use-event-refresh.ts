"use client";

import { useCallback, useEffect, useRef } from "react";

const EVENT_REFRESH_MS = 300;

/**
 * Page refreshes for live events, beside the caller's own immediate refresh. A burst of events makes
 * one refresh, an immediate refresh covers the events before it, and a hidden tab waits until it is
 * shown again.
 */
export function useEventRefresh(refreshNow: () => void) {
    const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
    const due = useRef(false);
    const latest = useRef(refreshNow);
    latest.current = refreshNow;
    const refresh = useCallback(() => {
        clearTimeout(timer.current);
        due.current = false;
        latest.current();
    }, []);
    const scheduleRefresh = useCallback(() => {
        clearTimeout(timer.current);
        due.current = true;
        if (document.visibilityState === "hidden") return;
        timer.current = setTimeout(refresh, EVENT_REFRESH_MS);
    }, [refresh]);
    useEffect(() => {
        const onVisibility = () => {
            if (due.current) scheduleRefresh();
        };
        document.addEventListener("visibilitychange", onVisibility);
        return () => {
            document.removeEventListener("visibilitychange", onVisibility);
            clearTimeout(timer.current);
        };
    }, [scheduleRefresh]);
    return { refresh, scheduleRefresh };
}
