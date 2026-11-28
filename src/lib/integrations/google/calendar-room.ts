import { Parser } from "htmlparser2";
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
        let prose = "";
        let inRoomLink = false;
        new Parser({
            onopentag(name, attributes) {
                prose += " ";
                if (name === "a" && attributes.href) {
                    const room = meetingRoom(attributes.href);
                    if (room) {
                        rooms.add(room);
                        inRoomLink = true;
                    }
                }
            },
            onclosetag(name) {
                if (name === "a") inRoomLink = false;
                prose += " ";
            },
            ontext(value) {
                if (!inRoomLink) prose += value;
            },
        }).end(text.replace(/<(https:\/\/[^<>\s]+)>/gi, "&lt;$1&gt;"));
        for (const [url] of prose.matchAll(/https:\/\/[^\s<>"'“”‘’)\]}]+/gi)) {
            const room = meetingRoom(
                url.replace(/[.,;:!?…。，；：！？]+$/, ""),
            );
            if (room) rooms.add(room);
        }
    }
    return rooms.size === 1 ? [...rooms][0] : null;
}
