import type { PipelineJobResult } from "@/lib/pipeline/outcome";
/**
 * Running a correction pass (job kind `learn.correct`, queued when a Learn
 * run finishes, `correction-pass-queue.ts`): the Learn model reads the
 * whole transcript with the Almanac (`correction-pass.ts`), and the fixes
 * that hold are written at once as corrections of kind `fix`, each one
 * undone on its own like any correction. The provider is the actor's, who
 * pays, as for Learn.
 *
 * The pass goes nowhere when the transcript changed since the run read it
 * (superseded) or the actor may no longer change the recording in its
 * view (cancelled); both are checked again under the transcript lock
 * where the fixes are written. Whatever it ends with, it releases what
 * automatic Learn held back, and a summary the fixes made stale is made
 * again.
 */

import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { lockClaimedPipelineJobInTx } from "@/db/queries/async-jobs";
import {
    asyncJobs,
    learnDismissals,
    learnRuns,
    transcriptCorrectionPasses,
    transcriptCorrections,
    transcriptions,
    transcriptSpeakers,
} from "@/db/schema";
import { userCuratesOrganizationNow } from "@/lib/authz/curator";
import { encryptText } from "@/lib/encryption/fields";
import { env } from "@/lib/env";
import { AppError, ErrorCode } from "@/lib/errors";
import { itemScopeAlmanacUsage } from "@/lib/folders/item-scope";
import { resolveMeetingRoster } from "@/lib/integrations/google/meeting-roster";
import { nudge } from "@/lib/jobs/nudge";
import {
    isRetryableError,
    JobAbortedError,
    JobTimeoutError,
} from "@/lib/jobs/retryable";
import {
    InvalidJobPayloadError,
    type JobHandler,
    type JobResult,
} from "@/lib/jobs/types";
import { resolveTargetInTx } from "@/lib/knowledge/aliases";
import { anchorMatches } from "@/lib/knowledge/correction-anchors";
import {
    correctionHeardHmac,
    listCorrections,
} from "@/lib/knowledge/corrections";
import { knowledgeView } from "@/lib/knowledge/knowledge-loader";
import { lockOrgPeopleShared } from "@/lib/knowledge/org-people";
import { bumpScopeInTx } from "@/lib/knowledge/scope-generation";
import { lockTranscriptForChange } from "@/lib/knowledge/transcript-lock";
import { releaseAutoLearnHold } from "@/lib/learn/auto-learn";
import { learnChatClients } from "@/lib/learn/chat-clients";
import { LEARN_CORRECT_TIMEOUT_MS } from "@/lib/learn/correction-liveness";
import {
    almanacRecordsFor,
    planFixes,
    runCorrectionPass,
    type StandingCorrection,
} from "@/lib/learn/correction-pass";
import {
    LEARN_CORRECT_JOB_KIND,
    LEARN_CORRECT_MAX_ATTEMPTS,
} from "@/lib/learn/correction-pass-queue";
import { isFinalLearnError } from "@/lib/learn/errors";
import { fixDismissalHmacs } from "@/lib/learn/fingerprint-hmac";
import { mayStillRun } from "@/lib/learn/learn-job-handler";
import { chooseLearnPath } from "@/lib/learn/provider";
import { resolveLearnReviewLocale } from "@/lib/learn/review-language";
import { issueCorrectionPassToken } from "@/lib/learn/run-token";
import { refreshSummaryAfterCorrections } from "@/lib/learn/summary-refresh";
import {
    agendaSpellingTerms,
    loadRecordingAgenda,
} from "@/lib/meetings/pipeline-context";
import { requestAdvanceInTx } from "@/lib/pipeline/trigger";
import {
    loadItemProfileRevision,
    resolveItemProfile,
} from "@/lib/profiles/resolve";
import { readConfirmedLanguage } from "@/lib/recordings/read-language";
import { notifyItemChanged } from "@/lib/sharing/notify";
import { sharingOrgUserId } from "@/lib/sharing/writer";
import { readPreferredTranscriptInput } from "@/lib/transcription/read-source";
import { readTranscriptTurns } from "@/lib/transcription/read-turns";

