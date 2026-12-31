/**
 * Reviewing a Learn run (Task 4.2): reading what it proposed, deciding item
 * by item (drafts kept on the server, versioned), and finishing the review
 * in one transaction that applies what was ticked and remembers what was
 * not, so the next run does not propose it again.
 *
 * Whoever may change the recording in the run's view reviews it: the owner
 * on the private view, the organization account on the Organization view
 * of a shared recording. Unconfirmed suggestions are theirs alone to see.
 *
 * Finishing re-checks everything under the locks the executors take:
 * the run is still ready, the transcript still the revision it read, the
 * actor still its writer, and every item still at the version the person
 * saw. Each ticked item is applied in a savepoint, so one that no longer
 * holds (its target deleted, its words corrected meanwhile) is skipped and
 * reported, not the whole review lost.
 *
 * New people and things go first: each ticked one is added to the run's
 * scope (or found there, when another review added it meanwhile, or taken
 * as the record the reviewer said it is), and what refers to it by its ref
 * is applied to that record. What refers to one left unticked is skipped.
 */

import {
    and,
    count,
    desc,
    eq,
    inArray,
    isNull,
    not,
    or,
    sql,
} from "drizzle-orm";
import { db } from "@/db";
import { lockFactWriters } from "@/db/queries/fact-locks";
import {
    aiEnhancements,
    chatterItems,
    knowledgeEntities,
    knowledgeFacts,
    learnDismissals,
    learnReviewItems,
    learnRuns,
    mailContents,
    mailParticipants,
    people,
    personEmails,
    recordings,
    transcriptions,
    transcriptSpeakers,
} from "@/db/schema";
import { userCuratesOrganizationNow } from "@/lib/authz/curator";
import { retryOnDeadlock } from "@/lib/deadlock-retry";
import {
    decryptJsonField,
    decryptText,
    encryptJsonField,
    encryptText,
} from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import { refreshExistingRecordingSidecars } from "@/lib/export/document-sidecars";
import { nudge } from "@/lib/jobs/nudge";
import {
    addAliasInTx,
    type KnowledgeTarget,
    resolveTargetInTx,
} from "@/lib/knowledge/aliases";
import { wordsAt } from "@/lib/knowledge/correction-anchors";
import { acceptCorrectionInTx } from "@/lib/knowledge/corrections";
import {
    createEntityInTx,
    findEntityByNameInTx,
} from "@/lib/knowledge/entities";
import {
    confirmFactFromMailInTx,
    confirmFactFromRecordingInTx,
    factKeysInTx,
} from "@/lib/knowledge/facts";
import { knowledgeView } from "@/lib/knowledge/knowledge-loader";
import { domainLookupHash, lookupHash } from "@/lib/knowledge/lookup-hash";
import { matchNames } from "@/lib/knowledge/name-match";
import {
    lockOrgPeopleShared,
    recordingSharedCondition,
} from "@/lib/knowledge/org-people";
import { createPersonInTx } from "@/lib/knowledge/people";
import { rejectedThingNames } from "@/lib/knowledge/rejected-things";
import { readableScopes } from "@/lib/knowledge/scope";
import { bumpScopeInTx } from "@/lib/knowledge/scope-generation";
import {
    answerSpeakerInTx,
    type SpeakerAnswer,
} from "@/lib/knowledge/speaker-changes";
import {
    learnGuessRowId,
    speakerKey,
} from "@/lib/knowledge/speaker-label-rules";
import { stemmingLanguage, stemVariants } from "@/lib/knowledge/stemming";
import { lockTranscriptForChange } from "@/lib/knowledge/transcript-lock";
import { vocabularyVisibleTo } from "@/lib/knowledge/vocabulary";
import { releaseAutoLearnHold } from "@/lib/learn/auto-learn";
import { queueCorrectionPassInTx } from "@/lib/learn/correction-pass-queue";
import { clearAutoLearnHoldInTx } from "@/lib/learn/hold";
import { factsKnownTo, heldFactsFor } from "@/lib/learn/known-review-facts";
import { settleDeadLearnRuns } from "@/lib/learn/learn-job";
import { llmRendering } from "@/lib/learn/llm-input";
import type {
    MailNewRecordPayload,
    MailReviewCandidate,
    MailTextAnchor,
} from "@/lib/learn/mail-candidates";
import { heardIsFirstNameOnly } from "@/lib/learn/name-match";
import {
    keepsWordCount,
    renamedRecordPlaces,
} from "@/lib/learn/new-record-rename";
import {
    type RecordTarget,
    recordNameKey,
    replaceRefs,
} from "@/lib/learn/new-refs";
import type { LearnObject, LearnSubject } from "@/lib/learn/output";
import {
    type FactKnownTo,
    isUnansweredSpeaker,
    isUnmentionedSpeaker,
    needsLearnReview,
    proposedSpeakerId,
} from "@/lib/learn/review-policy";
import { filterStoredSpeakerCandidates } from "@/lib/learn/speaker-candidate-visibility";
import type { ReviewCandidate } from "@/lib/learn/validate";
import {
    type NewRecordPayload,
    sameInflectedThingName,
} from "@/lib/learn/validate-new-records";
import { isInternalMailAddress } from "@/lib/mail/internal-address";
import { assertOwnScopeWritable, getOrgUserId } from "@/lib/org/config";
import { gatherFacts } from "@/lib/pipeline/facts";
import { planAdvance } from "@/lib/pipeline/plan";
import { updatePhaseInTx } from "@/lib/pipeline/state";
import { pipelineContent } from "@/lib/pipeline/transcript-policy";
import { requestAdvanceInTx } from "@/lib/pipeline/trigger";
import {
    loadItemProfileRevision,
    resolveItemProfile,
} from "@/lib/profiles/resolve";
import { recordingLanguage } from "@/lib/recordings/language";
import {
    type RecordingViewContext,
    requireRecordingView,
} from "@/lib/sharing/access";
import {
    contentWriterScope,
    sharingOrgUserId,
    writerRefusalError,
} from "@/lib/sharing/writer";
import { markTaskReviewInTx } from "@/lib/tasks/review-state";
import { readPreferredTranscriptInput } from "@/lib/transcription/read-source";
import type { TranscriptTurn } from "@/lib/transcription/turns";
import { emitEvent } from "@/lib/webhooks/emit";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type ItemKind = ReviewCandidate["kind"];

/** What a person chose along with a decision, where the kind needs one. */
export type ReviewChoice =
    | { language: string }
    | { personId: string }
    | { entityId: string }
    | { displayName: string }
    /** A new record under another name, or of another type. */
    | { name: string; typeKey: string | null }
    | { unknown: true };

export interface ReviewItemView {
    id: string;
    kind: ItemKind;
    preTicked: boolean;
    decision: "accepted" | "rejected" | null;
    choice: ReviewChoice | null;
    version: number;
    dependsOnLabel: string | null;
    /** Once the review is finished: what became of it. */
    outcome: ItemOutcome | null;
    /** On a waiting fact: the Almanac holds it, or would for these people. */
    knownTo?: FactKnownTo;
    payload: ReviewCandidate["payload"];
}

export interface ReviewView {
    run: {
        id: string;
        status: string;
        /** The transcript a run on a recording read; null on other kinds. */
        transcriptionId: string | null;
        createdAt: string;
        finishedAt: string | null;
        /** Why a failed run failed (`ErrorCode`). */
        errorCode: string | null;
        skipAvailable?: boolean;
        ownerSkipped?: boolean;
        reviewChanged?: boolean;
        /** Counts carried from the owner’s finished private review on share. */
        sharedReview?: {
            applied: number | null;
            skipped: number | null;
            dismissed: number | null;
        };
    } | null;
    /** A ready run's items to decide, or a finished run's with outcomes. */
    items: ReviewItemView[];
    /**
     * A finished run that found nothing: how many people and things it
     * could match what it heard against.
     */
    known?: { people: number; things: number };
    /** Names of the people and entities the items refer to, by id. */
    names: Record<string, string>;
    /** Labels of the relations the items use, by key. */
    relations: Record<string, string>;
    /** The types a new thing may take, for a new record's type. */
    entityTypes?: { key: string; label: string }[];
}

/** A unique index refused a row another transaction wrote meanwhile. */
function isUniqueViolation(error: unknown): boolean {
    const value = error as { code?: unknown; cause?: { code?: unknown } };
    return value?.code === "23505" || value?.cause?.code === "23505";
}

/**
 * The speaker a fact depends on: the one it is about, else the one who
 * said it; null when neither.
 */
function speakerOf(payload: {
    subject: LearnSubject;
    speakerLabel: string | null;
}): string | null {
    return "speakerLabel" in payload.subject
        ? payload.subject.speakerLabel
        : payload.speakerLabel;
}

function reviewNotFound(): AppError {
    return new AppError(ErrorCode.NOT_FOUND, "Nothing to review", 404);
}

/** Which of a recording's transcripts a review is about. */
export type ReviewSource = "plaud" | "riffado";

/** `?source=` of a review request; absent means any transcript. */
export function requestedReviewSource(
    request: Request,
): ReviewSource | undefined {
    const source = new URL(request.url).searchParams.get("source");
    return source === "plaud" || source === "riffado" ? source : undefined;
}

