import { AppError, ErrorCode } from "@/lib/errors";
import { extractMeetCode } from "@/lib/integrations/google/meet-code";

const roomPatterns = new Map([
    ["meet", /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/],
    ["zoom", /^[0-9]+$/],
    ["teams", /^(?:[0-9]+|19:meeting_[A-Za-z0-9_-]+@thread\.v2)$/],
    ["webex", /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\/[a-z0-9][a-z0-9._-]*$/],
    ["slack", /^T[A-Z0-9]+\/[CGD][A-Z0-9]+$/],
    [
        "whereby",
        /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)?whereby\.com\/[a-z0-9][a-z0-9_-]*$/,
    ],
    ["jitsi", /^[a-z0-9][a-z0-9_-]*$/],
]);

/** Accept a bare Meet code, ignoring malformed optional room declarations. */
export function normalizeRecorderMeetCode(value: unknown): string | null {
    if (
        typeof value !== "string" ||
        !/^[a-z]{3}-[a-z]{4}-[a-z]{3}$/i.test(value)
    )
        return null;
    return extractMeetCode({ hangoutLink: `https://meet.google.com/${value}` });
}

/** Check a canonical room against the recorder wire grammar. */
export function isRecorderRoom(room: unknown): room is string {
    if (typeof room !== "string" || room.length > 264 || /\s/.test(room))
        return false;
    const separator = room.indexOf(":");
    if (separator <= 0) return false;
    const platform = room.slice(0, separator);
    const id = room.slice(separator + 1);
    return id.length <= 256 && roomPatterns.get(platform)?.test(id) === true;
}

/** Validate a canonical room declaration while preserving optional legacy Meet codes. */
export function parseRecorderRoom(
    room: unknown,
    meetCode: unknown,
): string | null {
    const code = normalizeRecorderMeetCode(meetCode);
    const legacy = code ? `meet:${code}` : null;
    if (room === undefined) return legacy;
    if (!isRecorderRoom(room))
        throw new AppError(ErrorCode.INVALID_INPUT, "Invalid room", 400);
    if (meetCode !== undefined && room !== legacy)
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "room and meetCode must name the same meeting",
            400,
        );
    return room;
}
