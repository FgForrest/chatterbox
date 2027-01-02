/**
 * Starting a Learn run: the run row and its job (kind `learn.run`, subject
 * `recordingJobSubject(recordingId, view)`, so it is in every cancellation
 * list the recording's other jobs are). Light, like `topics-job.ts`: the
 * route imports this; only the worker imports the handler.
 */

import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { db } from "@/db";
import { enqueueJob } from "@/db/queries/async-jobs";
import {
    bindPipelineJobInTx,
    lockPipelineTargetsInTx,
} from "@/db/queries/pipeline-jobs";
import { lockProfileRevisionInTx } from "@/db/queries/profile-revision-guard";
import { lockTrimRecording, resolveTrimInTx } from "@/db/queries/trim-state";
import {
    asyncJobs,
    chatterItems,
    learnRuns,
    mailContents,
    mailMessages,
    recordings,
    transcriptions,
} from "@/db/schema";
import { retryOnDeadlock } from "@/lib/deadlock-retry";
import { AppError, ErrorCode } from "@/lib/errors";
import type { AppLocale } from "@/lib/i18n/config";
import { nudge } from "@/lib/jobs/nudge";
import { JobDeferredError } from "@/lib/jobs/retryable";
import { InvalidJobPayloadError } from "@/lib/jobs/types";
import { isUntimed } from "@/lib/knowledge/correction-anchors";
import { selectMeetEventInTx } from "@/lib/knowledge/meet-identities";
import { vocabularyVersion } from "@/lib/knowledge/vocabulary";
import { learnRunDead, learnRunOpen } from "@/lib/learn/learn-open";
import { effectiveManualOnly } from "@/lib/pipeline/effective-profile";
import { requestAdvanceInTx } from "@/lib/pipeline/trigger";
import {
    lockProfileAssignmentInTx,
    stepIsAutomatic,
} from "@/lib/profiles/automatic";
import { BUILTIN_PROMPTS_VERSION } from "@/lib/profiles/prompts";
import { resolveStepProvider } from "@/lib/profiles/providers";
import {
    type ResolvedItemProfile,
    resolveItemProfile,
} from "@/lib/profiles/resolve";
import { resolveManualItemProfile } from "@/lib/profiles/resolve-manual";
import { trimHolds } from "@/lib/recordings/trim-proposal";
import type { RecordingViewContext } from "@/lib/sharing/access";
import { type RecordingView, recordingJobSubject } from "@/lib/sharing/view";
import { contentWriterScope, writerRefusalError } from "@/lib/sharing/writer";
import { readTranscriptTurns } from "@/lib/transcription/read-turns";

export const LEARN_JOB_KIND = "learn.run";
export const LEARN_PRIORITY_MANUAL = 10;
export const LEARN_PRIORITY_AUTO = 0;
export const LEARN_MAX_ATTEMPTS = 2;

export type LearnSource = "plaud" | "riffado";

export interface LearnJobPayload {
    runId: string;
    calendarEventId?: string;
}

export function parseLearnJobPayload(
    raw: Record<string, unknown>,
): LearnJobPayload {
    if (typeof raw.runId !== "string" || raw.runId.length === 0) {
        throw new InvalidJobPayloadError(
            LEARN_JOB_KIND,
            "runId must be a non-empty string",
        );
    }
    if (
        raw.calendarEventId !== undefined &&
        (typeof raw.calendarEventId !== "string" ||
            raw.calendarEventId.length > 1024)
    ) {
        throw new InvalidJobPayloadError(
            LEARN_JOB_KIND,
            "calendarEventId must be a string up to 1024 characters",
        );
    }
    return {
        runId: raw.runId,
        ...(raw.calendarEventId !== undefined
            ? { calendarEventId: raw.calendarEventId }
            : {}),
    };
}

export interface StartedLearnRun {
    runId: string;
    jobId: string | null;
    /** False when a run of this transcript in this view was already open. */
    created: boolean;
}

/** The current binding requires Learn to be started by hand. */
export class AutomaticLearnDisabledError extends AppError {
    constructor() {
        super(
            ErrorCode.INVALID_INPUT,
            "Automatic Learn is off in this item's profile.",
            400,
        );
    }
}

