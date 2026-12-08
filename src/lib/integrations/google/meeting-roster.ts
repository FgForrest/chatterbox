import { and, eq, isNull, or } from "drizzle-orm";
import { db } from "@/db";
import { recordingItemJoin } from "@/db/items";
import { chatterItems, recordings } from "@/db/schema";
import { knowledgeView } from "@/lib/knowledge/knowledge-loader";
import type { LearnSpeakerCandidate } from "@/lib/learn/run-fallback";
import { sharingOrgUserId } from "@/lib/sharing/writer";
import {
    type CalendarEventCandidate,
    getCalendarEvent,
    listCalendarEventsForRecording,
} from "./calendar-events";
import {
    matchRosterPeople,
    type RosterAttendeeInput,
    type RosterEmailLookups,
} from "./match-roster-people";
import { getMeetSpeakerCandidates } from "./meet-speaker-candidates";
import { attendeeNameKey } from "./meeting-roster-names";

/** A named invitee or participant, without contact or biometric data. */
export type MeetingAttendee = LearnSpeakerCandidate & {
    personId?: string;
    matchedByEmail?: true;
};

/** The selected event and its deduplicated Calendar and Meet names. */
export interface MeetingRoster {
    eventId: string;
    attendees: MeetingAttendee[];
    likelyPersonIds?: string[];
    dropped?: Partial<Record<"ambiguousName" | "conflicting", number>>;
}

/** Selects an explicit event or a sufficiently overlapping, unambiguous event. */
export function selectMeetingEvent(
    events: readonly CalendarEventCandidate[],
    start: Date,
    end: Date,
    eventId?: string,
): CalendarEventCandidate | null {
    if (eventId !== undefined)
        return events.find((event) => event.id === eventId) ?? null;
    const duration = end.getTime() - start.getTime();
    if (!Number.isFinite(duration) || duration <= 0) return null;
    const ranked = events
        .filter((event) => event.attendees.length > 0)
        .flatMap((event) => {
            const from = Date.parse(event.start);
            const to = Date.parse(event.end);
            const overlap =
                Math.min(end.getTime(), to) - Math.max(start.getTime(), from);
            return to > from &&
                overlap > 0 &&
                (overlap >= duration / 2 || overlap >= (to - from) / 2)
                ? [
                      {
                          event,
                          overlap,
                          lengthDifference: Math.abs(to - from - duration),
                      },
                  ]
                : [];
        })
        .sort(
            (a, b) =>
                b.overlap - a.overlap ||
                a.lengthDifference - b.lengthDifference,
        );
    const best = ranked[0];
    if (!best) return null;
    if (
        ranked[1] &&
        ranked[1].overlap >= best.overlap * 0.9 &&
        (ranked[1].overlap !== best.overlap ||
            ranked[1].lengthDifference === best.lengthDifference)
    )
        return null;
    return best.event;
}

