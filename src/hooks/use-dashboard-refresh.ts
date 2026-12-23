"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef } from "react";
import { refreshMayReload } from "@/lib/events/server-build";
import { workInProgress } from "@/lib/work-in-progress";

const RECHECK_MS = 2_000;

let nativePathname: string | null = null;
const dashboardPathnames = new Set<string>();

/** Mark a native dashboard URL change that Next has not rendered. */
export function noteDashboardUrlChange() {
    nativePathname = window.location.pathname;
    dashboardPathnames.add(nativePathname);
}

/**
 * Reconcile native selection without scrolling, then refresh page and layout data. A refresh that may
 * load the whole page waits while work is in progress.
 */
export function useDashboardRefresh() {
    const router = useRouter();
    useEffect(() => {
        const onPopState = () => {
            if (dashboardPathnames.has(window.location.pathname))
                noteDashboardUrlChange();
        };
        window.addEventListener("popstate", onPopState);
        return () => window.removeEventListener("popstate", onPopState);
    }, []);
    const waiting = useRef<ReturnType<typeof setTimeout>>(undefined);
    useEffect(() => () => clearTimeout(waiting.current), []);
    return useCallback(
        function refresh() {
            clearTimeout(waiting.current);
            if (refreshMayReload() && workInProgress()) {
                waiting.current = setTimeout(refresh, RECHECK_MS);
                return;
            }
            const { pathname, search } = window.location;
            if (nativePathname === pathname) {
                router.replace(`${pathname}${search}`, { scroll: false });
                nativePathname = null;
            }
            router.refresh();
        },
        [router],
    );
}
