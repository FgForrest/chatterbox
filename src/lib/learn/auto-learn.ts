import type { PipelineJobResult } from "@/lib/pipeline/outcome";
/**
 * Automatic Learn and what waits for it (Task 5.5).
 *
 * With automatic Learn on, a transcript with timings starts a Learn run by
 * itself, and the recording's title, summary and topics are held back
 * (`chatterItems.summaryDueAt`) so they are made from the transcript as the
 * person's review corrects it. The hold is released, once, when:
 * - no Learn run in the recording's current scope is open (`learnRunOpen`:
 *   ready for review, or queued or running with its job alive): the review
 *   finished, the run found nothing, failed, died, or was cancelled or
 *   superseded with no successor; and no correction pass the run's end
 *   queued is still to run (it releases the hold when it ends); or
 * - `summaryDueAt` passed (72 h): nobody reviewed, and the rest goes on
 *   without them.
 * A new Riffado transcript clears the hold in the transaction that writes
 * it (`transcriptRewrittenInTx`): that transcription makes its own title,
 * summary and topics, or holds them again. Erasing the transcript or
 * deleting the recording clears it too.
 *
 * Releasing clears the hold and requests the processing pipeline in the same
 * transaction, so what waited is never lost to a crash between the two. The
 * jobs it queues check again that no newer hold began (`isHeldForLearn`). With
 * automatic Learn off, nothing here runs: the title follows the transcription.
 */

import {
    and,
    desc,
    eq,
    inArray,
    isNotNull,
    isNull,
    lte,
    notExists,
    or,
    sql,
} from "drizzle-orm";
import { db } from "@/db";
import { setLocalLockTimeoutInTx } from "@/db/queries/pipeline";
import { lockTrimRecording } from "@/db/queries/trim-state";
import {
    chatterItems,
    itemProcessing,
    learnRuns,
    mailContents,
    mailMessages,
    transcriptions,
} from "@/db/schema";
import { ALL_ITEM_KINDS } from "@/lib/content/item-kinds";
import { hasSqlState } from "@/lib/deadlock-retry";
import { env } from "@/lib/env";
import { nudge } from "@/lib/jobs/nudge";
import { JobDeferredError } from "@/lib/jobs/retryable";
import { InvalidJobPayloadError, type JobHandler } from "@/lib/jobs/types";
import { isLearnDeploymentAvailable } from "@/lib/knowledge/availability";
import { readSummaryCorrectionBlocker } from "@/lib/learn/correction-liveness";
import {
    settleDeadLearnRuns,
    settleDeadLearnRunsInTx,
    startLearnRun,
} from "@/lib/learn/learn-job";
import { learnRunCurrentScope, learnRunOpen } from "@/lib/learn/learn-open";
import { learnScopeRestartPending } from "@/lib/learn/sharing";
import { getOrgUserId } from "@/lib/org/config";
import { effectiveManualOnly } from "@/lib/pipeline/effective-profile";
import { markLearnReleasedInTx } from "@/lib/pipeline/state";
import { requestAdvanceInTx } from "@/lib/pipeline/trigger";
import type { ContentRevisionInput } from "@/lib/pipeline/types";
import { resolveStepProvider } from "@/lib/profiles/providers";
import { resolveItemProfile } from "@/lib/profiles/resolve";
import { consumeRateLimitBucket } from "@/lib/rate-limit";
import { resolveRecordingAccess } from "@/lib/sharing/access";
import { readPreferredTranscriptInput } from "@/lib/transcription/read-source";

/** How long the title, summary and topics wait for Learn's review. */
export const AUTO_LEARN_HOLD_MS = 72 * 60 * 60 * 1000;

const SWEEP_LOCK_TIMEOUT_MS = 100;

export const LEARN_RELEASE_JOB_KIND = "learn.release";

export type AutoLearnSkipReason =
    | "profile_off"
    | "hosted"
    | "no_provider"
    | "no_timings"
    | "unreadable"
    | "rate_limited"
    | "gone"
    | "shared"
    | "start_failed";

export type AutoLearnOutcome =
    | { status: "started" }
    | { status: "deferred"; delayMs: number }
    | { status: "skipped"; reason: AutoLearnSkipReason };