/** Best-effort meeting names from the audio owner's Calendar and Meet, in either view. */
export async function resolveMeetingRoster(input: {
    ownerUserId: string;
    itemId: string;
    shared?: boolean;
    calendarEventId?: string;
    includeLikelyPeople?: boolean;
    fetchImpl?: typeof fetch;
}): Promise<MeetingRoster | null> {
    try {
        if (input.calendarEventId === "") return null;
        const [recording] = await db
            .select({
                start: chatterItems.occurredAt,
                end: recordings.endTime,
                calendarEventId: recordings.calendarEventId,
                calendarSeriesId: recordings.calendarSeriesId,
            })
            .from(recordings)
            .innerJoin(chatterItems, recordingItemJoin)
            .where(
                and(
                    eq(recordings.id, input.itemId),
                    eq(recordings.userId, input.ownerUserId),
                    eq(chatterItems.userId, input.ownerUserId),
                    eq(chatterItems.kind, "audio"),
                    isNull(chatterItems.deletedAt),
                ),
            )
            .limit(1);
        if (!recording) return null;
        const explicitEventId =
            input.calendarEventId ?? recording.calendarEventId ?? undefined;
        const event =
            selectMeetingEvent(
                await listCalendarEventsForRecording({
                    userId: input.ownerUserId,
                    ...recording,
                    fetchImpl: input.fetchImpl,
                }),
                recording.start,
                recording.end,
                explicitEventId,
            ) ??
            (explicitEventId
                ? await getCalendarEvent(
                      input.ownerUserId,
                      explicitEventId,
                      input.fetchImpl,
                  ).catch(() => null)
                : null);
        if (!event) return null;
        if (!recording.calendarEventId)
            await db
                .update(recordings)
                .set({ calendarEventId: event.id })
                .where(
                    and(
                        eq(recordings.id, input.itemId),
                        eq(recordings.userId, input.ownerUserId),
                        isNull(recordings.calendarEventId),
                    ),
                );
        if (
            !recording.calendarSeriesId &&
            event.recurringEventId &&
            (!recording.calendarEventId ||
                recording.calendarEventId === event.id)
        )
            await db
                .update(recordings)
                .set({ calendarSeriesId: event.recurringEventId })
                .where(
                    and(
                        eq(recordings.id, input.itemId),
                        eq(recordings.userId, input.ownerUserId),
                        isNull(recordings.calendarSeriesId),
                        or(
                            isNull(recordings.calendarEventId),
                            eq(recordings.calendarEventId, event.id),
                        ),
                    ),
                );
        const joined = await getMeetSpeakerCandidates({
            userId: input.ownerUserId,
            event,
            recordingStartedAt: recording.start,
            recordingEndedAt: recording.end,
            onGoogleError: () => {
                console.error(
                    "Meeting roster: Meet attendees could not be loaded",
                );
            },
            fetchImpl: input.fetchImpl,
        });
        const names = new Map<string, RosterAttendeeInput>();
        const attendees: RosterAttendeeInput[] = [
            ...event.attendees.map(({ name, email, accepted }) => ({
                name,
                source: "calendar" as const,
                emails: email ? [email] : [],
                accepted,
            })),
            ...joined,
        ];
        for (const { accepted: _accepted, ...attendee } of attendees) {
            const key =
                attendeeNameKey(attendee.name) ||
                (attendee.emails?.[0]
                    ? `email:${attendee.emails[0].toLowerCase()}`
                    : "");
            const previous = names.get(key);
            if (key)
                names.set(
                    key,
                    attendee.source === "meet" &&
                        (previous?.source === "calendar" || previous?.invited)
                        ? {
                              ...attendee,
                              invited: true,
                              emails: [
                                  ...(previous?.emails ?? []),
                                  ...(attendee.emails ?? []),
                              ],
                          }
                        : {
                              ...attendee,
                              emails: [
                                  ...(previous?.emails ?? []),
                                  ...(attendee.emails ?? []),
                              ],
                          },
                );
        }
        const raw = [...names.values()];
        const readPeople = async () => {
            const shared = input.shared === true;
            const view = await knowledgeView({
                kind: "recording",
                ownerUserId: input.ownerUserId,
                shared,
            });
            return {
                ownerUserId: input.ownerUserId,
                scopeUserId: shared
                    ? ((await sharingOrgUserId()) ?? input.ownerUserId)
                    : input.ownerUserId,
                people: new Map(
                    view.items.flatMap((item) =>
                        item.kind === "person"
                            ? [
                                  [
                                      item.id,
                                      {
                                          name: item.name,
                                          aliases: item.names
                                              .filter(
                                                  (name) =>
                                                      name.kind === "alias",
                                              )
                                              .map((name) => name.text),
                                      },
                                  ] as const,
                              ]
                            : [],
                    ),
                ),
            };
        };
        const context = raw.some((attendee) => attendee.emails?.length)
            ? await readPeople()
            : null;
        const emailLookups: RosterEmailLookups = new Map();
        const baseline = context
            ? await matchRosterPeople({
                  ...context,
                  attendees: raw,
                  emailLookups,
              })
            : {
                  attendees: raw.map(({ name, source, invited }) => ({
                      name,
                      source,
                      ...(invited ? { invited } : {}),
                  })),
              };
        const roster: MeetingRoster = {
            eventId: event.id,
            attendees: baseline.attendees,
            ...("dropped" in baseline ? { dropped: baseline.dropped } : {}),
        };
        if (!input.includeLikelyPeople) return roster;

        const calendarGuests = new Map<string, RosterAttendeeInput[]>();
        for (const attendee of attendees) {
            if (attendee.source !== "calendar") continue;
            const key = attendeeNameKey(attendee.name);
            if (!key) continue;
            const guests = calendarGuests.get(key) ?? [];
            guests.push(attendee);
            calendarGuests.set(key, guests);
        }
        const eligible = attendees
            .filter(
                (attendee) => attendee.accepted || attendee.source === "meet",
            )
            .map((attendee) => {
                const calendarMatches =
                    calendarGuests.get(attendeeNameKey(attendee.name)) ?? [];
                const invitation =
                    attendee.source === "meet" && calendarMatches.length === 1
                        ? calendarMatches[0]
                        : undefined;
                return {
                    ...attendee,
                    emails: [
                        ...(attendee.emails ?? []),
                        ...(invitation?.emails ?? []),
                    ],
                    allowNameOnlyCandidate: calendarMatches.length < 2,
                };
            });
        if (eligible.length === 0) return roster;
        try {
            const { likelyPersonIds } = await matchRosterPeople({
                ...(context ?? (await readPeople())),
                attendees: eligible,
                emailLookups,
            });
            if (likelyPersonIds?.length)
                roster.likelyPersonIds = likelyPersonIds;
        } catch {
            return roster;
        }
        return roster;
    } catch {
        return null;
    }
}
