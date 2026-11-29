"use client";

import { useEffect, useState } from "react";
import { useNow } from "use-intl/react";

/** Use the request clock through hydration and refresh it in the browser. */
export function useLiveNow(enabled = true, intervalMs = 60_000): Date {
    const requestNow = useNow();
    const [liveNow, setLiveNow] = useState<Date>();

    useEffect(() => {
        if (!enabled) return;
        const refresh = () => setLiveNow(new Date());
        refresh();
        const timer = setInterval(refresh, intervalMs);
        return () => clearInterval(timer);
    }, [enabled, intervalMs]);

    return liveNow ?? requestNow;
}
