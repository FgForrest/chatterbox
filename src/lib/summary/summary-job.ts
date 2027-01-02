/**
 * Queueing a summary.
 *
 * Deliberately light. The handler that actually runs one lives next door in
 * `summary-job-handler.ts`, because it reaches for the OpenAI client, the
 * encryption layer and the webhook emitter -- none of which a caller that
 * merely wants to say "please summarise this" should have to load. The API
 * route and the transcription pipeline import this file; only the worker's
 * registration imports the other.
 *
 * The constants live here rather than with the handler for the same reason:
 * the route needs the timeout to size its own wait, and should not pull a
 * provider client in to read a number.
 */

import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { type EnqueueJobResult, enqueueJob } from "@/db/queries/async-jobs";
import { withProfileRevisionGuard } from "@/db/queries/profile-revision-guard";
import { lockTrimRecording } from "@/db/queries/trim-state";
import { chatterItems, itemProcessing } from "@/db/schema";
import { JobDeferredError } from "@/lib/jobs/deferred";
import { nudge } from "@/lib/jobs/nudge";
import { InvalidJobPayloadError } from "@/lib/jobs/types";
import {
    CORRECTION_RECHECK_MS,
    readSummaryCorrectionBlocker,
} from "@/lib/learn/correction-liveness";
import { getOrgUserId } from "@/lib/org/config";
import type { ContentRevisionInput } from "@/lib/pipeline/types";
import { mayEnqueueAutomaticStepInTx } from "@/lib/profiles/automatic";
import { type RecordingView, recordingJobSubject } from "@/lib/sharing/view";
import { mayAutomaticallyReplaceSummary } from "@/lib/summary/replacement";
import { readPreferredTranscriptInput } from "@/lib/transcription/read-source";

export const SUMMARY_JOB_KIND = "summary";

/**
 * A summary someone is watching outranks one a sync started.
 *
 * Without this, clicking "Generate summary" during a sync means queueing
 * behind however many recordings that sync is auto-summarising -- the user is
 * sitting in front of a spinner while the queue works through a backlog they
 * cannot see.
 */
export const SUMMARY_PRIORITY_MANUAL = 10;
export const SUMMARY_PRIORITY_AUTO = 0;

/**
 * Attempts per job.
 *
 * Three, matching the export worker. Each attempt is a full multi-pass fan-out
 * in the worst case, so this is a real cost ceiling and not just a count: the
 * retries are there for a provider blip or an interrupted deploy, not to grind
 * against a provider that is genuinely down.
 */
export const SUMMARY_MAX_ATTEMPTS = 3;

/**
 * Ceiling on one attempt.
 *
 * Sized against the slow case rather than the typical one: five passes plus a
 * merge, against an agent bridge whose own `BRIDGE_TIMEOUT_MS` can be ten
 * minutes, is well past anything an HTTP request would tolerate -- which is
 * the point of moving it off the request in the first place.
 */
export const SUMMARY_TIMEOUT_MS = 30 * 60 * 1000;

export interface SummaryJobPayload {
    reviseWithRemarks?: boolean;
    replaceEdited?: boolean;
    expectedSummaryRevision?: number;
    expectedSummaryId?: string | null;
    recordingId: string;
    presetId?: string;
    profileRevisionId?: string;
    trigger: "manual" | "auto";
    /** Absent on the private view, which is every job queued before views existed. */
    view?: RecordingView;
    /** Put off by the hourly cap: it passes the cap when it starts. */
    rateLimited?: true;
}

/**
 * Validate a stored payload.
 *
 * Rejections are permanent by the worker's rules, which is right: a payload
 * that does not parse now will not parse in thirty seconds either.
 */
