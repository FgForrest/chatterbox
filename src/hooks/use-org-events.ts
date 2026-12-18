"use client";

import { useEffect, useRef } from "react";
import { subscribeEvents } from "@/lib/events/client";
import { tabEventOrigin } from "@/lib/events/tab-origin";
import type { ClientEvent, OrgClientEvent } from "@/lib/events/types";

/**
 * What an event means for a page that lists items. Lost events count as a change of the whole tree. A
 * change of the viewer's own library or of an item outside the Organization reads like one inside it,
 * except that the tab that made it already shows it.
 */
function listChange(event: ClientEvent): OrgClientEvent | null {
    switch (event.type) {
        case "resync":
        case "tree":
            return { type: "tree" };
        case "library":
            return event.origin === tabEventOrigin() ? null : { type: "tree" };
        case "recording":
            return event.screenshots ? null : event;
        case "item":
            return event.origin === tabEventOrigin()
                ? null
                : { type: "recording", recordingId: event.recordingId };
        default:
            return null;
    }
}

/** Follow changes of the items and folders the viewer can open, through the tab's shared event stream. */
export function useOrgEvents(
    enabled: boolean,
    onEvent: (event: OrgClientEvent) => void,
): void {
    const onEventRef = useRef(onEvent);
    onEventRef.current = onEvent;
    useEffect(() => {
        if (!enabled) return;
        return subscribeEvents((event) => {
            const change = listChange(event);
            if (change) onEventRef.current(change);
        });
    }, [enabled]);
}