type PassRow = typeof transcriptCorrectionPasses.$inferSelect;
type PassStatus = PassRow["status"];
type PassContext = Parameters<JobHandler<CorrectionPassPayload>["run"]>[0];
type PassClaim = Pick<
    PassContext,
    "jobId" | "claimToken" | "userId" | "payload"
>;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function currentPassClaim(tx: Tx, context: PassClaim) {
    if (!context.claimToken) return undefined;
    const job = await lockClaimedPipelineJobInTx(
        tx,
        context.jobId,
        context.claimToken,
    );
    if (
        !job ||
        job.kind !== LEARN_CORRECT_JOB_KIND ||
        job.userId !== context.userId ||
        job.payload.passId !== context.payload.passId
    )
        throw new JobAbortedError("Correction claim was replaced");
    return job;
}

export interface CorrectionPassPayload {
    passId: string;
}

/** Leave the pass this attempt claimed, only while it is still `running`. */
async function setStatus(
    context: PassClaim,
    status: PassStatus,
    extra: Partial<typeof transcriptCorrectionPasses.$inferInsert> = {},
): Promise<boolean> {
    const result = await db
        .transaction(async (tx) => {
            await currentPassClaim(tx, context);
            const [updated] = await tx
                .update(transcriptCorrectionPasses)
                .set({ status, updatedAt: new Date(), ...extra })
                .where(
                    and(
                        eq(
                            transcriptCorrectionPasses.id,
                            context.payload.passId,
                        ),
                        eq(
                            transcriptCorrectionPasses.actorUserId,
                            context.userId,
                        ),
                        eq(transcriptCorrectionPasses.status, "running"),
                    ),
                )
                .returning({
                    recordingId: transcriptCorrectionPasses.recordingId,
                    userId: transcriptCorrectionPasses.userId,
                    view: transcriptCorrectionPasses.view,
                });
            if (!updated) return false;
            if (status === "queued" || status === "running") return true;
            await requestAdvanceInTx(tx, {
                itemId: updated.recordingId,
                userId: updated.userId,
                view: updated.view,
                reason: "correction-finished",
            });
            return true;
        })
        .catch((error: unknown) => {
            if (error instanceof JobAbortedError) return false;
            throw error;
        });
    if (result && status !== "queued" && status !== "running") nudge();
    return result;
}