/** Skip the failed private run shown to the owner, for this transcript revision only. */
export async function skipFailedLearn(
    access: RecordingViewContext,
    actorUserId: string,
    runId: string,
): Promise<void> {
    const { recordingId: itemId, ownerUserId: userId } = access;
    if (
        actorUserId !== userId ||
        access.kind !== "audio" ||
        access.view !== "private" ||
        access.shared
    )
        throw new AppError(ErrorCode.FORBIDDEN, "You may not skip Learn", 403);

    await db.transaction(async (tx) => {
        const [recording] = await tx
            .select({ id: recordings.id })
            .from(recordings)
            .where(
                and(
                    eq(recordings.id, itemId),
                    eq(recordings.userId, userId),
                    isNull(recordings.deletedAt),
                ),
            )
            .for("update");
        if (!recording) throw reviewNotFound();
        const [item] = await tx
            .select({ id: chatterItems.id })
            .from(chatterItems)
            .where(
                and(
                    eq(chatterItems.id, itemId),
                    eq(chatterItems.userId, userId),
                    isNull(chatterItems.deletedAt),
                    not(recordingSharedCondition(chatterItems.id)),
                ),
            );
        if (!item) throw reviewNotFound();
        const input = await readPreferredTranscriptInput(itemId, userId, tx);
        if (!input) throw reviewNotFound();
        const [run] = await tx
            .select({
                id: learnRuns.id,
                status: learnRuns.status,
                inputs: learnRuns.inputs,
                jobId: learnRuns.jobId,
            })
            .from(learnRuns)
            .where(
                and(
                    eq(learnRuns.itemId, itemId),
                    eq(learnRuns.userId, userId),
                    eq(learnRuns.view, "private"),
                    eq(learnRuns.transcriptionId, input.contentId),
                    eq(learnRuns.transcriptRevision, input.contentRevision),
                ),
            )
            .orderBy(desc(learnRuns.createdAt), desc(learnRuns.id))
            .limit(1)
            .for("update");
        if (run?.id !== runId) throw reviewNotFound();
        if (run.status === "cancelled" && run.inputs?.ownerSkipped === true)
            return;
        if (run.status !== "failed") throw reviewNotFound();

        const now = new Date();
        await tx
            .update(learnRuns)
            .set({
                status: "cancelled",
                inputs: { ...run.inputs, ownerSkipped: true },
                finishedAt: now,
                updatedAt: now,
            })
            .where(and(eq(learnRuns.id, runId), eq(learnRuns.userId, userId)));
        await clearAutoLearnHoldInTx(tx, itemId, userId);
        const advance = await requestAdvanceInTx(tx, {
            itemId,
            userId,
            view: "private",
            reason: "learn-settled",
        });
        if (!advance) throw reviewNotFound();
        await updatePhaseInTx(
            tx,
            itemId,
            "private",
            userId,
            "learn",
            {
                state: "skipped",
                reason: "owner_skipped",
                generation: advance.requestedGeneration,
                inputs: input,
                at: now.toISOString(),
            },
            run.jobId ?? undefined,
        );
    });
    nudge();
}

/**
 * The run a review is about: the latest in the recording's view, on the
 * transcript of `source` when one is given (each transcript has its own).
 */
function latestRun(access: RecordingViewContext, source?: ReviewSource) {
    return findLatestReviewRun(access, source, true);
}

async function findLatestReviewRun(
    access: RecordingViewContext,
    source: ReviewSource | undefined,
    currentRevision: boolean,
) {
    if (access.kind === "mail") {
        const [run] = await db
            .select()
            .from(learnRuns)
            .where(
                and(
                    eq(learnRuns.itemId, access.recordingId),
                    eq(learnRuns.userId, access.ownerUserId),
                    eq(learnRuns.view, access.view),
                    access.view === "org" && access.orgUserId
                        ? eq(learnRuns.scopeUserId, access.orgUserId)
                        : undefined,
                    isNull(learnRuns.transcriptionId),
                ),
            )
            .orderBy(desc(learnRuns.createdAt), desc(learnRuns.id))
            .limit(1);
        return run ?? null;
    }
    const [row] = await db
        .select({ run: learnRuns })
        .from(learnRuns)
        .innerJoin(
            transcriptions,
            eq(transcriptions.id, learnRuns.transcriptionId),
        )
        .where(
            and(
                eq(learnRuns.itemId, access.recordingId),
                eq(learnRuns.userId, access.ownerUserId),
                eq(learnRuns.view, access.view),
                access.view === "org" && access.orgUserId
                    ? eq(learnRuns.scopeUserId, access.orgUserId)
                    : undefined,
                eq(transcriptions.recordingId, access.recordingId),
                eq(transcriptions.userId, access.ownerUserId),
                currentRevision
                    ? eq(learnRuns.transcriptRevision, transcriptions.revision)
                    : undefined,
                source ? eq(transcriptions.source, source) : undefined,
            ),
        )
        .orderBy(desc(learnRuns.createdAt), desc(learnRuns.id))
        .limit(1);
    return row?.run ?? null;
}

function idsIn(value: unknown, into: Set<string>): void {
    if (Array.isArray(value)) {
        for (const item of value) idsIn(item, into);
        return;
    }
    if (typeof value !== "object" || value === null) return;
    for (const [key, inner] of Object.entries(value)) {
        if (
            (key === "personId" || key === "entityId") &&
            typeof inner === "string"
        ) {
            into.add(inner);
        } else {
            idsIn(inner, into);
        }
    }
}

/**
 * The latest run in the view and what it proposed: open for deciding when
 * it is ready, with what became of each item once it is finished. A run
 * that found nothing says how much it had to go on.
 */
export async function loadReview(
    access: RecordingViewContext,
    source?: ReviewSource,
): Promise<ReviewView> {
    // A run whose job died reads as failed, not as learning forever.
    await settleDeadLearnRuns(access.recordingId);
    const run = await latestRun(access, source);
    if (!run) {
        return { run: null, items: [], names: {}, relations: {} };
    }
    const preferred =
        run.status === "failed" &&
        access.kind === "audio" &&
        access.view === "private" &&
        !access.shared
            ? await readPreferredTranscriptInput(
                  access.recordingId,
                  access.ownerUserId,
              )
            : null;
    const summary = {
        id: run.id,
        status: run.status,
        transcriptionId: run.transcriptionId,
        createdAt: run.createdAt.toISOString(),
        finishedAt: run.finishedAt?.toISOString() ?? null,
        errorCode: run.errorCode,
        skipAvailable:
            preferred !== null &&
            preferred.contentId === run.transcriptionId &&
            preferred.contentRevision === run.transcriptRevision,
        ownerSkipped:
            run.status === "cancelled" && run.inputs?.ownerSkipped === true,
        reviewChanged: run.inputs?.reviewChanged === true,
        ...(run.view === "org" &&
        typeof run.inputs?.promotedFromRunId === "string"
            ? {
                  sharedReview: {
                      applied: run.stats?.applied ?? null,
                      skipped: run.stats?.skipped ?? null,
                      dismissed: run.stats?.dismissed ?? null,
                  },
              }
            : {}),
    };
    if (run.status !== "ready" && run.status !== "finished") {
        return { run: summary, items: [], names: {}, relations: {} };
    }
    const rows = await db
        .select()
        .from(learnReviewItems)
        .where(
            and(
                eq(learnReviewItems.runId, run.id),
                eq(learnReviewItems.userId, run.scopeUserId),
            ),
        )
        .orderBy(learnReviewItems.createdAt, learnReviewItems.id);
    const items: ReviewItemView[] = rows
        .flatMap((row) => {
            if (row.kind === "known_fact" || row.kind === "relation_phrase")
                return [];
            return [
                {
                    id: row.id,
                    kind: row.kind,
                    preTicked: row.preTicked,
                    decision: row.decision ?? null,
                    choice: row.choice
                        ? decryptJsonField<ReviewChoice>(row.choice)
                        : null,
                    version: row.version,
                    dependsOnLabel: row.dependsOnLabel,
                    outcome: (row.outcome as ItemOutcome | null) ?? null,
                    payload: decryptJsonField<ReviewCandidate["payload"]>(
                        row.payload,
                    ) as ReviewCandidate["payload"],
                },
            ];
        })
        .filter(
            (item) =>
                !(
                    run.status === "finished" &&
                    item.outcome === "not_now" &&
                    (isUnmentionedSpeaker(item) || isUnansweredSpeaker(item))
                ),
        );
    if (items.length === 0) {
        return {
            run: summary,
            items,
            names: {},
            relations: {},
            known: await knownCounts(run),
        };
    }
    const readContext = {
        kind: "recording",
        ownerUserId: run.userId,
        shared: run.view === "org",
    } as const;
    const [view] = await Promise.all([
        knowledgeView(readContext),
        (async () => {
            const scopes = readContext.shared
                ? [run.scopeUserId]
                : readableScopes(readContext, await getOrgUserId());
            await filterStoredSpeakerCandidates(items, scopes);
        })(),
    ]);
    if (run.status === "ready") {
        const known = await factsKnownTo(db, run, items, await getOrgUserId());
        for (const item of items) {
            const knownTo = known.get(item.id);
            if (knownTo) item.knownTo = knownTo;
        }
    }
    const referenced = new Set<string>();
    for (const item of items) idsIn([item.payload, item.choice], referenced);
    const names: Record<string, string> = {};
    for (const item of view.items) {
        if (!referenced.has(item.id)) continue;
        names[item.id] = item.name;
    }
    const vocabulary = await vocabularyVisibleTo(run.scopeUserId, {
        sharedOnly: run.view === "org",
    });
    const relations: Record<string, string> = {};
    for (const relation of vocabulary.relationTypes) {
        relations[relation.key] = relation.label;
    }
    const entityTypes = vocabulary.entityTypes
        .filter((type) => type.key !== "person" && !type.adoptedAsKey)
        .map((type) => ({ key: type.key, label: type.label }));
    return { run: summary, items, names, relations, entityTypes };
}

/**
 * How many people and things a run could match against: counted, not
 * loaded, since an empty run is shown on every visit to its recording.
 */
async function knownCounts(run: {
    userId: string;
    view: "private" | "org";
}): Promise<{ people: number; things: number }> {
    const scopes = readableScopes(
        {
            kind: "recording",
            ownerUserId: run.userId,
            shared: run.view === "org",
        },
        await getOrgUserId(),
    );
    const [[person], [thing]] = await Promise.all([
        db
            .select({ n: count() })
            .from(people)
            .where(
                and(
                    inArray(people.userId, scopes),
                    isNull(people.mergedIntoId),
                ),
            ),
        db
            .select({ n: count() })
            .from(knowledgeEntities)
            .where(
                and(
                    inArray(knowledgeEntities.userId, scopes),
                    isNull(knowledgeEntities.mergedIntoId),
                ),
            ),
    ]);
    return { people: person?.n ?? 0, things: thing?.n ?? 0 };
}

/**
 * Forget what was rejected on the recording in this view, so the next run
 * may propose it again. Returns how many rejections were forgotten.
 */
