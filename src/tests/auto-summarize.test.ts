import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { resolvedAudioProfile } from "@/tests/profiles/seeded-profile-fixture";

const profileMocks = vi.hoisted(() => ({
    resolveItemProfile: vi.fn(),
}));

vi.mock("@/lib/profiles/resolve", () => ({
    resolveItemProfile: profileMocks.resolveItemProfile,
}));

const pipelineMocks = vi.hoisted(() => ({
    completeProcessingGenerationInTx: vi.fn(),
    gatherFacts: vi.fn(),
    readProcessing: vi.fn(),
    requestAdvance: vi.fn(),
    requestAdvanceInTx: vi.fn(),
    updatePhaseInTx: vi.fn(),
}));

vi.mock("@/lib/summary/corrections", () => ({
    summaryEditState: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/summary/replacement", () => ({
    mayAutomaticallyReplaceSummary: vi.fn().mockResolvedValue(true),
}));

vi.mock("@/db", () => ({
    db: {
        select: vi.fn(),
        insert: vi.fn(),
        update: vi.fn(),
        delete: vi.fn(),
        transaction: vi.fn(),
    },
}));

vi.mock("@/lib/encryption", () => ({
    decrypt: vi.fn().mockReturnValue("fake-api-key"),
    encrypt: vi.fn((plaintext: string) => `encrypted:${plaintext}`),
}));

vi.mock("@/lib/storage/factory", () => {
    const createStorage = vi.fn().mockReturnValue({
        downloadFile: vi.fn().mockResolvedValue(Buffer.from("audio-data")),
    });
    return {
        createMediaStorage: createStorage,
        createPlainStorage: createStorage,
    };
});

vi.mock("openai", () => {
    // biome-ignore lint/complexity/useArrowFunction: mock must be constructable
    const MockOpenAI = vi.fn(function () {
        return {
            audio: {
                transcriptions: {
                    create: vi.fn().mockResolvedValue({
                        text: "Fresh transcript",
                        language: "en",
                    }),
                },
            },
        };
    });
    return { OpenAI: MockOpenAI };
});

vi.mock("@/lib/webhooks/emit", () => ({
    emitEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/entitlements", () => ({
    isHostedLockedOut: vi.fn().mockResolvedValue(false),
}));

vi.mock("@/db/queries/pipeline", () => ({
    completeProcessingGenerationInTx:
        pipelineMocks.completeProcessingGenerationInTx,
}));

vi.mock("@/lib/pipeline/facts", () => ({
    gatherFacts: pipelineMocks.gatherFacts,
}));

vi.mock("@/lib/pipeline/state", () => ({
    readProcessing: pipelineMocks.readProcessing,
    updatePhaseInTx: pipelineMocks.updatePhaseInTx,
}));

vi.mock("@/lib/pipeline/trigger", () => ({
    PIPELINE_ADVANCE_JOB_KIND: "pipeline.advance",
    requestAdvance: pipelineMocks.requestAdvance,
    requestAdvanceInTx: pipelineMocks.requestAdvanceInTx,
}));

vi.mock("@/lib/env", () => ({
    env: {
        WHISPER_MAX_BYTES: 24 * 1024 * 1024,
        WHISPER_COMPRESS_BITRATE_KBPS: 12,
        WHISPER_REQUEST_TIMEOUT_MS: 60 * 60 * 1000,
        AUTO_SUMMARY_RATE_LIMIT_PER_HOUR: 60,
    },
}));

vi.mock("@/lib/hosted/transcription/mynah", () => ({
    isMynahConfigured: vi.fn().mockReturnValue(false),
    transcribeViaMynah: vi.fn(),
}));

vi.mock("@/lib/ai/generate-title", () => ({
    generateTitleFromTranscription: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/lib/plaud/client-factory", () => ({
    createPlaudClient: vi.fn(),
}));

// No backlog the hourly cap put off: the cap decides.
vi.mock("@/db/queries/async-jobs", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/db/queries/async-jobs")>()),
    countRateLimitedJobs: vi.fn().mockResolvedValue(0),
}));
vi.mock("@/lib/summary/summary-job", () => ({
    SUMMARY_JOB_KIND: "summary",
    enqueueSummaryJob: vi.fn(),
}));