/**
 * Start a Learn run on one transcript of a recording in a view, or return
 * the one already queued or running there. The caller authorized the view
 * and the change (`assertMayChange`): the owner on the private view, a
 * curator (or the organization account) on the Organization's. The
 * actor's chat provider pays, as for summaries.
 *
 * Refused: no chat provider for the actor, no such transcript, or one
 * without timed turns.
 */
export async function startLearnRun(input: {
    access: RecordingViewContext;
    actorUserId: string;
    source: LearnSource;
    trigger: "manual" | "auto";
    calendarEventId?: string;
    requestLocale?: AppLocale;
    /** Whether the actor acts for the Organization; see `writerRefusal`. */
    actsForOrganization?: boolean;
}): Promise<StartedLearnRun> {
    const { actorUserId, source, trigger, actsForOrganization } = input;
    const access = {
        ...input.access,
        view: input.access.shared ? ("org" as const) : input.access.view,
    };
    if (input.calendarEventId && input.calendarEventId.length > 1024) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Calendar event ID is too long",
            400,
        );
    }
    if (
        input.calendarEventId !== undefined &&
        (trigger !== "manual" ||
            access.view !== "private" ||
            actorUserId !== access.ownerUserId)
    ) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Calendar context is only available to the recording owner",
            400,
        );
    }
    const view: RecordingView = access.view;
    const initialProfile = await (trigger === "manual"
        ? resolveManualItemProfile
        : resolveItemProfile)(
        access.recordingId,
        view,
        access.ownerUserId,
        actorUserId,
    );
    const assertAutomaticLearn = (
        profile: ResolvedItemProfile,
        manualOnly = profile.manualOnly,
    ) => {
        if (
            trigger === "auto" &&
            (manualOnly || !stepIsAutomatic(profile.settings, "learn"))
        ) {
            throw new AutomaticLearnDisabledError();
        }
    };
    // The run, under the lock sharing, withdrawal, rewrites and erasure
    // take, with the transcript read and the writer rule checked there: a
    // share, withdrawal, rewrite or erase that landed since the route
    // authorized the actor is seen.
    const insertRun = async (
        tx: Tx,
        profile: ResolvedItemProfile,
        payerUserId: string,
    ) => {
        if (access.kind === "mail") {
            return insertMailRunInTx(tx, {
                access,
                actorUserId,
                trigger,
                actsForOrganization,
                profileRevisionId: profile.revisionId,
                profileOwnerUserId: profile.profile.ownerUserId,
                payerUserId,
                requestLocale: input.requestLocale,
            });
        }
        const [live] = await tx
            .select({ id: recordings.id })
            .from(recordings)
            .where(
                and(
                    eq(recordings.id, access.recordingId),
                    isNull(recordings.deletedAt),
                ),
            )
            .for("share");
        if (!live) {
            throw new AppError(
                ErrorCode.RECORDING_NOT_FOUND,
                "Recording not found",
                404,
            );
        }
        const [transcript] = await tx
            .select({
                id: transcriptions.id,
                revision: transcriptions.revision,
                turns: transcriptions.turns,
            })
            .from(transcriptions)
            .where(
                and(
                    eq(transcriptions.recordingId, access.recordingId),
                    eq(transcriptions.userId, access.ownerUserId),
                    eq(transcriptions.source, source),
                ),
            )
            .limit(1);
        if (!transcript) {
            throw new AppError(
                ErrorCode.INVALID_INPUT,
                "This recording has no such transcript",
                400,
            );
        }
        const turns = readTranscriptTurns(transcript);
        if (!turns?.length || isUntimed(turns)) {
            throw new AppError(
                ErrorCode.INVALID_INPUT,
                "This transcript has no timings, so Learn cannot read it. Transcribe it with a provider that reports them.",
                400,
            );
        }
        const { refusal, scopeUserId } = await contentWriterScope(tx, {
            recordingId: access.recordingId,
            ownerUserId: access.ownerUserId,
            actorUserId,
            orgUserId: access.orgUserId,
            actsForOrganization,
        });
        if (refusal) throw writerRefusalError(refusal);
        if (
            scopeUserId !==
            (access.view === "org" ? access.orgUserId : access.ownerUserId)
        ) {
            throw writerRefusalError(
                access.view === "org" ? "withdrawn" : "shared",
            );
        }
        // One open run per transcript and view: one learning, or one whose
        // review waits (a second would leave that review unreachable).
        const [open] = await tx
            .select({ id: learnRuns.id, jobId: learnRuns.jobId })
            .from(learnRuns)
            .where(
                and(
                    eq(learnRuns.transcriptionId, transcript.id),
                    eq(learnRuns.view, view),
                    learnRunOpen(),
                ),
            )
            .orderBy(desc(learnRuns.createdAt))
            .limit(1);
        if (open) return { open };
        if (input.calendarEventId !== undefined) {
            await selectMeetEventInTx(
                tx,
                {
                    ownerId: access.ownerUserId,
                    recordingId: access.recordingId,
                },
                input.calendarEventId,
            );
        }
        await lockProfileRevisionInTx(
            tx,
            profile.profile.ownerUserId,
            profile.revisionId,
        );
        const [run] = await tx
            .insert(learnRuns)
            .values({
                userId: access.ownerUserId,
                scopeUserId:
                    view === "org" && access.orgUserId
                        ? access.orgUserId
                        : access.ownerUserId,
                itemId: access.recordingId,
                transcriptionId: transcript.id,
                view,
                actorUserId,
                trigger,
                transcriptRevision: transcript.revision,
                vocabularyVersion: await vocabularyVersion(tx),
                profileRevisionId: profile.revisionId,
                builtinPromptsVersion: BUILTIN_PROMPTS_VERSION,
                payerUserId,
                inputs: {
                    ...(input.requestLocale
                        ? { requestLocale: input.requestLocale }
                        : {}),
                    ...(input.calendarEventId !== undefined
                        ? { calendarEventId: input.calendarEventId }
                        : {}),
                    contentId: transcript.id,
                    contentRevision: transcript.revision,
                },
            })
            .returning({ id: learnRuns.id });
        return {
            runId: (run as { id: string }).id,
            transcriptionId: transcript.id,
        };
    };
    const enqueueWithProfile = async (
        tx: Tx,
        profile: ResolvedItemProfile,
        payerUserId: string,
    ) => {
        if (access.kind === "audio")
            await lockTrimRecording(tx, access.ownerUserId, access.recordingId);
        await tx
            .select({
                id: access.kind === "mail" ? chatterItems.id : recordings.id,
            })
            .from(access.kind === "mail" ? chatterItems : recordings)
            .where(
                access.kind === "mail"
                    ? and(
                          eq(chatterItems.id, access.recordingId),
                          eq(chatterItems.userId, access.ownerUserId),
                      )
                    : and(
                          eq(recordings.id, access.recordingId),
                          eq(recordings.userId, access.ownerUserId),
                      ),
            )
            .for("share");
        const processing = await lockProfileAssignmentInTx(
            tx,
            { itemId: access.recordingId, userId: access.ownerUserId },
            trigger !== "manual",
        );
        if (trigger === "auto") {
            const current = await resolveItemProfile(
                access.recordingId,
                view,
                access.ownerUserId,
                actorUserId,
                undefined,
                undefined,
                tx,
            );
            assertAutomaticLearn(
                current,
                effectiveManualOnly(processing) || current.manualOnly,
            );
            if (current.revisionId !== profile.revisionId)
                return { changedProfile: current };
        }
        if (access.kind === "audio") {
            if (trigger === "auto" && trimHolds(processing?.phases.trim))
                throw new JobDeferredError(
                    1000,
                    "Waiting for the trim decision",
                );
            if (trigger === "manual" && actorUserId === access.ownerUserId)
                await resolveTrimInTx(tx, {
                    userId: actorUserId,
                    recordingId: access.recordingId,
                    reason: "bypassed_manual",
                });
        }
        const inserted = await insertRun(tx, profile, payerUserId);
        if ("open" in inserted) {
            if (inserted.open.jobId) {
                const [job] = await tx
                    .select()
                    .from(asyncJobs)
                    .where(
                        and(
                            eq(asyncJobs.id, inserted.open.jobId),
                            eq(asyncJobs.userId, actorUserId),
                        ),
                    )
                    .for("update")
                    .limit(1);
                if (
                    job &&
                    (job.status === "pending" || job.status === "processing")
                )
                    await bindPipelineJobInTx(tx, job, {
                        itemId: access.recordingId,
                        userId: access.ownerUserId,
                        phase: "learn",
                        existingOnly: trigger === "manual",
                    });
            }
            return {
                runId: inserted.open.id,
                jobId: inserted.open.jobId,
                created: false,
            };
        }
        const runId = inserted.runId;
        const transcriptionId = inserted.transcriptionId;
        const enqueue = () =>
            enqueueJob(
                {
                    userId: actorUserId,
                    kind: LEARN_JOB_KIND,
                    subjectId: recordingJobSubject(access.recordingId, view),
                    priority:
                        trigger === "manual"
                            ? LEARN_PRIORITY_MANUAL
                            : LEARN_PRIORITY_AUTO,
                    maxAttempts: LEARN_MAX_ATTEMPTS,
                    pipeline: {
                        itemId: access.recordingId,
                        userId: access.ownerUserId,
                        phase: "learn",
                        existingOnly: trigger === "manual",
                    },
                    payload: {
                        runId,
                        ...(input.calendarEventId !== undefined
                            ? { calendarEventId: input.calendarEventId }
                            : {}),
                    },
                },
                tx,
            );
        const abandon = () =>
            tx.delete(learnRuns).where(eq(learnRuns.id, runId));
        let queued: Awaited<ReturnType<typeof enqueue>>;
        try {
            queued = await enqueue();
            // One Learn job per recording and view. A job that holds the slot
            // for a run nobody waits for any more (superseded, failed, gone)
            // and has not started is let go, and this one queued instead.
            if (!queued.created && queued.job.payload.runId !== runId) {
                const holderId = String(queued.job.payload.runId);
                const [holder] = await tx
                    .select({
                        transcriptionId: learnRuns.transcriptionId,
                        status: learnRuns.status,
                    })
                    .from(learnRuns)
                    .where(eq(learnRuns.id, holderId))
                    .limit(1);
                const holderOpen =
                    holder?.status === "queued" || holder?.status === "running";
                if (holderOpen && holder?.transcriptionId === transcriptionId) {
                    await abandon();
                    return {
                        runId: holderId,
                        jobId: queued.job.id,
                        created: false,
                    };
                }
                if (!holderOpen && queued.job.status === "pending") {
                    await tx
                        .update(asyncJobs)
                        .set({
                            status: "failed",
                            completedAt: new Date(),
                            updatedAt: new Date(),
                            lastError: "Its Learn run is no longer waiting",
                        })
                        .where(
                            and(
                                eq(asyncJobs.id, queued.job.id),
                                eq(asyncJobs.status, "pending"),
                            ),
                        );
                    queued = await enqueue();
                }
                if (!queued.created && queued.job.payload.runId !== runId) {
                    await abandon();
                    throw new AppError(
                        ErrorCode.CONFLICT,
                        holderOpen
                            ? "Learn is already running on this recording's other transcript. Try again when it finishes."
                            : "Learn is finishing on this recording. Try again in a moment.",
                        409,
                    );
                }
            }
        } catch (error) {
            // Not queued: the run must not wait for a job that never comes.
            await abandon().catch(() => {});
            throw error;
        }
        await tx
            .update(learnRuns)
            .set({ jobId: queued.job.id, updatedAt: new Date() })
            .where(eq(learnRuns.id, runId));
        return { runId, jobId: queued.job.id, created: true };
    };
    const payerFor = async (profile: ResolvedItemProfile) => {
        assertAutomaticLearn(profile);
        const provider = await resolveStepProvider({
            step: "learn",
            pin: profile.settings.steps.learn.provider,
            actorUserId,
        });
        return provider.payerUserId;
    };
    const payer = await payerFor(initialProfile);
    await settleDeadLearnRuns(access.recordingId, access.ownerUserId);
    let started = await db.transaction((tx) =>
        enqueueWithProfile(tx, initialProfile, payer),
    );
    if (started.changedProfile) {
        const current = started.changedProfile;
        const newPayer = await payerFor(current);
        started = await db.transaction((tx) =>
            enqueueWithProfile(tx, current, newPayer),
        );
    }
    if (started.changedProfile)
        throw new JobDeferredError(
            1000,
            "Waiting for the processing profile assignment to settle",
        );
    if (started.created) nudge();
    return started;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * `startLearnRun`'s run on a mail, in its transaction: under the item's lock,
 * on the content revision there is now. Machine-sent mail and mail whose
 * content could not be read are not read.
 */