export async function forgetDismissals(
    access: RecordingViewContext,
): Promise<number> {
    const scopeUserId =
        access.view === "org" && access.orgUserId
            ? access.orgUserId
            : access.ownerUserId;
    const forgotten = await db
        .delete(learnDismissals)
        .where(
            and(
                eq(learnDismissals.userId, scopeUserId),
                eq(learnDismissals.itemId, access.recordingId),
            ),
        )
        .returning({ id: learnDismissals.id });
    return forgotten.length;
}

const MAX_ID_LENGTH = 64;
const MAX_NAME_LENGTH = 200;

function recordMissing(): AppError {
    return new AppError(
        ErrorCode.INVALID_INPUT,
        "A record it needs was not added",
        400,
    );
}

/** Live people of these scopes by their name as compared (`recordNameKey`). */
async function peopleNamedInTx(
    tx: Tx,
    scopes: readonly string[],
): Promise<Map<string, string[]>> {
    const rows = await tx
        .select({ id: people.id, name: people.displayName })
        .from(people)
        .where(
            and(
                inArray(people.userId, [...scopes]),
                isNull(people.mergedIntoId),
            ),
        );
    const named = new Map<string, string[]>();
    for (const row of rows) {
        const key = recordNameKey(decryptText(row.name));
        named.set(key, [...(named.get(key) ?? []), row.id]);
    }
    return named;
}

/**
 * The record a new one turns out to be: a thing of that name and type in
 * a scope the run reads (its own first), or the one person of that name.
 */
async function existingRecordInTx(
    tx: Tx,
    record: { kind: "person" | "entity"; typeKey: string | null; name: string },
    scopes: readonly string[],
    peopleByName: ReadonlyMap<string, string[]>,
): Promise<RecordTarget | null> {
    if (record.kind === "person") {
        const ids = peopleByName.get(recordNameKey(record.name)) ?? [];
        return ids.length === 1 && ids[0] ? { personId: ids[0] } : null;
    }
    if (!record.typeKey) return null;
    for (const scope of [...scopes].reverse()) {
        const id = await findEntityByNameInTx(
            tx,
            scope,
            record.typeKey,
            record.name,
        );
        if (id) return { entityId: id };
    }
    return null;
}

/** A live record's name, when it is in one of these scopes; else null. */
async function readableRecordNameInTx(
    tx: Tx,
    target: RecordTarget,
    scopes: readonly string[],
): Promise<string | null> {
    const [row] =
        "personId" in target
            ? await tx
                  .select({ name: people.displayName })
                  .from(people)
                  .where(
                      and(
                          eq(people.id, target.personId),
                          inArray(people.userId, [...scopes]),
                          isNull(people.mergedIntoId),
                      ),
                  )
            : await tx
                  .select({ name: knowledgeEntities.name })
                  .from(knowledgeEntities)
                  .where(
                      and(
                          eq(knowledgeEntities.id, target.entityId),
                          inArray(knowledgeEntities.userId, [...scopes]),
                          isNull(knowledgeEntities.mergedIntoId),
                      ),
                  );
    return row ? decryptText(row.name) : null;
}

/**
 * Whether a name Learn heard is worth keeping as the record's nickname:
 * only one the lookups would not find it by anyway. "Honza" for Jan
 * Novotný is; "Milan" for Milan Petrák is not (it would make every Milan
 * him), nor "MCP server" for MCP (every "server" would be MCP), nor a
 * misspelling or a word form ("Velltrix", "Dvořákem").
 */
function nicknameWorthKeeping(
    heard: string,
    name: string,
    language: string | null,
): boolean {
    const key = stemmingLanguage(language);
    return (
        matchNames(
            heard,
            [{ id: "record", names: [name] }],
            key ? { key, stem: (word) => stemVariants(word, key) } : undefined,
        ).length === 0
    );
}

/** A string with something in it, and not too much. */
function short(value: unknown, max: number): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= max;
}

function validChoice(
    kind: ItemKind,
    choice: unknown,
    /** A new record's kind: what it may be named, typed or taken as. */
    recordKind?: "person" | "entity",
): ReviewChoice | null {
    if (choice === null || choice === undefined) return null;
    if (typeof choice !== "object") return invalidChoice();
    const value = choice as Record<string, unknown>;
    if (kind === "language") {
        const language = recordingLanguage(value.language);
        return language ? { language } : invalidChoice();
    }
    if (kind === "speaker") {
        if (value.unknown === true) return { unknown: true };
        if (short(value.personId, MAX_ID_LENGTH)) {
            return { personId: value.personId };
        }
        // Someone new, created and named when the review is finished.
        if (typeof value.displayName === "string") {
            const displayName = value.displayName.trim();
            if (short(displayName, MAX_NAME_LENGTH)) return { displayName };
        }
        return invalidChoice();
    }
    if (kind === "new_record") {
        // The record the Almanac has that it is: a person for a person,
        // a thing for a thing.
        if (recordKind === "person" && short(value.personId, MAX_ID_LENGTH)) {
            return { personId: value.personId };
        }
        if (recordKind === "entity" && short(value.entityId, MAX_ID_LENGTH)) {
            return { entityId: value.entityId };
        }
        // Another name; a thing's type, a person none.
        const name = typeof value.name === "string" ? value.name.trim() : "";
        if (
            short(name, MAX_NAME_LENGTH) &&
            (recordKind === "person"
                ? value.typeKey === null
                : recordKind === "entity" &&
                  short(value.typeKey, MAX_ID_LENGTH))
        ) {
            return { name, typeKey: value.typeKey as string | null };
        }
        return invalidChoice();
    }
    return invalidChoice();
}

function invalidChoice(): never {
    throw new AppError(
        ErrorCode.INVALID_INPUT,
        "That choice does not fit this item",
        400,
        { field: "choice" },
    );
}

/**
 * Keep a draft decision on one item of the ready run, if the person saw its
 * latest version (409 otherwise). `decision: null` goes back to the
 * default. Returns the item's new version.
 */
export async function decideReviewItem(
    access: RecordingViewContext,
    itemId: string,
    input: {
        decision: "accepted" | "rejected" | null;
        version: number;
        choice?: unknown;
        speakerOnly?: boolean;
    },
    source?: ReviewSource,
): Promise<{ version: number }> {
    const latest = await latestRun(access, source);
    if (!latest || latest.status !== "ready") throw reviewNotFound();
    // Under the run held for share: a finish holds it for update, so a
    // draft either lands before it (and is applied) or finds it finished.
    return db.transaction(async (tx) => {
        const [run] = await tx
            .select({ status: learnRuns.status })
            .from(learnRuns)
            .where(eq(learnRuns.id, latest.id))
            .for("update");
        if (run?.status !== "ready") throw reviewNotFound();
        return keepDraft(tx, latest.id, latest.scopeUserId, itemId, input);
    });
}

async function keepDraft(
    tx: Tx,
    runId: string,
    scopeUserId: string,
    itemId: string,
    input: {
        decision: "accepted" | "rejected" | null;
        version: number;
        choice?: unknown;
        speakerOnly?: boolean;
    },
): Promise<{ version: number }> {
    const [item] = await tx
        .select({
            kind: learnReviewItems.kind,
            payload: learnReviewItems.payload,
        })
        .from(learnReviewItems)
        .where(
            and(
                eq(learnReviewItems.id, itemId),
                eq(learnReviewItems.runId, runId),
                eq(learnReviewItems.userId, scopeUserId),
            ),
        );
    if (!item || item.kind === "relation_phrase") throw reviewNotFound();
    const choice = validChoice(
        item.kind,
        input.choice,
        item.kind === "new_record"
            ? decryptJsonField<NewRecordPayload>(item.payload)?.kind
            : undefined,
    );
    const [updated] = await tx
        .update(learnReviewItems)
        .set({
            decision: input.decision,
            choice: choice ? encryptJsonField(choice) : null,
            version: input.version + 1,
            updatedAt: new Date(),
        })
        .where(
            and(
                eq(learnReviewItems.id, itemId),
                eq(learnReviewItems.userId, scopeUserId),
                eq(learnReviewItems.version, input.version),
            ),
        )
        .returning({ version: learnReviewItems.version });
    if (!updated) {
        throw new AppError(
            ErrorCode.CONFLICT,
            "This item changed; reload the review",
            409,
        );
    }
    if (item.kind !== "speaker" && !input.speakerOnly) {
        await tx
            .update(learnRuns)
            .set({
                inputs: sql`coalesce(${learnRuns.inputs}, '{}'::jsonb) || ${JSON.stringify({ reviewChanged: true })}::jsonb`,
            })
            .where(eq(learnRuns.id, runId));
    }
    return updated;
}

/** Why an item ticked was not applied, for the reader's words. */
export type SkipCode =
    | "not_now"
    | "nobody_chosen"
    | "answered_since"
    | "speaker_not_named"
    | "known_elsewhere"
    | "already_exists"
    | "changed"
    | "no_longer_fits"
    /** A curator rejected the thing for good since the run looked. */
    | "rejected_by_curator"
    /** Ticked, but the same fact is rejected at the same passage. */
    | "rejected_here"
    /** It refers to a new record that was not added. */
    | "record_not_added";

/** What finishing a review did with an item. */
export type ItemOutcome = "applied" | "rejected" | SkipCode;

export interface FinishedReview {
    status: "finished" | "superseded";
    /** Items applied. */
    applied: number;
    dismissed: number;
    /** Ticked items not applied: a code, and the server's words (logs). */
    skipped: { itemId: string; code: SkipCode; reason: string }[];
    /** A correction pass was queued to read the transcript again. */
    correcting: boolean;
    confirmedLanguageChanged?: boolean;
}

/**
 * Finish the review of the ready run: apply the ticked items, remember the
 * unticked ones as dismissed, mark the run finished, in one transaction.
 * `versions` are the item versions the person saw; any other is a 409.
 * A transcript changed since the run read it supersedes the run instead.
 */
