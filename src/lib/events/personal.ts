import { EventEmitter } from "node:events";
import { publishEvent } from "@/db/queries/events";
import { createEventChannel } from "@/lib/events/listen";
import { isMailEnabled } from "@/lib/mail/config";
import { isOrgScopeVisible } from "@/lib/org/config";

type PersonalEvent =
    | { type: "mail" | "share"; userId: string }
    | { type: "screenshots"; userId: string; recordingId: string };

const CHANNEL = "riffado_personal";
const emitter = new EventEmitter();
emitter.setMaxListeners(0);

/** Parse database notifications, rejecting foreign or malformed payloads. */
export function parsePersonalEvent(payload: string): PersonalEvent | null {
    try {
        const value: unknown = JSON.parse(payload);
        if (
            value &&
            typeof value === "object" &&
            !Array.isArray(value) &&
            "type" in value &&
            "userId" in value &&
            typeof value.userId === "string" &&
            value.userId.length > 0
        ) {
            const keys = Object.keys(value).length;
            if (keys === 2 && (value.type === "mail" || value.type === "share"))
                return { type: value.type, userId: value.userId };
            if (
                keys === 3 &&
                value.type === "screenshots" &&
                "recordingId" in value &&
                typeof value.recordingId === "string" &&
                value.recordingId.length > 0
            )
                return {
                    type: value.type,
                    userId: value.userId,
                    recordingId: value.recordingId,
                };
        }
    } catch {}
    return null;
}

/** Best-effort invalidation, called only after mail acceptance commits. */
export async function notifyMailAccepted(userId: string): Promise<void> {
    if (!isMailEnabled()) return;
    try {
        await publishEvent(CHANNEL, { type: "mail", userId });
    } catch (error) {
        console.error("[personal-events] notify failed:", error);
    }
}

/** The connection behind the personal events. */
export const personalEventChannel = createEventChannel(CHANNEL, (payload) => {
    const event = parsePersonalEvent(payload);
    if (
        event &&
        (event.type === "screenshots" ||
            (event.type === "mail" ? isMailEnabled() : isOrgScopeVisible()))
    )
        emitter.emit(`user:${event.userId}`, event);
});

/** Subscribe only to this session user's personal invalidations. */
export function subscribePersonalEvents(
    userId: string,
    listener: (event: PersonalEvent) => void,
): () => void {
    emitter.on(`user:${userId}`, listener);
    void personalEventChannel.ready();
    return () => {
        emitter.off(`user:${userId}`, listener);
    };
}

/** Best-effort invalidation after a person share transaction commits. */
export async function notifyPersonShareChanged(userId: string): Promise<void> {
    if (!isOrgScopeVisible()) return;
    try {
        await publishEvent(CHANNEL, { type: "share", userId });
    } catch {
        console.error("[personal-events] share invalidation failed");
    }
}
