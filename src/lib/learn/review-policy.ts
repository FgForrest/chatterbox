import { speakerKey } from "@/lib/knowledge/speaker-label-rules";

interface ReviewItem {
    kind: string;
    payload: unknown;
}

/** Rows added for coverage are optional and never create review work. */
export function isUnmentionedSpeaker(item: ReviewItem): boolean {
    return (
        item.kind === "speaker" &&
        item.payload !== null &&
        typeof item.payload === "object" &&
        "unmentioned" in item.payload &&
        item.payload.unmentioned === true
    );
}

/** Whether this row needs a decision from the reviewer. */
export function needsLearnReview(item: ReviewItem): boolean {
    return (
        item.kind !== "known_fact" &&
        item.kind !== "relation_phrase" &&
        !isUnmentionedSpeaker(item)
    );
}

/** An unanswered no-name row is deferred, rather than remembered as a rejection. */
export function isUnansweredSpeaker(
    item: ReviewItem & { choice?: unknown },
): boolean {
    if (item.kind !== "speaker" || item.choice) return false;
    const payload = item.payload;
    return (
        payload !== null &&
        typeof payload === "object" &&
        "personId" in payload &&
        !payload.personId &&
        !("newRef" in payload && payload.newRef)
    );
}

/** The Almanac holds a fact, or would if its speaker were one of these people. */
export type FactKnownTo = true | readonly string[];

/**
 * Whom the review names for a speaker label so far: the reviewer's choice,
 * else whom Learn proposed (or whom the reviewer said a proposed new person
 * is); null for nobody the Almanac knows.
 */
export function proposedSpeakerId(
    items: readonly (ReviewItem & { choice?: unknown })[],
): (label: string) => string | null {
    const chosenId = (item: { choice?: unknown }) =>
        (item.choice as { personId?: string } | null | undefined)?.personId ??
        null;
    const records = new Map<string, string | null>();
    for (const item of items) {
        if (item.kind !== "new_record") continue;
        const ref = (item.payload as { ref?: string } | null)?.ref;
        if (ref) records.set(ref, chosenId(item));
    }
    const people = new Map<string, string | null>();
    for (const item of items) {
        if (item.kind !== "speaker") continue;
        const payload = item.payload as {
            label?: string;
            personId?: string | null;
            newRef?: string;
        } | null;
        if (!payload?.label) continue;
        const proposed =
            payload.personId ??
            (payload.newRef ? records.get(payload.newRef) : null) ??
            null;
        people.set(
            speakerKey(payload.label),
            item.choice ? chosenId(item) : proposed,
        );
    }
    return (label) => people.get(speakerKey(label)) ?? null;
}

/** Whether a proposed fact is one the Almanac holds, so nobody is asked. */
function factIsKnown(
    item: ReviewItem,
    knownTo: FactKnownTo | undefined,
    personOf: (label: string) => string | null,
): boolean {
    if (item.kind !== "fact" || !knownTo) return false;
    if (knownTo === true) return true;
    const { subject } = item.payload as {
        subject: { speakerLabel?: string };
    };
    const personId = subject.speakerLabel
        ? personOf(subject.speakerLabel)
        : null;
    return personId !== null && knownTo.includes(personId);
}

/**
 * A review's items without the facts the Almanac holds already, as its
 * speakers are named so far: finishing links those by itself.
 */
export function withoutKnownFacts<
    T extends ReviewItem & { choice?: unknown; knownTo?: FactKnownTo },
>(items: readonly T[]): T[] {
    const personOf = proposedSpeakerId(items);
    return items.filter((item) => !factIsKnown(item, item.knownTo, personOf));
}
