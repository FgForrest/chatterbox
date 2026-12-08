import { findPersonByEmail } from "@/lib/knowledge/people";
import type { MeetingAttendee } from "./meeting-roster";
import { attendeeNameKey, safeRosterName } from "./meeting-roster-names";

/** Run-local Google data; addresses must be stripped before leaving the matcher. */
export interface RosterAttendeeInput {
    name: string;
    source: "calendar" | "meet";
    invited?: boolean;
    accepted?: true;
    allowNameOnlyCandidate?: boolean;
    emails?: readonly string[];
    linkedPersonId?: string;
    accountKey?: string;
}

/** Email resolution for one roster lookup within a fixed knowledge scope. */
export type RosterEmailLookups = Map<
    string,
    { personId: string | null; ambiguous: boolean }
>;

/** Links attendees through the existing hash lookup, returning only names and provenance. */
export async function matchRosterPeople(input: {
    ownerUserId: string;
    scopeUserId: string;
    people: ReadonlyMap<string, { name: string; aliases?: readonly string[] }>;
    attendees: readonly RosterAttendeeInput[];
    emailLookups?: RosterEmailLookups;
}): Promise<{
    attendees: MeetingAttendee[];
    likelyPersonIds?: string[];
    dropped: Partial<Record<"ambiguousName" | "conflicting", number>>;
}> {
    const attendees: MeetingAttendee[] = [];
    const likelyPersonIds = new Set<string>();
    const dropped: Partial<Record<"ambiguousName" | "conflicting", number>> =
        {};
    const personIds = [...input.people.keys()];
    const peopleByName = new Map<string, Set<string>>();
    for (const [personId, person] of input.people) {
        for (const name of [person.name, ...(person.aliases ?? [])]) {
            const key = attendeeNameKey(name);
            if (!key) continue;
            const matches = peopleByName.get(key) ?? new Set<string>();
            matches.add(personId);
            peopleByName.set(key, matches);
        }
    }
    const emailLookups: RosterEmailLookups = input.emailLookups ?? new Map();
    for (const attendee of input.attendees) {
        const safe: MeetingAttendee = {
            name: attendee.name,
            source: attendee.source,
            ...(attendee.invited ? { invited: true } : {}),
        };
        const matches = new Set<string>();
        let ambiguous = false;
        for (const email of attendee.emails ?? []) {
            const emailKey = email.trim().toLowerCase();
            if (!emailKey) continue;
            let lookup = emailLookups.get(emailKey);
            if (!lookup) {
                let emailAmbiguous = false;
                const person = await findPersonByEmail(
                    input.ownerUserId,
                    email,
                    {
                        scopeUserId: input.scopeUserId,
                        personIds,
                        onAmbiguous: () => {
                            emailAmbiguous = true;
                        },
                    },
                );
                lookup = {
                    personId: person?.id ?? null,
                    ambiguous: emailAmbiguous,
                };
                emailLookups.set(emailKey, lookup);
            }
            ambiguous ||= lookup.ambiguous;
            if (lookup.personId && input.people.has(lookup.personId))
                matches.add(lookup.personId);
        }
        const nameMatches = [
            ...(peopleByName.get(attendeeNameKey(attendee.name)) ?? []),
        ];
        const personId = [...matches][0];
        const linked =
            attendee.linkedPersonId &&
            input.people.get(attendee.linkedPersonId);
        const identityConflict =
            !!linked &&
            (ambiguous ||
                matches.size > 1 ||
                (personId !== undefined &&
                    personId !== attendee.linkedPersonId) ||
                (nameMatches.length === 1 &&
                    nameMatches[0] !== attendee.linkedPersonId));
        if (identityConflict) {
            dropped.conflicting = (dropped.conflicting ?? 0) + 1;
        } else if (linked) {
            safe.name = linked.name;
            safe.personId = attendee.linkedPersonId;
            if (personId === attendee.linkedPersonId)
                safe.matchedByEmail = true;
        } else if (ambiguous || matches.size > 1) {
            dropped.ambiguousName = (dropped.ambiguousName ?? 0) + 1;
        } else if (personId && nameMatches.some((id) => id !== personId)) {
            dropped.conflicting = (dropped.conflicting ?? 0) + 1;
        } else if (personId) {
            const person = input.people.get(personId);
            if (person) {
                safe.name = person.name;
                safe.personId = personId;
                safe.matchedByEmail = true;
            }
        }
        if (safe.name && safeRosterName(safe.name, attendee.emails))
            attendees.push(safe);
        if (
            (attendee.accepted || attendee.source === "meet") &&
            !identityConflict &&
            !ambiguous &&
            matches.size <= 1
        ) {
            const id =
                safe.personId ??
                (!personId &&
                attendee.allowNameOnlyCandidate !== false &&
                nameMatches.length === 1
                    ? nameMatches[0]
                    : undefined);
            if (id) likelyPersonIds.add(id);
        }
    }
    return {
        attendees,
        dropped,
        ...(likelyPersonIds.size
            ? { likelyPersonIds: [...likelyPersonIds] }
            : {}),
    };
}
