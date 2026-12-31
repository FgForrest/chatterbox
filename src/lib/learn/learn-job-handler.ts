import type { PipelineJobResult, StepOutcome } from "@/lib/pipeline/outcome";
/**
 * Running a Learn run (job kind `learn.run`): read the transcript the run
 * was started on, find what it says through the run's scopes, validate
 * the answer against the run, and store what holds as review items for a
 * person to decide on. Nothing here changes knowledge: the review does.
 *
 * The run goes nowhere when it no longer should: a changed transcript
 * supersedes it; a recording that was shared, withdrawn or deleted since,
 * so that the actor may no longer change it in the run's view, cancels it.
 * Both are checked again under the recording lock where the items are
 * written. The provider is the actor's, who pays; path 2 (no tools) until
 * the bridge path lands (Task 3.6).
 */

import { and, asc, eq, inArray, ne, or, sql } from "drizzle-orm";
import { db } from "@/db";
import {
    listLearnNameSightings,
    lockLearnNamesInTx,
    writeLearnNameMemoryInTx,
} from "@/db/queries/learn-seen-names";
import { recentLearnSpeakers } from "@/db/queries/learn-speaker-history";
import {
    chatterItems,
    knowledgeScopeGenerations,
    knowledgeVocabularyVersion,
    learnDismissals,
    learnReviewItems,
    learnRuns,
    mailContents,
    mailLearnedParts,
    mailParticipants,
    people,
    recordings,
    transcriptions,
    transcriptSpeakerRejections,
    transcriptSpeakers,
    users,
} from "@/db/schema";
import { userCuratesOrganizationNow } from "@/lib/authz/curator";
import { readItemContent } from "@/lib/content/read-item-content";
import type { ContentParticipant, ContentSegment } from "@/lib/content/types";
import { retryOnDeadlock } from "@/lib/deadlock-retry";
import { encryptJsonField } from "@/lib/encryption/fields";
import { env } from "@/lib/env";
import { AppError, ErrorCode } from "@/lib/errors";
import { itemScopeAlmanacUsage } from "@/lib/folders/item-scope";
import { translatedSourceMessage } from "@/lib/i18n/messages";
import {
    type MeetingRoster,
    resolveMeetingRoster,
} from "@/lib/integrations/google/meeting-roster";
import { nudge } from "@/lib/jobs/nudge";
import { isRetryableError } from "@/lib/jobs/retryable";
import type { JobHandler, JobResult } from "@/lib/jobs/types";
import { insertSuggestionsInTx } from "@/lib/knowledge/attribution";
import { listCorrections } from "@/lib/knowledge/corrections";
import { nodeKey } from "@/lib/knowledge/fact-rules";
import { objectKeyOf } from "@/lib/knowledge/facts";
import {
    knowledgeView,
    readKnowledgeInTx,
} from "@/lib/knowledge/knowledge-loader";
import { domainLookupHash } from "@/lib/knowledge/lookup-hash";
import { lockOrgPeopleShared } from "@/lib/knowledge/org-people";
import { findPersonByEmail } from "@/lib/knowledge/people";
import { rejectedThingNames } from "@/lib/knowledge/rejected-things";
import { readableScopes } from "@/lib/knowledge/scope";
import { learnGuessRowId } from "@/lib/knowledge/speaker-label-rules";
import { detectLanguage } from "@/lib/knowledge/stemming/detect-language";
import { vocabularyVisibleTo } from "@/lib/knowledge/vocabulary";
import { releaseAutoLearnHold } from "@/lib/learn/auto-learn";
import {
    isAutomaticCorrection,
    writeAutomaticCorrectionsInTx,
} from "@/lib/learn/automatic-corrections";
import { learnChatClients } from "@/lib/learn/chat-clients";
import { readSummaryCorrectionBlocker } from "@/lib/learn/correction-liveness";
import { queueCorrectionPassInTx } from "@/lib/learn/correction-pass-queue";
import { isFinalLearnError } from "@/lib/learn/errors";
import { learnFingerprintHmac } from "@/lib/learn/fingerprint-hmac";
import { learnLanguageCandidate } from "@/lib/learn/language";
import {
    failLearnRunAfterTerminalJob,
    LEARN_JOB_KIND,
    LEARN_MAX_ATTEMPTS,
    type LearnJobPayload,
    parseLearnJobPayload,
} from "@/lib/learn/learn-job";
import {
    combineMailParticipantProposals,
    type MailReviewCandidate,
    mailCandidates,
    mailParticipantDismissal,
    participantProposals,
} from "@/lib/learn/mail-candidates";
import { mailLearnParts } from "@/lib/learn/mail-parts";
import {
    cleanNewPersonName,
    type NewRecordName,
    newRecordNameIdentity,
} from "@/lib/learn/new-record-names";
import { recordNameKey } from "@/lib/learn/new-refs";
import type { LearnObject } from "@/lib/learn/output";
import { chooseLearnPath } from "@/lib/learn/provider";
import { learnRelationTypes } from "@/lib/learn/relations";
import { finishKnownFactsOnly } from "@/lib/learn/review";
import { resolveLearnReviewLocale } from "@/lib/learn/review-language";
import {
    isUnmentionedSpeaker,
    needsLearnReview,
} from "@/lib/learn/review-policy";
import { runBridgePass } from "@/lib/learn/run-bridge";
import {
    type LearnEntityTypeChoice,
    runFallbackPass,
} from "@/lib/learn/run-fallback";
import { issueLearnRunToken } from "@/lib/learn/run-token";
import { speakerPromptContext } from "@/lib/learn/speaker-prompt-context";
import { refreshSummaryAfterCorrections } from "@/lib/learn/summary-refresh";
import { findEntities, type LearnToolContext } from "@/lib/learn/tools";
import {
    currentFactKey,
    factKey,
    type LearnRunFrame,
    prepareSpeakerCandidateAttachment,
    type ReviewCandidate,
    validateLearnOutput,
} from "@/lib/learn/validate";
import type { NewRecordSighting } from "@/lib/learn/validate-new-records";
import { maskedContentForModel } from "@/lib/mail/redact";
import {
    agendaLearnEvent,
    agendaPlanBlock,
    loadRecordingAgenda,
} from "@/lib/meetings/pipeline-context";
import { getOrgUserId } from "@/lib/org/config";
import { requestAdvanceInTx } from "@/lib/pipeline/trigger";
import { BUILTIN_PROMPTS_VERSION } from "@/lib/profiles/prompts";
import {
    loadItemProfileRevision,
    type ResolvedItemProfile,
    resolveItemProfile,
} from "@/lib/profiles/resolve";
import type { ProviderPin } from "@/lib/profiles/settings";
import { readConfirmedLanguage } from "@/lib/recordings/read-language";
import { notifyItemChanged } from "@/lib/sharing/notify";
import {
    type contentWriterRefusal,
    contentWriterScope,
    sharingOrgUserId,
} from "@/lib/sharing/writer";
import { readPreferredTranscriptInput } from "@/lib/transcription/read-source";
import { readTranscriptTurns } from "@/lib/transcription/read-turns";
import "@/lib/learn/review-message-catalog";

/**
 * Knowledge lookups one run may make: room for every distinct mention of a
 * long recording (up to 40 a window, four windows for about two hours),
 * and for two other forms of each (`runFallbackPass` keeps the later
 * windows' share). The pilot's 60 ran
 * out on every recording over half an hour, and the later windows were
 * adjudicated knowing nothing.
 */
const TOOL_BUDGET = 480;
/**
 * How often a run validates again when what it validated against changed
 * before the items were written. The last time it validates under the locks
 * it writes under instead, and pre-ticks only the recorder and the language.
 */
const FENCE_ATTEMPTS = 3;

class LearnFrameStale extends Error {}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
/** What a frame is read through: the pool, or the transaction that stores. */
type FrameSource = { tx?: Tx };

async function commitLearnFrame<T>(write: (tx: Tx) => Promise<T>) {
    try {
        return await retryOnDeadlock(() => db.transaction(write));
    } catch (error) {
        if (error instanceof LearnFrameStale) {
            return { status: "stale" as const, items: 0 };
        }
        throw error;
    }
}

