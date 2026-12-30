import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { asyncJobs } from "@/db/schema";
import { env } from "@/lib/env";
import { JobAbortedError, JobDeferredError } from "@/lib/jobs/retryable";
import type { JobHandler, JobResult } from "@/lib/jobs/types";
import {
    type AudioConversion,
    backupRunning,
    convertRecordingAudio,
    discardConversionCopy,
    newConversionKey,
    nextAudioToConvert,
} from "@/lib/recordings/audio-encryption";
import {
    AUDIO_ENCRYPTION_JOB_KIND,
    AUDIO_ENCRYPTION_MAX_ATTEMPTS,
    type AudioEncryptionJobPayload,
    NEW_AUDIO_ENCRYPTION_PASS,
    parseAudioEncryptionJobPayload,
} from "@/lib/recordings/audio-encryption-job";
import {
    STORAGE_RECONCILIATION_JOB_KIND,
    STORAGE_RECONCILIATION_SCAN_JOB_KIND,
} from "@/lib/recordings/storage-reconciliation-job";
import { createMediaStorage } from "@/lib/storage/factory";

/** After this long the job lets the next user's run. */
const TURN_MS = 2 * 60_000;
const TURN_PAUSE_MS = 1_000;
const BACKUP_PAUSE_MS = 60_000;
const RENAMING_PAUSE_MS = 30_000;
/** So many failures in a row look like an outage. */
const MAX_FAILURES = 10;
const OUTAGE_PAUSE_MS = 10 * 60_000;

async function savePass(
    jobId: string,
    userId: string,
    claimToken: string,
    pass: AudioEncryptionJobPayload,
): Promise<void> {
    const [saved] = await db
        .update(asyncJobs)
        .set({ payload: { ...pass } })
        .where(
            and(
                eq(asyncJobs.id, jobId),
                eq(asyncJobs.userId, userId),
                eq(asyncJobs.status, "processing"),
                eq(asyncJobs.claimToken, claimToken),
            ),
        )
        .returning({ id: asyncJobs.id });
    if (!saved) throw new JobAbortedError("The job is no longer running");
}

/** Whether the user's files are being renamed, which would undo or interrupt a conversion. */
async function filesBeingRenamed(userId: string): Promise<boolean> {
    const [active] = await db
        .select({ id: asyncJobs.id })
        .from(asyncJobs)
        .where(
            and(
                eq(asyncJobs.userId, userId),
                inArray(asyncJobs.kind, [
                    STORAGE_RECONCILIATION_SCAN_JOB_KIND,
                    STORAGE_RECONCILIATION_JOB_KIND,
                ]),
                inArray(asyncJobs.status, ["pending", "processing"]),
            ),
        )
        .limit(1);
    return active !== undefined;
}

const backupPause = () =>
    new JobDeferredError(BACKUP_PAUSE_MS, "A backup is being made");

/** Encrypts one user's audio stored in plaintext, a recording at a time. */
export const audioEncryptionJobHandler: JobHandler<AudioEncryptionJobPayload> =
    {
        kind: AUDIO_ENCRYPTION_JOB_KIND,
        concurrency: 1,
        maxAttempts: AUDIO_ENCRYPTION_MAX_ATTEMPTS,
        timeoutMs: 60 * 60_000,
        backoff: { baseMs: 10 * 60_000, maxMs: 60 * 60_000 },
        parsePayload: parseAudioEncryptionJobPayload,

        async run({
            jobId,
            claimToken = "",
            userId,
            payload,
            signal,
            reportProgress,
        }): Promise<JobResult> {
            const storage = createMediaStorage();
            let pass = payload;
            const save = (next: AudioEncryptionJobPayload) => {
                pass = next;
                return savePass(jobId, userId, claimToken, next);
            };
            if (pass.converting) {
                await discardConversionCopy(storage, pass.converting);
                await save({ ...pass, converting: null });
            }
            // Queued before the setting was changed.
            if (env.AUDIO_ENCRYPTION !== "all") return { stopped: true };

            const turnEnds = Date.now() + TURN_MS;
            for (;;) {
                signal.throwIfAborted();
                const audio = await nextAudioToConvert(userId, pass.after);
                if (!audio) break;
                if (await backupRunning()) throw backupPause();
                if (await filesBeingRenamed(userId))
                    throw new JobDeferredError(
                        RENAMING_PAUSE_MS,
                        "Files are being renamed",
                    );
                if (Date.now() >= turnEnds)
                    throw new JobDeferredError(TURN_PAUSE_MS);

                const copyKey = newConversionKey(audio);
                await save({ ...pass, converting: copyKey });
                let outcome: AudioConversion | "failed";
                try {
                    outcome = await convertRecordingAudio(
                        storage,
                        audio,
                        copyKey,
                        signal,
                    );
                } catch (error) {
                    signal.throwIfAborted();
                    outcome = "failed";
                    console.error(
                        `[audio-encryption] recording ${audio.id} was not converted:`,
                        error instanceof Error
                            ? error.message
                            : "unknown error",
                    );
                }
                // Before the copy's key is forgotten; if this fails, the next attempt does it.
                if (outcome !== "converted")
                    await discardConversionCopy(storage, copyKey);
                if (outcome === "postponed") {
                    await save({ ...pass, converting: null });
                    throw backupPause();
                }
                const unusable =
                    outcome === "missing" || outcome === "unreadable";
                if (unusable)
                    console.warn(
                        `[audio-encryption] the audio of recording ${audio.id} is ${outcome}`,
                    );
                const failed = outcome === "failed";
                await save({
                    after: audio.id,
                    converting: null,
                    converted:
                        pass.converted + (outcome === "converted" ? 1 : 0),
                    unusable: pass.unusable + (unusable ? 1 : 0),
                    failed: pass.failed + (failed ? 1 : 0),
                    failedInRow: failed ? pass.failedInRow + 1 : 0,
                });
                reportProgress({
                    phase: "converting",
                    completed: pass.converted,
                });
                if (pass.failedInRow >= MAX_FAILURES) {
                    // Goes on behind them, so that they never block the rest.
                    await save({ ...pass, failedInRow: 0 });
                    throw new JobDeferredError(
                        OUTAGE_PAUSE_MS,
                        "Storage keeps failing",
                    );
                }
            }

            const { converted, unusable, failed } = pass;
            console.log(
                `[audio-encryption] user ${userId}: converted ${converted}, missing or unreadable ${unusable}, failed ${failed}`,
            );
            if (failed > 0) {
                await save(NEW_AUDIO_ENCRYPTION_PASS);
                throw new Error("Some audio could not be encrypted");
            }
            return { converted, unusable };
        },
    };
