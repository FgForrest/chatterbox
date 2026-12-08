import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { publishAgendaEventInTx } from "@/db/queries/agenda-events";
import { meetingAgendas } from "@/db/schema";
import { decryptJsonField, encryptJsonField } from "@/lib/encryption/fields";
import {
    type CalendarEventCandidate,
    getCalendarEvent,
} from "@/lib/integrations/google/calendar-events";

export type MeetingCalendarSnapshot = Omit<
    CalendarEventCandidate,
    "description" | "attendees"
> & {
    attendees: { name: string; email?: string }[];
};
const TTL_MS = 10 * 60 * 1000;

function snapshotFromEvent(
    event: CalendarEventCandidate,
): MeetingCalendarSnapshot {
    const { description: _description, ...snapshot } = event;
    return {
        ...snapshot,
        attendees: snapshot.attendees.map(
            ({ accepted: _accepted, ...attendee }) => attendee,
        ),
    };
}

/** Store event context for preparation and recorder room matching. */
export function encryptCalendarSnapshot(event: CalendarEventCandidate) {
    return encryptJsonField(snapshotFromEvent(event));
}

/** Read event data without interpreting participation metadata as a Calendar event. */
export function cachedMeetingCalendarSnapshot(
    agenda: Pick<typeof meetingAgendas.$inferSelect, "calendarSnapshot">,
): MeetingCalendarSnapshot | null {
    const snapshot = decryptJsonField<MeetingCalendarSnapshot>(
        agenda.calendarSnapshot,
    );
    return snapshot &&
        typeof snapshot.id === "string" &&
        Array.isArray(snapshot.attendees)
        ? snapshotFromEvent(snapshot)
        : null;
}

/** Preserve editor participation when replacing the rebuildable event snapshot. */
export function calendarSnapshotWithEditors(
    snapshot: ReturnType<typeof encryptCalendarSnapshot> | null,
) {
    return sql`coalesce(${JSON.stringify(snapshot ?? {})}::jsonb, '{}'::jsonb) || jsonb_build_object('editorUserIds', coalesce(${meetingAgendas.calendarSnapshot}->'editorUserIds', '[]'::jsonb))`;
}

/**
 * A conditional database claim permits one refresh per agenda and TTL across app processes.
 * `requireRoom` lets canonical room callers classify a snapshot stored before rooms existed:
 * it earns one extra refresh inside the TTL, marked `roomRefreshAttempted`. A failed refresh
 * returns the cached snapshot.
 */
export async function readMeetingCalendarSnapshot(
    agenda: Pick<
        typeof meetingAgendas.$inferSelect,
        | "id"
        | "userId"
        | "calendarEventId"
        | "calendarSnapshot"
        | "calendarRefreshedAt"
        | "recordingItemId"
    >,
    { requireRoom = false } = {},
): Promise<MeetingCalendarSnapshot | null> {
    if (!agenda.calendarEventId) return null;
    const cached = cachedMeetingCalendarSnapshot(agenda);
    const now = new Date();
    const staleBefore = new Date(now.getTime() - TTL_MS);
    const needsClassification = requireRoom && cached?.room === undefined;
    const hasAttempted =
        agenda.calendarSnapshot &&
        typeof agenda.calendarSnapshot === "object" &&
        "roomRefreshAttempted" in agenda.calendarSnapshot &&
        agenda.calendarSnapshot.roomRefreshAttempted === true;
    if (
        agenda.recordingItemId ||
        ((!needsClassification || hasAttempted) &&
            agenda.calendarRefreshedAt &&
            agenda.calendarRefreshedAt > staleBefore)
    )
        return cached;
    const [claimed] = await db
        .update(meetingAgendas)
        .set({
            calendarRefreshedAt: now,
            ...(needsClassification
                ? {
                      calendarSnapshot: sql`coalesce(${meetingAgendas.calendarSnapshot}, '{}'::jsonb) || '{"roomRefreshAttempted": true}'::jsonb`,
                  }
                : {}),
        })
        .where(
            and(
                eq(meetingAgendas.id, agenda.id),
                eq(meetingAgendas.userId, agenda.userId),
                isNull(meetingAgendas.recordingItemId),
                eq(meetingAgendas.calendarEventId, agenda.calendarEventId),
                or(
                    isNull(meetingAgendas.calendarRefreshedAt),
                    lte(meetingAgendas.calendarRefreshedAt, staleBefore),
                    needsClassification &&
                        !hasAttempted &&
                        agenda.calendarRefreshedAt
                        ? and(
                              eq(
                                  meetingAgendas.calendarRefreshedAt,
                                  agenda.calendarRefreshedAt,
                              ),
                              sql`(${meetingAgendas.calendarSnapshot}->>'roomRefreshAttempted') is distinct from 'true'`,
                          )
                        : undefined,
                ),
            ),
        )
        .returning({ id: meetingAgendas.id });
    if (!claimed) {
        const [latest] = await db
            .select({ snapshot: meetingAgendas.calendarSnapshot })
            .from(meetingAgendas)
            .where(
                and(
                    eq(meetingAgendas.id, agenda.id),
                    eq(meetingAgendas.userId, agenda.userId),
                    eq(meetingAgendas.calendarEventId, agenda.calendarEventId),
                ),
            );
        return latest
            ? cachedMeetingCalendarSnapshot({
                  calendarSnapshot: latest.snapshot,
              })
            : null;
    }
    try {
        const event = await getCalendarEvent(
            agenda.userId,
            agenda.calendarEventId,
        );
        const snapshot = snapshotFromEvent(event);
        const changed = JSON.stringify(cached) !== JSON.stringify(snapshot);
        const [updated] = await db
            .update(meetingAgendas)
            .set({
                ...(changed
                    ? {
                          version: sql`${meetingAgendas.version} + 1`,
                          updatedAt: new Date(),
                      }
                    : {}),
                calendarSnapshot: calendarSnapshotWithEditors(
                    encryptJsonField(snapshot),
                ),
            })
            .where(
                and(
                    eq(meetingAgendas.id, agenda.id),
                    eq(meetingAgendas.userId, agenda.userId),
                    eq(meetingAgendas.calendarEventId, agenda.calendarEventId),
                    eq(meetingAgendas.calendarRefreshedAt, now),
                    isNull(meetingAgendas.recordingItemId),
                ),
            )
            .returning({ version: meetingAgendas.version });
        if (changed && updated)
            await publishAgendaEventInTx(
                db,
                agenda.id,
                String(updated.version),
            );
        return snapshot;
    } catch {
        return cached;
    }
}