/** Any run: on a recording, or on a mail (no transcript). */
type AnyRun = typeof learnRuns.$inferSelect;

async function newRecordMemory(
    run: AnyRun,
    candidates: readonly NewRecordName[],
    { tx }: FrameSource,
): Promise<LearnRunFrame["newRecordMemory"]> {
    return {
        itemId: run.itemId,
        sightings: await listLearnNameSightings(
            run.scopeUserId,
            run.itemId,
            run.view,
            candidates,
            tx,
        ),
    };
}

async function rememberNewRecordsInTx(
    tx: Tx,
    run: AnyRun,
    names: readonly NewRecordName[],
    witnesses: readonly NewRecordSighting[],
) {
    const time = new Date().toISOString();
    const distinct = new Map(
        names.map((name) => [newRecordNameIdentity(name), name]),
    );
    const current = await writeLearnNameMemoryInTx(
        tx,
        run.scopeUserId,
        run.view,
        [...distinct.values()].map(({ kind, typeKey, name }) => ({
            kind,
            typeKey,
            name,
            itemSources: {
                [run.itemId]: {
                    [run.view]: { firstSeenAt: time, lastSeenAt: time },
                },
            },
        })),
        witnesses,
    );
    if (!current) throw new LearnFrameStale();
}

function mailParticipantFingerprint(address: string): string {
    return JSON.stringify([
        "participant",
        domainLookupHash("mail-participant", address),
    ]);
}

/** A run on a recording: it read one of its transcripts. */
type RunRow = AnyRun & { transcriptionId: string };

function isRecordingRun(run: typeof learnRuns.$inferSelect): run is RunRow {
    return run.transcriptionId !== null;
}

/**
 * What a person rejected that a run in their scope must not propose again:
 * on this recording, and new records on any.
 */
function dismissalsFor(run: AnyRun) {
    return and(
        eq(learnDismissals.userId, run.scopeUserId),
        or(
            eq(learnDismissals.itemId, run.itemId),
            eq(learnDismissals.scopeWide, true),
        ),
    );
}
type Outcome =
    | "ready"
    | "finished"
    | "superseded"
    | "cancelled"
    | "failed"
    | "queued";

/**
 * Leave the run this attempt claimed: only while it is still `running`, so
 * a status someone else set meanwhile (superseded by a rewrite, cancelled,
 * or claimed again by a later attempt) is never overwritten.
 */
async function setStatus(
    runId: string,
    status: Outcome,
    extra: Partial<typeof learnRuns.$inferInsert> = {},
): Promise<void> {
    const advance = await db.transaction(async (tx) => {
        const [updated] = await tx
            .update(learnRuns)
            .set({ status, updatedAt: new Date(), ...extra })
            .where(
                and(eq(learnRuns.id, runId), eq(learnRuns.status, "running")),
            )
            .returning({
                itemId: learnRuns.itemId,
                userId: learnRuns.userId,
                view: learnRuns.view,
            });
        if (!updated || status === "queued") return null;
        return requestAdvanceInTx(tx, {
            itemId: updated.itemId,
            userId: updated.userId,
            view: updated.view,
            reason: "learn-settled",
        });
    });
    if (advance) nudge();
}

/** The actor's chat provider, as the Learn pass talks to it. */
function chatFor(run: AnyRun, signal: AbortSignal, pin: ProviderPin | null) {
    return learnChatClients({
        actorUserId: run.actorUserId ?? "",
        recordingId: run.itemId,
        ownerUserId: run.userId,
        operation: "learn",
        schemaName: "learn_output",
        signal,
        pin,
    });
}

/**
 * Whether the actor may still change the recording in the run's view: the
 * writer rule, and the view the run was started in. On the Organization
 * view the actor must still act for the Organization: the organization
 * account, or a curator whose verified access still holds `org.curate`
 * (`curates`, decided by the caller before any transaction; a revoked
 * curator's queued run writes nothing). `orgUserId` is resolved by the
 * caller, outside any transaction (`sharingOrgUserId`).
 */
export async function mayStillRun(
    run: Pick<RunRow, "actorUserId" | "itemId" | "userId" | "view">,
    orgUserId: string | null,
    executor?: Parameters<typeof contentWriterRefusal>[0],
    curates?: boolean,
): Promise<boolean> {
    if (!run.actorUserId) return false;
    const actsForOrganization =
        run.view === "org"
            ? (curates ?? (await userCuratesOrganizationNow(run.actorUserId)))
            : false;
    const { refusal, scopeUserId } = await contentWriterScope(executor, {
        recordingId: run.itemId,
        ownerUserId: run.userId,
        actorUserId: run.actorUserId,
        orgUserId,
        actsForOrganization,
    });
    if (refusal) return false;
    return run.view === "private"
        ? run.actorUserId === run.userId && scopeUserId === run.userId
        : orgUserId !== null &&
              scopeUserId === orgUserId &&
              (run.actorUserId === run.userId || actsForOrganization);
}

type Executor = Pick<typeof db, "select">;

/**
 * What a validation depended on, as one comparable value: the generations
 * of the scopes the run reads, the vocabulary's version, the answers given
 * on the transcript's speakers and the recording's dismissals. Read before
 * the frame, and again under the locks the items are written under: when
 * the two differ, the frame may be stale (an entity deleted, an alias taken
 * back, a speaker answered) and the run validates again.
 */
async function fenceOf(
    executor: Executor,
    run: AnyRun,
    orgUserId: string | null,
    { lock }: { lock?: "share" | "update" } = {},
): Promise<string> {
    const scopes = readableScopes(
        {
            kind: "recording",
            ownerUserId: run.userId,
            shared: run.view === "org",
        },
        orgUserId,
    );
    // Under the write, the counters are held for share: a change that has
    // bumped them and not yet committed is waited for, and then seen. In
    // the order writers take them (the vocabulary's version first, the
    // scope generations last), so the two never wait on each other. A run
    // that will bump them itself takes them for update at once: two runs of
    // one scope raising a shared hold would deadlock.
    const versioned = executor
        .select({ version: knowledgeVocabularyVersion.version })
        .from(knowledgeVocabularyVersion)
        .where(eq(knowledgeVocabularyVersion.id, 1));
    const [vocabulary] = await (lock ? versioned.for("share") : versioned);
    const generations = new Map(scopes.map((scope) => [scope, 0]));
    const counted = executor
        .select({
            userId: knowledgeScopeGenerations.userId,
            generation: knowledgeScopeGenerations.generation,
        })
        .from(knowledgeScopeGenerations)
        .where(inArray(knowledgeScopeGenerations.userId, scopes))
        // The order `bumpScopeInTx` sorts in (code units), whatever the
        // database's collation.
        .orderBy(sql`${knowledgeScopeGenerations.userId} collate "C"`);
    for (const row of await (lock ? counted.for(lock) : counted)) {
        generations.set(row.userId, row.generation);
    }
    // A mail has no speakers to answer: its participants are known by
    // address when the mail is stored.
    const answered = run.transcriptionId
        ? await executor
              .select({
                  label: transcriptSpeakers.label,
                  personId: transcriptSpeakers.personId,
                  status: transcriptSpeakers.status,
                  markedUnknown: transcriptSpeakers.markedUnknown,
              })
              .from(transcriptSpeakers)
              .where(
                  eq(transcriptSpeakers.transcriptionId, run.transcriptionId),
              )
              .orderBy(asc(transcriptSpeakers.label))
        : [];
    const rejected = run.transcriptionId
        ? await executor
              .select({
                  label: transcriptSpeakerRejections.label,
                  personId: transcriptSpeakerRejections.personId,
              })
              .from(transcriptSpeakerRejections)
              .where(
                  and(
                      eq(
                          transcriptSpeakerRejections.transcriptionId,
                          run.transcriptionId,
                      ),
                      eq(transcriptSpeakerRejections.userId, run.userId),
                  ),
              )
              .orderBy(
                  asc(transcriptSpeakerRejections.label),
                  asc(transcriptSpeakerRejections.personId),
              )
        : [];
    const dismissed = await executor
        .select({ hmac: learnDismissals.fingerprintHmac })
        .from(learnDismissals)
        .where(dismissalsFor(run))
        .orderBy(asc(learnDismissals.fingerprintHmac));
    return JSON.stringify([
        [...generations.entries()].sort(),
        vocabulary?.version ?? 0,
        answered,
        rejected,
        dismissed.map((row) => row.hmac),
    ]);
}

