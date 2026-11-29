"use client";

import { useEffect, useState } from "react";
import { useNow } from "use-intl/react";

/** Use the request clock through hydration and refresh it in the browser. */
export function useLiveNow(updateInterval: number | false = 60_000): Date {
    const requestNow = useNow();
    const [liveNow, setLiveNow] = useState<Date>();

    useEffect(() => {
        if (updateInterval === false) return;
        const refresh = () => setLiveNow(new Date());
        refresh();
        const timer = setInterval(refresh, updateInterval);
        return () => clearInterval(timer);
    }, [updateInterval]);

    return liveNow ?? requestNow;
}