async function insertMailRunInTx(
    tx: Tx,
    {
        access,
        actorUserId,
        trigger,
        actsForOrganization,
        profileRevisionId,
        profileOwnerUserId,
        payerUserId,
        requestLocale,
    }: {
        access: RecordingViewContext;
        actorUserId: string;
        trigger: "manual" | "auto";
        actsForOrganization?: boolean;
        profileRevisionId: string;
        profileOwnerUserId: string;
        payerUserId: string;
        requestLocale?: AppLocale;
    },
): Promise<
    | { open: { id: string; jobId: string | null } }
    | { runId: string; transcriptionId: null }
> {
    const view: RecordingView = access.view;
    const [live] = await tx
        .select({ id: chatterItems.id })
        .from(chatterItems)
        .where(
            and(
                eq(chatterItems.id, access.recordingId),
                eq(chatterItems.kind, "mail"),
                isNull(chatterItems.deletedAt),
            ),
        )
        .for("share");
    if (!live) {
        throw new AppError(
            ErrorCode.RECORDING_NOT_FOUND,
            "Mail not found",
            404,
        );
    }
    const [[mail], [content]] = await Promise.all([
        tx
            .select({
                autoGenerated: mailMessages.autoGenerated,
                unreadable: mailMessages.unreadable,
            })
            .from(mailMessages)
            .where(
                and(
                    eq(mailMessages.id, access.recordingId),
                    eq(mailMessages.userId, access.ownerUserId),
                ),
            )
            .limit(1),
        tx
            .select({ id: mailContents.id, revision: mailContents.revision })
            .from(mailContents)
            .where(
                and(
                    eq(mailContents.itemId, access.recordingId),
                    eq(mailContents.userId, access.ownerUserId),
                ),
            )
            .limit(1),
    ]);
    if (!mail || mail.autoGenerated || mail.unreadable || !content) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Learn does not read mail sent by machines, nor mail whose content cannot be read.",
            400,
        );
    }
    const { refusal, scopeUserId } = await contentWriterScope(tx, {
        recordingId: access.recordingId,
        ownerUserId: access.ownerUserId,
        actorUserId,
        orgUserId: access.orgUserId,
        actsForOrganization,
    });
    if (refusal) throw writerRefusalError(refusal);
    if (
        scopeUserId !==
        (access.view === "org" ? access.orgUserId : access.ownerUserId)
    ) {
        throw writerRefusalError(
            access.view === "org" ? "withdrawn" : "shared",
        );
    }
    const [open] = await tx
        .select({ id: learnRuns.id, jobId: learnRuns.jobId })
        .from(learnRuns)
        .where(
            and(
                eq(learnRuns.itemId, access.recordingId),
                isNull(learnRuns.transcriptionId),
                eq(learnRuns.view, view),
                learnRunOpen(),
            ),
        )
        .orderBy(desc(learnRuns.createdAt))
        .limit(1);
    if (open) return { open };
    await lockProfileRevisionInTx(tx, profileOwnerUserId, profileRevisionId);
    const [run] = await tx
        .insert(learnRuns)
        .values({
            userId: access.ownerUserId,
            scopeUserId:
                view === "org" && access.orgUserId
                    ? access.orgUserId
                    : access.ownerUserId,
            itemId: access.recordingId,
            transcriptionId: null,
            view,
            actorUserId,
            trigger,
            // A mail's content revision: a re-parse supersedes the run.
            transcriptRevision: content.revision,
            vocabularyVersion: await vocabularyVersion(tx),
            profileRevisionId,
            builtinPromptsVersion: BUILTIN_PROMPTS_VERSION,
            payerUserId,
            inputs: {
                ...(requestLocale ? { requestLocale } : {}),
                contentId: content.id,
                contentRevision: content.revision,
            },
        })
        .returning({ id: learnRuns.id });
    return { runId: (run as { id: string }).id, transcriptionId: null };
}