/**
 * The fence, held until the transaction ends with the sightings of `names`:
 * what is read after it stays true for what the last pass stores.
 */
async function holdFrameInTx(
    tx: Tx,
    run: AnyRun,
    orgUserId: string | null,
    names: readonly NewRecordName[],
): Promise<string> {
    // The memory's rows before the scope generations, as an erasure takes them.
    await lockLearnNamesInTx(tx, run.scopeUserId, names);
    return fenceOf(tx, run, orgUserId, { lock: "share" });
}

/**
 * The person who made the recording: the record in the run's scopes that
 * carries the recording owner's account email. Null without one.
 */
async function recorderOf(
    run: RunRow,
    people: ReadonlyMap<string, { name: string }>,
    { tx }: FrameSource,
): Promise<{ personId: string; name: string } | null> {
    const [owner] = await (tx ?? db)
        .select({ email: users.email })
        .from(users)
        .where(eq(users.id, run.userId))
        .limit(1);
    if (!owner?.email) return null;
    const person = await findPersonByEmail(
        run.userId,
        owner.email,
        undefined,
        tx,
    );
    const known = person ? people.get(person.id) : undefined;
    return person && known ? { personId: person.id, name: known.name } : null;
}

/** What a run's scopes know, frozen now: what every frame is made of. */
async function knowledgeFrame(run: AnyRun, { tx }: FrameSource) {
    const shared = run.view === "org";
    const context = {
        kind: "recording",
        ownerUserId: run.userId,
        shared,
    } as const;
    const view = await (tx
        ? readKnowledgeInTx(tx, context)
        : knowledgeView(context));
    const vocabulary = await vocabularyVisibleTo(
        run.scopeUserId,
        { sharedOnly: shared },
        tx,
    );
    const dismissed = await (tx ?? db)
        .select({ hmac: learnDismissals.fingerprintHmac })
        .from(learnDismissals)
        .where(dismissalsFor(run));
    const people = new Map<string, { name: string; aliases: string[] }>();
    const entities = new Map<
        string,
        { typeKey: string; name: string; aliases: string[] }
    >();
    for (const item of view.items) {
        const aliases = item.names
            .filter((name) => name.kind === "alias")
            .map((name) => name.text);
        if (item.kind === "person") {
            people.set(item.id, { name: item.name, aliases });
        } else {
            entities.set(item.id, {
                typeKey: item.typeKey,
                name: item.name,
                aliases,
            });
        }
    }
    const literalKey = (literal: string) => objectKeyOf({ literal });
    // The run writes its own scope: the owner's on a private recording,
    // the Organization's on a shared one.
    const ownScope = shared ? "org" : "personal";
    const knownFacts = new Map<string, string>();
    const foreignFacts = new Set<string>();
    const currentFacts = new Map<
        string,
        { factId: string; object: LearnObject }
    >();
    for (const fact of view.facts) {
        const key = factKey(
            nodeKey(fact.subject),
            fact.relationKey,
            "literal" in fact.object
                ? literalKey(fact.object.literal)
                : nodeKey(fact.object),
        );
        if (fact.scope !== ownScope) {
            foreignFacts.add(key);
            continue;
        }
        knownFacts.set(key, fact.id);
        currentFacts.set(
            currentFactKey(nodeKey(fact.subject), fact.relationKey),
            { factId: fact.id, object: fact.object },
        );
    }
    return {
        people,
        entities,
        entityTypes: new Set(newThingTypes(vocabulary).map((type) => type.key)),
        relations: new Map(
            learnRelationTypes(vocabulary).map((relation) => [
                relation.key,
                relation,
            ]),
        ),
        knownFacts,
        foreignFacts,
        currentFacts,
        dismissed: new Set(dismissed.map((row) => row.hmac)),
        rejectedThings: await rejectedThingNames(tx ?? db, run.scopeUserId),
        fingerprintKey: learnFingerprintHmac,
        literalKey,
    };
}

/**
 * The roster's links to people as they are now: one merged away is the person
 * it was merged into, one gone leaves only the attendee's name.
 */
async function currentRoster(
    roster: MeetingRoster | null,
    known: LearnRunFrame["people"],
    { tx }: FrameSource,
): Promise<Pick<LearnRunFrame, "speakerCandidates" | "likelyRosterIds">> {
    const attendees = roster?.attendees ?? [];
    const likely = roster?.likelyPersonIds;
    const moved = [
        ...new Set([
            ...attendees.flatMap(({ personId }) => personId ?? []),
            ...(likely ?? []),
        ]),
    ].filter((id) => !known.has(id));
    if (moved.length === 0)
        return { speakerCandidates: attendees, likelyRosterIds: likely };
    const rows = await (tx ?? db)
        .select({ id: people.id, mergedIntoId: people.mergedIntoId })
        .from(people)
        .where(inArray(people.id, moved));
    const survivors = new Map(rows.map((row) => [row.id, row.mergedIntoId]));
    const current = (id: string) => {
        const now = known.has(id) ? id : survivors.get(id);
        return now && known.has(now) ? now : undefined;
    };
    return {
        speakerCandidates: attendees.map((attendee) => {
            if (!attendee.personId) return attendee;
            const personId = current(attendee.personId);
            return personId
                ? { ...attendee, personId }
                : { ...attendee, personId, matchedByEmail: undefined };
        }),
        likelyRosterIds: likely && [
            ...new Set(likely.flatMap((id) => current(id) ?? [])),
        ],
    };
}

/** Everything the validation needs to know of the run's scopes, frozen now. */
async function frameFor(
    run: RunRow,
    transcript: {
        revision: number;
        turns: NonNullable<ReturnType<typeof readTranscriptTurns>>;
        language: string | null;
    },
    source: FrameSource = {},
): Promise<LearnRunFrame> {
    const executor = source.tx ?? db;
    const known = await knowledgeFrame(run, source);
    const answered = await executor
        .select({
            label: transcriptSpeakers.label,
            personId: transcriptSpeakers.personId,
            status: transcriptSpeakers.status,
            markedUnknown: transcriptSpeakers.markedUnknown,
        })
        .from(transcriptSpeakers)
        .where(
            and(
                eq(transcriptSpeakers.transcriptionId, run.transcriptionId),
                eq(transcriptSpeakers.userId, run.userId),
            ),
        );
    const rejectedSpeakers = await executor
        .select({
            label: transcriptSpeakerRejections.label,
            personId: transcriptSpeakerRejections.personId,
        })
        .from(transcriptSpeakerRejections)
        .where(
            and(
                eq(
                    transcriptSpeakerRejections.transcriptionId,
                    run.transcriptionId,
                ),
                eq(transcriptSpeakerRejections.userId, run.userId),
            ),
        );
    const recorder = await recorderOf(run, known.people, source);
    return {
        ...known,
        revision: run.transcriptRevision,
        currentRevision: transcript.revision,
        transcriptKey: `${run.transcriptionId}@${run.transcriptRevision}`,
        turns: transcript.turns,
        language: transcript.language,
        answeredLabels: new Map(
            answered
                .filter(
                    (row) => row.status === "confirmed" || row.markedUnknown,
                )
                .map((row) => [
                    row.label,
                    row.markedUnknown ? null : row.personId,
                ]),
        ),
        rejectedSpeakers,
        recorderPersonId: recorder?.personId ?? null,
        // The words that already carry a confirmed correction, as everyone
        // reading the transcript in its view sees them.
        corrected: (
            await listCorrections(run.userId, run.transcriptionId, executor, {
                shared: run.view === "org",
            })
        ).map(({ turnIndex, charStart, charEnd }) => ({
            turnIndex,
            charStart,
            charEnd,
        })),
    };
}