export async function finishReview(
    access: RecordingViewContext,
    actorUserId: string,
    {
        versions = {},
        source,
        actsForOrganization,
        quick = false,
        runId,
    }: {
        quick?: boolean;
        runId?: string;
        versions?: Record<string, number>;
        source?: ReviewSource;
        /** Whether the actor acts for the Organization; see `writerRefusal`. */
        actsForOrganization?: boolean;
    } = {},
): Promise<FinishedReview> {
    if (
        actorUserId !== access.ownerUserId &&
        !(
            access.shared &&
            (actsForOrganization || actorUserId === access.orgUserId)
        )
    )
        throw new AppError(
            ErrorCode.FORBIDDEN,
            "You may not finish this review",
            403,
        );
    const orgUserId = await sharingOrgUserId();
    const current = await latestRun(access, source);
    const latest =
        current ?? (await findLatestReviewRun(access, source, false));
    if (
        !latest ||
        (runId && latest.id !== runId) ||
        (!current && latest.status !== "ready")
    )
        throw reviewNotFound();
    if (quick && latest.status === "finished")
        return {
            status: "finished",
            applied: latest.stats?.applied ?? 0,
            dismissed: 0,
            skipped: [],
            correcting: false,
        };
    if (latest.status !== "ready") throw reviewNotFound();
    const profile = latest.profileRevisionId
        ? await loadItemProfileRevision({
              itemId: latest.itemId,
              ownerUserId: latest.userId,
              actorUserId,
              revisionId: latest.profileRevisionId,
          })
        : await resolveItemProfile(
              latest.itemId,
              latest.view,
              latest.userId,
              actorUserId,
          );
    // Where a new record may be found already: what the run could read.
    const readScopes = readableScopes(
        {
            kind: "recording",
            ownerUserId: latest.userId,
            shared: latest.view === "org",
        },
        await getOrgUserId(),
    );
    const quickPolicy = quick
        ? await learnQuickFinishPolicy(access, actorUserId)
        : undefined;
    // Reviews of a recording's two transcripts may add the same new things
    // in different orders.
    const finished = await retryOnDeadlock(() =>
        finishInTx(
            latest,
            { actorUserId, orgUserId, actsForOrganization },
            versions,
            readScopes,
            profile.settings.steps.learn.correctAfterLearn,
            quick,
            quickPolicy,
        ),
    );
    nudge();
    // The last review done releases what automatic Learn held back, unless
    // the correction pass it queued is still to run (that releases it).
    if (finished.status === "finished")
        await releaseAutoLearnHold(access.recordingId, {
            quickFinish: quick,
            reviewed: {
                transcriptionId: latest.transcriptionId,
                revision: latest.transcriptRevision,
            },
        });
    if (finished.confirmedLanguageChanged) {
        await refreshExistingRecordingSidecars(
            access.ownerUserId,
            access.recordingId,
        );
        await emitEvent(
            "recording.updated",
            access.ownerUserId,
            access.recordingId,
        );
    }
    return finished;
}

type LatestRun = NonNullable<Awaited<ReturnType<typeof latestRun>>>;

/** A run on a recording: it read one of its transcripts. */
type RecordingRun = LatestRun & { transcriptionId: string };

function isRecordingRun(run: LatestRun): run is RecordingRun {
    return run.transcriptionId !== null;
}

/** A fact as a finished review confirms it: where it was said or written. */
interface FactPlace {
    startMs?: number;
    endMs?: number;
    text?: MailTextAnchor;
    speakerLabel: string | null;
}

/**
 * What a review's finish reads and writes through, by what its run read:
 * a recording's transcript, or a mail's content. Built under the lock that
 * kind takes, with the writer rule checked there.
 */
interface ReviewSourceInTx {
    revision: number;
    /** The knowledge scope the writer rule gives the change under the lock. */
    scopeUserId: string;
    turns: TranscriptTurn[] | null;
    language: () => Promise<string | null>;
    /** The person a speaker label (or a participant) stands for now. */
    speakerPerson: (label: string) => Promise<string | null>;
    speakerAnswers?: {
        byLabel: Map<string, string | null>;
        confirmedPeople: Set<string>;
    };
    confirm: (
        sp: Tx,
        args: {
            relationKey: string;
            subject: KnowledgeTarget;
            object: Exclude<LearnObject, { newRef: string }>;
            place: FactPlace;
            expectedCurrentFactId: string | null;
            automatic: boolean;
        },
    ) => Promise<void>;
}

/** A fact at one passage of its source: what a piece of evidence is unique by. */
function evidenceKey(
    fact: { subjectKey: string; relationKey: string; objectKey: string },
    { startMs, endMs, text }: Omit<FactPlace, "speakerLabel">,
): string {
    return JSON.stringify([
        fact.subjectKey,
        fact.relationKey,
        fact.objectKey,
        ...(text
            ? [text.segmentIndex, text.charStart, text.charEnd]
            : [startMs, endMs]),
    ]);
}

interface ReviewWriter {
    actorUserId: string;
    orgUserId: string | null;
    actsForOrganization?: boolean;
}

async function transcriptSourceInTx(
    tx: Tx,
    latest: RecordingRun,
    writer: ReviewWriter,
): Promise<ReviewSourceInTx> {
    const { revision, turns, scopeUserId, language } =
        await lockTranscriptForChange(
            tx,
            { userId: latest.userId, transcriptionId: latest.transcriptionId },
            writer,
        );
    const answered = await tx
        .select({
            label: transcriptSpeakers.label,
            personId: transcriptSpeakers.personId,
            markedUnknown: transcriptSpeakers.markedUnknown,
        })
        .from(transcriptSpeakers)
        .where(
            and(
                eq(transcriptSpeakers.userId, latest.userId),
                eq(transcriptSpeakers.transcriptionId, latest.transcriptionId),
                or(
                    eq(transcriptSpeakers.status, "confirmed"),
                    eq(transcriptSpeakers.markedUnknown, true),
                ),
            ),
        );
    const answeredSpeakers = new Map(
        answered.map(({ label, personId, markedUnknown }) => [
            speakerKey(label),
            markedUnknown ? null : personId,
        ]),
    );
    const confirmedPeople = new Set(
        answered.flatMap(({ personId, markedUnknown }) =>
            personId && !markedUnknown ? [personId] : [],
        ),
    );
    return {
        revision,
        scopeUserId,
        turns,
        language: async () => language,
        speakerAnswers: { byLabel: answeredSpeakers, confirmedPeople },
        speakerPerson: async (label) =>
            answeredSpeakers.get(speakerKey(label)) ?? null,
        confirm: async (sp, args) => {
            await confirmFactFromRecordingInTx(sp, {
                ...writer,
                ownerUserId: latest.userId,
                transcriptionId: latest.transcriptionId,
                revision,
                subject: args.subject,
                relationKey: args.relationKey,
                object: args.object,
                startMs: args.place.startMs ?? -1,
                endMs: args.place.endMs ?? -1,
                speakerLabel: args.place.speakerLabel,
                // Replaces only the value the item showed as current (none
                // when it showed none): one changed since is the person's.
                expectedCurrentFactId: args.expectedCurrentFactId,
                automatic: args.automatic,
            });
        },
    };
}

/**
 * A mail's review source: the item locked for update (as sharing and
 * withdrawal lock it), the writer rule checked, its content revision read.
 * A participant stands for the person their address is.
 */
async function mailSourceInTx(
    tx: Tx,
    latest: LatestRun,
    writer: ReviewWriter,
): Promise<ReviewSourceInTx> {
    const [item] = await tx
        .select({ id: chatterItems.id })
        .from(chatterItems)
        .where(
            and(
                eq(chatterItems.id, latest.itemId),
                eq(chatterItems.userId, latest.userId),
                isNull(chatterItems.deletedAt),
            ),
        )
        .for("update");
    if (!item) throw reviewNotFound();
    const { refusal, scopeUserId } = await contentWriterScope(tx, {
        recordingId: latest.itemId,
        ownerUserId: latest.userId,
        actorUserId: writer.actorUserId,
        orgUserId: writer.orgUserId,
        actsForOrganization: writer.actsForOrganization,
    });
    if (refusal) throw writerRefusalError(refusal);
    const [content] = await tx
        .select({
            revision: mailContents.revision,
            language: mailContents.language,
        })
        .from(mailContents)
        .where(
            and(
                eq(mailContents.itemId, latest.itemId),
                eq(mailContents.userId, latest.userId),
            ),
        )
        .limit(1);
    if (!content) throw reviewNotFound();
    return {
        revision: content.revision,
        scopeUserId,
        turns: null,
        language: async () => content.language,
        speakerPerson: async (label) => {
            const [row] = await tx
                .select({
                    personId: mailParticipants.personId,
                    address: mailParticipants.address,
                })
                .from(mailParticipants)
                .where(
                    and(
                        eq(mailParticipants.itemId, latest.itemId),
                        eq(mailParticipants.userId, latest.userId),
                        eq(mailParticipants.ref, label),
                    ),
                )
                .limit(1);
            return row?.address &&
                isInternalMailAddress(decryptText(row.address))
                ? null
                : (row?.personId ?? null);
        },
        confirm: async (sp, args) => {
            if (!args.place.text) throw recordMissing();
            await confirmFactFromMailInTx(sp, {
                actorUserId: writer.actorUserId,
                scopeUserId: latest.scopeUserId,
                ownerUserId: latest.userId,
                itemId: latest.itemId,
                revision: content.revision,
                text: args.place.text,
                subject: args.subject,
                relationKey: args.relationKey,
                object: args.object,
                speakerLabel: args.place.speakerLabel,
                expectedCurrentFactId: args.expectedCurrentFactId,
                automatic: args.automatic,
            });
        },
    };
}

/**
 * A mail's participant as the person a review added or found for them:
 * linked on the mail, and their address the person's email when the person
 * has none, another address of theirs otherwise. The address is known in
 * the scope the review writes in: an Organization person a member's
 * private mail names gets no address of the mail's, the member knows it
 * as theirs (a correspondent reaches the Organization only by sharing).
 */
