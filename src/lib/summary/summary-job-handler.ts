/**
 * Running a queued summary.
 *
 * The work itself still lives in `generateSummaryForRecording`; this is the
 * wrapper that makes it survive the process running it. That matters most for
 * the automatic path, which nobody is watching: before the queue, a container
 * upgrade partway through an auto-summary left a recording that simply never
 * got one, and no trace of why.
 *
 * Note what the handler returns. The summary itself is persisted by
 * `generateSummaryForRecording` through the encrypted `ai_enhancements`
 * route, exactly as it always was; the job's result carries only provenance,
 * because the job row is not encrypted. See the comment on `asyncJobs` in the
 * schema.
 *
 * Kept apart from `summary-job.ts` so that queueing a summary does not drag
 * an OpenAI client and the webhook emitter into the API route.
 */

import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { lockTrimRecording } from "@/db/queries/trim-state";
import { itemProcessing } from "@/db/schema";
import { AppError, ErrorCode } from "@/lib/errors";
import { JobDeferredError } from "@/lib/jobs/retryable";
import type { JobHandler } from "@/lib/jobs/types";
import {
    CORRECTION_RECHECK_MS,
    readSummaryCorrectionBlocker,
} from "@/lib/learn/correction-liveness";
import { isHeldForLearn } from "@/lib/learn/hold";
import { modelInput } from "@/lib/learn/llm-input";
import {
    chargeSummaryRefresh,
    summaryRefreshDue,
} from "@/lib/learn/summary-refresh";
import { getOrgUserId } from "@/lib/org/config";
import type { PipelineJobResult } from "@/lib/pipeline/outcome";
import { allowManualArtifactGeneration } from "@/lib/recordings/erase";
import { updateTitleAfterSummary } from "@/lib/recordings/title-after-summary";
import { resolveRecordingAccess } from "@/lib/sharing/access";
import { isRecordingShared } from "@/lib/sharing/shared";
import { admitRateLimitedAutoSummary } from "@/lib/summary/auto-summary";
import { mayAutomaticallyReplaceSummary } from "@/lib/summary/replacement";
import { readPreferredTranscript } from "@/lib/transcription/read-source";
import { emitEvent } from "@/lib/webhooks/emit";
import {
    generateSummaryForRecording,
    type SummaryTranscriptReading,
} from "./generate-summary";
import {
    parseSummaryJobPayload,
    SUMMARY_JOB_KIND,
    SUMMARY_MAX_ATTEMPTS,
    SUMMARY_TIMEOUT_MS,
    type SummaryJobPayload,
} from "./summary-job";

async function automaticReading(
    payload: SummaryJobPayload,
    userId: string,
): Promise<SummaryTranscriptReading | null | undefined> {
    if (payload.trigger === "manual") return undefined;
    const ownerUserId =
        payload.view === "org"
            ? (await resolveRecordingAccess(userId, payload.recordingId))
                  ?.ownerUserId
            : userId;
    if (!ownerUserId) return null;
    const orgUserId = await getOrgUserId();
    return db.transaction(async (tx) => {
        const recording = await lockTrimRecording(
            tx,
            ownerUserId,
            payload.recordingId,
        );
        if (!recording) return null;
        const transcript = await readPreferredTranscript(
            payload.recordingId,
            ownerUserId,
            tx,
        );
        if (!transcript) return null;
        if (
            await readSummaryCorrectionBlocker(
                tx,
                payload.recordingId,
                ownerUserId,
                orgUserId,
                {
                    contentId: transcript.id,
                    contentSourceId: transcript.source,
                    contentRevision: transcript.revision,
                },
            )
        )
            throw new JobDeferredError(
                CORRECTION_RECHECK_MS,
                "Waiting for transcript correction",
                "correction-settlement",
            );
        const [processing] = await tx
            .select({ phases: itemProcessing.phases })
            .from(itemProcessing)
            .where(
                and(
                    eq(itemProcessing.itemId, payload.recordingId),
                    eq(itemProcessing.userId, ownerUserId),
                    eq(itemProcessing.view, "private"),
                ),
            )
            .limit(1);
        const correctionScopeUserId =
            orgUserId &&
            (await isRecordingShared(payload.recordingId, orgUserId, tx))
                ? orgUserId
                : ownerUserId;
        return {
            transcript,
            input: await modelInput(transcript, tx, orgUserId),
            correctionScopeUserId,
            summaryRefreshGeneration:
                processing?.phases.categorize?.summaryRefresh?.generation ?? 0,
        };
    });
}

