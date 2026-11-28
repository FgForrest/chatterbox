import { meetingRoom } from "../../../../extensions/recorder/lib/meeting-room.js";

interface RoomEventData {
    hangoutLink?: string;
    location?: string;
    description?: string;
    conferenceData?: {
        entryPoints?: { entryPointType?: string; uri?: string }[];
    };
}

/** Extract one distinct room across conferencing fields and invitation links. */
export function extractCalendarRoom(event: RoomEventData): string | null {
    const urls = [
        event.hangoutLink,
        ...(event.conferenceData?.entryPoints ?? [])
            .filter((entry) => entry.entryPointType === "video")
            .map((entry) => entry.uri),
    ];
    const rooms = new Set<string>();
    for (const url of urls) {
        const room = typeof url === "string" ? meetingRoom(url) : null;
        if (room) rooms.add(room);
    }
    for (const text of [event.location, event.description]) {
        if (typeof text !== "string") continue;
        for (const [url] of text.matchAll(/https:\/\/[^\s<>"')\]]+/gi)) {
            const room =
                meetingRoom(url) ?? meetingRoom(url.replace(/[.,;!?]+$/, ""));
            if (room) rooms.add(room);
        }
    }
    return rooms.size === 1 ? [...rooms][0] : null;
}

/** Use Meet codes from snapshots written before canonical rooms were extracted. */
export function calendarEventRoom(
    event: {
        room?: string | null;
        meetingCode?: string | null;
    } | null,
): string | null {
    if (event?.room !== undefined) return event.room;
    return event?.meetingCode ? `meet:${event.meetingCode}` : null;
}