/** Start automatic Learn and establish its three-day Summary hold. */
export async function startAutomaticLearn(input: {
    userId: string;
    itemId: string;
    source: "plaud" | "riffado" | "mail";
    timed?: boolean;
}): Promise<AutoLearnOutcome> {
    const { userId, itemId, source } = input;
    try {
        if (source !== "mail" && !input.timed) {
            return { status: "skipped", reason: "no_timings" };
        }
        if (!isLearnDeploymentAvailable()) {
            return { status: "skipped", reason: "hosted" };
        }
        const profile = await resolveItemProfile(itemId, "private", userId);
        const learn = profile.settings.steps.learn;
        const [processing] = await db
            .select({
                manualOnly: itemProcessing.manualOnly,
                phases: itemProcessing.phases,
            })
            .from(itemProcessing)
            .where(
                and(
                    eq(itemProcessing.itemId, itemId),
                    eq(itemProcessing.userId, userId),
                    eq(itemProcessing.view, "private"),
                ),
            )
            .limit(1);
        if (effectiveManualOnly(processing) || !learn.automatic) {
            return { status: "skipped", reason: "profile_off" };
        }
        try {
            await resolveStepProvider({
                step: "learn",
                pin: learn.provider,
                actorUserId: userId,
            });
        } catch {
            return { status: "skipped", reason: "no_provider" };
        }
        if (source === "mail") {
            const [mail] = await db
                .select({
                    autoGenerated: mailMessages.autoGenerated,
                    unreadable: mailMessages.unreadable,
                })
                .from(mailMessages)
                .where(
                    and(
                        eq(mailMessages.id, itemId),
                        eq(mailMessages.userId, userId),
                    ),
                )
                .limit(1);
            if (!mail || mail.autoGenerated || mail.unreadable) {
                return { status: "skipped", reason: "unreadable" };
            }
        }
        const access = await resolveRecordingAccess(userId, itemId, {
            kinds: ALL_ITEM_KINDS,
        });
        if (!access || access.role !== "owner") {
            return { status: "skipped", reason: "gone" };
        }
        const rateLimit = await consumeRateLimitBucket(
            `auto-learn:user:${userId}`,
            {
                limit: env.AUTO_SUMMARY_RATE_LIMIT_PER_HOUR,
                windowMs: 60 * 60 * 1000,
            },
        );
        if (!rateLimit.allowed) {
            return {
                status: "deferred",
                delayMs: Math.max(
                    1_000,
                    rateLimit.resetAt.getTime() - Date.now(),
                ),
            };
        }

        try {
            await startLearnRun({
                access: {
                    ...access,
                    view: access.shared ? "org" : "private",
                    contentUserId: userId,
                },
                actorUserId: userId,
                source: source === "mail" ? "riffado" : source,
                trigger: "auto",
            });
        } catch (error) {
            if (error instanceof JobDeferredError) throw error;
            console.error(
                `Automatic Learn could not start for item ${itemId}:`,
                error,
            );
            return { status: "skipped", reason: "start_failed" };
        }
        const [held] = await db
            .update(chatterItems)
            .set({ summaryDueAt: new Date(Date.now() + AUTO_LEARN_HOLD_MS) })
            .where(
                and(
                    eq(chatterItems.id, itemId),
                    eq(chatterItems.userId, userId),
                    isNull(chatterItems.deletedAt),
                ),
            )
            .returning({ id: chatterItems.id });
        if (!held) return { status: "skipped", reason: "gone" };
        await releaseAutoLearnHold(itemId);
        return { status: "started" };
    } catch (error) {
        if (error instanceof JobDeferredError)
            return { status: "deferred", delayMs: 1000 };
        console.error(`Automatic Learn skipped for item ${itemId}:`, error);
        return { status: "skipped", reason: "start_failed" };
    }
}

/**
 * Release a recording's hold when no run in its current scope is open and
 * no correction pass is still to run (`expired`: when its time is up,
 * whatever is open). Exactly once: the hold is cleared by the statement
 * that checks it, and the pipeline driver is requested in the same transaction.
 * Returns whether it released. Never throws.
 */