async function linkParticipantInTx(
    tx: Tx,
    run: LatestRun,
    writerUserId: string,
    readScopes: readonly string[],
    link: { ref: string; personId: string; address: string | null },
): Promise<void> {
    const [participant] = await tx
        .select({
            address: mailParticipants.address,
            personId: mailParticipants.personId,
        })
        .from(mailParticipants)
        .where(
            and(
                eq(mailParticipants.itemId, run.itemId),
                eq(mailParticipants.userId, run.userId),
                eq(mailParticipants.ref, link.ref),
            ),
        )
        .for("update");
    const address = participant?.address
        ? decryptText(participant.address)
        : null;
    if (
        (address && isInternalMailAddress(address)) ||
        (link.address && isInternalMailAddress(link.address))
    )
        return;
    if (participant && participant.personId === null) {
        await tx
            .update(mailParticipants)
            .set({ personId: link.personId })
            .where(
                and(
                    eq(mailParticipants.itemId, run.itemId),
                    eq(mailParticipants.userId, run.userId),
                    eq(mailParticipants.ref, link.ref),
                    isNull(mailParticipants.personId),
                ),
            );
    }
    const email =
        link.address ?? (participant?.personId === null ? address : null);
    if (!email) return;
    const hash = lookupHash(email);
    try {
        await tx.transaction(async (sp) => {
            const [person] = await sp
                .select({
                    userId: people.userId,
                    primaryEmailHash: people.primaryEmailHash,
                })
                .from(people)
                .where(
                    and(
                        eq(people.id, link.personId),
                        inArray(people.userId, [...readScopes]),
                    ),
                )
                .limit(1);
            if (!person || person.primaryEmailHash === hash) return;
            if (
                person.userId === writerUserId &&
                person.primaryEmailHash === null
            ) {
                await sp
                    .update(people)
                    .set({
                        primaryEmail: encryptText(email),
                        primaryEmailHash: hash,
                    })
                    .where(
                        and(
                            eq(people.id, link.personId),
                            eq(people.userId, writerUserId),
                        ),
                    );
                return;
            }
            // Another address of theirs: what their next mail is known by.
            await sp
                .insert(personEmails)
                .values({
                    userId: writerUserId,
                    personId: link.personId,
                    emailHash: hash,
                    email: encryptText(email),
                })
                .onConflictDoNothing();
        });
    } catch (error) {
        if (!isUniqueViolation(error)) throw error;
    }
}