// The write itself runs; the test reads what it was asked to do.
vi.mock("@/lib/transcription/persist", async (importOriginal) => {
    const actual =
        await importOriginal<typeof import("@/lib/transcription/persist")>();
    return {
        ...actual,
        upsertTranscription: vi.fn(actual.upsertTranscription),
    };
});

vi.mock("@/lib/rate-limit", () => ({
    consumeRateLimitBucket: vi.fn().mockResolvedValue({
        allowed: true,
        limit: 60,
        remaining: 59,
        resetAt: new Date(Date.now() + 3600_000),
    }),
}));

import { db } from "@/db";
import { countRateLimitedJobs } from "@/db/queries/async-jobs";
import { pipelineAdvanceJobHandler } from "@/lib/pipeline/advance-job";
import type { PipelineFacts } from "@/lib/pipeline/types";
import { consumeRateLimitBucket } from "@/lib/rate-limit";
import { enqueueSummaryJob } from "@/lib/summary/summary-job";
import { upsertTranscription } from "@/lib/transcription/persist";
import { transcribeRecording } from "@/lib/transcription/transcribe-recording";
import { emitEvent } from "@/lib/webhooks/emit";

type UserSettingsRow = {
    autoGenerateTitle: boolean;
    syncTitleToPlaud: boolean;
    autoSummarize: boolean;
    autoSummarizePreset: string | null;
};

let pipelineFacts: PipelineFacts;
let scheduled: { delayMs?: number; rateLimited?: boolean } | null;

/**
 * Mount the standard select-chain mocks that `transcribeRecording` walks
 * through before reaching the auto-summarize branch:
 *   1. recording lookup
 *   2. existing 'riffado' transcription (present iff `existingText` is set)
 *   3. legacy default credentials (transcription provider)
 *   4. userSettings row
 */
function mountSelectChain(
    settings: UserSettingsRow,
    existingText: string | null = null,
) {
    profileMocks.resolveItemProfile.mockResolvedValue(
        resolvedAudioProfile({
            autoGenerateTitle: settings.autoGenerateTitle,
            autoSummarize: settings.autoSummarize,
            autoSummarizePreset: settings.autoSummarizePreset,
        }),
    );
    (db.select as Mock)
        .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
                innerJoin: vi.fn().mockReturnValue({
                    where: vi.fn().mockReturnValue({
                        limit: vi.fn().mockResolvedValue([
                            {
                                id: "rec-1",
                                userId: "user-1",
                                plaudFileId: "plaud-1",
                                title: "Original Title",
                                storagePath: "test.mp3",
                                deletedAt: null,
                            },
                        ]),
                    }),
                }),
            }),
        })
        .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
                where: vi.fn().mockReturnValue({
                    limit: vi
                        .fn()
                        .mockResolvedValue(
                            existingText
                                ? [{ id: "trans-1", text: existingText }]
                                : [],
                        ),
                }),
            }),
        })
        .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
                where: vi.fn().mockReturnValue({
                    limit: vi.fn().mockResolvedValue([
                        {
                            id: "creds-1",
                            userId: "user-1",
                            provider: "openai",
                            apiKey: "encrypted-key",
                            defaultModel: "whisper-1",
                            baseUrl: null,
                            isDefaultTranscription: true,
                            isDefaultEnhancement: false,
                            isDefaultLearn: false,
                            inputUsdPerMillion: null,
                            outputUsdPerMillion: null,
                            audioUsdPerHour: null,
                            disabledAt: null,
                            createdAt: new Date("2026-01-01T00:00:00.000Z"),
                            updatedAt: new Date("2026-01-01T00:00:00.000Z"),
                        },
                    ]),
                }),
            }),
        })
        .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
                where: vi.fn().mockReturnValue({
                    limit: vi.fn().mockResolvedValue([settings]),
                }),
            }),
        });
    pipelineFacts = {
        item: {
            exists: true,
            deleted: false,
            kind: "audio",
            ownerUserId: "user-1",
        },
        view: "private",
        generation: 1,
        content: {
            contentId: "transcription-1",
            contentSourceId: "riffado",
            contentRevision: 1,
            timed: false,
        },
        summaryDueAt: null,
        profile: {
            revisionId: "seeded-profile-revision",
            automatic: {
                learn: false,
                summary: settings.autoSummarize,
                title: settings.autoGenerateTitle,
                topics: false,
            },
        },
        categorization: {
            placementFolderIds: ["folder-1"],
            intendedFolderIds: [],
            profileAssigned: true,
            resolution: "resolved",
        },
        hasEnhancementCredential: true,
        mail: null,
        summary: { exists: false, stale: false, jobActive: false },
        taskReview: { proposals: 0, followUps: 0 },
        phases: {
            categorize: {
                state: "done",
                reason: "categorized",
                generation: 1,
                at: "2026-10-14T12:00:00.000Z",
            },
            transcribe: {
                state: "done",
                reason: "content-available",
                generation: 1,
                inputs: {
                    contentId: "transcription-1",
                    contentSourceId: "riffado",
                    contentRevision: 1,
                },
                at: "2026-10-14T12:00:00.000Z",
                profileRevisionId: "seeded-profile-revision",
            },
            learn: {
                state: "skipped",
                reason: "disabled",
                generation: 1,
                inputs: {
                    contentId: "transcription-1",
                    contentSourceId: "riffado",
                    contentRevision: 1,
                },
                at: "2026-10-14T12:00:00.000Z",
                profileRevisionId: "seeded-profile-revision",
            },
        },
        at: "2026-10-14T12:00:00.000Z",
    };
}

