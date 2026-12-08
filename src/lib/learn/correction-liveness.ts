import { and, eq, gt, inArray, or, sql } from "drizzle-orm";
import type { db } from "@/db";
import {
    asyncJobs,
    itemProcessing,
    transcriptCorrectionPasses,
} from "@/db/schema";
import { learnReviewTimedOut } from "@/lib/pipeline/learn-timeout";
import type { ContentRevisionInput, PhaseRecord } from "@/lib/pipeline/types";
import { isRecordingShared } from "@/lib/sharing/shared";
import { type RecordingView, recordingJobSubject } from "@/lib/sharing/view";
import { readPreferredTranscriptInput } from "@/lib/transcription/read-source";

type Reader = Pick<typeof db, "select">;

export const LEARN_CORRECT_JOB_KIND = "learn.correct";
export const LEARN_CORRECT_TIMEOUT_MS = 20 * 60 * 1000;
export const CORRECTION_RECHECK_MS = 5_000;

/** Queue identity for correction on one revision in one view. */
export function correctionJobSubject(
    itemId: string,
    view: RecordingView,
    input: Pick<ContentRevisionInput, "contentId" | "contentRevision">,
): string {
    return `${recordingJobSubject(itemId, view)}:correction:${input.contentId}:${input.contentRevision}`;
}

/** Active correction jobs joined to their pass, including the previous subject format. */
export function liveCorrectionJobs(
    database: Reader,
    itemId: string,
    ownerUserId: string,
    view: RecordingView,
    input?: Pick<ContentRevisionInput, "contentId" | "contentRevision">,
    blockingAt?: Date,
) {
    const subject = recordingJobSubject(itemId, view);
    return database
        .select({ id: asyncJobs.id })
        .from(transcriptCorrectionPasses)
        .innerJoin(
            asyncJobs,
            and(
                eq(asyncJobs.userId, transcriptCorrectionPasses.actorUserId),
                eq(
                    transcriptCorrectionPasses.id,
                    sql`${asyncJobs.payload} ->> 'passId'`,
                ),
                or(
                    eq(asyncJobs.subjectId, subject),
                    eq(
                        asyncJobs.subjectId,
                        sql`${subject} || ':correction:' || ${transcriptCorrectionPasses.transcriptionId} || ':' || ${transcriptCorrectionPasses.transcriptRevision}`,
                    ),
                ),
            ),
        )
        .where(
            and(
                eq(transcriptCorrectionPasses.recordingId, itemId),
                eq(transcriptCorrectionPasses.userId, ownerUserId),
                view === "received"
                    ? sql`false`
                    : eq(transcriptCorrectionPasses.view, view),
                inArray(transcriptCorrectionPasses.status, [
                    "queued",
                    "running",
                ]),
                eq(asyncJobs.kind, LEARN_CORRECT_JOB_KIND),
                inArray(asyncJobs.status, ["pending", "processing"]),
                blockingAt
                    ? gt(
                          asyncJobs.createdAt,
                          new Date(
                              blockingAt.getTime() - LEARN_CORRECT_TIMEOUT_MS,
                          ),
                      )
                    : undefined,
                input
                    ? and(
                          eq(
                              transcriptCorrectionPasses.transcriptionId,
                              input.contentId,
                          ),
                          eq(
                              transcriptCorrectionPasses.transcriptRevision,
                              input.contentRevision,
                          ),
                      )
                    : undefined,
            ),
        );
}

/** Whether correction still blocks an automatic summary for its selected input. */
export async function correctionBlocksSummary(
    database: Reader,
    itemId: string,
    ownerUserId: string,
    orgUserId: string | null,
    input: ContentRevisionInput,
    phase: PhaseRecord | undefined,
    now = new Date(),
): Promise<boolean> {
    if (learnReviewTimedOut(phase, input)) return false;
    const view =
        orgUserId && (await isRecordingShared(itemId, orgUserId, database))
            ? "org"
            : "private";
    const [active] = await liveCorrectionJobs(
        database,
        itemId,
        ownerUserId,
        view,
        input,
        now,
    ).limit(1);
    return active !== undefined;
}

/** Re-read the selected input and timeout under the caller's recording lock. */
export async function readSummaryCorrectionBlocker(
    database: Reader,
    itemId: string,
    ownerUserId: string,
    orgUserId: string | null,
    input?: ContentRevisionInput,
    now = new Date(),
): Promise<boolean> {
    input ??=
        (await readPreferredTranscriptInput(itemId, ownerUserId, database)) ??
        undefined;
    if (!input) return false;
    const [processing] = await database
        .select({ phases: itemProcessing.phases })
        .from(itemProcessing)
        .where(
            and(
                eq(itemProcessing.itemId, itemId),
                eq(itemProcessing.userId, ownerUserId),
                eq(itemProcessing.view, "private"),
            ),
        )
        .limit(1);
    return correctionBlocksSummary(
        database,
        itemId,
        ownerUserId,
        orgUserId,
        input,
        processing?.phases.learn,
        now,
    );
}