/**
 * Fail the runs of a recording still queued or running whose job is gone
 * (buried after a crash, or never queued): nothing will finish them.
 */
export async function settleDeadLearnRuns(
    recordingId: string,
    ownerUserId?: string,
): Promise<void> {
    const advances = await db.transaction((tx) =>
        settleDeadLearnRunsInTx(tx, recordingId, ownerUserId),
    );
    if (advances.some(Boolean)) nudge();
}

/** Settle dead Learn runs and request their pipeline advance in the caller's transaction. */
export async function settleDeadLearnRunsInTx(
    tx: Tx,
    recordingId: string,
    ownerUserId?: string,
) {
    const [target] = await tx
        .select({ userId: learnRuns.userId })
        .from(learnRuns)
        .where(
            and(
                eq(learnRuns.itemId, recordingId),
                ownerUserId ? eq(learnRuns.userId, ownerUserId) : undefined,
                learnRunDead(),
            ),
        )
        .limit(1);
    if (!target) return [];
    await lockPipelineTargetsInTx(
        tx,
        [{ itemId: recordingId, userId: target.userId }],
        true,
    );
    const settled = await tx
        .update(learnRuns)
        .set({
            status: "failed",
            errorCode: ErrorCode.INTERNAL_ERROR,
            finishedAt: new Date(),
            updatedAt: new Date(),
        })
        .where(
            and(
                eq(learnRuns.itemId, recordingId),
                eq(learnRuns.userId, target.userId),
                learnRunDead(),
            ),
        )
        .returning({ userId: learnRuns.userId, view: learnRuns.view });
    const unique = new Map(
        settled.map((run) => [`${run.userId}:${run.view}`, run]),
    );
    return Promise.all(
        [...unique.values()].map((run) =>
            requestAdvanceInTx(tx, {
                itemId: recordingId,
                userId: run.userId,
                view: run.view,
                reason: "learn-settled",
            }),
        ),
    );
}