function mountInsertTransaction() {
    const txInsertValues = vi.fn().mockResolvedValue(undefined);
    const txInsert = vi.fn().mockReturnValue({ values: txInsertValues });
    const recordingBumpWhere = vi.fn().mockResolvedValue(undefined);
    const recordingBumpSet = vi.fn().mockReturnValue({
        where: recordingBumpWhere,
    });
    const txUpdate = vi.fn().mockReturnValue({ set: recordingBumpSet });
    const tx = {
        select: vi
            .fn()
            .mockReturnValueOnce({
                from: vi.fn().mockReturnValue({
                    innerJoin: vi.fn().mockReturnValue({
                        where: vi.fn().mockReturnValue({
                            for: vi.fn().mockReturnValue({
                                limit: vi
                                    .fn()
                                    .mockResolvedValue([{ deletedAt: null }]),
                            }),
                        }),
                    }),
                }),
            })
            .mockReturnValueOnce({
                from: vi.fn().mockReturnValue({
                    where: vi.fn().mockReturnValue({
                        limit: vi.fn().mockResolvedValue([]),
                    }),
                }),
            }),
        insert: txInsert,
        update: txUpdate,
    };
    (db.transaction as Mock).mockImplementation(
        async (callback: (t: typeof tx) => Promise<unknown> | unknown) =>
            callback(tx),
    );
    (db.update as Mock).mockReturnValue({
        set: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue(undefined),
        }),
    });
    (db.delete as Mock).mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
    });
    return { txInsert };
}

async function transcribeAndAdvance(
    userId: string,
    recordingId: string,
    opts: Parameters<typeof transcribeRecording>[2] = {},
) {
    const requestsBefore = pipelineMocks.requestAdvanceInTx.mock.calls.length;
    const result = await transcribeRecording(userId, recordingId, opts);
    if (pipelineMocks.requestAdvanceInTx.mock.calls.length > requestsBefore) {
        await pipelineAdvanceJobHandler.run({
            jobId: "pipeline-job-1",
            userId,
            payload: {
                itemId: recordingId,
                view: "private",
                reason: "transcript",
            },
            attempt: 1,
            maxAttempts: 10,
            signal: new AbortController().signal,
            reportProgress: vi.fn(),
        } as Parameters<typeof pipelineAdvanceJobHandler.run>[0]);
    }
    return result;
}

