import { AppError, ErrorCode } from "@/lib/errors";
import { extractMeetCode } from "@/lib/integrations/google/meet-code";
import {
    jitsiRoutes,
    webexServiceHosts,
    wherebyRoutes,
    wherebyServiceHosts,
} from "../../../extensions/recorder/lib/meeting-room.js";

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
    if (id.length > 256 || !roomPatterns.get(platform)?.test(id)) return false;
    if (platform === "jitsi") return !jitsiRoutes.has(id);
    if (platform === "webex") return !webexServiceHosts.has(id.split("/")[0]);
    if (platform === "whereby") {
        const [host, slug] = id.split("/");
        const site = host.slice(0, -".whereby.com".length);
        return !wherebyRoutes.has(slug) && !wherebyServiceHosts.has(site);
    }
    return true;
}

/**
 * The room a request declares: a valid `room`, else the `meet:` form of a valid legacy `meetCode`,
 * else `null`. An invalid `room`, or a `meetCode` beside `room` that does not name the same Meet
 * room, throws a 400 `AppError`; without `room`, an invalid `meetCode` yields `null`.
 */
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

/**
 * The single room a Calendar snapshot identifies, or `null` for none or several.
 * A snapshot stored before room classification (`room` absent) falls back to its Meet code.
 */
export function calendarSnapshotRoom(
    event: { room?: string | null; meetingCode?: string | null } | null,
): string | null {
    if (event?.room !== undefined) return event.room;
    return event?.meetingCode ? `meet:${event.meetingCode}` : null;
}
