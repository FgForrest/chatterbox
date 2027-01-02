import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { publishAgendaEventInTx } from "@/db/queries/agenda-events";
import { lockClaimedRecordingFinalizeInTx } from "@/db/queries/async-jobs";
import { lockRecorderCredential } from "@/db/queries/recorder-credentials";
import {
    attachSessionScreenshotsInTx,
    lockScreenshotOwner,
    releaseSessionScreenshotsInTx,
} from "@/db/queries/recording-screenshots";
import {
    finalizeJobScope,
    releaseSessionChunksInTx,
} from "@/db/queries/recording-session-sweep";
import {
    asyncJobs,
    recordingCaptureKeys,
    recordingSessions,
    recordings,
} from "@/db/schema";
import { AppError, ErrorCode } from "@/lib/errors";
import { JobAbortedError } from "@/lib/jobs/retryable";
import {
    RECORDING_SESSION_FINALIZE_JOB_KIND,
    RECORDING_SESSION_FINALIZE_TIMEOUT_MS,
} from "./finalize-job";
import { MAX_SCREENSHOTS } from "./screenshot-config";
import { screenshotManifestDigest } from "./screenshot-crypto";
import { getRecordingSessionForUser, type RecordingSessionRow } from "./store";

const EMPTY_MANIFEST_DIGEST = screenshotManifestDigest([]);

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type RecordingFinalizeAttempt = {
    session: RecordingSessionRow;
    jobId: string;
    claimToken?: string;
    signal: AbortSignal;
};

function conflict() {
    return new AppError(
        ErrorCode.CONFLICT,
        "Recording publication does not match the session receipt",
        409,
    );
}

function ownedSession(session: RecordingSessionRow) {
    return and(
        eq(recordingSessions.id, session.id),
        eq(recordingSessions.userId, session.userId),
    );
}

async function lockFinalizeSession(tx: Tx, attempt: RecordingFinalizeAttempt) {
    const original = attempt.session;
    attempt.signal.throwIfAborted();
    const [session] = await tx
        .select()
        .from(recordingSessions)
        .where(ownedSession(original))
        .for("update");
    if (
        !session ||
        session.captureKeyId !== original.captureKeyId ||
        session.clientRecordingId !== original.clientRecordingId ||
        // Not the recorder key: pairing the extension again changes it meanwhile.
        (session.jobId !== attempt.jobId &&
            !(
                session.jobId === null &&
                session.screenshotManifestDigest === null
            )) ||
        !attempt.claimToken ||
        !(await lockClaimedRecordingFinalizeInTx(tx, {
            jobId: attempt.jobId,
            claimToken: attempt.claimToken,
            userId: original.userId,
            sessionId: session.id,
            kind: RECORDING_SESSION_FINALIZE_JOB_KIND,
        }))
    ) {
        throw new JobAbortedError("Recording finalization claim was lost");
    }
    attempt.signal.throwIfAborted();
    if (
        session.screenshotManifestDigest !==
            original.screenshotManifestDigest ||
        session.screenshotsAccepted !== original.screenshotsAccepted
    )
        throw conflict();
    return session;
}

function matchesWitness(session: RecordingSessionRow, recordingId: string) {
    const {
        screenshotManifestDigest: digest,
        screenshotsAccepted: accepted,
        screenshotsAttached: attached,
        screenshotsDropped: dropped,
    } = session;
    if (digest === null)
        return (
            session.recordingId === null || session.recordingId === recordingId
        );
    return (
        /^[0-9a-f]{64}$/.test(digest) &&
        (digest === EMPTY_MANIFEST_DIGEST) === (accepted === 0) &&
        session.recordingId === recordingId &&
        accepted !== null &&
        accepted >= 0 &&
        accepted <= MAX_SCREENSHOTS &&
        attached !== null &&
        attached >= 0 &&
        dropped !== null &&
        dropped >= 0 &&
        attached + dropped === accepted
    );
}

/** Fence publication and attach screenshots inside the new recording's insert transaction. */
export async function publishRecordingSessionInTx(
    tx: Tx,
    attempt: RecordingFinalizeAttempt,
    recording: { recordingId: string; userId: string; durationMs: number },
) {
    await lockRecorderCredential(tx, attempt.session, "finalize");
    const session = await lockFinalizeSession(tx, attempt);
    if (
        session.status !== "completing" ||
        session.recordingId !== null ||
        session.screenshotsAttached !== null ||
        session.screenshotsDropped !== null
    )
        throw conflict();
    await attachSessionScreenshotsInTx(tx, session, recording);
    attempt.signal.throwIfAborted();
}

/** Verify the committed recording and receipt before settling the capture. */
export async function markRecordingSessionCompleted(
    attempt: RecordingFinalizeAttempt,
    recordingId: string,
): Promise<void> {
    await db.transaction(async (tx) => {
        await lockRecorderCredential(tx, attempt.session, "finalize");
        const [recording] = await tx
            .select({ id: recordings.id })
            .from(recordings)
            .where(
                and(
                    eq(recordings.id, recordingId),
                    eq(recordings.userId, attempt.session.userId),
                    eq(
                        recordings.plaudFileId,
                        `meeting-${attempt.session.clientRecordingId}`,
                    ),
                ),
            )
            .for("update");
        const session = await lockFinalizeSession(tx, attempt);
        if (!recording) throw conflict();
        if (!matchesWitness(session, recordingId)) throw conflict();
        if (
            session.status === "completed" &&
            session.recordingId === recordingId
        )
            return;
        if (session.status !== "completing") throw conflict();

        await completeInTx(tx, session, recordingId);
        attempt.signal.throwIfAborted();
    });
}