async function runPass(
    context: PassContext,
): Promise<JobResult & { written: number; pass: PassRow | null }> {
    const { payload, reportProgress } = context;
    const [pass] = await db
        .select()
        .from(transcriptCorrectionPasses)
        .where(
            and(
                eq(transcriptCorrectionPasses.id, payload.passId),
                eq(transcriptCorrectionPasses.actorUserId, context.userId),
            ),
        );
    if (!pass) return { skipped: "gone", written: 0, pass: null };
    if (pass.status === "finished")
        return { status: "finished", written: 0, pass };
    if (pass.status !== "queued" && pass.status !== "running") {
        return { skipped: pass.status, written: 0, pass };
    }
    const attempt = await db.transaction(async (tx) => {
        const claim = await currentPassClaim(tx, context);
        const startedAt = new Date();
        const deadline =
            (claim?.startedAt ?? startedAt).getTime() +
            LEARN_CORRECT_TIMEOUT_MS;
        if (deadline <= Date.now())
            throw new JobTimeoutError(
                LEARN_CORRECT_JOB_KIND,
                LEARN_CORRECT_TIMEOUT_MS,
            );
        const [claimed] = await tx
            .update(transcriptCorrectionPasses)
            .set({
                status: "running",
                startedAt: sql`greatest(${startedAt.toISOString()}::timestamp, date_trunc('milliseconds', ${transcriptCorrectionPasses.startedAt}) + interval '1 millisecond')`,
                updatedAt: new Date(),
                stats: sql`coalesce(${transcriptCorrectionPasses.stats}, '{}'::jsonb) - 'tool_calls'`,
            })
            .where(
                and(
                    eq(transcriptCorrectionPasses.id, pass.id),
                    eq(transcriptCorrectionPasses.actorUserId, context.userId),
                    inArray(transcriptCorrectionPasses.status, [
                        "queued",
                        "running",
                    ]),
                ),
            )
            .returning({ startedAt: transcriptCorrectionPasses.startedAt });
        return claimed?.startedAt
            ? { deadline, startedAt: claimed.startedAt }
            : null;
    });
    if (!attempt) return { skipped: "claimed", written: 0, pass: null };
    const signal = AbortSignal.any([
        context.signal,
        AbortSignal.timeout(Math.max(0, attempt.deadline - Date.now())),
    ]);

    if (!pass.learnRunId) {
        throw new AppError(ErrorCode.NOT_FOUND, "Learn run not found", 404);
    }
    const [learnRun] = await db
        .select({
            profileRevisionId: learnRuns.profileRevisionId,
            inputs: learnRuns.inputs,
            view: learnRuns.view,
            actorUserId: learnRuns.actorUserId,
        })
        .from(learnRuns)
        .where(
            and(
                eq(learnRuns.id, pass.learnRunId),
                eq(learnRuns.userId, pass.userId),
            ),
        )
        .limit(1);
    if (!learnRun) {
        throw new AppError(ErrorCode.NOT_FOUND, "Learn run not found", 404);
    }
    const actorUserId = pass.actorUserId ?? pass.userId;
    const profile = learnRun.profileRevisionId
        ? await loadItemProfileRevision({
              itemId: pass.recordingId,
              ownerUserId: pass.userId,
              actorUserId,
              revisionId: learnRun.profileRevisionId,
          })
        : await resolveItemProfile(
              pass.recordingId,
              pass.view,
              pass.userId,
              actorUserId,
          );
    try {
        const [transcript] = await db
            .select()
            .from(transcriptions)
            .where(eq(transcriptions.id, pass.transcriptionId));
        if (!transcript) {
            const settled = await setStatus(context, "cancelled");
            return { skipped: "gone", written: 0, pass: settled ? pass : null };
        }
        if (transcript.revision !== pass.transcriptRevision) {
            const settled = await setStatus(context, "superseded");
            return {
                skipped: "superseded",
                written: 0,
                pass: settled ? pass : null,
            };
        }
        const orgUserId = await sharingOrgUserId();
        if (
            !(await mayStillRun(
                { ...pass, itemId: pass.recordingId },
                orgUserId,
            ))
        ) {
            const settled = await setStatus(context, "cancelled");
            return {
                skipped: "not allowed",
                written: 0,
                pass: settled ? pass : null,
            };
        }
        const turns = readTranscriptTurns(transcript);
        if (!turns?.length) {
            const settled = await setStatus(context, "cancelled");
            return {
                skipped: "untimed",
                written: 0,
                pass: settled ? pass : null,
            };
        }
        const shared = pass.view === "org";
        const view = await knowledgeView({
            kind: "recording",
            ownerUserId: pass.userId,
            shared,
        });
        const corrections = await listCorrections(
            pass.userId,
            pass.transcriptionId,
            db,
            { shared },
        );
        const speakers = await db
            .select({ personId: transcriptSpeakers.personId })
            .from(transcriptSpeakers)
            .where(
                eq(transcriptSpeakers.transcriptionId, pass.transcriptionId),
            );
        const named = new Set<string>();
        for (const row of speakers) if (row.personId) named.add(row.personId);
        for (const correction of corrections) {
            const target =
                correction.targetPersonId ?? correction.targetEntityId;
            if (target) named.add(target);
        }
        const almanac = almanacRecordsFor(view.items, named, {
            scopeUsage: await itemScopeAlmanacUsage(
                pass.recordingId,
                pass.view,
                pass.userId,
            ),
        });
        // What already stands, as it reads: the pass leaves it be.
        const corrected: StandingCorrection[] = corrections
            .filter((correction) => anchorMatches(correction, turns))
            .map((correction) => ({
                turnIndex: correction.turnIndex,
                charStart: correction.charStart,
                charEnd: correction.charEnd,
                heard: correction.heard,
                reads:
                    correction.kind === "link"
                        ? correction.heard
                        : (correction.replacement ?? correction.heard),
            }));

        const { chat, bridge, provider, baseUrl, model } =
            await learnChatClients({
                actorUserId,
                recordingId: pass.recordingId,
                ownerUserId: pass.userId,
                operation: "correction",
                schemaName: "correction_output",
                signal,
                pin: profile.settings.steps.learn.provider,
            });
        const path = chooseLearnPath(
            { provider, baseUrl },
            { mcpUrl: env.LEARN_MCP_URL, bridgeUrl: env.LEARN_BRIDGE_URL },
        );
        const contentLanguage =
            (await readConfirmedLanguage(pass.userId, pass.recordingId)) ??
            transcript.detectedLanguage;
        const reviewLocale = await resolveLearnReviewLocale(
            db,
            pass,
            contentLanguage,
        );
        signal.throwIfAborted();
        reportProgress({ phase: "reading" });
        const roster = await resolveMeetingRoster({
            ownerUserId: pass.userId,
            itemId: pass.recordingId,
            shared,
            calendarEventId:
                ((learnRun.view === "private" &&
                    learnRun.actorUserId === pass.userId) ||
                    learnRun.inputs?.calendarEventAutoSelected === true) &&
                typeof learnRun.inputs?.calendarEventId === "string"
                    ? learnRun.inputs.calendarEventId
                    : undefined,
        });
        const agenda = await loadRecordingAgenda(
            actorUserId,
            pass.recordingId,
            { organizationOnly: shared },
        );
        signal.throwIfAborted();
        const result = await runCorrectionPass({
            path,
            bridge,
            chat,
            token: issueCorrectionPassToken(
                pass.id,
                attempt.startedAt.getTime(),
            ),
            turns,
            language: contentLanguage,
            reviewLocale,
            almanac,
            corrected,
            agendaTerms: agendaSpellingTerms(agenda),
            attendeeNames:
                roster?.attendees.map((attendee) => attendee.name) ?? [],
            signal,
        });
        reportProgress({ phase: "writing" });

        const knownIds = new Set(view.items.map((item) => item.id));
        // Decided before the transaction: it may ask the identity provider.
        const curatesNow =
            pass.view === "org" && actorUserId
                ? await userCuratesOrganizationNow(actorUserId)
                : false;
        const outcome = await db.transaction(async (tx) => {
            await lockOrgPeopleShared(tx);
            const finish = async (
                status: "finished" | "superseded" | "cancelled",
                stats: Record<string, number>,
            ) => {
                await currentPassClaim(tx, context);
                signal.throwIfAborted();
                if (Date.now() >= attempt.deadline)
                    throw new JobTimeoutError(
                        LEARN_CORRECT_JOB_KIND,
                        LEARN_CORRECT_TIMEOUT_MS,
                    );
                const [updated] = await tx
                    .update(transcriptCorrectionPasses)
                    .set({
                        status,
                        path,
                        provider,
                        model,
                        // Merged: the MCP route counts its tool calls on
                        // the same row.
                        stats: sql`coalesce(${transcriptCorrectionPasses.stats}, '{}'::jsonb) || ${JSON.stringify(stats)}::jsonb`,
                        finishedAt: new Date(),
                        updatedAt: new Date(),
                    })
                    .where(
                        and(
                            eq(transcriptCorrectionPasses.id, pass.id),
                            eq(
                                transcriptCorrectionPasses.actorUserId,
                                context.userId,
                            ),
                            eq(transcriptCorrectionPasses.status, "running"),
                        ),
                    )
                    .returning({ id: transcriptCorrectionPasses.id });
                if (!updated)
                    throw new JobAbortedError("Correction pass was settled");
                const preferred =
                    (stats.written ?? 0) > 0
                        ? await readPreferredTranscriptInput(
                              pass.recordingId,
                              pass.userId,
                              tx,
                          )
                        : null;
                await requestAdvanceInTx(tx, {
                    itemId: pass.recordingId,
                    userId: pass.userId,
                    view: pass.view,
                    reason:
                        preferred?.contentId === pass.transcriptionId &&
                        preferred.contentRevision === pass.transcriptRevision
                            ? "summary-input-changed"
                            : "correction-finished",
                });
            };
            const baseStats = {
                calls: result.calls,
                windows: result.windows,
                repairs: result.repairs,
                proposed: result.fixes.length,
                ...(result.failedWindows > 0
                    ? { failed_windows: result.failedWindows }
                    : {}),
            };
            let locked: Awaited<ReturnType<typeof lockTranscriptForChange>>;
            try {
                locked = await lockTranscriptForChange(
                    tx,
                    {
                        userId: pass.userId,
                        transcriptionId: pass.transcriptionId,
                    },
                    {
                        actorUserId,
                        orgUserId,
                        actsForOrganization: curatesNow,
                    },
                );
            } catch (error) {
                if (error instanceof AppError && error.statusCode < 500) {
                    await finish("cancelled", baseStats);
                    return { status: "cancelled" as const, written: 0 };
                }
                throw error;
            }
            // After the transcript, as a finishing review takes its run.
            const [still] = await tx
                .select({ status: transcriptCorrectionPasses.status })
                .from(transcriptCorrectionPasses)
                .where(
                    and(
                        eq(transcriptCorrectionPasses.id, pass.id),
                        eq(
                            transcriptCorrectionPasses.actorUserId,
                            context.userId,
                        ),
                    ),
                );
            if (still?.status !== "running") {
                return { status: "cancelled" as const, written: 0 };
            }
            if (locked.scopeUserId !== pass.scopeUserId) {
                await finish("cancelled", baseStats);
                return { status: "cancelled" as const, written: 0 };
            }
            if (locked.revision !== pass.transcriptRevision || !locked.turns) {
                await finish("superseded", baseStats);
                return { status: "superseded" as const, written: 0 };
            }
            // What stands now, in the scope the pass writes: never under it.
            const standing = await tx
                .select({
                    turnIndex: transcriptCorrections.turnIndex,
                    charStart: transcriptCorrections.charStart,
                    charEnd: transcriptCorrections.charEnd,
                })
                .from(transcriptCorrections)
                .where(
                    and(
                        eq(
                            transcriptCorrections.transcriptionId,
                            pass.transcriptionId,
                        ),
                        eq(transcriptCorrections.userId, locked.scopeUserId),
                    ),
                );
            const { planned, dropped } = planFixes(result.fixes, {
                turns: locked.turns,
                taken: standing,
                knownIds,
            });
            const dismissed = new Set(
                (
                    await tx
                        .select({ hmac: learnDismissals.fingerprintHmac })
                        .from(learnDismissals)
                        .where(
                            and(
                                eq(learnDismissals.userId, locked.scopeUserId),
                                eq(learnDismissals.itemId, pass.recordingId),
                            ),
                        )
                ).map((row) => row.hmac),
            );
            const rows = [];
            for (const fix of planned) {
                let target = fix.target;
                if (target) {
                    try {
                        target = await resolveTargetInTx(
                            tx,
                            locked.scopeUserId,
                            target,
                        );
                    } catch {
                        target = null;
                    }
                }
                // Turned down on this recording, in a review or by undoing it.
                if (
                    fixDismissalHmacs(target, fix.heard, fix.replacement).some(
                        (hmac) => dismissed.has(hmac),
                    )
                )
                    continue;
                rows.push({
                    userId: locked.scopeUserId,
                    transcriptionId: pass.transcriptionId,
                    transcriptRevision: locked.revision,
                    turnIndex: fix.turnIndex,
                    charStart: fix.charStart,
                    charEnd: fix.charEnd,
                    heard: encryptText(fix.heard),
                    heardHmac: correctionHeardHmac(fix.heard),
                    kind: "fix" as const,
                    targetPersonId:
                        target && "personId" in target ? target.personId : null,
                    targetEntityId:
                        target && "entityId" in target ? target.entityId : null,
                    replacement: encryptText(fix.replacement),
                    passId: pass.id,
                    createdByUserId: null,
                });
            }
            if (rows.length > 0) {
                await tx.insert(transcriptCorrections).values(rows);
                await bumpScopeInTx(tx, [locked.scopeUserId]);
            }
            await finish("finished", {
                ...baseStats,
                written: rows.length,
                ...Object.fromEntries(
                    Object.entries(dropped).map(([reason, count]) => [
                        `dropped_${reason}`,
                        count ?? 0,
                    ]),
                ),
            });
            return { status: "finished" as const, written: rows.length };
        });
        nudge();
        return { ...outcome, pass };
    } catch (caught) {
        // Final as for Learn (no usable answer, lookups spent): no retry.
        const error = isFinalLearnError(caught)
            ? new AppError(
                  ErrorCode.AI_PROVIDER_API_ERROR,
                  caught instanceof Error
                      ? caught.message
                      : "The correction pass failed",
                  502,
              )
            : caught;
        throw error;
    }
}

