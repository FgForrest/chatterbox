import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import {
    listMeetingRows,
    meetingFolders,
    meetingVisibility,
} from "@/db/queries/meetings";
import {
    chatterItems,
    meetingAgendas,
    recordingFolderAssignments,
    recordings,
} from "@/db/schema";
import { env } from "@/lib/env";
import { AppError, ErrorCode } from "@/lib/errors";
import { assertCategorizableFolders } from "@/lib/folders/folders";
import { listUpcomingCalendarEvents } from "@/lib/integrations/google/calendar-events";
import {
    GOOGLE_CALENDAR_EVENTS_READONLY_SCOPE,
    GOOGLE_CALENDAR_EVENTS_WRITE_SCOPE,
    getGoogleOAuthConfig,
} from "@/lib/integrations/google/config";
import { getGoogleConnectionStatus } from "@/lib/integrations/google/connection";
import { meetingViewer, requireMeetingAccess } from "@/lib/meetings/access";
import {
    cachedMeetingCalendarSnapshot,
    readMeetingCalendarSnapshot,
} from "@/lib/meetings/calendar-snapshot";
import {
    calendarSnapshotRoom,
    normalizeRecorderMeetCode,
} from "@/lib/meetings/room-code";
import { listMeetings } from "@/lib/meetings/service";
import { requireRecordingAccess } from "@/lib/sharing/access";

/** Availability reasons keep manual meetings fully usable without Google. */
export async function calendarUnavailableReason(userId: string) {
    if (env.IS_HOSTED) return "hosted";
    if (!getGoogleOAuthConfig()) return "not_configured";
    const connection = await getGoogleConnectionStatus(userId);
    if (connection?.status !== "active") return "not_connected";
    if (
        !connection.scopes.includes(GOOGLE_CALENDAR_EVENTS_READONLY_SCOPE) &&
        !connection.scopes.includes(GOOGLE_CALENDAR_EVENTS_WRITE_SCOPE)
    )
        return "no_calendar_scope";
    return null;
}

/** Fourteen-day event picker, ranking known recurring series by folder usage. */
export async function meetingCalendarEvents(
    userId: string,
    folderIds: string | readonly string[],
    agendaId?: string,
) {
    const access = agendaId
        ? await requireMeetingAccess(userId, agendaId)
        : null;
    const folderIdsForRanking = access
        ? access.agenda.meetingItemId
            ? (
                  await meetingFolders(
                      db,
                      access.agenda.meetingItemId,
                      access.agenda.userId,
                  )
              ).map((folder) => folder.id)
            : []
        : (
              await assertCategorizableFolders(
                  userId,
                  typeof folderIds === "string" ? [folderIds] : folderIds,
              )
          ).map((folder) => folder.folderId);
    const reason = await calendarUnavailableReason(userId);
    if (reason) return { reason, recurring: [], other: [] };
    const viewer = await meetingViewer(userId);
    const now = new Date();
    const [events, meetings, used] = await Promise.all([
        listUpcomingCalendarEvents(
            userId,
            now,
            new Date(now.getTime() + 14 * 86400000),
        ),
        listMeetings(userId, {
            from: now,
            to: new Date(now.getTime() + 14 * 86400000),
            includePast: true,
            includeAbsorbed: true,
            includeCounts: false,
        }),
        db
            .select({
                series: recordings.calendarSeriesId,
                count: sql<number>`count(distinct ${recordings.id})::int`,
            })
            .from(recordings)
            .innerJoin(chatterItems, eq(chatterItems.id, recordings.id))
            .innerJoin(
                recordingFolderAssignments,
                eq(recordingFolderAssignments.itemId, recordings.id),
            )
            .where(
                and(
                    inArray(
                        recordingFolderAssignments.folderId,
                        folderIdsForRanking,
                    ),
                    meetingVisibility(userId, viewer.orgUserId),
                ),
            )
            .groupBy(recordings.calendarSeriesId),
    ]);
    const counts = new Map(
        used.filter((row) => row.series).map((row) => [row.series, row.count]),
    );
    const data = events.map(
        ({
            meetingCode: _meetingCode,
            room: _room,
            attendees,
            description: _description,
            ...event
        }) => {
            const agenda = meetings.find(
                (meeting) => meeting.calendarEventId === event.id,
            );
            return {
                ...event,
                attendees: attendees.map(({ name }) => ({ name })),
                visibleAgenda: agenda
                    ? { id: agenda.id, author: agenda.author }
                    : null,
                recordingCount: counts.get(event.recurringEventId ?? "") ?? 0,
            };
        },
    );
    return {
        reason: null,
        recurring: data
            .filter((event) => event.recordingCount > 0)
            .sort(
                (a, b) =>
                    b.recordingCount - a.recordingCount ||
                    a.start.localeCompare(b.start),
            ),
        other: data
            .filter((event) => event.recordingCount === 0)
            .sort((a, b) => a.start.localeCompare(b.start)),
    };
}