async function completeInTx(
    tx: Tx,
    session: RecordingSessionRow,
    recordingId: string,
) {
    const captureScope = and(
        eq(recordingCaptureKeys.id, session.captureKeyId),
        eq(recordingCaptureKeys.userId, session.userId),
        eq(recordingCaptureKeys.apiKeyId, session.apiKeyId),
        eq(recordingCaptureKeys.clientRecordingId, session.clientRecordingId),
    );
    const [capture] = await tx
        .select()
        .from(recordingCaptureKeys)
        .where(captureScope)
        .for("update");
    if (
        !capture ||
        (capture.activeSessionId !== null &&
            capture.activeSessionId !== session.id) ||
        capture.status === "discarded"
    )
        throw conflict();
    const now = new Date();
    await tx
        .update(recordingSessions)
        .set({
            status: "completed",
            recordingId,
            lastError: null,
            terminalCode: null,
            updatedAt: now,
        })
        .where(ownedSession(session));
    if (typeof session.metadata.liveAgendaId === "string")
        await publishAgendaEventInTx(tx, session.metadata.liveAgendaId, "0");
    await tx
        .update(recordingCaptureKeys)
        .set({
            status: "completed",
            encryptedKey: null,
            activeSessionId: sql`case when ${recordingCaptureKeys.offlineKid} is not null then ${recordingCaptureKeys.activeSessionId} else null end`,
            updatedAt: now,
        })
        .where(captureScope);
}

/** Mark failure only for the current claim and an unpublished session. */
export async function markRecordingSessionFailed(
    attempt: RecordingFinalizeAttempt,
    message: string,
) {
    await db.transaction(async (tx) => {
        await lockRecorderCredential(tx, attempt.session, "finalize");
        const session = await lockFinalizeSession(tx, attempt);
        if (
            session.status !== "completing" ||
            session.recordingId !== null ||
            session.screenshotsAttached !== null ||
            session.screenshotsDropped !== null
        )
            return;
        const [published] = await tx
            .select({ id: recordings.id })
            .from(recordings)
            .where(
                and(
                    eq(recordings.userId, session.userId),
                    eq(
                        recordings.plaudFileId,
                        `meeting-${session.clientRecordingId}`,
                    ),
                ),
            );
        if (published) return;
        await failInTx(tx, session, message);
        attempt.signal.throwIfAborted();
    });
}

async function failInTx(
    tx: Tx,
    session: RecordingSessionRow,
    message: string,
    receiptConflict = false,
) {
    await releaseSessionScreenshotsInTx(
        tx,
        session.userId,
        session.id,
        "session-finalize-failed",
    );
    await tx
        .update(recordingSessions)
        .set({
            status: "failed",
            lastError: message,
            terminalCode: receiptConflict
                ? "finalize_receipt_conflict"
                : "finalize_failed",
            updatedAt: new Date(),
        })
        .where(ownedSession(session));
}

/** Repair a completing session after the finalization queue no longer owns it. */
export async function reconcileRecordingSession(
    userId: string,
    sessionId: string,
    now = new Date(),
    failedJobId?: string,
): Promise<boolean> {
    const original = await getRecordingSessionForUser(sessionId, userId);
    if (original?.status !== "completing") return false;
    return db.transaction(async (tx) => {
        if (!(await lockScreenshotOwner(tx, userId, true))) return false;
        await lockRecorderCredential(tx, original, "finalize");
        const recordingScope = and(
            eq(recordings.userId, userId),
            eq(recordings.plaudFileId, `meeting-${original.clientRecordingId}`),
        );
        const [seen] = await tx
            .select({ id: recordings.id })
            .from(recordings)
            .where(recordingScope);
        const [recording] = seen
            ? await tx
                  .select({ id: recordings.id })
                  .from(recordings)
                  .where(recordingScope)
                  .for("update", { skipLocked: true })
            : [];
        if (seen && !recording) return false;
        const [session] = await tx
            .select()
            .from(recordingSessions)
            .where(ownedSession(original))
            .for("update", { skipLocked: true });
        if (session?.status !== "completing") return false;

        const jobs = await tx
            .select({ id: asyncJobs.id, status: asyncJobs.status })
            .from(asyncJobs)
            .where(finalizeJobScope(session))
            .orderBy(desc(asyncJobs.createdAt), asyncJobs.id)
            .for("update");
        if (
            jobs.some(
                ({ status }) => status === "pending" || status === "processing",
            )
        )
            return false;
        if (failedJobId && !jobs.some(({ id }) => id === failedJobId))
            return false;
        if (
            !jobs.length &&
            session.updatedAt.getTime() >
                now.getTime() - RECORDING_SESSION_FINALIZE_TIMEOUT_MS
        )
            return false;

        if (!recording) {
            const [published] = await tx
                .select({ id: recordings.id })
                .from(recordings)
                .where(recordingScope);
            if (published) return false;
        }
        if (recording && matchesWitness(session, recording.id)) {
            await completeInTx(tx, session, recording.id);
            await releaseSessionScreenshotsInTx(
                tx,
                userId,
                session.id,
                "session-reconciled",
            );
            await releaseSessionChunksInTx(tx, session);
        } else {
            const receiptConflict =
                Boolean(recording) ||
                session.recordingId !== null ||
                session.screenshotsAttached !== null ||
                session.screenshotsDropped !== null;
            await failInTx(
                tx,
                session,
                receiptConflict
                    ? "Recording publication does not match the session receipt"
                    : "The recording could not be finalized.",
                receiptConflict,
            );
        }
        return true;
    });
}