export function parseSummaryJobPayload(
    raw: Record<string, unknown>,
): SummaryJobPayload {
    const recordingId = raw.recordingId;
    if (typeof recordingId !== "string" || recordingId.length === 0) {
        throw new InvalidJobPayloadError(
            SUMMARY_JOB_KIND,
            "recordingId must be a non-empty string",
        );
    }
    const presetId = raw.presetId;
    if (presetId !== undefined && typeof presetId !== "string") {
        throw new InvalidJobPayloadError(
            SUMMARY_JOB_KIND,
            "presetId must be a string when present",
        );
    }
    const profileRevisionId = raw.profileRevisionId;
    if (
        profileRevisionId !== undefined &&
        typeof profileRevisionId !== "string"
    ) {
        throw new InvalidJobPayloadError(
            SUMMARY_JOB_KIND,
            "profileRevisionId must be a string when present",
        );
    }
    // An unrecognised trigger is treated as automatic rather than rejected:
    // the field only selects the multi-pass auto opt-in, and the conservative
    // reading of an unknown value is the one that does not spend extra passes.
    const trigger = raw.trigger === "manual" ? "manual" : "auto";
    if (
        raw.view !== undefined &&
        raw.view !== "org" &&
        raw.view !== "private"
    ) {
        throw new InvalidJobPayloadError(
            SUMMARY_JOB_KIND,
            'view must be "private" or "org" when present',
        );
    }
    if (
        (raw.expectedSummaryId !== undefined &&
            raw.expectedSummaryId !== null &&
            (typeof raw.expectedSummaryId !== "string" ||
                !raw.expectedSummaryId)) ||
        (typeof raw.expectedSummaryId === "string" &&
            (typeof raw.expectedSummaryRevision !== "number" ||
                !Number.isSafeInteger(raw.expectedSummaryRevision) ||
                raw.expectedSummaryRevision < 0)) ||
        (raw.expectedSummaryRevision !== undefined &&
            typeof raw.expectedSummaryId !== "string")
    )
        throw new InvalidJobPayloadError(
            SUMMARY_JOB_KIND,
            "Expected summary must identify a row and revision, or explicit absence",
        );
    return {
        recordingId,
        ...(raw.reviseWithRemarks === true && trigger === "manual"
            ? { reviseWithRemarks: true }
            : {}),
        ...(raw.replaceEdited === true && trigger === "manual"
            ? { replaceEdited: true }
            : {}),
        ...(raw.expectedSummaryId === null ||
        typeof raw.expectedSummaryId === "string"
            ? { expectedSummaryId: raw.expectedSummaryId }
            : {}),
        ...(typeof raw.expectedSummaryRevision === "number" &&
        Number.isSafeInteger(raw.expectedSummaryRevision) &&
        raw.expectedSummaryRevision >= 0
            ? { expectedSummaryRevision: raw.expectedSummaryRevision }
            : {}),
        ...(presetId ? { presetId } : {}),
        ...(profileRevisionId ? { profileRevisionId } : {}),
        trigger,
        ...(raw.view === "org" ? { view: "org" as const } : {}),
        ...(raw.rateLimited === true ? { rateLimited: true as const } : {}),
    };
}

export interface EnqueueSummaryInput {
    reviseWithRemarks?: boolean;
    replaceEdited?: boolean;
    expectedSummaryRevision?: number;
    expectedSummaryId?: string | null;
    /** The actor. On the private view, the recording's owner. */
    userId: string;
    ownerUserId?: string;
    recordingId: string;
    presetId?: string;
    profileRevisionId?: string;
    rememberedProfile?: boolean;
    trigger: "manual" | "auto";
    view?: RecordingView;
    /** Not before this many ms from now (a rate limit's window). */
    delayMs?: number;
    /** Put off by the hourly cap; it passes the cap when it starts. */
    rateLimited?: boolean;
    /** A pipeline action can't mark the step queued if a correction won admission. */
    deferForCorrection?: boolean;
    expectedInput?: Pick<ContentRevisionInput, "contentId" | "contentRevision">;
    /** Reserve capacity after correction admission, within the enqueue transaction. */
    schedule?: (
        tx: NonNullable<Parameters<typeof enqueueJob>[1]>,
    ) => Promise<{ delayMs?: number; rateLimited?: boolean } | null>;
}

class SummaryScheduleDeclined extends Error {}

/**
 * Queue a summary, or return the job already queued for this recording.
 *
 * The dedupe is the partial unique index on `(kind, subject_id)`, so a
 * double-clicked button, two browser tabs, and a manual click racing an
 * auto-summary all converge on one job rather than paying for the work twice.
 */