function finishInTx(
    latest: LatestRun,
    writer: ReviewWriter,
    versions: Record<string, number>,
    readScopes: readonly string[],
    correctAfterLearn: boolean,
    quick = false,
    quickPolicy?: { automaticSummary: boolean; skipTasks: boolean },
): Promise<FinishedReview> {
    const { actorUserId } = writer;
    return db.transaction(async (tx) => {
        await lockOrgPeopleShared(tx);
        const [languageItem] = isRecordingRun(latest)
            ? await tx
                  .select({ id: learnReviewItems.id })
                  .from(learnReviewItems)
                  .where(
                      and(
                          eq(learnReviewItems.runId, latest.id),
                          eq(learnReviewItems.userId, latest.scopeUserId),
                          eq(learnReviewItems.kind, "language"),
                      ),
                  )
                  .limit(1)
            : [];
        if (languageItem) {
            await tx
                .select({ id: recordings.id })
                .from(recordings)
                .where(
                    and(
                        eq(recordings.id, latest.itemId),
                        eq(recordings.userId, latest.userId),
                    ),
                )
                .for("update");
        }
        const source = isRecordingRun(latest)
            ? await transcriptSourceInTx(tx, latest, writer)
            : await mailSourceInTx(tx, latest, writer);
        const { revision, turns } = source;
        const [run] = await tx
            .select()
            .from(learnRuns)
            .where(eq(learnRuns.id, latest.id))
            .for("update");
        if (quick && run?.status === "finished")
            return {
                status: "finished",
                applied: run.stats?.applied ?? 0,
                dismissed: 0,
                skipped: [],
                correcting: false,
            };
        if (!run || run.status !== "ready") throw reviewNotFound();
        // Shared or withdrawn since the run began: its records and its
        // facts would land in different scopes.
        if (source.scopeUserId !== run.scopeUserId) {
            throw writerRefusalError(
                run.view === "org" ? "withdrawn" : "shared",
            );
        }
        if (revision !== run.transcriptRevision) {
            await tx
                .update(learnRuns)
                .set({ status: "superseded", updatedAt: new Date() })
                .where(eq(learnRuns.id, run.id));
            await requestAdvanceInTx(tx, {
                itemId: run.itemId,
                userId: run.userId,
                view: run.view,
                reason: "review-finished",
            });
            return {
                status: "superseded",
                applied: 0,
                dismissed: 0,
                skipped: [],
                correcting: false,
            };
        }
        const rows = await tx
            .select()
            .from(learnReviewItems)
            .where(
                and(
                    eq(learnReviewItems.runId, run.id),
                    eq(learnReviewItems.userId, run.scopeUserId),
                ),
            )
            .orderBy(learnReviewItems.createdAt, learnReviewItems.id)
            .for("update");
        // Every item as the person saw it, and nothing else: a default
        // applied to an item they never loaded is no decision of theirs.
        const shown = Object.keys(versions);
        const activeRows = rows.filter((row) => row.kind !== "relation_phrase");
        if (
            shown.some((id) => !rows.some((row) => row.id === id)) ||
            activeRows.some(
                (row) =>
                    row.kind !== "known_fact" &&
                    versions[row.id] !== row.version,
            )
        ) {
            throw new AppError(
                ErrorCode.CONFLICT,
                "The review changed; reload it",
                409,
            );
        }
        const items = activeRows.map((row) => {
            const payload = decryptJsonField<
                ReviewCandidate["payload"] | MailReviewCandidate["payload"]
            >(row.payload);
            const untouchedDefault = row.preTicked && row.decision === null;
            const explicit = row.decision === "accepted";
            const defaultAccepted = explicit || untouchedDefault;
            return {
                id: row.id,
                kind: row.kind,
                fingerprintHmac: row.fingerprintHmac,
                untouchedDefault,
                rejectedOutright: row.decision === "rejected",
                confirmed: explicit,
                accepted:
                    row.kind === "known_fact" ||
                    (!quick
                        ? defaultAccepted
                        : row.kind === "speaker"
                          ? explicit ||
                            (untouchedDefault &&
                                payload !== null &&
                                "recorder" in payload &&
                                payload.recorder === true)
                          : row.kind === "correction"
                            ? row.preTicked && row.decision !== "rejected"
                            : row.kind === "language" && defaultAccepted),
                choice: row.choice
                    ? decryptJsonField<ReviewChoice>(row.choice)
                    : null,
                payload,
            };
        });

        if (quick) {
            const speakerRefs = new Set(
                items.flatMap((item) => {
                    if (
                        item.kind !== "speaker" ||
                        !item.accepted ||
                        item.choice
                    )
                        return [];
                    const payload = item.payload as Extract<
                        ReviewCandidate,
                        { kind: "speaker" }
                    >["payload"];
                    return payload.newRef ? [payload.newRef] : [];
                }),
            );
            for (const item of items)
                if (
                    item.kind === "new_record" &&
                    speakerRefs.has((item.payload as NewRecordPayload).ref)
                )
                    item.accepted = true;
        }

        // Written into the run's scope (the owner's, or the Organization's
        // on the Organization view); the actor is the author.
        const scopeUserId = run.scopeUserId;
        const scopes = new Set<string>([scopeUserId]);
        const skipped: FinishedReview["skipped"] = [];
        let applied = 0;
        let confirmedLanguageChanged = false;
        let correctionsApplied = false;
        /** Apply one item in a savepoint; false when it was skipped. */
        const attempt = async (
            itemId: string,
            apply: (sp: Tx) => Promise<void>,
        ): Promise<boolean> => {
            try {
                await tx.transaction(async (sp) => apply(sp as Tx));
                applied++;
                return true;
            } catch (error) {
                if (error instanceof AppError) {
                    skipped.push({
                        itemId,
                        code:
                            error.code === ErrorCode.CONFLICT
                                ? "changed"
                                : "no_longer_fits",
                        reason: error.message,
                    });
                    return false;
                }
                // A name taken meanwhile by another transaction.
                if (isUniqueViolation(error)) {
                    skipped.push({
                        itemId,
                        code: "already_exists",
                        reason: "Already exists",
                    });
                    return false;
                }
                throw error;
            }
        };
        const skip = (itemId: string, code: SkipCode, reason: string) => {
            skipped.push({ itemId, code, reason });
        };
        if (isRecordingRun(latest)) {
            for (const item of items) {
                if (item.kind !== "language" || !item.accepted) continue;
                const payload = item.payload as Extract<
                    ReviewCandidate,
                    { kind: "language" }
                >["payload"];
                const chosen =
                    item.choice && "language" in item.choice
                        ? item.choice.language
                        : payload.language;
                const language = recordingLanguage(chosen);
                if (!language) {
                    skip(
                        item.id,
                        "no_longer_fits",
                        "Unknown recording language",
                    );
                    continue;
                }
                const [current] = await tx
                    .select({ confirmedLanguage: recordings.confirmedLanguage })
                    .from(recordings)
                    .where(
                        and(
                            eq(recordings.id, run.itemId),
                            eq(recordings.userId, run.userId),
                        ),
                    )
                    .limit(1);
                if (
                    current?.confirmedLanguage &&
                    current.confirmedLanguage !== language
                ) {
                    skip(item.id, "answered_since", "Language answered since");
                    continue;
                }
                if (current?.confirmedLanguage === language) {
                    applied++;
                    continue;
                }
                const changed = await attempt(item.id, async (sp) => {
                    await sp
                        .update(recordings)
                        .set({
                            confirmedLanguage: language,
                            updatedAt: new Date(),
                        })
                        .where(
                            and(
                                eq(recordings.id, run.itemId),
                                eq(recordings.userId, run.userId),
                            ),
                        );
                });
                confirmedLanguageChanged ||= changed;
            }
        }
        // New people and things first: the items that refer to one by its
        // ref are applied to the record it became.
        const refs = new Map<string, RecordTarget>();
        const createdRecords: RecordTarget[] = [];
        const records = items.filter(
            (item) => item.kind === "new_record" && item.accepted,
        );
        // People have no unique name: two reviews adding one person at once
        // take turns by name (in one order, so they never wait on each
        // other), and each looks for the person once its turn comes. A
        // name is locked in every scope this review reads, so a member's
        // review and the Organization's take turns too.
        const personNames = [
            ...new Set(
                records.flatMap((item) => {
                    const payload = item.payload as NewRecordPayload;
                    const choice = item.choice;
                    if (payload.kind !== "person") return [];
                    if (choice && "personId" in choice) return [];
                    return [
                        recordNameKey(
                            choice && "name" in choice
                                ? choice.name
                                : payload.name,
                        ),
                    ];
                }),
            ),
        ];
        const personLocks = [
            ...new Set(
                personNames.flatMap((nameKey) =>
                    [...new Set([scopeUserId, ...readScopes])].map(
                        (scope) =>
                            `riffado:learn-person:${domainLookupHash("learn-person", `${scope}\u0000${nameKey}`)}`,
                    ),
                ),
            ),
        ].sort();
        for (const key of personLocks) {
            await tx.execute(
                sql`select pg_advisory_xact_lock(hashtext(${key}))`,
            );
        }
        const peopleByName =
            personNames.length > 0
                ? await peopleNamedInTx(tx, readScopes)
                : new Map<string, string[]>();
        const rejectedNames = await rejectedThingNames(tx, scopeUserId);
        /** The transcript's language, read once names are compared by it. */
        let language: string | null | undefined;
        for (const item of records) {
            const payload = item.payload as NewRecordPayload;
            const choice = item.choice;
            if (choice && ("personId" in choice || "entityId" in choice)) {
                // The reviewer said which record it is (or the one it was
                // merged into since).
                const chosen: RecordTarget =
                    "personId" in choice
                        ? { personId: choice.personId }
                        : { entityId: choice.entityId };
                const target = await resolveTargetInTx(
                    tx,
                    scopeUserId,
                    chosen,
                ).catch((error: unknown) => {
                    if (error instanceof AppError) return null;
                    throw error;
                });
                const known =
                    target &&
                    "personId" in target === (payload.kind === "person")
                        ? await readableRecordNameInTx(tx, target, readScopes)
                        : null;
                if (known === null || !target) {
                    skip(item.id, "no_longer_fits", "No such record here");
                    continue;
                }
                refs.set(payload.ref, target);
                applied++;
                // What Learn heard becomes the record's nickname, so the
                // next run finds it ("Honza" for Jan). A name it already
                // has, or one the actor cannot name, is no loss.
                language ??= await source.language();
                if (
                    nicknameWorthKeeping(payload.name, known, language ?? null)
                ) {
                    try {
                        await tx.transaction(async (sp) => {
                            await addAliasInTx(
                                sp as Tx,
                                scopeUserId,
                                target,
                                payload.name,
                                actorUserId,
                            );
                        });
                    } catch (error) {
                        if (!(error instanceof AppError)) throw error;
                    }
                }
                continue;
            }
            const renamed = choice && "name" in choice ? choice : null;
            const name = renamed?.name ?? payload.name;
            const typeKey =
                payload.kind === "person"
                    ? null
                    : (renamed?.typeKey ?? payload.typeKey);
            // Added since the run looked (by hand, or another review).
            const existing = await existingRecordInTx(
                tx,
                { kind: payload.kind, typeKey, name },
                readScopes,
                peopleByName,
            );
            if (existing) {
                refs.set(payload.ref, existing);
                skip(item.id, "already_exists", "Already in the Almanac");
                continue;
            }
            if (payload.kind === "entity" && !typeKey) {
                skip(item.id, "no_longer_fits", "A thing needs a type");
                continue;
            }
            if (payload.kind === "entity" && rejectedNames.length > 0) {
                language ??= await source.language();
                const stemming = stemmingLanguage(language);
                if (
                    rejectedNames.some((rejected) =>
                        sameInflectedThingName(name, rejected, stemming),
                    )
                ) {
                    skip(
                        item.id,
                        "rejected_by_curator",
                        "Rejected by a curator",
                    );
                    continue;
                }
            }
            const made: { target?: RecordTarget } = {};
            const added = await attempt(item.id, async (sp) => {
                await assertOwnScopeWritable(scopeUserId);
                if (payload.kind === "person" || !typeKey) {
                    const person = await createPersonInTx(sp, {
                        userId: scopeUserId,
                        displayName: name,
                        createdByUserId: actorUserId,
                    });
                    made.target = { personId: person.id };
                    // Another ticked record of that name is this person.
                    peopleByName.set(recordNameKey(name), [person.id]);
                } else {
                    made.target = {
                        entityId: await createEntityInTx(sp, scopeUserId, {
                            typeKey,
                            name,
                            createdByUserId: actorUserId,
                        }),
                    };
                }
            });
            if (added && made.target) {
                createdRecords.push(made.target);
                refs.set(payload.ref, made.target);
                continue;
            }
            // Its name taken meanwhile: that thing is the one.
            const taken =
                typeKey !== null && payload.kind === "entity"
                    ? await findEntityByNameInTx(tx, scopeUserId, typeKey, name)
                    : null;
            if (taken) {
                refs.set(payload.ref, { entityId: taken });
                const entry = skipped.find((one) => one.itemId === item.id);
                if (entry) entry.code = "already_exists";
            }
        }
        const renamedRefs = new Map<string, Set<string>>();
        const anchorKey = (anchor: {
            turnIndex: number;
            charStart: number;
            charEnd: number;
        }) => `${anchor.turnIndex}:${anchor.charStart}:${anchor.charEnd}`;
        if (turns && isRecordingRun(latest)) {
            for (const item of records) {
                const payload = item.payload as NewRecordPayload;
                const target = refs.get(payload.ref);
                const choice = item.choice;
                if (
                    !target ||
                    !choice ||
                    !("name" in choice) ||
                    !keepsWordCount(payload.name, choice.name) ||
                    choice.name.normalize("NFC") ===
                        payload.name.normalize("NFC")
                ) {
                    continue;
                }
                const written = new Set<string>();
                renamedRefs.set(payload.ref, written);
                const places = renamedRecordPlaces(
                    payload.name,
                    choice.name,
                    payload.kind === "person"
                        ? turns.map((turn) =>
                              payload.evidenceMs.includes(turn.startMs)
                                  ? turn
                                  : { ...turn, text: "" },
                          )
                        : turns,
                );
                const declinedAnchors: {
                    turnIndex: number;
                    charStart: number;
                    charEnd: number;
                }[] = [];
                for (const candidate of items) {
                    if (candidate.kind !== "correction") continue;
                    const correction = candidate.payload as Extract<
                        ReviewCandidate,
                        { kind: "correction" }
                    >["payload"];
                    if (
                        !("newRef" in correction.target) ||
                        correction.target.newRef !== payload.ref
                    )
                        continue;
                    if (!candidate.accepted) {
                        declinedAnchors.push(...correction.anchors);
                        continue;
                    }
                    if (!correction.replacement) continue;
                    const [renamed] = renamedRecordPlaces(
                        payload.name,
                        choice.name,
                        [
                            {
                                speaker: "",
                                startMs: 0,
                                endMs: 0,
                                text: correction.replacement,
                            },
                        ],
                    );
                    if (
                        !renamed ||
                        renamed.charStart !== 0 ||
                        renamed.charEnd !== correction.replacement.length
                    )
                        continue;
                    for (const anchor of correction.anchors) {
                        const heard = wordsAt(
                            turns[anchor.turnIndex]?.text,
                            anchor.charStart,
                            anchor.charEnd,
                            correction.heard,
                        );
                        if (
                            heard &&
                            heard.normalize("NFC") !==
                                renamed.replacement.normalize("NFC")
                        )
                            places.push({
                                ...anchor,
                                heard,
                                replacement: renamed.replacement,
                            });
                    }
                }
                for (const place of places.sort(
                    (a, b) => a.heard.length - b.heard.length,
                )) {
                    if (
                        declinedAnchors.some(
                            (anchor) =>
                                anchor.turnIndex === place.turnIndex &&
                                anchor.charStart < place.charEnd &&
                                place.charStart < anchor.charEnd,
                        )
                    )
                        continue;
                    if (
                        payload.kind === "person" &&
                        heardIsFirstNameOnly(place.heard, { name: choice.name })
                    )
                        continue;
                    try {
                        await tx.transaction((sp) =>
                            acceptCorrectionInTx(sp as Tx, {
                                ...writer,
                                userId: run.userId,
                                transcriptionId: latest.transcriptionId,
                                revision,
                                anchor: place,
                                kind: "correct",
                                target,
                                replacement: place.replacement,
                            }),
                        );
                        correctionsApplied = true;
                        written.add(anchorKey(place));
                    } catch (error) {
                        if (
                            !(error instanceof AppError) ||
                            error.code !== ErrorCode.CONFLICT
                        )
                            throw error;
                    }
                }
            }
        }
        // On a mail, a person added for a participant (or found as them)
        // is that participant from now on, their address their email.
        if (!isRecordingRun(latest)) {
            for (const item of records) {
                const payload = item.payload as MailNewRecordPayload;
                const target = refs.get(payload.ref);
                if (
                    !payload.speakerLabel ||
                    !target ||
                    !("personId" in target)
                ) {
                    continue;
                }
                await linkParticipantInTx(tx, latest, scopeUserId, readScopes, {
                    ref: payload.speakerLabel,
                    personId: target.personId,
                    address: payload.address ?? null,
                });
            }
        }
        /** An item's payload on the records its refs became, or null. */
        const onRecords = <T>(payload: T): T | null =>
            replaceRefs(payload, (ref) => refs.get(ref));
        const notAdded = (itemId: string) =>
            skip(itemId, "record_not_added", "A record it needs was not added");

        // Speakers next: the facts that depend on them read their answer.
        // A mail has neither speakers nor corrections.
        const transcript = isRecordingRun(latest)
            ? {
                  userId: run.userId,
                  transcriptionId: latest.transcriptionId,
                  revision,
              }
            : null;
        const speakerAnswers = source.speakerAnswers;
        const speakersToApply = items
            .filter((item) => item.kind === "speaker" && item.accepted)
            .sort(
                (a, b) =>
                    Number(a.untouchedDefault) - Number(b.untouchedDefault),
            );
        for (const item of speakersToApply) {
            if (!transcript || !speakerAnswers) continue;
            const { byLabel: answeredSpeakers, confirmedPeople } =
                speakerAnswers;
            const payload = item.payload as Extract<
                ReviewCandidate,
                { kind: "speaker" }
            >["payload"];
            const choice = item.choice;
            // A person the same review adds, whom the run heard speak.
            const added = payload.newRef ? refs.get(payload.newRef) : undefined;
            const answer: SpeakerAnswer | null =
                choice && "unknown" in choice
                    ? { kind: "unknown" }
                    : choice && "personId" in choice
                      ? { kind: "name", personId: choice.personId }
                      : choice && "displayName" in choice
                        ? { kind: "name", displayName: choice.displayName }
                        : payload.personId
                          ? { kind: "name", personId: payload.personId }
                          : added && "personId" in added
                            ? { kind: "name", personId: added.personId }
                            : null;
            if (!answer) {
                if (payload.newRef) {
                    notAdded(item.id);
                    continue;
                }
                skipped.push({
                    itemId: item.id,
                    code: "nobody_chosen",
                    reason: "Nobody chosen",
                });
                continue;
            }
            const label = speakerKey(payload.label);
            const recorderId =
                item.untouchedDefault &&
                payload.recorder &&
                answer.kind === "name" &&
                "personId" in answer &&
                answer.personId === payload.personId
                    ? answer.personId
                    : null;
            const labelAnswered = answeredSpeakers.has(label);
            const recorderTarget =
                !labelAnswered && recorderId && confirmedPeople.size > 0
                    ? await resolveTargetInTx(tx, scopeUserId, {
                          personId: recorderId,
                      }).catch((error: unknown) => {
                          if (error instanceof AppError) return null;
                          throw error;
                      })
                    : null;
            if (
                labelAnswered ||
                (recorderTarget &&
                    "personId" in recorderTarget &&
                    confirmedPeople.has(recorderTarget.personId))
            ) {
                skipped.push({
                    itemId: item.id,
                    code: "answered_since",
                    reason: "Answered since",
                });
                continue;
            }
            let named: string | null = null;
            const wrote = await attempt(item.id, async (sp) => {
                named = await answerSpeakerInTx(
                    sp,
                    {
                        ...writer,
                        ...transcript,
                        label,
                        answer,
                        proposalSource:
                            !choice &&
                            (payload.source === "calendar" ||
                                payload.source === "meet")
                                ? payload.source
                                : undefined,
                    },
                    scopes,
                );
            });
            if (wrote) {
                answeredSpeakers.set(label, named);
                if (named) confirmedPeople.add(named);
            }
        }

        for (const item of items) {
            if (item.kind !== "correction" || !item.accepted || !transcript) {
                continue;
            }
            const proposed = item.payload as Extract<
                ReviewCandidate,
                { kind: "correction" }
            >["payload"];
            const renamed =
                proposed.kind === "correct" && "newRef" in proposed.target
                    ? renamedRefs.get(proposed.target.newRef)
                    : undefined;
            if (renamed) {
                if (
                    proposed.anchors.every((anchor) =>
                        renamed.has(anchorKey(anchor)),
                    )
                ) {
                    applied++;
                } else {
                    skip(
                        item.id,
                        "changed",
                        "The record was renamed; remaining places need the correction pass",
                    );
                }
                continue;
            }
            const payload = onRecords(
                item.payload as Extract<
                    ReviewCandidate,
                    { kind: "correction" }
                >["payload"],
            );
            if (!payload) {
                notAdded(item.id);
                continue;
            }
            const target = payload.target;
            if ("newRef" in target) {
                notAdded(item.id);
                continue;
            }
            // All its occurrences or none. The item groups them by their
            // words in any case; each is applied at its own.
            const corrected = await attempt(item.id, async (sp) => {
                for (const anchor of payload.anchors) {
                    await acceptCorrectionInTx(sp, {
                        ...writer,
                        ...transcript,
                        anchor: {
                            ...anchor,
                            heard:
                                wordsAt(
                                    turns?.[anchor.turnIndex]?.text,
                                    anchor.charStart,
                                    anchor.charEnd,
                                    payload.heard,
                                ) ?? payload.heard,
                        },
                        kind: payload.kind,
                        target,
                        replacement: payload.replacement,
                    });
                }
            });
            correctionsApplied ||= corrected && payload.anchors.length > 0;
        }

        /** Whom a fact's speaker-bound side names now, or null. */
        const speakerPerson = (label: string) => source.speakerPerson(label);
        const resolveSubject = async (
            subject: LearnSubject,
        ): Promise<KnowledgeTarget | null> => {
            // Only once `onRecords` replaced it, which it did or skipped.
            if ("newRef" in subject) return null;
            if (!("speakerLabel" in subject)) return subject;
            const personId = await speakerPerson(subject.speakerLabel);
            return personId ? { personId } : null;
        };

        // Speakers are named by now: a fact the Almanac holds already is
        // linked like one the run recognized, however it was left.
        const openFacts = items.flatMap((item) =>
            item.kind === "fact" && (item.accepted || !item.rejectedOutright)
                ? [
                      {
                          item,
                          id: item.id,
                          payload: item.payload as Extract<
                              ReviewCandidate,
                              { kind: "fact" | "known_fact" }
                          >["payload"],
                      },
                  ]
                : [],
        );
        /** Facts left as they are, neither applied nor rejected. */
        const undecidedFacts = new Set<string>();
        if (openFacts.length > 0) {
            const { held, subjectKeyOf } = await heldFactsFor(
                tx,
                openFacts,
                readScopes,
                scopeUserId,
            );
            const proposedPerson = proposedSpeakerId(items);
            for (const { item, id, payload } of openFacts) {
                const bySubject = held.get(id);
                if (!bySubject) continue;
                const subject = await resolveSubject(payload.subject);
                const known = subject && bySubject.get(subjectKeyOf(subject));
                if (known) {
                    item.kind = "known_fact";
                    item.accepted = true;
                    item.payload = { ...payload, factId: known.factId };
                    await tx
                        .update(learnReviewItems)
                        .set({
                            kind: "known_fact",
                            payload: encryptJsonField(item.payload),
                        })
                        .where(
                            and(
                                eq(learnReviewItems.id, id),
                                eq(learnReviewItems.userId, scopeUserId),
                            ),
                        );
                    continue;
                }
                // Hidden for the person proposed, whom nobody confirmed:
                // the reviewer never saw it, so it is no rejection.
                if (
                    !subject &&
                    !item.accepted &&
                    "speakerLabel" in payload.subject
                ) {
                    const personId = proposedPerson(
                        payload.subject.speakerLabel,
                    );
                    if (personId && bySubject.has(subjectKeyOf({ personId })))
                        undecidedFacts.add(id);
                }
            }
        }

        // A fact rejected here is written at that passage by no other item,
        // whichever comes first.
        const rejectedEvidence = new Set<string>();
        for (const item of items) {
            if (item.kind !== "fact" || !item.rejectedOutright) continue;
            const payload = onRecords(
                item.payload as Extract<
                    ReviewCandidate,
                    { kind: "fact" | "known_fact" }
                >["payload"],
            );
            const subject = payload && (await resolveSubject(payload.subject));
            if (!subject || "newRef" in payload.object) continue;
            const keys = await factKeysInTx(tx, scopeUserId, {
                subject,
                relationKey: payload.relationKey,
                object: payload.object,
            });
            if (keys) rejectedEvidence.add(evidenceKey(keys, payload));
        }

        const factWrites: {
            itemId: string;
            args: Parameters<ReviewSourceInTx["confirm"]>[1];
        }[] = [];
        const factLocks: { subjectKey: string; relationKey: string }[] = [];
        for (const item of items) {
            if (
                (item.kind !== "fact" && item.kind !== "known_fact") ||
                !item.accepted
            ) {
                continue;
            }
            const payload = onRecords(
                item.payload as Extract<
                    ReviewCandidate,
                    { kind: "fact" | "known_fact" }
                >["payload"],
            );
            if (!payload) {
                notAdded(item.id);
                continue;
            }
            // A known fact of another scope (the Organization's, on a
            // private recording) is not copied into the actor's.
            if (item.kind === "known_fact" && payload.factId) {
                const [known] = await tx
                    .select({ userId: knowledgeFacts.userId })
                    .from(knowledgeFacts)
                    .where(eq(knowledgeFacts.id, payload.factId))
                    .limit(1);
                if (known?.userId !== run.scopeUserId) {
                    skipped.push({
                        itemId: item.id,
                        code: "known_elsewhere",
                        reason: "Known in another scope",
                    });
                    continue;
                }
            }
            // A fact about a speaker, or said by one, holds only once that
            // speaker is named, and its evidence stays tied to them.
            const speakerLabel = speakerOf(payload);
            const subject = await resolveSubject(payload.subject);
            if (
                !subject ||
                (speakerLabel !== null && !(await speakerPerson(speakerLabel)))
            ) {
                skipped.push({
                    itemId: item.id,
                    code: "speaker_not_named",
                    reason: "Its speaker is not named yet",
                });
                continue;
            }
            const { object, relationKey } = payload;
            if ("newRef" in object) {
                notAdded(item.id);
                continue;
            }
            const keys = await factKeysInTx(tx, scopeUserId, {
                subject,
                relationKey,
                object,
            });
            if (keys && rejectedEvidence.has(evidenceKey(keys, payload))) {
                if (item.confirmed) {
                    skip(
                        item.id,
                        "rejected_here",
                        "The same fact was rejected at this passage",
                    );
                } else {
                    // Not dismissed: that would silence a known fact on the
                    // whole recording, not only where it was rejected.
                    item.accepted = false;
                    undecidedFacts.add(item.id);
                }
                continue;
            }
            if (keys) factLocks.push(keys);
            factWrites.push({
                itemId: item.id,
                args: {
                    subject,
                    relationKey,
                    object,
                    place: {
                        ...payload,
                        speakerLabel:
                            transcript && speakerLabel !== null
                                ? speakerKey(speakerLabel)
                                : speakerLabel,
                    },
                    expectedCurrentFactId:
                        item.kind === "known_fact"
                            ? (payload.factId ?? null)
                            : (payload.replaces?.factId ?? null),
                    automatic: !item.confirmed,
                },
            });
        }
        // All at once, outside the savepoints: a finish writing the same
        // facts in another order waits here instead of deadlocking.
        await lockFactWriters(tx, scopeUserId, factLocks);
        for (const { itemId, args } of factWrites) {
            await attempt(itemId, (sp) => source.confirm(sp, args));
        }

        const deferredItems = new Set(
            items
                .filter(
                    (item) =>
                        isUnansweredSpeaker(item) ||
                        isUnmentionedSpeaker(item) ||
                        undecidedFacts.has(item.id),
                )
                .map((item) => item.id),
        );
        const rejected = items.filter(
            (item) => !item.accepted && !deferredItems.has(item.id),
        );
        if (transcript) {
            for (const item of rejected) {
                if (
                    item.kind !== "speaker" ||
                    (quick && !item.rejectedOutright)
                )
                    continue;
                const payload = item.payload as Extract<
                    ReviewCandidate,
                    { kind: "speaker" }
                >["payload"];
                if (!payload.personId) continue;
                const label = speakerKey(payload.label);
                await tx
                    .delete(transcriptSpeakers)
                    .where(
                        and(
                            eq(
                                transcriptSpeakers.id,
                                learnGuessRowId(run.id, payload.label),
                            ),
                            eq(transcriptSpeakers.userId, transcript.userId),
                            eq(
                                transcriptSpeakers.transcriptionId,
                                transcript.transcriptionId,
                            ),
                            eq(transcriptSpeakers.label, label),
                            eq(transcriptSpeakers.personId, payload.personId),
                            eq(transcriptSpeakers.status, "suggested"),
                            eq(transcriptSpeakers.markedUnknown, false),
                            isNull(transcriptSpeakers.confirmedByUserId),
                            eq(
                                transcriptSpeakers.updatedAt,
                                transcriptSpeakers.createdAt,
                            ),
                        ),
                    );
            }
        }
        if (quick) {
            for (const item of items)
                if (!item.accepted && !deferredItems.has(item.id))
                    skip(item.id, "not_now", "Left for later");
        }
        if (!quick && rejected.length > 0) {
            await tx
                .insert(learnDismissals)
                .values(
                    rejected
                        .map((item) => ({
                            userId: run.scopeUserId,
                            itemId: run.itemId,
                            fingerprintHmac: item.fingerprintHmac,
                            // A new record the reviewer rejected is not
                            // proposed again on any recording; one merely left
                            // unticked, only not on this one.
                            scopeWide:
                                item.kind === "new_record" &&
                                item.rejectedOutright,
                        }))
                        // One order for every finish: the unique index makes
                        // two that dismiss the same things wait.
                        .sort((a, b) =>
                            a.fingerprintHmac < b.fingerprintHmac ? -1 : 1,
                        ),
                )
                .onConflictDoNothing();
        }
        // What became of each item, for the review to show once finished.
        // Every ticked item was either applied or skipped with a code.
        const skippedCode = new Map(
            skipped.map((entry) => [entry.itemId, entry.code]),
        );
        const byOutcome = new Map<ItemOutcome, string[]>();
        for (const item of items) {
            const outcome: ItemOutcome = !item.accepted
                ? quick || deferredItems.has(item.id)
                    ? "not_now"
                    : "rejected"
                : (skippedCode.get(item.id) ?? "applied");
            byOutcome.set(outcome, [
                ...(byOutcome.get(outcome) ?? []),
                item.id,
            ]);
        }
        for (const [outcome, ids] of byOutcome) {
            await tx
                .update(learnReviewItems)
                .set({ outcome })
                .where(inArray(learnReviewItems.id, ids));
        }
        await tx
            .update(learnRuns)
            .set({
                status: "finished",
                inputs: {
                    ...run.inputs,
                    confirmedRecords: createdRecords,
                },
                stats: {
                    ...run.stats,
                    applied,
                    skipped: skipped.length,
                    dismissed: quick ? 0 : rejected.length,
                },
                finishedAt: new Date(),
                updatedAt: new Date(),
            })
            .where(
                and(eq(learnRuns.id, run.id), eq(learnRuns.userId, run.userId)),
            );
        await bumpScopeInTx(tx, scopes);
        const correcting = isRecordingRun(latest)
            ? await queueCorrectionPassInTx(
                  tx,
                  {
                      ...run,
                      transcriptionId: latest.transcriptionId,
                  },
                  correctAfterLearn,
              )
            : false;
        if (quick && actorUserId === run.userId && quickPolicy?.skipTasks)
            await markTaskReviewInTx(
                tx,
                { itemId: run.itemId, userId: run.userId, view: run.view },
                "skipped",
            );
        const [savedSummary] =
            isRecordingRun(latest) &&
            ((run.stats?.fixed ?? 0) > 0 ||
                rows.some((row) => row.kind === "correction"))
                ? await tx
                      .select({
                          transcriptionId: aiEnhancements.transcriptionId,
                          inputFingerprint: aiEnhancements.inputFingerprint,
                      })
                      .from(aiEnhancements)
                      .where(
                          and(
                              eq(aiEnhancements.itemId, run.itemId),
                              eq(aiEnhancements.userId, run.userId),
                              eq(aiEnhancements.source, "riffado"),
                          ),
                      )
                      .limit(1)
                : [];
        const currentReading =
            savedSummary?.transcriptionId === latest.transcriptionId &&
            savedSummary?.inputFingerprint &&
            isRecordingRun(latest)
                ? await llmRendering(latest.transcriptionId, tx)
                : null;
        const savedReadingChanged =
            currentReading !== null &&
            currentReading.fingerprint !== savedSummary?.inputFingerprint;
        const preferred =
            isRecordingRun(latest) &&
            (correctionsApplied || savedReadingChanged)
                ? await readPreferredTranscriptInput(run.itemId, run.userId, tx)
                : null;
        await requestAdvanceInTx(tx, {
            itemId: run.itemId,
            userId: run.userId,
            view: run.view,
            reason:
                (preferred?.contentId === latest.transcriptionId &&
                    preferred?.contentRevision === latest.transcriptRevision) ||
                confirmedLanguageChanged
                    ? "summary-input-changed"
                    : "review-finished",
        });
        return {
            status: "finished",
            applied,
            dismissed: quick ? 0 : rejected.length,
            skipped,
            correcting,
            ...(confirmedLanguageChanged
                ? { confirmedLanguageChanged: true }
                : {}),
        };
    });
}

