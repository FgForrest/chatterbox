import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { publishAgendaEventInTx } from "@/db/queries/agenda-events";
import { lockClaimedRecordingFinalizeInTx } from "@/db/queries/async-jobs";
import { lockRecorderCredential } from "@/db/queries/recorder-credentials";
import { attachSessionScreenshotsInTx } from "@/db/queries/recording-screenshots";
import {
    recordingCaptureKeys,
    recordingSessions,
    recordings,
} from "@/db/schema";
import { AppError, ErrorCode } from "@/lib/errors";
import { JobAbortedError } from "@/lib/jobs/retryable";
import { RECORDING_SESSION_FINALIZE_JOB_KIND } from "./finalize-job";
import type { RecordingSessionRow } from "./store";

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
        session.apiKeyId !== original.apiKeyId ||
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

function checkWitness(session: RecordingSessionRow, recordingId: string) {
    if (session.screenshotManifestDigest === null) return;
    if (
        session.recordingId !== recordingId ||
        session.screenshotsAccepted === null ||
        session.screenshotsAccepted < 0 ||
        session.screenshotsAttached === null ||
        session.screenshotsAttached < 0 ||
        session.screenshotsDropped === null ||
        session.screenshotsDropped < 0 ||
        session.screenshotsAttached + session.screenshotsDropped !==
            session.screenshotsAccepted
    )
        throw conflict();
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
        checkWitness(session, recordingId);
        if (
            session.status === "completed" &&
            session.recordingId === recordingId
        )
            return;
        if (session.status !== "completing") throw conflict();

        const captureScope = and(
            eq(recordingCaptureKeys.id, session.captureKeyId),
            eq(recordingCaptureKeys.userId, session.userId),
            eq(recordingCaptureKeys.apiKeyId, session.apiKeyId),
            eq(
                recordingCaptureKeys.clientRecordingId,
                session.clientRecordingId,
            ),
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
            await publishAgendaEventInTx(
                tx,
                session.metadata.liveAgendaId,
                "0",
            );
        await tx
            .update(recordingCaptureKeys)
            .set({
                status: "completed",
                encryptedKey: null,
                activeSessionId: sql`case when ${recordingCaptureKeys.offlineKid} is not null then ${recordingCaptureKeys.activeSessionId} else null end`,
                updatedAt: now,
            })
            .where(captureScope);
        attempt.signal.throwIfAborted();
    });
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
        await tx
            .update(recordingSessions)
            .set({
                status: "failed",
                lastError: message,
                terminalCode: "finalize_failed",
                updatedAt: new Date(),
            })
            .where(ownedSession(session));
        attempt.signal.throwIfAborted();
    });
}
