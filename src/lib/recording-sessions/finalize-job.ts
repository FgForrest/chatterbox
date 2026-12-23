import { type EnqueueJobResult, enqueueJob } from "@/db/queries/async-jobs";

import { InvalidJobPayloadError } from "@/lib/jobs/types";

export const RECORDING_SESSION_FINALIZE_JOB_KIND = "recording-session-finalize";
export const RECORDING_SESSION_FINALIZE_MAX_ATTEMPTS = 3;
export const RECORDING_SESSION_FINALIZE_TIMEOUT_MS = 30 * 60 * 1000;

export interface RecordingSessionFinalizePayload {
    sessionId: string;
}

export function parseRecordingSessionFinalizePayload(
    raw: Record<string, unknown>,
): RecordingSessionFinalizePayload {
    if (typeof raw.sessionId !== "string" || raw.sessionId.length === 0) {
        throw new InvalidJobPayloadError(
            RECORDING_SESSION_FINALIZE_JOB_KIND,
            "sessionId must be a non-empty string",
        );
    }
    return { sessionId: raw.sessionId };
}

export function enqueueRecordingSessionFinalize(
    input: { userId: string; sessionId: string },
    tx: NonNullable<Parameters<typeof enqueueJob>[1]>,
): Promise<EnqueueJobResult> {
    return enqueueJob(
        {
            userId: input.userId,
            kind: RECORDING_SESSION_FINALIZE_JOB_KIND,
            subjectId: input.sessionId,
            priority: 5,
            maxAttempts: RECORDING_SESSION_FINALIZE_MAX_ATTEMPTS,
            payload: { sessionId: input.sessionId },
        },
        tx,
    );
}
