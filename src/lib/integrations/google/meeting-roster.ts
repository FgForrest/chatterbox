import { and, eq, isNull, or } from "drizzle-orm";
import { db } from "@/db";
import { recordingItemJoin } from "@/db/items";
import { chatterItems, oauthConnections, recordings } from "@/db/schema";
import { knowledgeView } from "@/lib/knowledge/knowledge-loader";
import {
    captureMeetRoster,
    linkedMeetPeople,
    meetEventKey,
    meetSnapshotFor,
} from "@/lib/knowledge/meet-identities";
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
import {
    getMeetSpeakerCandidates,
    type MeetIdentityContext,
} from "./meet-speaker-candidates";
import {
    attendeeNameKey,
    MAX_MEET_CANDIDATES,
    safeRosterName,
} from "./meeting-roster-names";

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
                generation: recordings.meetRosterGeneration,
                eventChoice: recordings.meetRosterEvent,
                cutAt: recordings.cutAt,
                audioMd5: recordings.fileMd5,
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
        const sourceKey = {
            ownerId: input.ownerUserId,
            recordingId: input.itemId,
        };
        const identityEligible =
            !!event.meetingCode &&
            recording.eventChoice !== "" &&
            (recording.eventChoice === null ||
                recording.eventChoice ===
                    meetEventKey(input.ownerUserId, event.id));
        const [grant, observedSnapshot, orgId] = identityEligible
            ? await Promise.all([
                  db
                      .select({
                          id: oauthConnections.id,
                          subject: oauthConnections.subject,
                      })
                      .from(oauthConnections)
                      .where(
                          and(
                              eq(oauthConnections.userId, input.ownerUserId),
                              eq(oauthConnections.provider, "google"),
                              eq(oauthConnections.status, "active"),
                          ),
                      )
                      .then(([row]) => row),
                  meetSnapshotFor(db, input.ownerUserId, sourceKey),
                  sharingOrgUserId(),
              ]).catch(() => [] as const)
            : [];
        const identityContexts: MeetIdentityContext[] = [];
        const joined = await getMeetSpeakerCandidates({
            userId: input.ownerUserId,
            event,
            recordingStartedAt: recording.start,
            recordingEndedAt: recording.end,
            onIdentityContext: (context) => identityContexts.push(context),
            onGoogleError: () => {
                console.error(
                    "Meeting roster: Meet attendees could not be loaded",
                );
            },
            fetchImpl: input.fetchImpl,
        });
        const identity = identityContexts[0];
        let learned = new Map<string, string>();
        if (identity && grant?.subject === identity.subject) {
            try {
                const captured = await captureMeetRoster({
                    ...sourceKey,
                    source: recording,
                    eventId: event.id,
                    orgId: orgId ?? null,
                    subject: identity.subject,
                    connectionId: grant.id,
                    observedSnapshotId: observedSnapshot?.id,
                    capture: identity.capture,
                });
                const scopeId = input.shared ? orgId : input.ownerUserId;
                if (
                    captured &&
                    scopeId &&
                    identity.capture.googleUserIds.length
                ) {
                    learned = await linkedMeetPeople(
                        {
                            userId: scopeId,
                            organization: input.shared === true,
                        },
                        identity.capture.googleUserIds,
                        identity.capture.conferenceName,
                    );
                }
            } catch {
                console.error(
                    "Meeting roster: Meet identity evidence could not be resolved",
                );
            }
        }
        const calendar: RosterAttendeeInput[] = event.attendees.map(
            ({ name, email, accepted }) => ({
                name,
                source: "calendar",
                emails: email ? [email] : [],
                accepted,
            }),
        );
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
                    ? (orgId ?? (await sharingOrgUserId()) ?? input.ownerUserId)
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
        const context = calendar.some((attendee) => attendee.emails?.length)
            ? await readPeople()
            : learned.size
              ? await readPeople().catch(() => null)
              : null;
        const meeting: RosterAttendeeInput[] =
            identity && (!learned.size || context)
                ? [
                      ...identity.participants.map((participant) => ({
                          name: participant.displayName.slice(0, 120),
                          source: "meet" as const,
                          linkedPersonId: participant.googleUserId
                              ? learned.get(participant.googleUserId)
                              : undefined,
                          accountKey: participant.googleUserId ?? undefined,
                      })),
                      ...[...learned].flatMap(([accountKey, linkedPersonId]) =>
                          identity.participants.some(
                              (participant) =>
                                  participant.googleUserId === accountKey,
                          )
                              ? []
                              : [
                                    {
                                        name: "",
                                        source: "meet" as const,
                                        linkedPersonId,
                                        accountKey,
                                    },
                                ],
                      ),
                  ]
                : joined;
        const calendarByName = groupByName(calendar);
        const meetByName = groupByName(meeting);
        const attendees = [...calendar, ...meeting];
        const names = new Map<string, RosterAttendeeInput>();
        for (const attendee of calendar) {
            const key =
                attendeeNameKey(attendee.name) ||
                (attendee.emails?.[0]
                    ? `email:${attendee.emails[0].toLowerCase()}`
                    : "");
            if (!key) continue;
            const previous = names.get(key);
            names.set(key, {
                ...attendee,
                emails: [
                    ...(previous?.emails ?? []),
                    ...(attendee.emails ?? []),
                ],
            });
        }
        for (const attendee of meeting) {
            const key = attendeeNameKey(attendee.name);
            const guests = calendarByName.get(key) ?? [];
            const uniqueParticipant = meetByName.get(key)?.length === 1;
            const emails =
                uniqueParticipant &&
                (!attendee.linkedPersonId || guests.length === 1)
                    ? guests.flatMap((guest) => guest.emails ?? [])
                    : [];
            const rosterKey =
                uniqueParticipant && key
                    ? key
                    : attendee.accountKey
                      ? `account:${attendee.accountKey}`
                      : key;
            if (!rosterKey) continue;
            names.set(rosterKey, {
                ...attendee,
                invited: guests.length > 0,
                emails,
            });
        }

        const raw = [...names.values()];
        const emailLookups: RosterEmailLookups = new Map();
        const baseline = context
            ? await matchRosterPeople({
                  ...context,
                  attendees: raw,
                  emailLookups,
              })
            : {
                  attendees: raw.flatMap(({ name, source, invited, emails }) =>
                      safeRosterName(name, emails)
                          ? [{ name, source, ...(invited ? { invited } : {}) }]
                          : [],
                  ),
              };
        const sanitized = new Map<string, MeetingAttendee>();
        let meetCount = 0;
        for (const attendee of baseline.attendees) {
            const key =
                "personId" in attendee && attendee.personId
                    ? `person:${attendee.personId}`
                    : attendeeNameKey(attendee.name);
            if (!key || sanitized.has(key)) continue;
            if (attendee.source === "meet" && ++meetCount > MAX_MEET_CANDIDATES)
                continue;
            sanitized.set(key, attendee);
        }
        const roster: MeetingRoster = {
            eventId: event.id,
            attendees: [...sanitized.values()],
            ...("dropped" in baseline ? { dropped: baseline.dropped } : {}),
        };
        if (!input.includeLikelyPeople || (learned.size && !context))
            return roster;

        const eligible = attendees
            .filter(
                (attendee) => attendee.accepted || attendee.source === "meet",
            )
            .map((attendee) => {
                const key = attendeeNameKey(attendee.name);
                const guests = calendarByName.get(key) ?? [];
                const invitation =
                    attendee.source === "meet" &&
                    guests.length === 1 &&
                    meetByName.get(key)?.length === 1
                        ? guests[0]
                        : undefined;
                return {
                    ...attendee,
                    emails: [
                        ...(attendee.emails ?? []),
                        ...(invitation?.emails ?? []),
                    ],
                    allowNameOnlyCandidate: guests.length < 2,
                };
            });
        if (!eligible.length) return roster;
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

function groupByName<T extends { name: string }>(attendees: readonly T[]) {
    const groups = new Map<string, T[]>();
    for (const attendee of attendees) {
        const key = attendeeNameKey(attendee.name);
        if (!key) continue;
        const entries = groups.get(key) ?? [];
        entries.push(attendee);
        groups.set(key, entries);
    }
    return groups;
}
