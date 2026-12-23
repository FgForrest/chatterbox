import { EventEmitter } from "node:events";
import { PERSONAL_CHANNEL, publishEvent } from "@/db/queries/events";
import { createEventChannel } from "@/lib/events/listen";
import { type ClientEvent, readClientEvent } from "@/lib/events/types";
import { isMailEnabled } from "@/lib/mail/config";
import { isOrgScopeVisible } from "@/lib/org/config";

/** An invalidation for one person. Never content: the page reads again through the access-checked routes. */
export type PersonalEvent =
    | { type: "mail" | "share"; userId: string }
    | { type: "library"; userId: string; origin?: string }
    | { type: "item"; userId: string; recordingId: string; origin?: string }
    | {
          type: "processing" | "screenshots";
          userId: string;
          recordingId: string;
      };

const emitter = new EventEmitter();
emitter.setMaxListeners(0);

type PersonalFrame = Exclude<
    ClientEvent,
    { type: "tree" | "recording" | "resync" }
>;

function isPersonal(event: ClientEvent): event is PersonalFrame {
    return !["tree", "recording", "resync"].includes(event.type);
}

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
            const { userId, ...frame } = value;
            const event = readClientEvent(frame);
            if (event && isPersonal(event)) return { ...event, userId };
        }
    } catch {}
    return null;
}

/** Best-effort invalidation, called only after mail acceptance commits. */
export async function notifyMailAccepted(userId: string): Promise<void> {
    if (!isMailEnabled()) return;
    try {
        await publishEvent(PERSONAL_CHANNEL, { type: "mail", userId });
    } catch (error) {
        console.error("[personal-events] notify failed:", error);
    }
}

/** The connection behind the personal events. */
export const personalEventChannel = createEventChannel(
    PERSONAL_CHANNEL,
    (payload) => {
        const event = parsePersonalEvent(payload);
        if (
            !event ||
            (event.type === "mail" && !isMailEnabled()) ||
            (event.type === "share" && !isOrgScopeVisible())
        )
            return;
        emitter.emit(`user:${event.userId}`, event);
    },
);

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
        await publishEvent(PERSONAL_CHANNEL, { type: "share", userId });
    } catch {
        console.error("[personal-events] share invalidation failed");
    }
}

/**
 * Best-effort invalidation after something in a person's own library appeared, disappeared or moved.
 * `origin` is the tab that did it, which already shows the change.
 */
export async function notifyLibraryChanged(
    userId: string,
    origin?: string,
): Promise<void> {
    try {
        await publishEvent(PERSONAL_CHANNEL, {
            type: "library",
            userId,
            ...(origin ? { origin } : {}),
        });
    } catch (error) {
        console.error("[personal-events] library notify failed:", error);
    }
}
