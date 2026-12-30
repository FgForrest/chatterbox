import { and, desc, eq, exists } from "drizzle-orm";
import { db } from "@/db";
import { enqueueJob } from "@/db/queries/async-jobs";
import { asyncJobs, recordings, users } from "@/db/schema";
import { env } from "@/lib/env";
import { nudge } from "@/lib/jobs/nudge";
import { InvalidJobPayloadError } from "@/lib/jobs/types";
import { audioToConvert } from "@/lib/recordings/audio-encryption";

export const AUDIO_ENCRYPTION_JOB_KIND = "recording.audio-encryption";
export const AUDIO_ENCRYPTION_MAX_ATTEMPTS = 3;

/** Where one pass over a user's recordings stands. Ids and counts only. */
export interface AudioEncryptionJobPayload {
    /** The last recording that was dealt with; the pass goes in id order. */
    after: string;
    /** Storage key of an encrypted copy that may exist and has not replaced its original. */
    converting: string | null;
    /** The recording of that copy. */
    convertingId: string | null;
    /** A recording whose conversion ended with the process or the attempt, once so far. */
    interruptedId: string | null;
    converted: number;
    /** No object in storage, or one this instance's key does not open. */
    unusable: number;
    /** Worth another pass. */
    failed: number;
    /** Failures since the last recording that did not fail. */
    failedInRow: number;
    /** What the log said last and when, so that a long wait does not repeat it all the time. */
    said: string | null;
    saidAt: number;
}

export const NEW_AUDIO_ENCRYPTION_PASS: AudioEncryptionJobPayload = {
    after: "",
    converting: null,
    convertingId: null,
    interruptedId: null,
    converted: 0,
    unusable: 0,
    failed: 0,
    failedInRow: 0,
    said: null,
    saidAt: 0,
};

const isText = (value: unknown) => value === null || typeof value === "string";

/** Validate a persisted pass. */
export function parseAudioEncryptionJobPayload(
    raw: Record<string, unknown>,
): AudioEncryptionJobPayload {
    const pass = { ...NEW_AUDIO_ENCRYPTION_PASS, ...raw };
    const texts = [
        pass.converting,
        pass.convertingId,
        pass.interruptedId,
        pass.said,
    ];
    const counts = [
        pass.converted,
        pass.unusable,
        pass.failed,
        pass.failedInRow,
        pass.saidAt,
    ];
    if (
        typeof pass.after !== "string" ||
        !texts.every(isText) ||
        !counts.every((count) => typeof count === "number")
    )
        throw new InvalidJobPayloadError(
            AUDIO_ENCRYPTION_JOB_KIND,
            "the pass has an unexpected shape",
        );
    return pass;
}

/** Passes given up in the middle of a recording, by user: to go on with, and a copy to remove. */
async function abandonedPasses(): Promise<
    Map<string, Record<string, unknown>>
> {
    const latest = await db
        .selectDistinctOn([asyncJobs.userId], {
            userId: asyncJobs.userId,
            status: asyncJobs.status,
            payload: asyncJobs.payload,
        })
        .from(asyncJobs)
        .where(eq(asyncJobs.kind, AUDIO_ENCRYPTION_JOB_KIND))
        .orderBy(asyncJobs.userId, desc(asyncJobs.createdAt));
    return new Map(
        latest
            .filter((job) => job.status === "failed" && job.payload.converting)
            .map((job) => [job.userId, job.payload]),
    );
}

async function ownersOfAudioToConvert(): Promise<string[]> {
    if (env.AUDIO_ENCRYPTION !== "all") return [];
    const owners = await db
        .select({ userId: users.id })
        .from(users)
        .where(
            exists(
                db
                    .select({ id: recordings.id })
                    .from(recordings)
                    .where(
                        and(eq(recordings.userId, users.id), audioToConvert()),
                    ),
            ),
        );
    return owners.map((owner) => owner.userId);
}

/**
 * Queue one pass for every user with audio not known to be encrypted. In every mode, also for a
 * user whose last pass left a copy to remove.
 */
export async function seedAudioEncryptionJobs(): Promise<number> {
    const abandoned = await abandonedPasses();
    const userIds = new Set([
        ...(await ownersOfAudioToConvert()),
        ...abandoned.keys(),
    ]);
    let queued = 0;
    for (const userId of userIds) {
        const { created } = await enqueueJob({
            userId,
            kind: AUDIO_ENCRYPTION_JOB_KIND,
            subjectId: userId,
            maxAttempts: AUDIO_ENCRYPTION_MAX_ATTEMPTS,
            payload: {
                ...NEW_AUDIO_ENCRYPTION_PASS,
                ...abandoned.get(userId),
            },
        });
        if (created) queued++;
    }
    if (queued > 0) nudge();
    return queued;
}

/** Picks up what a given-up job, a skipped recording or an outage left. */
const SEED_INTERVAL_MS = 6 * 60 * 60_000;

async function seed(): Promise<void> {
    try {
        const queued = await seedAudioEncryptionJobs();
        if (queued > 0)
            console.log(
                `[audio-encryption] checking the stored audio of ${queued} user(s)`,
            );
    } catch (error) {
        console.error("[audio-encryption] could not start:", error);
    }
}

let started = false;

/** Queue conversions now and every few hours. Safe to call more than once per process. */
export function startAudioEncryptionSeeder(): void {
    if (started) return;
    started = true;
    void seed();
    setInterval(() => void seed(), SEED_INTERVAL_MS).unref?.();
}