/** Fail one Learn run as soon as its queue job becomes terminal. */
export async function failLearnRunAfterTerminalJob(
    runId: string,
    actorUserId: string,
    errorCode: string,
): Promise<string | null> {
    const result = await retryOnDeadlock(() =>
        db.transaction(async (tx) => {
            const runWhere = and(
                eq(learnRuns.id, runId),
                eq(learnRuns.actorUserId, actorUserId),
                inArray(learnRuns.status, ["queued", "running"]),
            );
            const [target] = await tx
                .select({ itemId: learnRuns.itemId, userId: learnRuns.userId })
                .from(learnRuns)
                .where(runWhere)
                .limit(1);
            if (!target) return null;
            await lockPipelineTargetsInTx(tx, [target], true);
            const [settled] = await tx
                .update(learnRuns)
                .set({
                    status: "failed",
                    errorCode,
                    finishedAt: new Date(),
                    updatedAt: new Date(),
                })
                .where(
                    and(
                        runWhere,
                        eq(learnRuns.userId, target.userId),
                        eq(learnRuns.itemId, target.itemId),
                    ),
                )
                .returning({
                    itemId: learnRuns.itemId,
                    userId: learnRuns.userId,
                    view: learnRuns.view,
                });
            if (!settled) return null;
            const advance = await requestAdvanceInTx(tx, {
                itemId: settled.itemId,
                userId: settled.userId,
                view: settled.view,
                reason: "learn-settled",
            });
            return { advance, itemId: settled.itemId };
        }),
    );
    if (result?.advance) nudge();
    return result?.itemId ?? null;
}