export async function releaseAutoLearnHold(
    recordingId: string,
    {
        expired = false,
        now = new Date(),
        quickFinish,
        reviewed,
        skipLocked = false,
    }: {
        expired?: boolean;
        now?: Date;
        /** The finished input, for settlement when there was no automatic hold. */
        quickFinish?: boolean;
        reviewed?: { transcriptionId: string | null; revision: number };
        skipLocked?: boolean;
    } = {},
): Promise<boolean> {
    try {
        if (!expired && !skipLocked) await settleDeadLearnRuns(recordingId);
        const orgUserId = await getOrgUserId();
        const open = db
            .select({ id: learnRuns.id })
            .from(learnRuns)
            .where(
                and(
                    eq(learnRuns.itemId, recordingId),
                    eq(learnRuns.userId, chatterItems.userId),
                    learnRunCurrentScope(orgUserId),
                    learnRunOpen(),
                ),
            );
        const released = await db.transaction(async (tx) => {
            if (skipLocked)
                await setLocalLockTimeoutInTx(tx, SWEEP_LOCK_TIMEOUT_MS);
            const [item] = await tx
                .select({
                    kind: chatterItems.kind,
                    userId: chatterItems.userId,
                })
                .from(chatterItems)
                .where(
                    and(
                        eq(chatterItems.id, recordingId),
                        quickFinish
                            ? undefined
                            : isNotNull(chatterItems.summaryDueAt),
                    ),
                )
                .limit(1);
            if (!item) return false;
            if (
                item.kind === "audio" &&
                !(await lockTrimRecording(
                    tx,
                    item.userId,
                    recordingId,
                    skipLocked,
                ))
            )
                return false;
            if (skipLocked || item.kind === "mail") {
                const [locked] = await tx
                    .select({ id: chatterItems.id })
                    .from(chatterItems)
                    .where(
                        and(
                            eq(chatterItems.id, recordingId),
                            eq(chatterItems.userId, item.userId),
                            isNull(chatterItems.deletedAt),
                        ),
                    )
                    .for("update", skipLocked ? { skipLocked: true } : {});
                if (!locked) return false;
            }
            let reviewedContent: ContentRevisionInput | undefined;
            if (reviewed) {
                const [content] = reviewed.transcriptionId
                    ? await tx
                          .select({
                              id: transcriptions.id,
                              source: transcriptions.source,
                              revision: transcriptions.revision,
                          })
                          .from(transcriptions)
                          .where(
                              and(
                                  eq(
                                      transcriptions.id,
                                      reviewed.transcriptionId,
                                  ),
                                  eq(transcriptions.recordingId, recordingId),
                                  eq(transcriptions.userId, item.userId),
                              ),
                          )
                          .limit(1)
                    : await tx
                          .select({
                              id: mailContents.id,
                              source: sql<string>`'mail'`,
                              revision: mailContents.revision,
                          })
                          .from(mailContents)
                          .where(
                              and(
                                  eq(mailContents.itemId, recordingId),
                                  eq(mailContents.userId, item.userId),
                              ),
                          )
                          .limit(1);
                if (content?.revision === reviewed.revision) {
                    reviewedContent = {
                        contentId: content.id,
                        contentSourceId: content.source,
                        contentRevision: content.revision,
                    };
                } else if (quickFinish) return false;
            }
            const preferred =
                item.kind === "audio"
                    ? await readPreferredTranscriptInput(
                          recordingId,
                          item.userId,
                          tx,
                      )
                    : null;
            if (
                !expired &&
                item.kind === "audio" &&
                (await readSummaryCorrectionBlocker(
                    tx,
                    recordingId,
                    item.userId,
                    orgUserId,
                    preferred ?? undefined,
                    now,
                ))
            )
                return false;
            const [row] = await tx
                .update(chatterItems)
                .set({ summaryDueAt: null })
                .where(
                    and(
                        eq(chatterItems.id, recordingId),
                        eq(chatterItems.userId, item.userId),
                        quickFinish && !expired
                            ? undefined
                            : isNotNull(chatterItems.summaryDueAt),
                        // A renewed hold is not the one whose time was up.
                        expired
                            ? lte(chatterItems.summaryDueAt, now)
                            : and(
                                  notExists(open),
                                  notExists(
                                      learnScopeRestartPending(recordingId),
                                  ),
                              ),
                    ),
                )
                .returning({ userId: chatterItems.userId });
            if (!row) return false;
            if (!expired && skipLocked)
                await settleDeadLearnRunsInTx(tx, recordingId, item.userId);
            const settled =
                !expired && !reviewed
                    ? await settledReviewInput(
                          tx,
                          recordingId,
                          item,
                          orgUserId,
                          preferred,
                      )
                    : undefined;
            const skipped = settled
                ? settled.status !== "finished"
                : !expired &&
                  !reviewed &&
                  (await isOrphanedHold(tx, recordingId, item.userId));
            const advance = await requestAdvanceInTx(tx, {
                itemId: recordingId,
                userId: row.userId,
                view: "private",
                reason: "learn-released",
            });
            if (advance && (expired || reviewedContent || settled || skipped))
                await markLearnReleasedInTx(tx, {
                    itemId: recordingId,
                    userId: row.userId,
                    generation: advance.requestedGeneration,
                    timedOut: expired,
                    content: reviewedContent ?? settled?.content,
                    skipped,
                    replaceJobId: skipped
                        ? (settled?.jobId ?? undefined)
                        : undefined,
                });
            return true;
        });
        if (released) nudge();
        return released;
    } catch (error) {
        if (skipLocked && hasSqlState(error, "55P03")) return false;
        console.error(
            `Could not release what waited for Learn on recording ${recordingId}:`,
            error,
        );
        return false;
    }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function settledReviewInput(
    tx: Tx,
    itemId: string,
    item: { kind: typeof chatterItems.$inferSelect.kind; userId: string },
    orgUserId: string | null,
    preferred: ContentRevisionInput | null,
) {
    const settled = and(
        eq(learnRuns.itemId, itemId),
        eq(learnRuns.userId, item.userId),
        inArray(learnRuns.status, [
            "finished",
            "failed",
            "cancelled",
            "superseded",
        ]),
        learnRunCurrentScope(orgUserId),
    );
    const order = [
        desc(sql`coalesce(${learnRuns.finishedAt}, ${learnRuns.updatedAt})`),
        desc(learnRuns.id),
    ];
    const preferredInput = preferred
        ? sql<boolean>`(${transcriptions.id} = ${preferred.contentId} and ${transcriptions.revision} = ${preferred.contentRevision})`
        : undefined;
    const run = { status: learnRuns.status, jobId: learnRuns.jobId };
    const [review] =
        item.kind === "audio"
            ? await tx
                  .select({
                      ...run,
                      content: {
                          contentId: transcriptions.id,
                          contentSourceId: transcriptions.source,
                          contentRevision: transcriptions.revision,
                      },
                  })
                  .from(learnRuns)
                  .innerJoin(
                      transcriptions,
                      and(
                          eq(transcriptions.id, learnRuns.transcriptionId),
                          eq(transcriptions.recordingId, learnRuns.itemId),
                          eq(transcriptions.userId, learnRuns.userId),
                          eq(
                              transcriptions.revision,
                              learnRuns.transcriptRevision,
                          ),
                      ),
                  )
                  .where(
                      and(
                          settled,
                          or(eq(learnRuns.status, "finished"), preferredInput),
                      ),
                  )
                  .orderBy(
                      ...(preferredInput
                          ? [desc(preferredInput), ...order]
                          : order),
                  )
                  .limit(1)
            : await tx
                  .select({
                      ...run,
                      content: {
                          contentId: mailContents.id,
                          contentSourceId: sql<string>`'mail'`,
                          contentRevision: mailContents.revision,
                      },
                  })
                  .from(learnRuns)
                  .innerJoin(
                      mailContents,
                      and(
                          eq(mailContents.itemId, learnRuns.itemId),
                          eq(mailContents.userId, learnRuns.userId),
                          eq(
                              mailContents.revision,
                              learnRuns.transcriptRevision,
                          ),
                      ),
                  )
                  .where(and(settled, isNull(learnRuns.transcriptionId)))
                  .orderBy(...order)
                  .limit(1);
    return review;
}

async function isOrphanedHold(
    tx: Tx,
    itemId: string,
    userId: string,
): Promise<boolean> {
    const [run] = await tx
        .select({ id: learnRuns.id })
        .from(learnRuns)
        .where(and(eq(learnRuns.itemId, itemId), eq(learnRuns.userId, userId)))
        .limit(1);
    return !run;
}

export interface LearnReleasePayload {
    recordingId: string;
}

/**
 * Only drains `learn.release` jobs queued before the processing pipeline
 * deployed. Remove this delegate one release after that deployment.
 */
export const learnReleaseJobHandler: JobHandler<LearnReleasePayload> = {
    kind: LEARN_RELEASE_JOB_KIND,
    concurrency: 2,
    maxAttempts: 5,
    timeoutMs: 60_000,
    backoff: { baseMs: 10_000, maxMs: 5 * 60_000, jitter: 0.3 },
    parsePayload(raw) {
        if (typeof raw.recordingId !== "string" || !raw.recordingId) {
            throw new InvalidJobPayloadError(
                LEARN_RELEASE_JOB_KIND,
                "recordingId",
            );
        }
        return { recordingId: raw.recordingId };
    },
    async run({ userId, payload }): Promise<PipelineJobResult> {
        const requested = await db.transaction((tx) =>
            requestAdvanceInTx(tx, {
                itemId: payload.recordingId,
                userId,
                view: "private",
                reason: "learn-released",
            }),
        );
        if (!requested)
            return {
                skipped: "gone",
                outcome: { kind: "skipped", reason: "gone" },
            };
        nudge();
        return {
            queued: ["pipeline.advance"],
            outcome: { kind: "done", reason: "released" },
        };
    },
};

interface LearnHoldSweep {
    cursor?: { id: string; dueAt: string };
}

/** Release one bounded page of eligible holds and advance the sweep cursor. */
export async function sweepAutoLearnHolds(
    now = new Date(),
    limit = 500,
    progress: LearnHoldSweep = {},
): Promise<number> {
    if (limit <= 0) return 0;
    const orgUserId = await getOrgUserId();
    const open = db
        .select({ id: learnRuns.id })
        .from(learnRuns)
        .where(
            and(
                eq(learnRuns.itemId, chatterItems.id),
                eq(learnRuns.userId, chatterItems.userId),
                learnRunCurrentScope(orgUserId),
                learnRunOpen(),
            ),
        );
    const cursor = progress.cursor;
    const expired = sql<boolean>`${chatterItems.summaryDueAt} <= ${now.toISOString()}::timestamp`;
    const held = await db
        .select({
            id: chatterItems.id,
            dueAt: sql<string>`${chatterItems.summaryDueAt}::text`,
            expired,
        })
        .from(chatterItems)
        .where(
            and(
                isNotNull(chatterItems.summaryDueAt),
                or(
                    expired,
                    and(
                        notExists(open),
                        notExists(learnScopeRestartPending(chatterItems.id)),
                    ),
                ),
                cursor
                    ? sql`(${chatterItems.summaryDueAt}, ${chatterItems.id}) > (${cursor.dueAt}::timestamp, ${cursor.id})`
                    : undefined,
            ),
        )
        .orderBy(chatterItems.summaryDueAt, chatterItems.id)
        .limit(limit);
    let released = 0;
    for (const { id, expired } of held)
        if (await releaseAutoLearnHold(id, { expired, now, skipLocked: true }))
            released++;
    progress.cursor = held.length === limit ? held.at(-1) : undefined;
    return released;
}

const SWEEP_MS = 5 * 60 * 1000;
let sweeper: ReturnType<typeof setInterval> | undefined;

/** Idempotent. The timeout is in hours; a few minutes late is fine. */
export function startAutoLearnSweeper(): void {
    if (sweeper) return;
    const progress: LearnHoldSweep = {};
    let running = false;
    sweeper = setInterval(() => {
        if (running) return;
        running = true;
        void sweepAutoLearnHolds(new Date(), undefined, progress)
            .catch((error) =>
                console.error("[auto-learn] sweep failed:", error),
            )
            .finally(() => {
                running = false;
            });
    }, SWEEP_MS);
    sweeper.unref?.();
}
