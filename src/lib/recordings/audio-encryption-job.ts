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
    converted: number;
    /** No object in storage, or one this instance's key does not open. */
    unusable: number;
    /** Worth another pass. */
    failed: number;
    /** Failures since the last recording that did not fail. */
    failedInRow: number;
}

export const NEW_AUDIO_ENCRYPTION_PASS: AudioEncryptionJobPayload = {
    after: "",
    converting: null,
    converted: 0,
    unusable: 0,
    failed: 0,
    failedInRow: 0,
};

/** Validate a persisted pass. */
export function parseAudioEncryptionJobPayload(
    raw: Record<string, unknown>,
): AudioEncryptionJobPayload {
    const { after, converting, converted, unusable, failed, failedInRow } = {
        ...NEW_AUDIO_ENCRYPTION_PASS,
        ...raw,
    };
    if (
        typeof after !== "string" ||
        (converting !== null && typeof converting !== "string") ||
        typeof converted !== "number" ||
        typeof unusable !== "number" ||
        typeof failed !== "number" ||
        typeof failedInRow !== "number"
    )
        throw new InvalidJobPayloadError(
            AUDIO_ENCRYPTION_JOB_KIND,
            "the pass has an unexpected shape",
        );
    return { after, converting, converted, unusable, failed, failedInRow };
}

/** Copies that a job left behind when it was given up, by user. */
async function abandonedCopies(): Promise<Map<string, string>> {
    const latest = await db
        .selectDistinctOn([asyncJobs.userId], {
            userId: asyncJobs.userId,
            status: asyncJobs.status,
            payload: asyncJobs.payload,
        })
        .from(asyncJobs)
        .where(eq(asyncJobs.kind, AUDIO_ENCRYPTION_JOB_KIND))
        .orderBy(asyncJobs.userId, desc(asyncJobs.createdAt));
    const copies = new Map<string, string>();
    for (const { userId, status, payload } of latest) {
        const converting = payload.converting;
        if (status === "failed" && typeof converting === "string")
            copies.set(userId, converting);
    }
    return copies;
}

/** Queue one pass for every user with audio not known to be encrypted, or a copy to remove. */
export async function seedAudioEncryptionJobs(): Promise<number> {
    if (env.AUDIO_ENCRYPTION !== "all") return 0;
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
    const copies = await abandonedCopies();
    const userIds = new Set([
        ...owners.map((owner) => owner.userId),
        ...copies.keys(),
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
                converting: copies.get(userId) ?? null,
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
    if (started || env.AUDIO_ENCRYPTION !== "all") return;
    started = true;
    void seed();
    setInterval(() => void seed(), SEED_INTERVAL_MS).unref?.();
}
