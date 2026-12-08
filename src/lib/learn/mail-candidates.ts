import type { ContentParticipant } from "@/lib/content/types";
import { MAX_ALMANAC_NAME_LENGTH } from "@/lib/knowledge/name-limits";
import { type MailPart, mailPartAt, mailRangeAt } from "@/lib/learn/mail-parts";
import {
    classifyNewRecordName,
    cleanNewPersonName,
    hasSurname,
    personNameWords,
} from "@/lib/learn/new-record-names";
import { recordNameKey, replaceRefs } from "@/lib/learn/new-refs";
import type {
    LearnNewRecord,
    LearnObject,
    LearnSubject,
} from "@/lib/learn/output";
import type { ReviewCandidate } from "@/lib/learn/validate";
import {
    type NewRecordPayload,
    newRecordFingerprint,
} from "@/lib/learn/validate-new-records";
import { isInternalMailAddress } from "@/lib/mail/internal-address";

/** Where in a mail's content something was written: one segment's range. */
export interface MailTextAnchor {
    segmentIndex: number;
    charStart: number;
    charEnd: number;
}

/**
 * How far to take what a mail says: a quoted part was written earlier by
 * someone else and only quoted (D4); a sender nothing verified may not be
 * who they say. Either starts unticked in the review.
 */
export type MailProvenance = "quoted" | "unverified" | null;

export interface MailFactPayload {
    factId?: string;
    subject: LearnSubject;
    relationKey: string;
    object: LearnObject;
    speakerLabel: string | null;
    replaces?: { factId: string; object: LearnObject };
    text: MailTextAnchor;
    provenance: MailProvenance;
}

export type MailNewRecordPayload = Omit<NewRecordPayload, "evidenceMs"> & {
    /** Where the mail names them; none when only its headers do. */
    evidence: MailTextAnchor[];
    /** A participant's address: kept as the person's email when added. */
    address?: string;
};

/** A review item of a run on a mail, as stored: never a time. */
export type MailReviewCandidate =
    | {
          kind: "new_record";
          fingerprint: string;
          preTicked: false;
          payload: MailNewRecordPayload;
      }
    | {
          kind: "fact" | "known_fact";
          fingerprint: string;
          preTicked: boolean;
          dependsOnLabel?: string;
          payload: MailFactPayload;
      };

type HeaderProposal = Extract<MailReviewCandidate, { kind: "new_record" }>;

function anchorOf(part: MailPart): MailTextAnchor {
    return {
        segmentIndex: part.segmentIndex,
        charStart: part.charStart,
        charEnd: part.charEnd,
    };
}

function provenanceOf(
    part: MailPart,
    participants: readonly ContentParticipant[],
): MailProvenance {
    if (part.role === "quoted" || part.role === "quoted_signature") {
        return "quoted";
    }
    const writer = participants.find(
        (participant) => participant.ref === part.participantRef,
    );
    return writer?.authenticated ? null : "unverified";
}

/**
 * The candidates a run validated on a mail's parts (`mailLearnParts`), as a
 * mail's review stores them: each time read back as the range of the
 * mail's text it stands for, with its provenance. Speaker suggestions and
 * corrections have no place in a mail and are dropped.
 */
export function mailCandidates(
    items: readonly ReviewCandidate[],
    parts: readonly MailPart[],
    participants: readonly ContentParticipant[],
): MailReviewCandidate[] {
    const candidates: MailReviewCandidate[] = [];
    for (const item of items) {
        if (item.kind === "new_record") {
            const { evidenceMs, ...rest } = item.payload;
            const evidence = evidenceMs.flatMap((ms) => {
                const part = mailPartAt(parts, ms);
                return part ? [anchorOf(part)] : [];
            });
            if (evidence.length === 0) continue;
            const internalSpeaker = participants.some(
                (participant) =>
                    participant.ref === rest.speakerLabel &&
                    participant.address &&
                    isInternalMailAddress(participant.address),
            );
            candidates.push({
                kind: "new_record",
                fingerprint: item.fingerprint,
                preTicked: false,
                payload: {
                    ...rest,
                    speakerLabel: internalSpeaker
                        ? undefined
                        : rest.speakerLabel,
                    evidence,
                },
            });
            continue;
        }
        if (item.kind === "fact" || item.kind === "known_fact") {
            const { startMs, endMs, ...rest } = item.payload;
            const part = mailRangeAt(parts, startMs, endMs);
            if (!part) continue;
            const provenance = provenanceOf(part, participants);
            candidates.push({
                kind: item.kind,
                fingerprint: item.fingerprint,
                preTicked: item.preTicked && provenance === null,
                ...(item.dependsOnLabel
                    ? { dependsOnLabel: item.dependsOnLabel }
                    : {}),
                payload: { ...rest, text: anchorOf(part), provenance },
            });
        }
    }
    return candidates;
}

/**
 * New people a mail's headers name: each participant with a full name and
 * an address that is nobody's yet.
 * Someone of that name known already is asked about instead (`maybe`):
 * another address of theirs? Accepting keeps the address as theirs, so
 * the next mail from them is theirs.
 */