export const correctionPassJobHandler: JobHandler<CorrectionPassPayload> = {
    kind: LEARN_CORRECT_JOB_KIND,
    // One at a time: it goes to the same providers as Learn and summaries.
    concurrency: 1,
    maxAttempts: LEARN_CORRECT_MAX_ATTEMPTS,
    timeoutMs: LEARN_CORRECT_TIMEOUT_MS,
    backoff: { baseMs: 30_000, maxMs: 10 * 60_000, jitter: 0.3 },
    parsePayload(raw) {
        if (typeof raw.passId !== "string" || !raw.passId) {
            throw new InvalidJobPayloadError(LEARN_CORRECT_JOB_KIND, "passId");
        }
        return { passId: raw.passId };
    },

    async onTerminalFailure({ payload, userId, jobId }): Promise<void> {
        const [pass] = await db
            .select()
            .from(transcriptCorrectionPasses)
            .innerJoin(
                asyncJobs,
                and(
                    eq(asyncJobs.id, jobId),
                    eq(asyncJobs.userId, userId),
                    eq(asyncJobs.kind, LEARN_CORRECT_JOB_KIND),
                    eq(asyncJobs.status, "failed"),
                    eq(
                        transcriptCorrectionPasses.id,
                        sql`${asyncJobs.payload} ->> 'passId'`,
                    ),
                ),
            )
            .where(
                and(
                    eq(transcriptCorrectionPasses.id, payload.passId),
                    eq(transcriptCorrectionPasses.actorUserId, userId),
                ),
            )
            .limit(1);
        if (!pass) return;
        await afterPass(pass.transcript_correction_passes, 0);
    },

    async run(context): Promise<PipelineJobResult> {
        let ended: PassRow | null = null;
        let written = 0;
        try {
            const { pass, written: count, ...result } = await runPass(context);
            ended = pass;
            written = count;
            return {
                ...result,
                written: count,
                outcome:
                    typeof result.skipped === "string"
                        ? { kind: "skipped", reason: result.skipped }
                        : result.status !== "finished" &&
                            result.status !== "ready"
                          ? { kind: "skipped", reason: String(result.status) }
                          : { kind: "done", reason: "correction_finished" },
            };
        } catch (caught) {
            if (caught instanceof JobAbortedError) throw caught;
            const retrying =
                context.attempt < context.maxAttempts &&
                isRetryableError(caught);
            const settled = await setStatus(
                context,
                retrying ? "queued" : "failed",
                retrying
                    ? {}
                    : {
                          errorCode:
                              caught instanceof AppError
                                  ? caught.code
                                  : ErrorCode.INTERNAL_ERROR,
                          finishedAt: new Date(),
                      },
            ).catch(() => false);
            if (settled && !retrying) {
                const [pass] = await db
                    .select()
                    .from(transcriptCorrectionPasses)
                    .where(
                        and(
                            eq(
                                transcriptCorrectionPasses.id,
                                context.payload.passId,
                            ),
                            eq(
                                transcriptCorrectionPasses.actorUserId,
                                context.userId,
                            ),
                        ),
                    )
                    .catch(() => []);
                ended = pass ?? null;
            }
            throw caught;
        } finally {
            if (ended) await afterPass(ended, written);
        }
    },
};

/**
 * What a pass that ended leaves to do: release what automatic Learn held
 * back (made then from the corrected transcript), else make again a
 * summary its fixes made stale.
 */
async function afterPass(pass: PassRow, written: number): Promise<void> {
    if (written > 0) await notifyItemChanged(pass.recordingId);
    try {
        const released = await releaseAutoLearnHold(pass.recordingId, {
            reviewed: {
                transcriptionId: pass.transcriptionId,
                revision: pass.transcriptRevision,
            },
        });
        // Learn may have corrected the transcript before the pass did; the
        // refresh makes nothing again when no reading changed.
        if (!released) {
            await refreshSummaryAfterCorrections({
                ownerUserId: pass.userId,
                recordingId: pass.recordingId,
                view: pass.view,
                correctedInput: {
                    contentId: pass.transcriptionId,
                    contentRevision: pass.transcriptRevision,
                },
            });
        }
    } catch (error) {
        console.error(
            `After the correction pass on recording ${pass.recordingId}:`,
            error,
        );
    }
}