/** The current item profile determines what a quick exit can promise. */
export async function learnQuickFinishPolicy(
    access: RecordingViewContext,
    actorUserId: string,
): Promise<{ automaticSummary: boolean; skipTasks: boolean }> {
    const facts = await gatherFacts(
        access.recordingId,
        "private",
        access.ownerUserId,
    );
    const input = facts.phases.learn?.inputs ?? pipelineContent(facts);
    const generation = facts.generation + 1;
    const automaticSummary = planAdvance({
        ...facts,
        generation,
        summaryDueAt: null,
        learnRunOpen: false,
        learnRunInFlight: false,
        learnRunReadyForReview: false,
        phases: {
            ...facts.phases,
            ...(input && facts.phases.learn?.state !== "failed"
                ? {
                      learn: {
                          state: "done" as const,
                          reason: "released",
                          generation,
                          inputs: input,
                          at: facts.at,
                      },
                  }
                : {}),
        },
    }).actions.some((action) => action.type === "queueSummary");
    return {
        automaticSummary,
        skipTasks:
            actorUserId === access.ownerUserId &&
            automaticSummary &&
            facts.profile?.tasksEnabled === true,
    };
}

/**
 * Finish a ready run that asks the reviewer nothing: facts the Almanac
 * holds, and optional speaker rows nobody touched. The facts are linked and
 * the rows deferred, authorization rechecked under the finish locks. False
 * when something waits for a decision, or the run is another actor's.
 */