/** The types a new thing may take: the scope's, but no adopted private one. */
function newThingTypes(
    vocabulary: Awaited<ReturnType<typeof vocabularyVisibleTo>>,
): LearnEntityTypeChoice[] {
    return vocabulary.entityTypes
        .filter((type) => type.key !== "person" && !type.adoptedAsKey)
        .map((type) => ({ key: type.key, label: type.label }));
}

function counts(
    items: readonly ReviewCandidate[],
    extra: Record<string, number>,
): Record<string, number> {
    const reviewable = items.filter((item) => !isUnmentionedSpeaker(item));
    const stats: Record<string, number> = {
        ...extra,
        items: reviewable.length,
    };
    for (const item of reviewable) {
        stats[`items_${item.kind}`] = (stats[`items_${item.kind}`] ?? 0) + 1;
    }
    return stats;
}

/**
 * Whatever a run ended with, short of waiting for its review, may release
 * the title, summary and topics automatic Learn held back (Task 5.5).
 */
async function settled(runId: string): Promise<void> {
    const [run] = await db
        .select({
            recordingId: learnRuns.itemId,
            status: learnRuns.status,
            userId: learnRuns.userId,
            view: learnRuns.view,
            transcriptionId: learnRuns.transcriptionId,
            transcriptRevision: learnRuns.transcriptRevision,
            stats: learnRuns.stats,
        })
        .from(learnRuns)
        .where(eq(learnRuns.id, runId));
    if (!run || run.status === "queued" || run.status === "running") return;
    const released = await releaseAutoLearnHold(run.recordingId);
    // A summary made before the run's own corrections is made again. A
    // waiting review or correction pass does it when it ends.
    if (
        !released &&
        run.status === "finished" &&
        run.transcriptionId &&
        (run.stats?.fixed ?? 0) > 0 &&
        !(await readSummaryCorrectionBlocker(
            db,
            run.recordingId,
            run.userId,
            await getOrgUserId(),
        ))
    ) {
        await refreshSummaryAfterCorrections({
            ownerUserId: run.userId,
            recordingId: run.recordingId,
            view: run.view,
            correctedInput: {
                contentId: run.transcriptionId,
                contentRevision: run.transcriptRevision,
            },
        });
    }
    // Lists show that the item waits for its review. A run that finished by itself applied what it knew.
    if (run.status === "ready" || run.status === "finished")
        await notifyItemChanged(run.recordingId);
}

export const learnJobHandler: JobHandler<LearnJobPayload> = {
    kind: LEARN_JOB_KIND,
    // One at a time: runs go to the same providers as summaries.
    concurrency: 1,
    maxAttempts: LEARN_MAX_ATTEMPTS,
    timeoutMs: 20 * 60 * 1000,
    backoff: { baseMs: 30_000, maxMs: 10 * 60_000, jitter: 0.3 },
    parsePayload: parseLearnJobPayload,

    async run(context): Promise<PipelineJobResult> {
        try {
            let result = await runLearnJob(context);
            if (
                (result.status === "ready" || result.skipped === "ready") &&
                (await finishKnownFactsOnly(
                    context.payload.runId,
                    context.userId,
                ))
            )
                result = { ...result, status: "finished", skipped: undefined };
            const outcome: StepOutcome =
                typeof result.skipped === "string"
                    ? { kind: "skipped", reason: result.skipped }
                    : result.status === "ready"
                      ? {
                            kind: "waiting",
                            reason: "review_pending",
                            waitingFor: { kind: "learnReview" },
                        }
                      : result.status === "finished"
                        ? { kind: "done", reason: "released" }
                        : {
                              kind: "skipped",
                              reason: String(result.status ?? "gone"),
                          };
            return { ...result, outcome };
        } finally {
            await settled(context.payload.runId).catch(() => undefined);
        }
    },
    async onTerminalFailure({ payload, userId, errorCode }): Promise<void> {
        const itemId = await failLearnRunAfterTerminalJob(
            payload.runId,
            userId,
            errorCode,
        );
        if (itemId) await releaseAutoLearnHold(itemId);
    },
};

