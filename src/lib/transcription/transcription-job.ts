import {
    type EnqueueJobResult,
    enqueueJob,
    pipelineJobTransaction,
} from "@/db/queries/async-jobs";
import { nudge } from "@/lib/jobs/nudge";
import { InvalidJobPayloadError } from "@/lib/jobs/types";
import { mayEnqueueAutomaticStepInTx } from "@/lib/profiles/automatic";
import { recordingLanguage } from "@/lib/recordings/language";
import { type RecordingView, recordingJobSubject } from "@/lib/sharing/view";
import type { TranscriptSource } from "@/lib/transcription/persist";

export const TRANSCRIPTION_JOB_KIND = "transcription";
export const TRANSCRIPTION_PRIORITY_MANUAL = 10;
export const TRANSCRIPTION_PRIORITY_AUTO = 0;
export const TRANSCRIPTION_MAX_ATTEMPTS = 3;
export const TRANSCRIPTION_TIMEOUT_MS = 60 * 60 * 1000;

export interface TranscriptionJobPayload {
    recordingId: string;
    trigger: "manual" | "sync" | "upload" | "pipeline";
    providerId?: string;
    profileRevisionId?: string;
    model?: string;
    attributionSource?: TranscriptSource;
    language?: string;
    force: boolean;
    /** Absent on the private view, which is every job queued before views existed. */
    view?: RecordingView;
}

/** Validate a persisted transcription job payload. */
export function parseTranscriptionJobPayload(
    raw: Record<string, unknown>,
): TranscriptionJobPayload {
    if (typeof raw.recordingId !== "string" || raw.recordingId.length === 0) {
        throw new InvalidJobPayloadError(
            TRANSCRIPTION_JOB_KIND,
            "recordingId must be a non-empty string",
        );
    }
    if (
        raw.trigger !== "manual" &&
        raw.trigger !== "sync" &&
        raw.trigger !== "upload" &&
        raw.trigger !== "pipeline"
    ) {
        throw new InvalidJobPayloadError(
            TRANSCRIPTION_JOB_KIND,
            'trigger must be "manual", "sync", "upload", or "pipeline"',
        );
    }
    if (raw.providerId !== undefined && typeof raw.providerId !== "string") {
        throw new InvalidJobPayloadError(
            TRANSCRIPTION_JOB_KIND,
            "providerId must be a string when present",
        );
    }
    if (
        raw.profileRevisionId !== undefined &&
        (typeof raw.profileRevisionId !== "string" ||
            !raw.profileRevisionId ||
            raw.providerId !== undefined ||
            raw.trigger !== "manual" ||
            raw.view === "org")
    ) {
        throw new InvalidJobPayloadError(
            TRANSCRIPTION_JOB_KIND,
            "profileRevisionId requires private manual transcription without a provider override",
        );
    }
    if (raw.model !== undefined && typeof raw.model !== "string") {
        throw new InvalidJobPayloadError(
            TRANSCRIPTION_JOB_KIND,
            "model must be a string when present",
        );
    }
    const attributionSource =
        raw.attributionSource === "mixed" ? undefined : raw.attributionSource;
    if (
        attributionSource !== undefined &&
        attributionSource !== "riffado" &&
        attributionSource !== "plaud"
    ) {
        throw new InvalidJobPayloadError(
            TRANSCRIPTION_JOB_KIND,
            'attributionSource must be "riffado" or "plaud" when present',
        );
    }
    if (raw.force !== undefined && typeof raw.force !== "boolean") {
        throw new InvalidJobPayloadError(
            TRANSCRIPTION_JOB_KIND,
            "force must be a boolean when present",
        );
    }
    if (
        raw.view !== undefined &&
        raw.view !== "org" &&
        raw.view !== "private"
    ) {
        throw new InvalidJobPayloadError(
            TRANSCRIPTION_JOB_KIND,
            'view must be "private" or "org" when present',
        );
    }
    if (
        raw.language !== undefined &&
        (!recordingLanguage(raw.language) ||
            raw.trigger !== "manual" ||
            raw.force !== true)
    ) {
        throw new InvalidJobPayloadError(
            TRANSCRIPTION_JOB_KIND,
            "language requires a manual re-transcription and an ISO 639-1 code",
        );
    }
    return {
        recordingId: raw.recordingId,
        trigger: raw.trigger,
        providerId: raw.providerId,
        ...(raw.profileRevisionId
            ? { profileRevisionId: raw.profileRevisionId }
            : {}),
        model: raw.model,
        ...(typeof raw.language === "string" ? { language: raw.language } : {}),
        attributionSource,
        force: raw.force ?? raw.trigger === "manual",
        ...(raw.view === "org" ? { view: "org" as const } : {}),
    };
}

interface EnqueueTranscriptionInput {
    userId: string;
    recordingId: string;
    trigger: "manual" | "sync" | "upload" | "pipeline";
    providerId?: string;
    profileRevisionId?: string;
    model?: string;
    attributionSource?: TranscriptSource;
    language?: string;
    force?: boolean;
    view?: RecordingView;
}

/** Queue transcription, or return the active job for this recording. */
export function enqueueTranscriptionJob(
    input: EnqueueTranscriptionInput & { trigger: "manual" },
    executor?: Parameters<typeof enqueueJob>[1],
): Promise<EnqueueJobResult>;
export function enqueueTranscriptionJob(
    input: EnqueueTranscriptionInput,
    executor?: Parameters<typeof enqueueJob>[1],
): Promise<EnqueueJobResult | null>;
export async function enqueueTranscriptionJob(
    input: EnqueueTranscriptionInput,
    executor?: Parameters<typeof enqueueJob>[1],
): Promise<EnqueueJobResult | null> {
    const request = {
        userId: input.userId,
        kind: TRANSCRIPTION_JOB_KIND,
        subjectId: recordingJobSubject(
            input.recordingId,
            input.view ?? "private",
        ),
        priority:
            input.trigger === "manual"
                ? TRANSCRIPTION_PRIORITY_MANUAL
                : TRANSCRIPTION_PRIORITY_AUTO,
        maxAttempts: TRANSCRIPTION_MAX_ATTEMPTS,
        payload: {
            recordingId: input.recordingId,
            trigger: input.trigger,
            ...(input.providerId ? { providerId: input.providerId } : {}),
            ...(input.profileRevisionId
                ? { profileRevisionId: input.profileRevisionId }
                : {}),
            ...(input.model ? { model: input.model } : {}),
            ...(input.language ? { language: input.language } : {}),
            ...(input.attributionSource
                ? { attributionSource: input.attributionSource }
                : {}),
            force: input.force ?? false,
            ...(input.view === "org" ? { view: "org" } : {}),
        },
    };
    const queueAutomatic = async (tx: NonNullable<typeof executor>) => {
        if (
            !(await mayEnqueueAutomaticStepInTx(
                tx,
                { itemId: input.recordingId, userId: input.userId },
                "transcribe",
                input.view,
            ))
        )
            return null;
        return enqueueJob(request, tx);
    };
    const enqueued =
        input.trigger !== "manual"
            ? await (executor
                  ? queueAutomatic(executor)
                  : pipelineJobTransaction(queueAutomatic))
            : executor
              ? await enqueueJob(request, executor)
              : await enqueueJob(request);
    if (enqueued?.created && !executor) nudge();
    return enqueued;
}