export async function finishKnownFactsOnly(
    runId: string,
    actorUserId: string,
): Promise<boolean> {
    const [run] = await db
        .select()
        .from(learnRuns)
        .where(eq(learnRuns.id, runId))
        .limit(1);
    if (
        !run ||
        run.status !== "ready" ||
        (run.actorUserId ?? run.userId) !== actorUserId
    )
        return false;
    const rows = await db
        .select({
            id: learnReviewItems.id,
            kind: learnReviewItems.kind,
            version: learnReviewItems.version,
            decision: learnReviewItems.decision,
            payload: sql<unknown>`case when ${learnReviewItems.kind} in ('speaker', 'fact') then ${learnReviewItems.payload} else null end`,
        })
        .from(learnReviewItems)
        .where(
            and(
                eq(learnReviewItems.runId, runId),
                eq(learnReviewItems.userId, run.scopeUserId),
            ),
        );
    if (!rows.length) return false;
    const items = rows.map((row) => ({
        ...row,
        payload: decryptJsonField<unknown>(row.payload),
    }));
    const known = await factsKnownTo(db, run, items, await getOrgUserId());
    const asks = items.some((item) => {
        if (item.kind === "fact")
            return item.decision === "rejected" || known.get(item.id) !== true;
        // A speaker the reviewer began to answer is theirs to finish.
        if (item.kind === "speaker" && item.decision !== null) return true;
        return needsLearnReview(item);
    });
    if (asks) return false;
    try {
        const access = await requireRecordingView(
            actorUserId,
            run.itemId,
            run.view,
            { kinds: ["audio", "mail"] },
        );
        if (access.ownerUserId !== run.userId) return false;
        const result = await finishReview(access, actorUserId, {
            runId,
            versions: Object.fromEntries(
                rows.map((row) => [row.id, row.version]),
            ),
            actsForOrganization:
                run.view === "org" &&
                (await userCuratesOrganizationNow(actorUserId)),
        });
        return result.status === "finished";
    } catch (error) {
        if (error instanceof AppError) return false;
        throw error;
    }
}

/** Persist the first local field edit without changing the item's draft version. */
export async function touchLearnReview(
    access: RecordingViewContext,
    source?: ReviewSource,
): Promise<void> {
    const run = await latestRun(access, source);
    if (!run || run.status !== "ready") throw reviewNotFound();
    await db
        .update(learnRuns)
        .set({
            inputs: sql`coalesce(${learnRuns.inputs}, '{}'::jsonb) || ${JSON.stringify({ reviewChanged: true })}::jsonb`,
        })
        .where(
            and(
                eq(learnRuns.id, run.id),
                eq(learnRuns.userId, access.ownerUserId),
                eq(learnRuns.status, "ready"),
            ),
        );
}
