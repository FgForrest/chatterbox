import { EventEmitter } from "node:events";
import { publishEvent } from "@/db/queries/events";
import { createEventChannel } from "@/lib/events/listen";

/**
 * Invalidation events for the Organization scope.
 *
 * Ids only. Every client that receives one refetches through the normal,
 * access-checked routes. Recording ids and scoped tree changes are filtered per viewer before streaming.
 */
export type OrgEvent =
    | { type: "tree"; folderId?: string; structural?: true }
    | {
          type: "recording";
          recordingId: string;
          origin?: string;
          screenshots?: true;
      };

const CHANNEL = "riffado_org";

const emitter = new EventEmitter();
emitter.setMaxListeners(0);

function parseEvent(payload: string): OrgEvent | null {
    try {
        const value = JSON.parse(payload) as Record<string, unknown>;
        if (value.type === "tree")
            return {
                type: "tree",
                ...(value.structural === true
                    ? { structural: true as const }
                    : {}),
                ...(typeof value.folderId === "string"
                    ? { folderId: value.folderId }
                    : {}),
            };
        if (
            value.type === "recording" &&
            typeof value.recordingId === "string"
        ) {
            return {
                type: "recording",
                recordingId: value.recordingId,
                ...(value.screenshots === true
                    ? { screenshots: true as const }
                    : {}),
                ...(typeof value.origin === "string"
                    ? { origin: value.origin }
                    : {}),
            };
        }
    } catch {
        // Not ours, or truncated. Ignored rather than crashing the listener.
    }
    return null;
}

/**
 * Tell every app process that something in the Organization scope changed.
 *
 * Best effort: a lost notification only means a client refreshes on its
 * next navigation instead of at once, so a failure here never fails the
 * mutation that caused it.
 */
export async function notifyOrgChange(event: OrgEvent): Promise<void> {
    try {
        await publishEvent(CHANNEL, event);
    } catch (error) {
        console.error("[org-events] notify failed:", error);
    }
}

/** The connection behind the Organization events. */
export const orgEventChannel = createEventChannel(CHANNEL, (payload) => {
    const event = parseEvent(payload);
    if (event) emitter.emit("event", event);
});

/** Receive Organization events from every process. Returns an unsubscribe. */
export function subscribeOrgEvents(
    listener: (event: OrgEvent) => void,
): () => void {
    void orgEventChannel.ready();
    emitter.on("event", listener);
    return () => {
        emitter.off("event", listener);
    };
}