export function enqueueSummaryJob(
    input: EnqueueSummaryInput & { trigger: "manual" },
): Promise<EnqueueJobResult>;
export function enqueueSummaryJob(
    input: EnqueueSummaryInput,
): Promise<EnqueueJobResult | null>;
export async function enqueueSummaryJob(
    input: EnqueueSummaryInput,
): Promise<EnqueueJobResult | null> {
    const orgUserId =
        input.profileRevisionId || input.trigger === "auto"
            ? await getOrgUserId()
            : null;
    const queue = async (executor?: Parameters<typeof enqueueJob>[1]) => {
        const owner = input.ownerUserId ?? input.userId;
        const target = { itemId: input.recordingId, userId: owner };
        if (input.trigger === "auto" && executor) {
            const recording = await lockTrimRecording(
                executor,
                owner,
                input.recordingId,
            );
            if (!recording)
                await executor
                    .select({ id: chatterItems.id })
                    .from(chatterItems)
                    .where(
                        and(
                            eq(chatterItems.id, input.recordingId),
                            eq(chatterItems.userId, owner),
                        ),
                    )
                    .for("update");
            if (input.expectedInput) {
                const preferred = await readPreferredTranscriptInput(
                    input.recordingId,
                    owner,
                    executor,
                );
                if (
                    preferred?.contentId !== input.expectedInput.contentId ||
                    preferred.contentRevision !==
                        input.expectedInput.contentRevision
                )
                    return null;
            }
            if (
                recording &&
                (await readSummaryCorrectionBlocker(
                    executor,
                    input.recordingId,
                    owner,
                    orgUserId,
                ))
            ) {
                if (input.deferForCorrection)
                    throw new JobDeferredError(
                        CORRECTION_RECHECK_MS,
                        "Waiting for transcript correction",
                    );
                return null;
            }
            if (
                !(await mayAutomaticallyReplaceSummary(
                    owner,
                    input.recordingId,
                    executor,
                ))
            )
                return null;
            if (
                !(await mayEnqueueAutomaticStepInTx(
                    executor,
                    target,
                    "summary",
                    input.view,
                    input.userId,
                ))
            )
                return null;
        }
        let profileRevisionId = input.profileRevisionId;
        if (input.rememberedProfile && executor) {
            const rows = await executor
                .select({ phases: itemProcessing.phases })
                .from(itemProcessing)
                .where(
                    and(
                        eq(itemProcessing.itemId, input.recordingId),
                        eq(itemProcessing.userId, owner),
                        input.view === "org"
                            ? undefined
                            : eq(itemProcessing.view, "private"),
                    ),
                );
            if (
                rows.some(
                    ({ phases: { categorize } }) =>
                        categorize?.profileSource === "folder" ||
                        categorize?.profileChoice === "manual",
                )
            )
                profileRevisionId = undefined;
        }
        const request = {
            ...(input.delayMs ? { delayMs: input.delayMs } : {}),
            ...(input.schedule
                ? {
                      scheduleNew: async (
                          tx: NonNullable<Parameters<typeof enqueueJob>[1]>,
                      ) => {
                          const schedule = await input.schedule?.(tx);
                          if (!schedule) throw new SummaryScheduleDeclined();
                          return {
                              delayMs: schedule.delayMs,
                              ...(schedule.rateLimited
                                  ? { payload: { rateLimited: true } }
                                  : {}),
                          };
                      },
                  }
                : {}),
            // A click starts what a rate limit put off, not wait for it.
            ...(input.trigger === "manual" ? { takeOverDelayed: {} } : {}),
            userId: input.userId,
            ...(input.ownerUserId
                ? {
                      pipeline: {
                          itemId: input.recordingId,
                          userId: input.ownerUserId,
                          phase: "summary" as const,
                          step: "summary" as const,
                          existingOnly: input.trigger === "manual",
                      },
                  }
                : {}),
            kind: SUMMARY_JOB_KIND,
            subjectId: recordingJobSubject(
                input.recordingId,
                input.view ?? "private",
            ),
            priority:
                input.trigger === "manual"
                    ? SUMMARY_PRIORITY_MANUAL
                    : SUMMARY_PRIORITY_AUTO,
            maxAttempts: SUMMARY_MAX_ATTEMPTS,
            payload: {
                recordingId: input.recordingId,
                ...(input.reviseWithRemarks ? { reviseWithRemarks: true } : {}),
                ...(input.replaceEdited ? { replaceEdited: true } : {}),
                ...(input.expectedSummaryId !== undefined
                    ? { expectedSummaryId: input.expectedSummaryId }
                    : {}),
                ...(input.expectedSummaryRevision !== undefined
                    ? { expectedSummaryRevision: input.expectedSummaryRevision }
                    : {}),
                ...(input.presetId ? { presetId: input.presetId } : {}),
                ...(profileRevisionId ? { profileRevisionId } : {}),
                trigger: input.trigger,
                ...(input.view === "org" ? { view: "org" } : {}),
                ...(input.rateLimited ? { rateLimited: true } : {}),
            },
        };
        return executor ? enqueueJob(request, executor) : enqueueJob(request);
    };

    const enqueued = await (input.profileRevisionId
        ? withProfileRevisionGuard(
              {
                  revisionId: input.profileRevisionId,
                  actorUserId: input.userId,
                  organizationUserId: orgUserId,
                  pipelineTarget: {
                      itemId: input.recordingId,
                      userId: input.ownerUserId ?? input.userId,
                  },
              },
              queue,
          )
        : input.trigger === "auto"
          ? db.transaction(queue)
          : queue()
    ).catch((error: unknown) => {
        if (error instanceof SummaryScheduleDeclined) return null;
        throw error;
    });
    // Start it now rather than at the next sweep, when this process is the
    // one that will run it. Costs nothing when it is not.
    if (enqueued?.created) nudge();
    return enqueued;
}