async function runLearnJob({
    payload,
    attempt,
    maxAttempts,
    signal,
    reportProgress,
}: Parameters<JobHandler<LearnJobPayload>["run"]>[0]): Promise<JobResult> {
    const [run] = await db
        .select()
        .from(learnRuns)
        .where(eq(learnRuns.id, payload.runId));
    if (!run) return { skipped: "gone" };
    if (run.status !== "queued" && run.status !== "running") {
        return { skipped: run.status };
    }
    const profile = run.profileRevisionId
        ? await loadItemProfileRevision({
              itemId: run.itemId,
              ownerUserId: run.userId,
              actorUserId: run.actorUserId ?? run.userId,
              revisionId: run.profileRevisionId,
          })
        : await resolveItemProfile(
              run.itemId,
              run.view,
              run.userId,
              run.actorUserId ?? run.userId,
          );
    if (!isRecordingRun(run)) {
        if (await isMailItem(run)) {
            return runMailLearnJob(
                run,
                {
                    attempt,
                    maxAttempts,
                    signal,
                    reportProgress,
                },
                profile,
            );
        }
        await db.transaction(async (tx) => {
            await tx
                .update(learnRuns)
                .set({ status: "cancelled", updatedAt: new Date() })
                .where(eq(learnRuns.id, run.id));
            await requestAdvanceInTx(tx, {
                itemId: run.itemId,
                userId: run.userId,
                view: run.view,
                reason: "learn-settled",
            });
        });
        nudge();
        return { skipped: "unsupported kind" };
    }
    const claimed = await db
        .update(learnRuns)
        .set({
            status: "running",
            startedAt: new Date(),
            updatedAt: new Date(),
            // Each attempt looks things up afresh: what an earlier attempt's
            // model spent does not count against this one.
            stats: sql`coalesce(${learnRuns.stats}, '{}'::jsonb) - 'tool_calls'`,
        })
        .where(
            and(
                eq(learnRuns.id, run.id),
                inArray(learnRuns.status, ["queued", "running"]),
            ),
        )
        .returning({ id: learnRuns.id });
    if (claimed.length === 0) return { skipped: "claimed" };

    try {
        const [transcript] = await db
            .select()
            .from(transcriptions)
            .where(eq(transcriptions.id, run.transcriptionId));
        if (!transcript) {
            await setStatus(run.id, "cancelled");
            return { skipped: "gone" };
        }
        if (transcript.revision !== run.transcriptRevision) {
            await setStatus(run.id, "superseded");
            return { skipped: "superseded" };
        }
        const orgUserId = await sharingOrgUserId();
        if (!(await mayStillRun(run, orgUserId))) {
            await setStatus(run.id, "cancelled");
            return { skipped: "not allowed" };
        }
        const turns = readTranscriptTurns(transcript);
        if (!turns?.length) {
            await setStatus(run.id, "cancelled");
            return { skipped: "untimed" };
        }

        const shared = run.view === "org";
        const confirmedLanguage = await readConfirmedLanguage(
            run.userId,
            run.itemId,
        );
        const contentLanguage =
            confirmedLanguage ?? transcript.detectedLanguage;
        const tools: LearnToolContext = {
            read: {
                kind: "recording",
                ownerUserId: run.userId,
                actorUserId: run.actorUserId ?? run.userId,
                shared,
            },
            budget: { remaining: TOOL_BUDGET },
            language: contentLanguage,
        };
        const vocabulary = await vocabularyVisibleTo(run.scopeUserId, {
            sharedOnly: shared,
        });
        const relations = learnRelationTypes(vocabulary);
        const entityTypes = newThingTypes(vocabulary);
        const frameBefore = await frameFor(run, {
            revision: transcript.revision,
            turns,
            language: contentLanguage,
        });
        const labels = [...new Set(turns.map((turn) => turn.speaker))];
        const { chat, bridge, provider, baseUrl, model, payerUserId } =
            await chatFor(run, signal, profile.settings.steps.learn.provider);
        const mayChooseEvent =
            run.view === "private" && run.actorUserId === run.userId;
        const agenda = await loadRecordingAgenda(
            run.actorUserId ?? run.userId,
            run.itemId,
            {
                authoredByUserId: run.userId,
                organizationOnly: run.view === "org",
            },
        );
        const agendaPlan = agenda
            ? agendaPlanBlock({ ...agenda, tasks: [] })
            : undefined;
        const storedEventId =
            typeof run.inputs?.calendarEventId === "string"
                ? run.inputs.calendarEventId
                : undefined;
        const storedAutoSelected =
            run.inputs?.calendarEventAutoSelected === true;
        const chosenEventId = mayChooseEvent
            ? (payload.calendarEventId ??
              (!storedAutoSelected ? storedEventId : undefined))
            : undefined;
        const selectedEventId = agendaLearnEvent(
            chosenEventId,
            agenda?.calendarEventId,
            mayChooseEvent || storedAutoSelected ? storedEventId : undefined,
        );
        const eventAutoSelected =
            selectedEventId === undefined ||
            (chosenEventId === undefined && storedAutoSelected);
        const roster = await resolveMeetingRoster({
            ownerUserId: run.userId,
            itemId: run.itemId,
            shared,
            calendarEventId: selectedEventId,
            includeLikelyPeople: true,
        });
        await db
            .update(learnRuns)
            .set({
                profileRevisionId: profile.revisionId,
                builtinPromptsVersion: BUILTIN_PROMPTS_VERSION,
                payerUserId,
                inputs: {
                    ...run.inputs,
                    calendarEventId: roster?.eventId ?? selectedEventId ?? "",
                    calendarEventAutoSelected: eventAutoSelected,
                    contentId: transcript.id,
                    contentRevision: transcript.revision,
                },
                updatedAt: new Date(),
            })
            .where(eq(learnRuns.id, run.id));
        // Path 1: the bridge's CLI looks things up itself over MCP;
        // anything else takes the fallback, which looks up for it.
        const path = chooseLearnPath(
            { provider, baseUrl },
            { mcpUrl: env.LEARN_MCP_URL, bridgeUrl: env.LEARN_BRIDGE_URL },
        );
        if (path === "fallback") {
            tools.scopeUsage = await itemScopeAlmanacUsage(
                run.itemId,
                run.view,
                run.userId,
            );
        }
        const unnamedLabels = labels.filter(
            (label) => !frameBefore.answeredLabels.has(label),
        );
        // Who made the recording, unless a label already names them.
        const recorderId = frameBefore.recorderPersonId;
        const recorderName = recorderId
            ? frameBefore.people.get(recorderId)?.name
            : undefined;
        const recorder =
            recorderId &&
            recorderName &&
            ![...frameBefore.answeredLabels.values()].includes(recorderId)
                ? { personId: recorderId, name: recorderName }
                : null;
        const speakerCandidates = roster?.attendees ?? [];
        const facts = (await knowledgeView(tools.read)).facts;
        const promptContext = (personIds: readonly string[] = []) =>
            speakerPromptContext(
                { ...frameBefore, speakerCandidates },
                facts,
                personIds,
            );
        const { knownPeople, answeredSpeakers, knownFacts } = promptContext();
        const inferredLanguage =
            contentLanguage ??
            detectLanguage(turns.map((turn) => turn.text).join("\n"));
        const reviewLocale = await resolveLearnReviewLocale(
            db,
            run,
            inferredLanguage,
        );
        reportProgress({ phase: "reading" });
        const pass =
            path === "bridge"
                ? await runBridgePass({
                      chat: bridge,
                      token: issueLearnRunToken(run.id),
                      turns,
                      language: contentLanguage,
                      reviewLocale,
                      relations,
                      entityTypes,
                      unnamedLabels,
                      recorder,
                      knownPeople,
                      answeredSpeakers,
                      knownFacts,
                      agendaPlan,
                      ...(speakerCandidates.length > 0
                          ? { speakerCandidates }
                          : {}),
                      signal,
                  })
                : await runFallbackPass({
                      chat,
                      lookup: {
                          findEntities: (query) => findEntities(tools, query),
                      },
                      speakerContext: promptContext,
                      lookupBudget: TOOL_BUDGET,
                      turns,
                      language: contentLanguage,
                      reviewLocale,
                      relations,
                      entityTypes,
                      unnamedLabels,
                      recorder,
                      knownPeople,
                      answeredSpeakers,
                      knownFacts,
                      agendaPlan,
                      ...(speakerCandidates.length > 0
                          ? { speakerCandidates }
                          : {}),
                      signal,
                  });
        reportProgress({ phase: "checking" });
        const organization = run.view === "org";
        const recentSpeakers = organization
            ? undefined
            : await recentLearnSpeakers(run.userId, run.itemId, run.createdAt);

        // Validated against the knowledge as it is now; written under the
        // recording and transcript locks, with the revision, the writer
        // rule and the run's own status checked once more, and validated
        // again when what the validation read moved meanwhile.
        const baseStats = {
            calls: pass.calls,
            lookups: pass.lookups,
            windows: pass.windows,
            repairs: pass.repairs,
            // A window whose answer was never the shape is lost: said,
            // not hidden behind a run that merely found nothing.
            ...(pass.failedWindows > 0
                ? { failed_windows: pass.failedWindows }
                : {}),
        };
        for (let fenceAttempt = 1; ; fenceAttempt++) {
            const lastAttempt = fenceAttempt >= FENCE_ATTEMPTS;
            const fence = await fenceOf(db, run, orgUserId);
            const prepare = async (source: FrameSource = {}) => {
                const frame = await frameFor(
                    run,
                    {
                        revision: transcript.revision,
                        turns,
                        language: contentLanguage,
                    },
                    source,
                );
                const validationFrame = {
                    ...frame,
                    newRecordMemory: await newRecordMemory(
                        run,
                        pass.output.newRecords,
                        source,
                    ),
                    ...(await currentRoster(roster, frame.people, source)),
                    reviewLocale,
                    inferredLanguage,
                };
                const validated = validateLearnOutput(
                    pass.output,
                    validationFrame,
                    {
                        rankSpeakers: false,
                    },
                );
                for (const [reason, count] of Object.entries(
                    roster?.dropped ?? {},
                )) {
                    if (
                        reason === "ambiguousName" ||
                        reason === "conflicting"
                    ) {
                        validated.dropped[reason] =
                            (validated.dropped[reason] ?? 0) + count;
                    }
                }
                const languageItem = learnLanguageCandidate(
                    pass.output.language,
                    transcript.detectedLanguage,
                    confirmedLanguage,
                );
                const showLanguage =
                    languageItem &&
                    !frame.dismissed.has(
                        learnFingerprintHmac(languageItem.fingerprint),
                    );
                const defaults: ReviewCandidate[] = lastAttempt
                    ? validated.items.map((item) =>
                          item.kind === "language" || item.kind === "speaker"
                              ? item
                              : { ...item, preTicked: false },
                      )
                    : validated.items;
                const preparedItems = showLanguage
                    ? [languageItem, ...defaults]
                    : defaults;
                const attachCandidates =
                    preparedItems.some(needsLearnReview) &&
                    preparedItems.some((item) => item.kind === "speaker")
                        ? prepareSpeakerCandidateAttachment(validationFrame)
                        : undefined;
                return { validated, defaults, preparedItems, attachCandidates };
            };
            let prepared = await prepare();
            // Decided before the transaction: it may ask the identity
            // provider, which no transaction waits on.
            const curatesNow =
                run.view === "org" && run.actorUserId
                    ? await userCuratesOrganizationNow(run.actorUserId)
                    : false;
            const outcome = await commitLearnFrame(async (tx) => {
                await lockOrgPeopleShared(tx);
                const [currentRecording] = await tx
                    .select({
                        id: recordings.id,
                        confirmedLanguage: recordings.confirmedLanguage,
                    })
                    .from(recordings)
                    .where(
                        and(
                            eq(recordings.id, run.itemId),
                            eq(recordings.userId, run.userId),
                        ),
                    )
                    .for("share");
                const [current] = await tx
                    .select({ revision: transcriptions.revision })
                    .from(transcriptions)
                    .where(
                        and(
                            eq(transcriptions.id, run.transcriptionId),
                            eq(transcriptions.userId, run.userId),
                        ),
                    )
                    .for("update");
                const [still] = await tx
                    .select({ status: learnRuns.status })
                    .from(learnRuns)
                    .where(eq(learnRuns.id, run.id))
                    .for("update");
                if (!current || still?.status !== "running") {
                    return { status: "cancelled" as const, items: 0 };
                }
                const itemsToStore = () =>
                    currentRecording?.confirmedLanguage
                        ? prepared.defaults
                        : prepared.preparedItems;
                let items = itemsToStore();
                const finish = async (
                    status: "ready" | "finished" | "superseded" | "cancelled",
                    fixed = 0,
                ) => {
                    const stats = counts(items, {
                        ...baseStats,
                        ...(fenceAttempt > 1
                            ? { fence_retries: fenceAttempt - 1 }
                            : {}),
                        ...(fixed > 0 ? { fixed } : {}),
                        ...Object.fromEntries(
                            Object.entries(prepared.validated.dropped).map(
                                ([reason, n]) => [`dropped_${reason}`, n ?? 0],
                            ),
                        ),
                    });
                    await tx
                        .update(learnRuns)
                        .set({
                            status,
                            path,
                            provider,
                            model,
                            // Merged: the MCP route counts its tool
                            // calls on the same row.
                            stats: sql`coalesce(${learnRuns.stats}, '{}'::jsonb) || ${JSON.stringify(stats)}::jsonb`,
                            finishedAt: status === "ready" ? null : new Date(),
                            updatedAt: new Date(),
                        })
                        .where(eq(learnRuns.id, run.id));
                    // Words corrected now let a summary that read them be
                    // made again, as the correction pass's fixes do. With a
                    // review open, its finish does.
                    const preferred =
                        fixed > 0 && status === "finished"
                            ? await readPreferredTranscriptInput(
                                  run.itemId,
                                  run.userId,
                                  tx,
                              )
                            : null;
                    await requestAdvanceInTx(tx, {
                        itemId: run.itemId,
                        userId: run.userId,
                        view: run.view,
                        reason:
                            preferred?.contentId === run.transcriptionId &&
                            preferred.contentRevision === run.transcriptRevision
                                ? "summary-input-changed"
                                : "learn-settled",
                    });
                    return stats;
                };
                if (
                    prepared.validated.superseded ||
                    current.revision !== run.transcriptRevision
                ) {
                    await finish("superseded");
                    return { status: "superseded" as const, items: 0 };
                }
                if (!(await mayStillRun(run, orgUserId, tx, curatesNow))) {
                    await finish("cancelled");
                    return { status: "cancelled" as const, items: 0 };
                }
                if (
                    lastAttempt &&
                    (await holdFrameInTx(tx, run, orgUserId, [
                        ...pass.output.newRecords,
                        ...prepared.validated.seenNewRecords,
                        ...prepared.validated.recurrenceSightings,
                    ])) !== fence
                ) {
                    prepared = await prepare({ tx });
                    items = itemsToStore();
                }
                await rememberNewRecordsInTx(
                    tx,
                    run,
                    prepared.validated.seenNewRecords,
                    prepared.validated.recurrenceSightings,
                );
                // Not on knowledge that kept moving: those are asked about.
                const automatic = lastAttempt
                    ? []
                    : items.filter(isAutomaticCorrection);
                if (
                    !lastAttempt &&
                    (await fenceOf(tx, run, orgUserId, {
                        lock: automatic.length > 0 ? "update" : "share",
                    })) !== fence
                ) {
                    throw new LearnFrameStale();
                }
                const { written: fixed, taken } =
                    await writeAutomaticCorrectionsInTx(
                        tx,
                        run,
                        turns,
                        automatic,
                    );
                items = items.filter((item) => !taken.has(item));
                if (!items.some(needsLearnReview)) {
                    items = items.filter((item) => !isUnmentionedSpeaker(item));
                } else if (prepared.attachCandidates) {
                    prepared.attachCandidates(
                        items,
                        organization
                            ? await recentLearnSpeakers(
                                  run.userId,
                                  run.itemId,
                                  run.createdAt,
                                  run.scopeUserId,
                                  tx,
                              )
                            : recentSpeakers,
                    );
                }
                await tx
                    .delete(transcriptSpeakers)
                    .where(
                        and(
                            eq(transcriptSpeakers.userId, run.userId),
                            eq(
                                transcriptSpeakers.transcriptionId,
                                run.transcriptionId,
                            ),
                            eq(transcriptSpeakers.status, "suggested"),
                            inArray(transcriptSpeakers.source, [
                                "llm",
                                "calendar",
                                "meet",
                            ]),
                        ),
                    );
                if (items.length > 0) {
                    await insertSuggestionsInTx(tx, {
                        userId: run.userId,
                        transcriptionId: run.transcriptionId,
                        rows: items.flatMap((item) =>
                            item.kind === "speaker" &&
                            item.payload.personId &&
                            item.payload.guess
                                ? [
                                      {
                                          id: learnGuessRowId(
                                              run.id,
                                              item.payload.label,
                                          ),
                                          label: item.payload.label,
                                          personId: item.payload.personId,
                                          source:
                                              item.payload.source ===
                                                  "calendar" ||
                                              item.payload.source === "meet"
                                                  ? item.payload.source
                                                  : "llm",
                                          confidence: Math.min(
                                              0.49,
                                              item.payload.guess.confidence,
                                          ),
                                          evidenceStartMs:
                                              item.payload.evidenceMs[0] ??
                                              null,
                                      },
                                  ]
                                : [],
                        ),
                    });
                    await tx.insert(learnReviewItems).values(
                        items.map((item) => ({
                            runId: run.id,
                            userId: run.scopeUserId,
                            kind: item.kind,
                            fingerprintHmac: learnFingerprintHmac(
                                item.fingerprint,
                            ),
                            payload: encryptJsonField(item.payload),
                            preTicked: item.preTicked,
                            dependsOnLabel:
                                "dependsOnLabel" in item
                                    ? (item.dependsOnLabel ?? null)
                                    : null,
                        })),
                    );
                }
                // An empty run says "nothing new found" and counts as
                // finished.
                const status =
                    items.length > 0
                        ? ("ready" as const)
                        : ("finished" as const);
                const stats = await finish(status, fixed);
                // Nothing to review: the transcript is read again now.
                const correcting =
                    status === "finished" &&
                    (await queueCorrectionPassInTx(
                        tx,
                        run,
                        profile.settings.steps.learn.correctAfterLearn,
                    ));
                return { status, items: stats.items, correcting };
            });
            if (outcome.status === "stale") continue;
            nudge();
            return { status: outcome.status, items: outcome.items };
        }
    } catch (caught) {
        // Final for Learn (lookups spent, no usable answer): no retry.
        const error = isFinalLearnError(caught)
            ? new AppError(
                  ErrorCode.AI_PROVIDER_API_ERROR,
                  caught instanceof Error ? caught.message : "Learn failed",
                  502,
              )
            : caught;
        // Retried by the queue when worth it: the run waits for it.
        const retrying = attempt < maxAttempts && isRetryableError(error);
        await setStatus(
            run.id,
            retrying ? "queued" : "failed",
            retrying
                ? {}
                : {
                      errorCode:
                          error instanceof AppError
                              ? error.code
                              : ErrorCode.INTERNAL_ERROR,
                      finishedAt: new Date(),
                  },
        );
        throw error;
    }
}