/** Next instance is offered only for a recurring recording visible to this caller. */
export async function nextMeeting(userId: string, itemId: string) {
    const access = await requireRecordingAccess(userId, itemId);
    const [attached] = await db
        .select({ id: meetingAgendas.id })
        .from(meetingAgendas)
        .where(eq(meetingAgendas.recordingItemId, itemId))
        .limit(1);
    if (!attached)
        throw new AppError(
            ErrorCode.NOT_FOUND,
            "Attached agenda not found",
            404,
        );
    const [recording] = await db
        .select({ seriesId: recordings.calendarSeriesId })
        .from(recordings)
        .where(
            and(
                eq(recordings.id, itemId),
                eq(recordings.userId, access.ownerUserId),
            ),
        );
    if (!recording?.seriesId || (await calendarUnavailableReason(userId)))
        return { event: null };
    const now = new Date();
    const [event] = await listUpcomingCalendarEvents(
        userId,
        now,
        new Date(now.getTime() + 366 * 86400000),
        { seriesId: recording.seriesId },
    );
    if (!event) return { event: null };
    const meetings = await listMeetings(userId, {
        calendarEventId: event.id,
        includeCounts: false,
        includePast: true,
        includeAbsorbed: true,
    });
    const {
        meetingCode: _meetingCode,
        room: _room,
        description: _description,
        attendees,
        ...publicEvent
    } = event;
    return {
        event: {
            ...publicEvent,
            attendees: attendees.map(({ name }) => ({ name })),
            agendaId: meetings[0]?.id ?? null,
        },
    };
}

/**
 * Agendas running at `at` or starting within fifteen minutes, for one meeting identity. A string
 * is a released client's Meet code and matches only Calendar events with that code. `{ room }`
 * matches the event's room exactly and otherwise by time when the event names no known room; any
 * exact match drops the timed ones. Without an identity every timed agenda matches.
 */
export async function matchRecorderAgendas(
    userId: string,
    at: Date,
    identity?: string | { room: string },
    scheduleRefresh?: (refresh: () => Promise<void>) => void,
    emailHash?: string,
) {
    const room = typeof identity === "object" ? identity.room : null;
    const meetCode = typeof identity === "string" ? identity : null;
    const code = normalizeRecorderMeetCode(meetCode);
    if (meetCode && code !== meetCode.toLowerCase()) return [];
    const window = {
        from: new Date(at.getTime() - 24 * 3600000),
        to: new Date(at.getTime() + 15 * 60000),
        includePast: true,
        excludeAbsorbed: true,
        emailHash,
    };
    const rows = await listMeetings(userId, window);
    const viewer = await meetingViewer(userId);
    const agendas = await listMeetingRows(userId, viewer.orgUserId, {
        ...window,
        includeCalendarSnapshot: true,
        includeCounts: false,
    });
    const byId = new Map(agendas.map((row) => [row.agenda.id, row.agenda]));
    scheduleRefresh?.(async () => {
        await Promise.all(
            agendas.map(({ agenda }) =>
                readMeetingCalendarSnapshot(agenda, {
                    requireRoom: Boolean(room),
                }),
            ),
        );
    });
    const matches = await Promise.all(
        rows.map(async (row) => {
            if (
                !row.start ||
                at.getTime() >=
                    (row.end?.getTime() ?? row.start.getTime() + 2 * 3600000)
            )
                return null;
            if (!room && !code) return { row, exact: false };
            if (code && !row.calendarEventId) return null;
            const agenda = row.calendarEventId ? byId.get(row.id) : undefined;
            let event = agenda ? cachedMeetingCalendarSnapshot(agenda) : null;
            if (
                agenda &&
                (room ? event?.room === undefined : !event?.meetingCode)
            ) {
                let timeout: ReturnType<typeof setTimeout> | undefined;
                try {
                    event = await Promise.race([
                        readMeetingCalendarSnapshot(agenda, {
                            requireRoom: Boolean(room),
                        }),
                        new Promise<typeof event>((resolve) => {
                            timeout = setTimeout(() => resolve(event), 700);
                        }),
                    ]);
                } finally {
                    clearTimeout(timeout);
                }
            }
            if (code)
                return event?.meetingCode === code
                    ? { row, exact: true }
                    : null;
            const eventRoom = calendarSnapshotRoom(event);
            return !eventRoom || eventRoom === room
                ? { row, exact: eventRoom !== null }
                : null;
        }),
    );
    const exact = matches.some((match) => match?.exact);
    return matches
        .flatMap((match) =>
            match && (!exact || match.exact) ? [match.row] : [],
        )
        .sort((a, b) => Number(b.own) - Number(a.own));
}
