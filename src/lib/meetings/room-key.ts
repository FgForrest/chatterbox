import { createHmac } from "node:crypto";
import { domainLookupHash } from "@/lib/knowledge/lookup-hash";
import {
    isRecorderRoom,
    normalizeRecorderMeetCode,
} from "@/lib/meetings/room-code";

/** Normalize a room code and keep only its server-keyed, domain-separated lookup hash. */
export function recorderRoomKey(value: unknown): string | null {
    const code = normalizeRecorderMeetCode(value);
    return code
        ? createHmac(
              "sha256",
              Buffer.from(domainLookupHash("recorder-room-key", "v1"), "hex"),
          )
              .update(code)
              .digest("hex")
        : null;
}

/** Hash one canonical recorder room, reusing the agenda key for Meet. */
export function recorderRoomKeyFor(room: unknown): string | null {
    if (!isRecorderRoom(room)) return null;
    if (room.startsWith("meet:"))
        return recorderRoomKey(room.slice("meet:".length));
    return createHmac(
        "sha256",
        Buffer.from(domainLookupHash("recorder-room-key", "v1"), "hex"),
    )
        .update(`platform-room\0${room}`)
        .digest("hex");
}
