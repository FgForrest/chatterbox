"use client";

import { useEffect, useRef } from "react";
import { subscribeEvents } from "@/lib/events/client";
import type { OrgClientEvent } from "@/lib/events/types";

/**
 * Follow Organization changes through the tab's shared event stream. Lost events count as a change of
 * the whole tree.
 */
export function useOrgEvents(
    enabled: boolean,
    onEvent: (event: OrgClientEvent) => void,
): void {
    const onEventRef = useRef(onEvent);
    onEventRef.current = onEvent;
    useEffect(() => {
        if (!enabled) return;
        return subscribeEvents((event) => {
            if (event.type === "resync") onEventRef.current({ type: "tree" });
            else if (
                event.type === "tree" ||
                (event.type === "recording" && !event.screenshots)
            )
                onEventRef.current(event);
        });
    }, [enabled]);
}
