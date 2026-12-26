/**
 * Facts whose evidence changed, and what a person decides about them.
 *
 * A rewritten transcript or a renamed speaker puts evidence to review
 * (`fact-evidence.ts`). A fact with nothing else behind it is then shown
 * and used nowhere until someone keeps the evidence or drops it here. A
 * fact that is still supported elsewhere, or was entered by hand, asks
 * nothing: it holds without the piece under review.
 *
 * Only recordings: nothing puts evidence in a mail to review.
 */

import {
    and,
    desc,
    eq,
    inArray,
    isNotNull,
    isNull,
    ne,
    notExists,
    or,
    type SQL,
    sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/db";
import {
    chatterItems,
    knowledgeEntities,
    knowledgeFactEvidence,
    knowledgeFacts,
    people,
    recordings,
    transcriptions,
    transcriptSpeakers,
} from "@/db/schema";
import { userCuratesOrganizationNow } from "@/lib/authz/curator";
import { decryptText, encryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import { entitiesVisibleTo } from "@/lib/knowledge/entities";
import { pruneUnsupportedFactsInTx } from "@/lib/knowledge/fact-evidence";
import type { FactSide } from "@/lib/knowledge/fact-page";
import {
    quoteFromTurns,
    quoteSpansFromTurns,
} from "@/lib/knowledge/fact-rules";
import {
    lockOrgPeople,
    lockOrgPeopleShared,
    visibleOwnerCondition,
} from "@/lib/knowledge/org-people";
import { peopleVisibleTo } from "@/lib/knowledge/people";
import { bumpScopeInTx } from "@/lib/knowledge/scope-generation";
import { speakerKey } from "@/lib/knowledge/speaker-label-rules";
import { lockTranscriptForChange } from "@/lib/knowledge/transcript-lock";
import { vocabularyVisibleTo } from "@/lib/knowledge/vocabulary";
import { assertOrgScopeWritable, getOrgUserId } from "@/lib/org/config";
import { hasAudio } from "@/lib/recordings/audio-availability";
import { sharedItemCondition } from "@/lib/sharing/shared";
import { readTranscriptTurns } from "@/lib/transcription/read-turns";
import type { TranscriptTurn } from "@/lib/transcription/turns";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** How many facts one list shows; the rest follow as these are decided. */
const LIST_LIMIT = 50;
/** A transcript without times quotes every turn, so quotes are cut. */
const MAX_QUOTE_LENGTH = 400;

/**
 * Why a fact waits:
 * - `words`: something else is said at its time;
 * - `speaker`: its speaker was taken back or not carried over, and is named
 *   as someone in the fact again;
 * - `unnamed`: nobody is confirmed as the speaker it depends on;
 * - `other_speaker`: the speaker it depends on is someone not in the fact;
 * - `silent`: nothing is said at its time any more.
 *
 * Only the first two leave words that can support the fact.
 */
export type EvidenceChange =
    | "words"
    | "speaker"
    | "unnamed"
    | "other_speaker"
    | "silent";

export interface ChangedFact {
    /** The evidence to decide about. */
    evidenceId: string;
    /** The transcript revision it was read on; keeping it names this one. */
    revision: number;
    subject: FactSide;
    relation: { key: string; label: string };
    object: FactSide;
    scope: "personal" | "org";
    recording: {
        id: string;
        title: string;
        /** ISO 8601. */
        recordedAt: string;
        audioAvailable: boolean;
        view: "private" | "org";
    };
    startMs: number;
    change: EvidenceChange;
    /** Who speaks there now, when it is someone else. */
    speaker: string | null;
    /** The words a person confirmed. */
    before: string;
    /** The words there now, or null for none. */
    now: string | null;
    /** Whether what is there now can support the fact. */
    keepable: boolean;
}

export interface ChangedFacts {
    facts: ChangedFact[];
    /** How many more wait beyond these. */
    more: number;
}

const supported = alias(knowledgeFactEvidence, "supported_evidence");

/**
 * Evidence under review on a recording, of a current fact nothing else
 * supports, in `audience` (whose evidence, on whose recordings).
 */
function waiting(audience: SQL | undefined) {
    return and(
        audience,
        ne(knowledgeFactEvidence.status, "supported"),
        isNotNull(knowledgeFactEvidence.transcriptionId),
        isNull(chatterItems.deletedAt),
        isNull(knowledgeFacts.replacedByFactId),
        ne(knowledgeFacts.origin, "manual"),
        notExists(
            db
                .select({ id: supported.id })
                .from(supported)
                .where(
                    and(
                        eq(supported.factId, knowledgeFacts.id),
                        eq(supported.status, "supported"),
                    ),
                ),
        ),
    );
}

/** Evidence on the viewer's own recordings: theirs, and the Organization's. */
function onOwnRecordings(viewerUserId: string, orgUserId: string | null) {
    return and(
        eq(chatterItems.userId, viewerUserId),
        or(
            eq(knowledgeFactEvidence.userId, viewerUserId),
            orgUserId
                ? and(
                      eq(knowledgeFactEvidence.userId, orgUserId),
                      sharedItemCondition(orgUserId),
                  )
                : undefined,
        ),
    );
}

/** The Organization's evidence on recordings of others, for its curators. */
function onOthersRecordings(viewerUserId: string, orgUserId: string) {
    return and(
        ne(chatterItems.userId, viewerUserId),
        eq(knowledgeFactEvidence.userId, orgUserId),
        sharedItemCondition(orgUserId),
    );
}

/**
 * How many changed facts on the viewer's own recordings wait for them. A
 * fact the owner and the Organization both hold from the same words counts
 * once, as it is listed and decided.
 */
export async function changedFactCount(viewerUserId: string): Promise<number> {
    return countWaiting(onOwnRecordings(viewerUserId, await getOrgUserId()));
}

/** How many changed Organization facts on others' recordings wait for a curator; none for anyone else. */
export async function organizationChangedFactCount(
    viewerUserId: string,
): Promise<number> {
    const orgUserId = await getOrgUserId();
    if (
        orgUserId === null ||
        !(await userCuratesOrganizationNow(viewerUserId))
    ) {
        return 0;
    }
    return countWaiting(onOthersRecordings(viewerUserId, orgUserId));
}

async function countWaiting(audience: SQL | undefined): Promise<number> {
    const [row] = await db
        .select({
            count: sql<number>`count(distinct (${knowledgeFactEvidence.transcriptionId}, ${knowledgeFactEvidence.startMs}, ${knowledgeFactEvidence.endMs}, ${knowledgeFacts.subjectKey}, ${knowledgeFacts.relationKey}, ${knowledgeFacts.objectKey}))::int`,
        })
        .from(knowledgeFactEvidence)
        .innerJoin(
            knowledgeFacts,
            eq(knowledgeFacts.id, knowledgeFactEvidence.factId),
        )
        .innerJoin(
            chatterItems,
            eq(chatterItems.id, knowledgeFactEvidence.itemId),
        )
        .where(waiting(audience));
    return row?.count ?? 0;
}

/**
 * The changed facts the viewer may decide about, newest recording first:
 * those on their own recordings, and, for a curator, the Organization's on
 * the recordings of others.
 */
export async function changedFactsFor(viewerUserId: string): Promise<{
    own: ChangedFacts;
    organization: ChangedFacts;
}> {
    const [own, organization] = await Promise.all([
        ownChangedFacts(viewerUserId),
        organizationChangedFacts(viewerUserId),
    ]);
    return { own, organization };
}

/** The changed facts on the viewer's own recordings, newest recording first. */
export async function ownChangedFacts(
    viewerUserId: string,
): Promise<ChangedFacts> {
    const orgUserId = await getOrgUserId();
    return changedFacts(
        viewerUserId,
        orgUserId,
        onOwnRecordings(viewerUserId, orgUserId),
    );
}

/** The Organization's changed facts on others' recordings, for a curator; none for anyone else. */
export async function organizationChangedFacts(
    viewerUserId: string,
): Promise<ChangedFacts> {
    const orgUserId = await getOrgUserId();
    if (
        orgUserId === null ||
        !(await userCuratesOrganizationNow(viewerUserId))
    ) {
        return { facts: [], more: 0 };
    }
    return changedFacts(
        viewerUserId,
        orgUserId,
        onOthersRecordings(viewerUserId, orgUserId),
    );
}

/** The same on a transcript for evidence of one fact from the same words. */
function decisionKey(row: {
    startMs: number | null;
    endMs: number | null;
    subjectKey: string;
    relationKey: string;
    objectKey: string;
}): string {
    return [
        row.startMs,
        row.endMs,
        row.subjectKey,
        row.relationKey,
        row.objectKey,
    ].join("|");
}

async function changedFacts(
    viewerUserId: string,
    orgUserId: string | null,
    audience: SQL | undefined,
): Promise<ChangedFacts> {
    const rows = await db
        .select({
            id: knowledgeFactEvidence.id,
            scopeUserId: knowledgeFactEvidence.userId,
            transcriptionId: transcriptions.id,
            startMs: knowledgeFactEvidence.startMs,
            endMs: knowledgeFactEvidence.endMs,
            status: knowledgeFactEvidence.status,
            speakerLabel: knowledgeFactEvidence.speakerLabel,
            dependsOnSpeaker: knowledgeFactEvidence.dependsOnSpeaker,
            quote: knowledgeFactEvidence.quote,
            subjectKey: knowledgeFacts.subjectKey,
            relationKey: knowledgeFacts.relationKey,
            objectKey: knowledgeFacts.objectKey,
            subjectPersonId: knowledgeFacts.subjectPersonId,
            subjectEntityId: knowledgeFacts.subjectEntityId,
            objectPersonId: knowledgeFacts.objectPersonId,
            objectEntityId: knowledgeFacts.objectEntityId,
            objectLiteral: knowledgeFacts.objectLiteral,
            itemId: chatterItems.id,
            itemOwner: chatterItems.userId,
            kind: chatterItems.kind,
            title: chatterItems.title,
            occurredAt: chatterItems.occurredAt,
            audioId: recordings.id,
            audioReapedAt: recordings.audioReapedAt,
            audioDeletedAt: recordings.deletedAt,
        })
        .from(knowledgeFactEvidence)
        .innerJoin(
            knowledgeFacts,
            eq(knowledgeFacts.id, knowledgeFactEvidence.factId),
        )
        .innerJoin(
            chatterItems,
            eq(chatterItems.id, knowledgeFactEvidence.itemId),
        )
        .innerJoin(recordings, eq(recordings.id, chatterItems.id))
        .innerJoin(
            transcriptions,
            eq(transcriptions.id, knowledgeFactEvidence.transcriptionId),
        )
        .where(waiting(audience))
        .orderBy(
            desc(chatterItems.occurredAt),
            chatterItems.id,
            knowledgeFactEvidence.startMs,
            knowledgeFactEvidence.id,
        );
    // The owner's fact and the Organization's copy of it, from the same
    // words, are one decision, shown as the Organization's.
    const decisions = new Map<string, (typeof rows)[number]>();
    for (const row of rows) {
        const key = `${row.transcriptionId}|${decisionKey(row)}`;
        if (!decisions.has(key) || row.scopeUserId === orgUserId) {
            decisions.set(key, row);
        }
    }
    const listed = [...decisions.values()].slice(0, LIST_LIMIT);
    if (listed.length === 0) return { facts: [], more: 0 };

    const transcriptIds = [
        ...new Set(listed.map((row) => row.transcriptionId)),
    ];
    const [transcripts, speakers, vocabulary] = await Promise.all([
        db
            .select({
                id: transcriptions.id,
                revision: transcriptions.revision,
                turns: transcriptions.turns,
            })
            .from(transcriptions)
            .where(inArray(transcriptions.id, transcriptIds)),
        confirmedSpeakers(db, transcriptIds),
        vocabularyVisibleTo(viewerUserId),
    ]);
    const transcriptById = new Map(
        transcripts.map((row) => [
            row.id,
            { revision: row.revision, turns: readTranscriptTurns(row) },
        ]),
    );
    const labels = new Map(
        vocabulary.relationTypes.map((type) => [type.key, type.label]),
    );
    const current = listed.map((row) => {
        const transcript = transcriptById.get(row.transcriptionId);
        return {
            row,
            revision: transcript?.revision ?? 0,
            state: currentState(
                row,
                transcript?.turns ?? null,
                speakers.get(row.transcriptionId),
            ),
        };
    });
    const names = await namesOf(
        viewerUserId,
        current.flatMap(({ row, state }) => [
            row.subjectPersonId,
            row.objectPersonId,
            state.speakerPersonId,
        ]),
        listed.flatMap((row) => [row.subjectEntityId, row.objectEntityId]),
    );
    const side = (
        personId: string | null,
        entityId: string | null,
    ): FactSide => {
        const id = personId ?? entityId ?? "";
        return {
            kind: personId ? "person" : "entity",
            id,
            text: names.get(id) ?? "",
        };
    };
    return {
        facts: current.map(({ row, revision, state }) => ({
            evidenceId: row.id,
            revision,
            subject: side(row.subjectPersonId, row.subjectEntityId),
            relation: {
                key: row.relationKey,
                label: labels.get(row.relationKey) ?? row.relationKey,
            },
            object: row.objectLiteral
                ? { kind: "literal", text: decryptText(row.objectLiteral) }
                : side(row.objectPersonId, row.objectEntityId),
            scope: row.scopeUserId === orgUserId ? "org" : "personal",
            recording: {
                id: row.itemId,
                title: decryptText(row.title),
                recordedAt: row.occurredAt.toISOString(),
                audioAvailable: hasAudio(row),
                view: row.itemOwner === viewerUserId ? "private" : "org",
            },
            startMs: row.startMs ?? 0,
            change: state.change,
            speaker: state.speakerPersonId
                ? (names.get(state.speakerPersonId) ?? null)
                : null,
            before: shortened(decryptText(row.quote)),
            now: state.words && shortened(state.words),
            keepable: canKeep(state.change),
        })),
        more: decisions.size - listed.length,
    };
}

function shortened(quote: string): string {
    return quote.length > MAX_QUOTE_LENGTH
        ? `${quote.slice(0, MAX_QUOTE_LENGTH).trimEnd()}…`
        : quote;
}

/** Who each label of these transcripts is confirmed to be. */
async function confirmedSpeakers(
    executor: Pick<typeof db, "select">,
    transcriptIds: readonly string[],
): Promise<Map<string, Map<string, string>>> {
    const rows = await executor
        .select({
            transcriptionId: transcriptSpeakers.transcriptionId,
            label: transcriptSpeakers.label,
            personId: transcriptSpeakers.personId,
        })
        .from(transcriptSpeakers)
        .where(
            and(
                inArray(transcriptSpeakers.transcriptionId, [...transcriptIds]),
                eq(transcriptSpeakers.status, "confirmed"),
            ),
        );
    const byTranscript = new Map<string, Map<string, string>>();
    for (const row of rows) {
        if (!row.personId) continue;
        const named = byTranscript.get(row.transcriptionId) ?? new Map();
        named.set(row.label, row.personId);
        byTranscript.set(row.transcriptionId, named);
    }
    return byTranscript;
}

async function namesOf(
    viewerUserId: string,
    personIds: readonly (string | null)[],
    entityIds: readonly (string | null)[],
): Promise<Map<string, string>> {
    const ids = (candidates: readonly (string | null)[]) => [
        ...new Set(candidates.filter((id): id is string => id !== null)),
    ];
    const [personRows, entityRows] = await Promise.all([
        db
            .select({ id: people.id, name: people.displayName })
            .from(people)
            .where(
                and(
                    inArray(people.id, ids(personIds)),
                    peopleVisibleTo(viewerUserId),
                ),
            ),
        db
            .select({ id: knowledgeEntities.id, name: knowledgeEntities.name })
            .from(knowledgeEntities)
            .where(
                and(
                    inArray(knowledgeEntities.id, ids(entityIds)),
                    entitiesVisibleTo(viewerUserId),
                ),
            ),
    ]);
    return new Map(
        [...personRows, ...entityRows].map((row) => [
            row.id,
            decryptText(row.name),
        ]),
    );
}

interface CurrentState {
    change: EvidenceChange;
    /** The words at its time now. */
    words: string | null;
    /** The label it depends on now, where it depends on one. */
    speakerLabel: string | null;
    /** Who speaks there, when it is someone not in the fact. */
    speakerPersonId: string | null;
}

function canKeep(change: EvidenceChange): boolean {
    return change === "words" || change === "speaker";
}

/**
 * What the transcript says now where the evidence points. Evidence that
 * depends on its speaker needs one confirmed as a person in the fact, as
 * when it was confirmed; a rewrite may have numbered the voices anew, so
 * any voice heard there will do, its own label first.
 */
function currentState(
    evidence: {
        startMs: number | null;
        endMs: number | null;
        status: string;
        speakerLabel: string | null;
        dependsOnSpeaker: boolean;
        subjectPersonId: string | null;
        objectPersonId: string | null;
    },
    turns: readonly TranscriptTurn[] | null,
    speakers: ReadonlyMap<string, string> | undefined,
): CurrentState {
    const startMs = evidence.startMs ?? 0;
    const endMs = evidence.endMs ?? 0;
    const words = quoteFromTurns(turns, startMs, endMs);
    const { speakerLabel } = evidence;
    const there = { words, speakerLabel, speakerPersonId: null };
    if (!words) return { ...there, change: "silent" };
    if (!evidence.dependsOnSpeaker) return { ...there, change: "words" };
    const heard = new Set(
        quoteSpansFromTurns(turns, startMs, endMs).flatMap(({ turnIndex }) => {
            const turn = turns?.[turnIndex];
            return turn ? [speakerKey(turn.speaker)] : [];
        }),
    );
    const voices = [...heard].sort(
        (a, b) => Number(b === speakerLabel) - Number(a === speakerLabel),
    );
    const inFact = voices.find((label) => {
        const personId = speakers?.get(label);
        return (
            personId !== undefined &&
            (personId === evidence.subjectPersonId ||
                personId === evidence.objectPersonId)
        );
    });
    if (inFact !== undefined) {
        return {
            ...there,
            change: evidence.status === "speaker_changed" ? "speaker" : "words",
            speakerLabel: inFact,
        };
    }
    const other = voices
        .map((label) => speakers?.get(label))
        .find((personId) => personId !== undefined);
    return other === undefined
        ? { ...there, change: "unnamed" }
        : { ...there, change: "other_speaker", speakerPersonId: other };
}

function nothingWaits(): AppError {
    return new AppError(
        ErrorCode.NOT_FOUND,
        "Nothing to decide about here",
        404,
    );
}

/**
 * Keep a changed fact: the words there now support it, as the person read
 * them on `revision` (409 for another). The evidence takes over those words
 * and the speaker heard there. 400 where they cannot support it, 404 alike
 * for evidence that is missing, decided already or another account's.
 */
export async function keepChangedFact(
    actorUserId: string,
    evidenceId: string,
    revision: number,
): Promise<void> {
    await decideInTransaction(
        actorUserId,
        evidenceId,
        lockOrgPeopleShared,
        async (tx, { rows, transcript, transcriptionId }) => {
            if (transcript.revision !== revision) {
                throw new AppError(
                    ErrorCode.CONFLICT,
                    "The transcript changed; reload",
                    409,
                );
            }
            const speakers = (
                await confirmedSpeakers(tx, [transcriptionId])
            ).get(transcriptionId);
            for (const row of rows) {
                const state = currentState(row, transcript.turns, speakers);
                if (!canKeep(state.change) || !state.words) {
                    if (row.id !== evidenceId) continue;
                    throw new AppError(
                        ErrorCode.INVALID_INPUT,
                        "What is said there does not support the fact",
                        400,
                    );
                }
                await tx
                    .update(knowledgeFactEvidence)
                    .set({
                        status: "supported",
                        transcriptRevision: revision,
                        speakerLabel: state.speakerLabel,
                        quote: encryptText(state.words),
                        confirmedByUserId: actorUserId,
                        confirmedAt: new Date(),
                    })
                    .where(eq(knowledgeFactEvidence.id, row.id));
            }
        },
    );
}

/**
 * Drop the changed evidence of a fact; the fact goes with its last piece.
 * 404 alike for evidence that is missing, decided already or another
 * account's.
 */
export async function dropChangedFact(
    actorUserId: string,
    evidenceId: string,
): Promise<void> {
    await decideInTransaction(
        actorUserId,
        evidenceId,
        // Exclusive, as every deletion of a fact a person asks for.
        lockOrgPeople,
        async (tx, { rows }) => {
            await tx.delete(knowledgeFactEvidence).where(
                inArray(
                    knowledgeFactEvidence.id,
                    rows.map((row) => row.id),
                ),
            );
            await pruneUnsupportedFactsInTx(
                tx,
                rows.map((row) => row.factId),
            );
        },
    );
}

/**
 * Run `decide` on the evidence under review that `evidenceId` names, and on
 * the same fact's from the same words in the actor's other scope: the
 * owner's fact and the Organization's copy are decided together. The rows
 * are found by their own scope, not by how the recording is shared now:
 * what went to review before a share stayed the owner's. Under the
 * recording lock and the writer rule; bumps the scopes it changed.
 */
async function decideInTransaction(
    actorUserId: string,
    evidenceId: string,
    lockPeople: (tx: Tx) => Promise<void>,
    decide: (
        tx: Tx,
        context: {
            rows: Awaited<ReturnType<typeof underReviewTogetherInTx>>;
            transcript: Awaited<ReturnType<typeof lockTranscriptForChange>>;
            transcriptionId: string;
        },
    ) => Promise<void>,
): Promise<void> {
    const orgUserId = await getOrgUserId();
    const actsForOrganization = await userCuratesOrganizationNow(actorUserId);
    await db.transaction(async (tx) => {
        await lockPeople(tx);
        const [place] = await tx
            .select({
                transcriptionId: transcriptions.id,
                ownerUserId: transcriptions.userId,
            })
            .from(knowledgeFactEvidence)
            .innerJoin(
                transcriptions,
                eq(transcriptions.id, knowledgeFactEvidence.transcriptionId),
            )
            .where(
                and(
                    eq(knowledgeFactEvidence.id, evidenceId),
                    visibleOwnerCondition(
                        knowledgeFactEvidence.userId,
                        actorUserId,
                    ),
                ),
            )
            .limit(1);
        if (!place) throw nothingWaits();
        const { transcriptionId } = place;
        const transcript = await lockTranscriptForChange(
            tx,
            { userId: place.ownerUserId, transcriptionId },
            { actorUserId, orgUserId, actsForOrganization },
        );
        if (transcript.scopeUserId === orgUserId) assertOrgScopeWritable();
        const rows = await underReviewTogetherInTx(tx, {
            evidenceId,
            transcriptionId,
            scopes: [actorUserId, transcript.scopeUserId],
        });
        if (rows.length === 0) throw nothingWaits();
        await decide(tx, { rows, transcript, transcriptionId });
        await bumpScopeInTx(
            tx,
            rows.map((row) => row.scopeUserId),
        );
    });
}

async function underReviewTogetherInTx(
    tx: Tx,
    {
        evidenceId,
        transcriptionId,
        scopes,
    }: { evidenceId: string; transcriptionId: string; scopes: string[] },
) {
    const rows = await tx
        .select({
            id: knowledgeFactEvidence.id,
            factId: knowledgeFactEvidence.factId,
            scopeUserId: knowledgeFactEvidence.userId,
            startMs: knowledgeFactEvidence.startMs,
            endMs: knowledgeFactEvidence.endMs,
            status: knowledgeFactEvidence.status,
            speakerLabel: knowledgeFactEvidence.speakerLabel,
            dependsOnSpeaker: knowledgeFactEvidence.dependsOnSpeaker,
            subjectKey: knowledgeFacts.subjectKey,
            relationKey: knowledgeFacts.relationKey,
            objectKey: knowledgeFacts.objectKey,
            subjectPersonId: knowledgeFacts.subjectPersonId,
            objectPersonId: knowledgeFacts.objectPersonId,
        })
        .from(knowledgeFactEvidence)
        .innerJoin(
            knowledgeFacts,
            eq(knowledgeFacts.id, knowledgeFactEvidence.factId),
        )
        .where(
            and(
                eq(knowledgeFactEvidence.transcriptionId, transcriptionId),
                inArray(knowledgeFactEvidence.userId, scopes),
                ne(knowledgeFactEvidence.status, "supported"),
            ),
        );
    const named = rows.find((row) => row.id === evidenceId);
    return named
        ? rows.filter((row) => decisionKey(row) === decisionKey(named))
        : [];
}