describe("Auto-summarize integration with transcribeRecording", () => {
    const mockUserId = "user-1";
    const mockRecordingId = "rec-1";

    beforeEach(() => {
        vi.clearAllMocks();
        (enqueueSummaryJob as Mock).mockReset();
        (enqueueSummaryJob as Mock).mockImplementation(async (input) => {
            scheduled = await input.schedule({});
            return { job: { id: "job-1" }, created: true };
        });
        pipelineMocks.requestAdvance.mockResolvedValue({
            requestedGeneration: 1,
            enqueued: true,
        });
        pipelineMocks.requestAdvanceInTx.mockResolvedValue({
            requestedGeneration: 1,
            enqueued: true,
        });
        pipelineMocks.readProcessing.mockResolvedValue({
            requestedGeneration: 1,
        });
        pipelineMocks.gatherFacts.mockImplementation(async () => pipelineFacts);
        pipelineMocks.completeProcessingGenerationInTx.mockResolvedValue(
            "stable",
        );
        pipelineMocks.updatePhaseInTx.mockResolvedValue(true);
        (consumeRateLimitBucket as Mock).mockResolvedValue({
            allowed: true,
            limit: 60,
            remaining: 59,
            resetAt: new Date(Date.now() + 3600_000),
        });
    });

    it("queues nothing when autoSummarize is false", async () => {
        mountSelectChain({
            autoGenerateTitle: false,
            syncTitleToPlaud: false,
            autoSummarize: false,
            autoSummarizePreset: null,
        });
        mountInsertTransaction();

        const result = await transcribeAndAdvance(mockUserId, mockRecordingId);

        expect(result.success).toBe(true);
        expect(enqueueSummaryJob).not.toHaveBeenCalled();
        expect(emitEvent).toHaveBeenCalledWith(
            "transcription.completed",
            mockUserId,
            mockRecordingId,
        );
        const summaryEvents = (emitEvent as Mock).mock.calls.filter((c) =>
            String(c[0]).startsWith("summary."),
        );
        expect(summaryEvents).toHaveLength(0);
    });

    it("queues an auto summary with no preset when autoSummarize is true and preset is null", async () => {
        mountSelectChain({
            autoGenerateTitle: false,
            syncTitleToPlaud: false,
            autoSummarize: true,
            autoSummarizePreset: null,
        });
        mountInsertTransaction();

        const result = await transcribeAndAdvance(mockUserId, mockRecordingId);

        expect(result.success).toBe(true);
        expect(enqueueSummaryJob).toHaveBeenCalledTimes(1);
        expect(enqueueSummaryJob).toHaveBeenCalledWith({
            userId: mockUserId,
            recordingId: mockRecordingId,
            presetId: undefined,
            trigger: "auto",
            deferForCorrection: true,
            schedule: expect.any(Function),
        });
        // `summary.completed` is the job handler's to emit now. Emitting it
        // here would mean announcing a summary that has not been written yet
        // -- the whole point of queueing is that this function returns before
        // the work happens.
        const summaryEvents = (emitEvent as Mock).mock.calls.filter((c) =>
            String(c[0]).startsWith("summary."),
        );
        expect(summaryEvents).toHaveLength(0);
    });

    it("uses the automatic profile prompt instead of passing the legacy preset", async () => {
        mountSelectChain({
            autoGenerateTitle: false,
            syncTitleToPlaud: false,
            autoSummarize: true,
            autoSummarizePreset: "meeting-notes",
        });
        mountInsertTransaction();

        const result = await transcribeAndAdvance(mockUserId, mockRecordingId);

        expect(result.success).toBe(true);
        expect(enqueueSummaryJob).toHaveBeenCalledWith({
            userId: mockUserId,
            recordingId: mockRecordingId,
            presetId: undefined,
            trigger: "auto",
            deferForCorrection: true,
            schedule: expect.any(Function),
        });
    });

    it("retries the pipeline when queueing fails after the transcript succeeds", async () => {
        mountSelectChain({
            autoGenerateTitle: false,
            syncTitleToPlaud: false,
            autoSummarize: true,
            autoSummarizePreset: null,
        });
        mountInsertTransaction();
        // Only a failure to QUEUE surfaces here now -- a database that
        // refused the insert. The summary itself has not been attempted.
        (enqueueSummaryJob as Mock).mockRejectedValue(
            new Error("Provider down"),
        );

        await expect(
            transcribeAndAdvance(mockUserId, mockRecordingId),
        ).rejects.toThrow("Provider down");

        expect(emitEvent).toHaveBeenCalledWith(
            "transcription.completed",
            mockUserId,
            mockRecordingId,
        );
        const summaryEvents = (emitEvent as Mock).mock.calls.filter((c) =>
            String(c[0]).startsWith("summary."),
        );
        expect(summaryEvents).toEqual([]);
    });

    it("defers a fresh pipeline summary behind a capped backlog", async () => {
        mountSelectChain({
            autoGenerateTitle: false,
            syncTitleToPlaud: false,
            autoSummarize: true,
            autoSummarizePreset: null,
        });
        mountInsertTransaction();
        (countRateLimitedJobs as Mock).mockResolvedValueOnce(2);

        const result = await transcribeAndAdvance(mockUserId, mockRecordingId);

        expect(result.success).toBe(true);
        // Nor does it take the next window from the backlog.
        expect(consumeRateLimitBucket).not.toHaveBeenCalledWith(
            `auto-summary:user:${mockUserId}`,
            expect.anything(),
        );
        expect(enqueueSummaryJob).toHaveBeenCalledWith(
            expect.objectContaining({
                userId: mockUserId,
                recordingId: mockRecordingId,
                trigger: "auto",
                schedule: expect.any(Function),
            }),
        );
        expect(scheduled).toMatchObject({
            rateLimited: true,
            delayMs: expect.any(Number),
        });
        expect(emitEvent).not.toHaveBeenCalledWith(
            "summary.failed",
            expect.anything(),
            expect.anything(),
            expect.anything(),
        );
    });

    it("retries the pipeline when the deferred backlog cannot be counted", async () => {
        mountSelectChain({
            autoGenerateTitle: false,
            syncTitleToPlaud: false,
            autoSummarize: true,
            autoSummarizePreset: null,
        });
        mountInsertTransaction();
        (countRateLimitedJobs as Mock).mockRejectedValueOnce(
            new Error("Connection reset"),
        );

        await expect(
            transcribeAndAdvance(mockUserId, mockRecordingId),
        ).rejects.toThrow("Connection reset");

        expect(emitEvent).toHaveBeenCalledWith(
            "transcription.completed",
            mockUserId,
            mockRecordingId,
        );
        const failedTranscription = (emitEvent as Mock).mock.calls.find(
            (c) => c[0] === "transcription.failed",
        );
        expect(failedTranscription).toBeUndefined();
    });

    it("defers the pipeline summary when the hourly cap is exhausted", async () => {
        mountSelectChain({
            autoGenerateTitle: false,
            syncTitleToPlaud: false,
            autoSummarize: true,
            autoSummarizePreset: null,
        });
        mountInsertTransaction();
        (consumeRateLimitBucket as Mock).mockResolvedValue({
            allowed: false,
            limit: 60,
            remaining: 0,
            resetAt: new Date(Date.now() + 3600_000),
        });

        const result = await transcribeAndAdvance(mockUserId, mockRecordingId);

        expect(result.success).toBe(true);
        expect(enqueueSummaryJob).toHaveBeenCalledWith(
            expect.objectContaining({
                userId: mockUserId,
                recordingId: mockRecordingId,
                trigger: "auto",
                schedule: expect.any(Function),
            }),
        );
        expect(scheduled).toMatchObject({
            rateLimited: true,
            delayMs: expect.any(Number),
        });
        expect(emitEvent).toHaveBeenCalledWith(
            "transcription.completed",
            mockUserId,
            mockRecordingId,
        );
        const failedCall = (emitEvent as Mock).mock.calls.find(
            (c) => c[0] === "summary.failed",
        );
        expect(failedCall).toBeUndefined();
    });

    it("deletes the existing summary row on a forced re-transcribe", async () => {
        mountSelectChain(
            {
                autoGenerateTitle: false,
                syncTitleToPlaud: false,
                autoSummarize: false,
                autoSummarizePreset: null,
            },
            "Old transcript text",
        );
        mountInsertTransaction();

        const result = await transcribeAndAdvance(mockUserId, mockRecordingId, {
            force: true,
        });

        expect(result.success).toBe(true);
        // The summary goes with the text it described, in the same write
        // (tested against a real database in
        // `transcript-revision.integration.test.ts`).
        expect(upsertTranscription).toHaveBeenCalledWith(
            expect.objectContaining({ dropSummaryOnReplace: "riffado" }),
        );
    });
});

vi.mock("@/db/queries/trim-state", () => ({
    resolveTrimInTx: vi.fn(async () => false),
}));