/** Whether a run is on a mail. */
async function isMailItem(run: AnyRun): Promise<boolean> {
    const [item] = await db
        .select({ kind: chatterItems.kind })
        .from(chatterItems)
        .where(eq(chatterItems.id, run.itemId))
        .limit(1);
    return item?.kind === "mail";
}

/**
 * A signature's or disclaimer's fingerprint in a scope: read once, a
 * signature once per writer, a changed one again.
 */
function partFingerprint(
    segment: ContentSegment,
    participants: readonly ContentParticipant[],
): string {
    const writer =
        segment.role === "disclaimer"
            ? ""
            : (participants
                  .find(
                      (participant) =>
                          participant.ref === segment.participantRef,
                  )
                  ?.address?.toLowerCase() ?? "");
    return domainLookupHash(
        "mail-learned-part",
        JSON.stringify([
            segment.role === "disclaimer" ? "disclaimer" : "signature",
            writer,
            segment.text.replace(/\s+/g, " ").trim().toLowerCase(),
        ]),
    );
}

/** A mail's participants with the people their addresses belong to now. */
async function currentParticipants(
    run: AnyRun,
    participants: readonly ContentParticipant[],
    { tx }: FrameSource,
): Promise<ContentParticipant[]> {
    const rows = await (tx ?? db)
        .select({
            ref: mailParticipants.ref,
            personId: mailParticipants.personId,
        })
        .from(mailParticipants)
        .where(
            and(
                eq(mailParticipants.itemId, run.itemId),
                eq(mailParticipants.userId, run.userId),
            ),
        );
    const people = new Map(rows.map((row) => [row.ref, row.personId]));
    // One read as nobody's stays so: an internal address names no person.
    return participants.map((participant) =>
        participant.personId
            ? { ...participant, personId: people.get(participant.ref) ?? null }
            : participant,
    );
}