export function participantProposals(
    participants: readonly ContentParticipant[],
    knownByName: ReadonlyMap<string, string>,
    fingerprintOf: (address: string) => string,
    reasons: { knownPerson: string; newPerson: string },
): HeaderProposal[] {
    const proposals: HeaderProposal[] = [];
    for (const participant of participants) {
        const header = participantHeader(participant);
        if (!header) continue;
        const { displayName, name, address } = header;
        const known =
            knownByName.get(recordNameKey(displayName)) ??
            knownByName.get(recordNameKey(name));
        if (!known && !isNewHeaderPerson(name)) continue;
        proposals.push({
            kind: "new_record",
            fingerprint: fingerprintOf(address),
            preTicked: false,
            payload: {
                ref: `mail:${participant.ref}`,
                kind: "person",
                typeKey: null,
                name,
                speakerLabel: participant.ref,
                evidence: [],
                reason: known ? reasons.knownPerson : reasons.newPerson,
                address,
                ...(known ? { maybe: { personId: known } } : {}),
            },
        });
    }
    return proposals;
}

function participantHeader(participant: ContentParticipant) {
    const address = participant.address?.trim().toLowerCase();
    const displayName = participant.displayName ?? "";
    const name = cleanNewPersonName(displayName);
    if (
        participant.personId ||
        !name ||
        !address ||
        isInternalMailAddress(address)
    )
        return null;
    return { ref: participant.ref, name, displayName, address };
}

function mailNameKey(displayName: string): string {
    const name = cleanNewPersonName(displayName);
    const parts = name.split(",");
    if (
        parts.length === 2 &&
        parts.every((part) => personNameWords(part).length > 0)
    ) {
        return recordNameKey(parts.reverse().join(" "));
    }
    return recordNameKey(name);
}

function participantMatcher(participants: readonly ContentParticipant[]) {
    type Header = ReturnType<typeof participantHeader>;
    const byRef = new Map<string, Header>();
    const byName = new Map<string, Header>();
    for (const participant of participants) {
        const header = participantHeader(participant);
        byRef.set(participant.ref, header);
        const key = mailNameKey(participant.displayName ?? "");
        if (key) byName.set(key, byName.has(key) ? null : header);
    }
    return (name: string, ref?: string | null) =>
        ref && byRef.has(ref) ? byRef.get(ref) : byName.get(mailNameKey(name));
}

function isNewHeaderPerson(name: string) {
    if (name.length > MAX_ALMANAC_NAME_LENGTH || !hasSurname(name))
        return false;
    const parts = name.split(",");
    if (
        parts.length > 2 ||
        parts.some((part) => personNameWords(part).length === 0)
    )
        return false;
    return (
        classifyNewRecordName({
            name: parts.join(" "),
            kind: "person",
            typeKey: null,
        })?.kind === "person"
    );
}

/** Matches dismissed participants to new people from either source of a mail review. */
export function mailParticipantDismissal(
    participants: readonly ContentParticipant[],
    addressFingerprintOf: (address: string) => string,
    dismissed: (fingerprint: string) => boolean,
) {
    const match = participantMatcher(participants);
    return (name: string, ref?: string | null) => {
        const header = match(name, ref);
        return (
            !!header &&
            [
                addressFingerprintOf(header.address),
                newRecordFingerprint("person", null, header.displayName),
                newRecordFingerprint("person", null, header.name),
                newRecordFingerprint("person", null, mailNameKey(header.name)),
            ].some(dismissed)
        );
    };
}

/** Combines a participant's header with body evidence and retains the facts that refer to them. */
export function combineMailParticipantProposals(
    items: readonly MailReviewCandidate[],
    headerProposals: readonly HeaderProposal[],
    proposedRecords: readonly LearnNewRecord[],
    participants: readonly ContentParticipant[],
) {
    const match = participantMatcher(participants);
    const labels = new Map(
        proposedRecords.map(({ ref, speakerLabel }) => [ref, speakerLabel]),
    );
    const byLabel = new Map(
        headerProposals.map((proposal) => [
            proposal.payload.speakerLabel,
            proposal,
        ]),
    );
    const represented = new Map<string, string | null>();
    const redirects = new Map<string, string>();
    const body = items.flatMap((item): MailReviewCandidate[] => {
        if (item.kind !== "new_record" || item.payload.kind !== "person")
            return [item];
        const participant = match(
            item.payload.name,
            labels.get(item.payload.ref),
        );
        if (!participant) return [item];
        const header = byLabel.get(participant.ref);
        if (!header) return [item];
        const headerRef = header.payload.ref;
        const firstRef = represented.get(headerRef);
        if (mailNameKey(item.payload.name) !== mailNameKey(participant.name)) {
            if (!represented.has(headerRef)) represented.set(headerRef, null);
            return [item];
        }
        if (firstRef) {
            redirects.set(item.payload.ref, firstRef);
            return [];
        }
        represented.set(headerRef, item.payload.ref);
        return [
            {
                ...item,
                fingerprint: header.fingerprint,
                payload: {
                    ...item.payload,
                    name: header.payload.name,
                    address: header.payload.address,
                    speakerLabel: participant.ref,
                    ...(header.payload.maybe
                        ? { maybe: header.payload.maybe }
                        : {}),
                },
            },
        ];
    });
    const headers = headerProposals.filter(
        ({ payload }) => !represented.has(payload.ref),
    );
    return {
        body: redirects.size
            ? body.map(
                  (item) =>
                      replaceRefs(item, (ref) => ({
                          newRef: redirects.get(ref) ?? ref,
                      })) ?? item,
              )
            : body,
        headers,
    };
}
