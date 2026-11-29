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

/** Extract one distinct room across conferencing fields and invitation links; `null` for none or several. */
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
    const location = event.location?.trim();
    const locationRoom =
        location && /^https:\/\/[^\s<>]+$/i.test(location)
            ? meetingRoom(location)
            : null;
    if (locationRoom) rooms.add(locationRoom);
    for (const text of [
        locationRoom ? undefined : location,
        event.description,
    ]) {
        if (typeof text !== "string") continue;
        let prose = "";
        let linkRoom: string | null = null;
        function collectTextRooms() {
            for (const [url] of prose.matchAll(
                /https:\/\/[^\s<>"'“”‘’)\]}]+/gi,
            )) {
                if (linkRoom && meetingRoom(url) === linkRoom) continue;
                const room = meetingRoom(
                    url.replace(/[.,;:!?…。，；：！？]+$/, ""),
                );
                if (room) rooms.add(room);
            }
            prose = "";
        }
        new Parser({
            onopentag(name, attributes) {
                prose += " ";
                if (name === "a") {
                    collectTextRooms();
                    linkRoom = attributes.href
                        ? meetingRoom(attributes.href)
                        : null;
                    if (linkRoom) rooms.add(linkRoom);
                }
            },
            onclosetag(name) {
                if (name === "a") {
                    collectTextRooms();
                    linkRoom = null;
                }
                prose += " ";
            },
            ontext(value) {
                prose += value;
            },
        }).end(text.replace(/<(https:\/\/[^<>\s]+)>/gi, "&lt;$1&gt;"));
        collectTextRooms();
    }
    return rooms.size === 1 ? [...rooms][0] : null;
}