const READ_ONCE_ROLES: ReadonlySet<string> = new Set([
    "signature",
    "quoted_signature",
    "disclaimer",
]);

/**
 * A run on a mail: its parts read as turns (`mailLearnParts`) by the
 * fallback pass, framed as a mail, validated as a transcript's answer
 * would be, and stored as a mail's review items, each at its place in the
 * mail's text. Signatures and disclaimers read in the scope before are
 * left out, and those read now remembered.
 */
async function runMailLearnJob(
    run: AnyRun,
    {
        attempt,
        maxAttempts,
        signal,
        reportProgress,
    }: Pick<
        Parameters<JobHandler<LearnJobPayload>["run"]>[0],
        "attempt" | "maxAttempts" | "signal" | "reportProgress"
    >,
    profile: ResolvedItemProfile,
): Promise<JobResult> {
    const claimed = await db
        .update(learnRuns)
        .set({
            status: "running",
            startedAt: new Date(),
            updatedAt: new Date(),
            stats: sql`coalesce(${learnRuns.stats}, '{}'::jsonb) - 'tool_calls'`,
        })
        .where(
            and(
                eq(learnRuns.id, run.id),
                inArray(learnRuns.status, ["queued", "running"]),
            ),
        )
        .returning({ id: learnRuns.id });
    if (claimed.length === 0) return { skipped: "claimed" };

    try {
        const stored = await readItemContent(run.userId, run.itemId);
        if (!stored || stored.kind !== "mail") {
            await setStatus(run.id, "cancelled");
            return { skipped: "gone" };
        }
        // Lengths kept: what the model quotes is found where it was.
        const content = await maskedContentForModel(stored);
        if (content.revision !== run.transcriptRevision) {
            await setStatus(run.id, "superseded");
            return { skipped: "superseded" };
        }
        const orgUserId = await sharingOrgUserId();
        if (!(await mayStillRun(run, orgUserId))) {
            await setStatus(run.id, "cancelled");
            return { skipped: "not allowed" };
        }

        // Signatures and disclaimers this scope read in another mail.
        const fingerprints = new Map<number, string>();
        for (const segment of content.segments) {
            if (READ_ONCE_ROLES.has(segment.role)) {
                fingerprints.set(
                    segment.index,
                    partFingerprint(segment, content.participants),
                );
            }
        }
        const readBefore =
            fingerprints.size > 0
                ? await db
                      .select({ fingerprint: mailLearnedParts.fingerprint })
                      .from(mailLearnedParts)
                      .where(
                          and(
                              eq(mailLearnedParts.userId, run.scopeUserId),
                              inArray(mailLearnedParts.fingerprint, [
                                  ...fingerprints.values(),
                              ]),
                              ne(mailLearnedParts.itemId, run.itemId),
                          ),
                      )
                : [];
        const seen = new Set(readBefore.map((row) => row.fingerprint));
        const skip = new Set(
            [...fingerprints]
                .filter(([, fingerprint]) => seen.has(fingerprint))
                .map(([index]) => index),
        );
        const { turns, parts } = mailLearnParts(content, { skip });
        const unread = [...fingerprints]
            .filter(([index]) => !skip.has(index))
            .map(([, fingerprint]) => fingerprint);

        const shared = run.view === "org";
        const tools: LearnToolContext = {
            read: {
                kind: "recording",
                ownerUserId: run.userId,
                actorUserId: run.actorUserId ?? run.userId,
                shared,
            },
            budget: { remaining: TOOL_BUDGET },
            language: content.language,
            scopeUsage: await itemScopeAlmanacUsage(
                run.itemId,
                run.view,
                run.userId,
            ),
        };
        const vocabulary = await vocabularyVisibleTo(run.scopeUserId, {
            sharedOnly: shared,
        });
        const relations = learnRelationTypes(vocabulary);
        const entityTypes = newThingTypes(vocabulary);
        const { chat, provider, model, payerUserId } = await chatFor(
            run,
            signal,
            profile.settings.steps.learn.provider,
        );
        await db
            .update(learnRuns)
            .set({
                profileRevisionId: profile.revisionId,
                builtinPromptsVersion: BUILTIN_PROMPTS_VERSION,
                payerUserId,
                inputs: {
                    ...run.inputs,
                    contentId: content.sourceId,
                    contentRevision: content.revision,
                },
                updatedAt: new Date(),
            })
            .where(eq(learnRuns.id, run.id));
        const reviewLocale = await resolveLearnReviewLocale(
            db,
            run,
            content.language ??
                detectLanguage(turns.map((turn) => turn.text).join("\n")),
        );
        reportProgress({ phase: "reading" });
        const pass =
            turns.length > 0
                ? await runFallbackPass({
                      chat,
                      lookup: {
                          findEntities: (query) => findEntities(tools, query),
                      },
                      lookupBudget: TOOL_BUDGET,
                      turns,
                      language: content.language,
                      reviewLocale,
                      relations,
                      entityTypes,
                      unnamedLabels: [],
                      recorder: null,
                      framing: "mail",
                      signal,
                  })
                : null;
        reportProgress({ phase: "checking" });
        // A part of a window that failed was never read: the next mail
        // with it reads it again.
        const readNow = pass && pass.failedWindows > 0 ? [] : unread;
        const baseStats = pass
            ? {
                  calls: pass.calls,
                  lookups: pass.lookups,
                  windows: pass.windows,
                  repairs: pass.repairs,
                  ...(pass.failedWindows > 0
                      ? { failed_windows: pass.failedWindows }
                      : {}),
              }
            : { calls: 0 };
        for (let fenceAttempt = 1; ; fenceAttempt++) {
            const lastAttempt = fenceAttempt >= FENCE_ATTEMPTS;
            const fence = await fenceOf(db, run, orgUserId);
            const prepare = async (source: FrameSource = {}) => {
                const participants = await currentParticipants(
                    run,
                    content.participants,
                    source,
                );
                // A participant whose address is a person's is answered as them.
                const answeredLabels = new Map(
                    participants.flatMap(({ ref, personId }) =>
                        personId ? [[ref, personId] as const] : [],
                    ),
                );
                const frame: LearnRunFrame = {
                    kind: "mail",
                    ...(await knowledgeFrame(run, source)),
                    revision: run.transcriptRevision,
                    currentRevision: content.revision,
                    transcriptKey: `${run.itemId}@${content.revision}`,
                    turns,
                    language: content.language,
                    answeredLabels,
                    recorderPersonId: null,
                    corrected: [],
                };
                const participantDismissed = mailParticipantDismissal(
                    participants,
                    mailParticipantFingerprint,
                    (fingerprint) =>
                        frame.dismissed.has(learnFingerprintHmac(fingerprint)),
                );
                const bodyRecords = pass?.output.newRecords ?? [];
                const dismissedRefs = new Set(
                    bodyRecords.flatMap(({ ref, kind, name, speakerLabel }) =>
                        kind === "person" &&
                        participantDismissed(name, speakerLabel)
                            ? [ref]
                            : [],
                    ),
                );
                const proposedRecords = bodyRecords.filter(
                    ({ ref }) => !dismissedRefs.has(ref),
                );
                const validated = pass
                    ? validateLearnOutput(
                          { ...pass.output, newRecords: proposedRecords },
                          {
                              ...frame,
                              newRecordMemory: await newRecordMemory(
                                  run,
                                  proposedRecords,
                                  source,
                              ),
                          },
                      )
                    : {
                          superseded: false,
                          items: [],
                          dropped: {},
                          seenNewRecords: [],
                          recurrenceSightings: [],
                      };
                const fromRun = mailCandidates(
                    validated.items,
                    parts,
                    participants,
                );
                // A name of one known person only: two of a name are nobody's.
                const knownByName = new Map<string, string>();
                const ambiguous = new Set<string>();
                for (const [personId, person] of frame.people) {
                    for (const name of [
                        person.name,
                        ...(person.aliases ?? []),
                    ]) {
                        const key = recordNameKey(name);
                        const existing = knownByName.get(key);
                        if (existing && existing !== personId)
                            ambiguous.add(key);
                        knownByName.set(key, personId);
                    }
                }
                for (const key of ambiguous) knownByName.delete(key);
                const headers = participantProposals(
                    participants,
                    knownByName,
                    mailParticipantFingerprint,
                    {
                        knownPerson: translatedSourceMessage(
                            reviewLocale,
                            "Another address of a known person",
                        ),
                        newPerson: translatedSourceMessage(
                            reviewLocale,
                            "A participant of the mail",
                        ),
                    },
                ).filter(
                    ({ payload }) =>
                        !participantDismissed(
                            payload.name,
                            payload.speakerLabel,
                        ),
                );
                const { body, headers: fromHeaders } =
                    combineMailParticipantProposals(
                        fromRun,
                        headers,
                        proposedRecords,
                        participants,
                    );
                const candidates = [...body, ...fromHeaders].map((item) =>
                    lastAttempt
                        ? ({ ...item, preTicked: false } as MailReviewCandidate)
                        : item,
                );
                const stats = counts(validated.items, {
                    ...baseStats,
                    mail_items: candidates.length,
                    ...(fenceAttempt > 1
                        ? { fence_retries: fenceAttempt - 1 }
                        : {}),
                    ...Object.fromEntries(
                        Object.entries(validated.dropped).map(([reason, n]) => [
                            `dropped_${reason}`,
                            n ?? 0,
                        ]),
                    ),
                    ...(dismissedRefs.size
                        ? {
                              dropped_dismissed:
                                  (validated.dropped.dismissed ?? 0) +
                                  dismissedRefs.size,
                          }
                        : {}),
                });
                return {
                    validated,
                    candidates,
                    stats,
                    seenNames: [
                        ...validated.seenNewRecords,
                        ...fromHeaders.flatMap(({ payload }) =>
                            !payload.maybe ? [payload] : [],
                        ),
                    ],
                };
            };
            let prepared = await prepare();
            // Decided before the transaction: it may ask the identity
            // provider, which no transaction waits on.
            const curatesNow =
                run.view === "org" && run.actorUserId
                    ? await userCuratesOrganizationNow(run.actorUserId)
                    : false;
            const outcome = await commitLearnFrame(async (tx) => {
                await tx
                    .select({ id: chatterItems.id })
                    .from(chatterItems)
                    .where(eq(chatterItems.id, run.itemId))
                    .for("share");
                const [current] = await tx
                    .select({ revision: mailContents.revision })
                    .from(mailContents)
                    .where(
                        and(
                            eq(mailContents.itemId, run.itemId),
                            eq(mailContents.userId, run.userId),
                        ),
                    )
                    .for("share");
                const [still] = await tx
                    .select({ status: learnRuns.status })
                    .from(learnRuns)
                    .where(eq(learnRuns.id, run.id))
                    .for("update");
                if (!current || still?.status !== "running") {
                    return { status: "cancelled" as const, items: 0 };
                }
                const finish = async (
                    status: "ready" | "finished" | "superseded" | "cancelled",
                ) => {
                    await tx
                        .update(learnRuns)
                        .set({
                            status,
                            path: "fallback",
                            provider,
                            model,
                            stats: sql`coalesce(${learnRuns.stats}, '{}'::jsonb) || ${JSON.stringify(prepared.stats)}::jsonb`,
                            finishedAt: status === "ready" ? null : new Date(),
                            updatedAt: new Date(),
                        })
                        .where(eq(learnRuns.id, run.id));
                    await requestAdvanceInTx(tx, {
                        itemId: run.itemId,
                        userId: run.userId,
                        view: run.view,
                        reason: "learn-settled",
                    });
                };
                if (
                    prepared.validated.superseded ||
                    current.revision !== run.transcriptRevision
                ) {
                    await finish("superseded");
                    return { status: "superseded" as const, items: 0 };
                }
                if (!(await mayStillRun(run, orgUserId, tx, curatesNow))) {
                    await finish("cancelled");
                    return { status: "cancelled" as const, items: 0 };
                }
                if (
                    lastAttempt &&
                    (await holdFrameInTx(tx, run, orgUserId, [
                        ...(pass?.output.newRecords ?? []),
                        ...prepared.seenNames,
                        // Known senders too: read again, one may be nobody's.
                        ...content.participants.map(({ displayName }) => ({
                            kind: "person" as const,
                            typeKey: null,
                            name: cleanNewPersonName(displayName ?? ""),
                        })),
                        ...prepared.validated.recurrenceSightings,
                    ])) !== fence
                ) {
                    prepared = await prepare({ tx });
                }
                await rememberNewRecordsInTx(
                    tx,
                    run,
                    prepared.seenNames,
                    prepared.validated.recurrenceSightings,
                );
                if (
                    !lastAttempt &&
                    (await fenceOf(tx, run, orgUserId, { lock: "share" })) !==
                        fence
                ) {
                    throw new LearnFrameStale();
                }
                if (prepared.candidates.length > 0) {
                    await tx.insert(learnReviewItems).values(
                        prepared.candidates.map((item) => ({
                            runId: run.id,
                            userId: run.scopeUserId,
                            kind: item.kind,
                            fingerprintHmac: learnFingerprintHmac(
                                item.fingerprint,
                            ),
                            payload: encryptJsonField(item.payload),
                            preTicked: item.preTicked,
                            dependsOnLabel:
                                "dependsOnLabel" in item
                                    ? (item.dependsOnLabel ?? null)
                                    : null,
                        })),
                    );
                }
                if (readNow.length > 0) {
                    await tx
                        .insert(mailLearnedParts)
                        .values(
                            readNow.map((fingerprint) => ({
                                userId: run.scopeUserId,
                                fingerprint,
                                itemId: run.itemId,
                            })),
                        )
                        .onConflictDoNothing();
                }
                const status =
                    prepared.candidates.length > 0
                        ? ("ready" as const)
                        : ("finished" as const);
                await finish(status);
                return { status, items: prepared.candidates.length };
            });
            if (outcome.status === "stale") continue;
            nudge();
            return { status: outcome.status, items: outcome.items };
        }
    } catch (caught) {
        const error = isFinalLearnError(caught)
            ? new AppError(
                  ErrorCode.AI_PROVIDER_API_ERROR,
                  caught instanceof Error ? caught.message : "Learn failed",
                  502,
              )
            : caught;
        const retrying = attempt < maxAttempts && isRetryableError(error);
        await setStatus(
            run.id,
            retrying ? "queued" : "failed",
            retrying
                ? {}
                : {
                      errorCode:
                          error instanceof AppError
                              ? error.code
                              : ErrorCode.INTERNAL_ERROR,
                      finishedAt: new Date(),
                  },
        );
        throw error;
    }
}