export const summaryJobHandler: JobHandler<SummaryJobPayload> = {
    kind: SUMMARY_JOB_KIND,
    // One at a time. A multi-pass job already fans out to N concurrent
    // provider calls, and against the agent bridge (`BRIDGE_MAX_CONCURRENCY`,
    // typically 3) a second concurrent job does not double throughput -- it
    // makes both jobs queue inside the bridge while appearing, from the
    // outside, to be two jobs that have stalled.
    concurrency: 1,
    maxAttempts: SUMMARY_MAX_ATTEMPTS,
    timeoutMs: SUMMARY_TIMEOUT_MS,
    // Longer than the generic default: the failures worth retrying here are a
    // provider rate limit or an outage, and neither clears in twenty seconds.
    backoff: { baseMs: 30_000, maxMs: 10 * 60_000, jitter: 0.3 },
    parsePayload: parseSummaryJobPayload,

    async onTerminalFailure({
        payload,
        userId,
        errorCode,
        errorMessage,
    }): Promise<void> {
        if (payload.view !== "org")
            await emitEvent("summary.failed", userId, payload.recordingId, {
                error: errorMessage ?? errorCode,
            }).catch(() => {});
    },

    async run({
        payload,
        userId,
        jobId,
        reportProgress,
    }): Promise<PipelineJobResult> {
        const orgView = payload.view === "org";
        if (
            payload.trigger !== "manual" &&
            !(await mayAutomaticallyReplaceSummary(userId, payload.recordingId))
        )
            return {
                skipped: "outdated",
                outcome: { kind: "skipped", reason: "outdated" },
            };
        try {
            // The owner's erase marker governs only the owner's rows; the
            // Organization view is re-authorized inside the run instead.
            const allowed =
                orgView ||
                (await allowManualArtifactGeneration(
                    userId,
                    payload.recordingId,
                    "summary",
                    payload.trigger === "manual",
                ));
            if (!allowed) {
                throw new AppError(
                    ErrorCode.RECORDING_DATA_REAPED,
                    "Summary was erased and can only be recreated manually",
                    410,
                );
            }
            const reading = await automaticReading(payload, userId);
            if (
                payload.trigger === "auto" &&
                !orgView &&
                (await isHeldForLearn(payload.recordingId))
            )
                return {
                    skipped: "held",
                    outcome: { kind: "skipped", reason: "held" },
                };
            let expectedSummaryId = payload.expectedSummaryId;
            let expectedSummaryRevision = payload.expectedSummaryRevision;
            const generate = (
                presetId: string | undefined,
                reading?: SummaryTranscriptReading | null,
                admit?: () => Promise<void>,
            ) =>
                generateSummaryForRecording(userId, payload.recordingId, {
                    presetId,
                    ...(reading === undefined ? {} : { reading }),
                    ...(admit ? { admit } : {}),
                    profileRevisionId: payload.profileRevisionId,
                    trigger: payload.trigger,
                    reviseWithRemarks: payload.reviseWithRemarks,
                    replaceEdited: payload.replaceEdited,
                    expectedSummaryId,
                    expectedSummaryRevision,
                    onProgress: (progress) => reportProgress(progress),
                    view: payload.view,
                    jobId,
                });
            let result = await generate(
                payload.presetId,
                reading,
                payload.rateLimited
                    ? () => admitRateLimitedAutoSummary(userId)
                    : undefined,
            );
            if (result.committed === false)
                return {
                    skipped: "outdated",
                    outcome: {
                        kind: "skipped",
                        reason: result.readingChanged
                            ? "reading_changed"
                            : "outdated",
                    },
                };
            // Corrections that changed while it ran (a review finished
            // meanwhile) found no summary to refresh, and the hold's release
            // found this job running: made again, once, from the reading as
            // it is now. A hold still open makes it at its release instead.
            if (
                !payload.reviseWithRemarks &&
                !orgView &&
                !(await isHeldForLearn(payload.recordingId))
            ) {
                const due = await summaryRefreshDue({
                    ownerUserId: result.ownerUserId,
                    recordingId: payload.recordingId,
                    view: "private",
                    ...(payload.trigger === "auto" ? { charge: false } : {}),
                });
                if (due && result.summaryVersion) {
                    const retryReading = await automaticReading(
                        payload,
                        userId,
                    ).catch((error: unknown) => {
                        if (error instanceof JobDeferredError)
                            return false as const;
                        throw error;
                    });
                    if (
                        retryReading !== false &&
                        (payload.trigger === "manual" ||
                            (await chargeSummaryRefresh(result.ownerUserId)))
                    ) {
                        expectedSummaryId = result.summaryVersion.id;
                        expectedSummaryRevision =
                            result.summaryVersion.revision;
                        result = await generate(
                            payload.profileRevisionId
                                ? undefined
                                : (payload.presetId ?? due.presetId),
                            retryReading,
                        );
                    }
                }
                if (result.committed === false)
                    return {
                        skipped: "outdated",
                        outcome: {
                            kind: "skipped",
                            reason: result.readingChanged
                                ? "reading_changed"
                                : "outdated",
                        },
                    };
            }

            let titleOutcome: PipelineJobResult["titleOutcome"];
            if (!orgView && !payload.reviseWithRemarks) {
                titleOutcome = await updateTitleAfterSummary({
                    userId: result.ownerUserId,
                    recordingId: payload.recordingId,
                    summary: result.summary,
                    keyPoints: result.keyPoints,
                    fence: result.titleFence,
                    jobId,
                }).catch((error: unknown) => {
                    console.error(
                        "Failed to update title from summary:",
                        error,
                    );
                    return {
                        kind: "skipped" as const,
                        reason: "first_summary_title_failed",
                    };
                });
            }

            // Emitted here rather than in the transcription pipeline, so the
            // event still means "the summary is written and readable" now
            // that the write happens on a worker instead of inline. Webhooks
            // are the owner's integration, and a shared recording is one
            // recording: a summary made on the Organization view is the
            // owner's too, as its transcription is.
            await emitEvent(
                "summary.completed",
                result.ownerUserId,
                payload.recordingId,
            ).catch(() => {});

            return {
                outcome: { kind: "done" },
                ...(titleOutcome ? { titleOutcome } : {}),
                provider: result.provider,
                model: result.model,
                promptId: result.promptId,
                promptFallback: result.promptFallback,
                ...(result.multiPass ? { multiPass: result.multiPass } : {}),
            };
        } catch (error) {
            // Shared since it was queued: an automatic run has nothing to
            // do, and nothing failed. A person who asked is told why.
            if (
                error instanceof AppError &&
                error.code === ErrorCode.RECORDING_SHARED &&
                payload.trigger !== "manual"
            ) {
                return {
                    skipped: "shared",
                    outcome: { kind: "skipped", reason: "shared" },
                };
            }
            throw error;
        }
    },
};
