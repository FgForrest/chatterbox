/**
 * Regression: issue #122
 *
 * Background: OpenRouter doesn't implement `/v1/audio/transcriptions`.
 * Before this fix, transcribing with an OpenRouter credential POSTed
 * multipart audio to that 404 endpoint and crashed inside the OpenAI
 * SDK's response parser ("No number after minus sign in JSON…").
 *
 * After the fix, providers with `transcriptionStyle: "chat"` route
 * through `chat.completions.create` with an `input_audio` content part.
 * The recording's transcription row is written from the chat response
 * text exactly as for the Whisper path.
 */

import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type * as EncryptionFields from "@/lib/encryption/fields";
import { resolvedAudioProfile } from "@/tests/profiles/seeded-profile-fixture";

vi.mock("@/lib/profiles/resolve", () => ({
    resolveItemProfile: vi.fn(async () => resolvedAudioProfile()),
}));
vi.mock("@/lib/pipeline/trigger", () => ({
    requestAdvanceInTx: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/db", () => ({
    db: {
        select: vi.fn(),
        insert: vi.fn(),
        update: vi.fn(),
        transaction: vi.fn(),
    },
}));

vi.mock("@/lib/encryption", () => ({
    decrypt: vi.fn().mockReturnValue("fake-api-key"),
    encrypt: vi.fn((plaintext: string) => `encrypted:${plaintext}`),
}));

vi.mock("@/lib/encryption/fields", async () => {
    const actual = await vi.importActual<typeof EncryptionFields>(
        "@/lib/encryption/fields",
    );
    return {
        ...actual,
        decryptText: vi.fn((value: string) => value),
        encryptText: vi.fn((value: string) => `enc:${value}`),
    };
});

vi.mock("@/lib/storage/factory", () => ({
    createMediaStorage: vi.fn().mockReturnValue({
        downloadFile: vi.fn().mockResolvedValue(Buffer.from("fake-mp3-bytes")),
    }),
    createPlainStorage: vi.fn().mockReturnValue({}),
}));

const audioCreate = vi.fn();
const chatCreate = vi.fn();

vi.mock("openai", () => {
    const MockOpenAI = vi.fn(() => ({
        audio: { transcriptions: { create: audioCreate } },
        chat: { completions: { create: chatCreate } },
    }));
    return { OpenAI: MockOpenAI };
});

vi.mock("@/lib/webhooks/emit", () => ({
    emitEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/entitlements", () => ({
    isHostedLockedOut: vi.fn().mockResolvedValue(false),
}));

vi.mock("@/lib/env", () => ({
    env: {
        WHISPER_MAX_BYTES: 24 * 1024 * 1024,
        WHISPER_COMPRESS_BITRATE_KBPS: 12,
        WHISPER_REQUEST_TIMEOUT_MS: 60 * 60 * 1000,
    },
}));

vi.mock("@/lib/hosted/transcription/mynah", () => ({
    isMynahConfigured: vi.fn().mockReturnValue(false),
    transcribeViaMynah: vi.fn(),
}));

vi.mock("@/lib/transcription/ffmpeg", () => ({
    transcodeToMp3: vi.fn().mockResolvedValue(Buffer.from("transcoded-mp3")),
    ffmpegToOpus: vi.fn(),
    runFfmpeg: vi.fn(),
}));

vi.mock("@/lib/ai/generate-title", () => ({
    generateTitleFromTranscription: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/lib/plaud/client-factory", () => ({
    createPlaudClient: vi.fn(),
}));

import { OpenAI } from "openai";
import { db } from "@/db";
import { encryptSegmentedBuffer } from "@/lib/encryption/segmented";
import { createMediaStorage } from "@/lib/storage/factory";
import { MediaStorage } from "@/lib/storage/media-storage";
import type { StorageProvider } from "@/lib/storage/types";
import { transcodeToMp3 } from "@/lib/transcription/ffmpeg";
import { transcribeRecording } from "@/lib/transcription/transcribe-recording";

function oggOpusBytes(): Buffer {
    const buf = Buffer.alloc(48, 0);
    buf.write("OggS", 0);
    buf.write("OpusHead", 28);
    return buf;
}

describe("issue #122 — OpenRouter transcription uses chat-completions", () => {
    const userId = "user-122";
    const recordingId = "rec-122";

    beforeEach(async () => {
        vi.clearAllMocks();
        audioCreate.mockReset();
        chatCreate.mockReset();
        const storage = createMediaStorage() as unknown as {
            downloadFile: Mock;
        };
        const masterKey = Buffer.alloc(32, 12);
        const stored = encryptSegmentedBuffer(
            Buffer.from("fake-mp3-bytes"),
            masterKey,
        );
        const media = new MediaStorage(
            {
                openRead: async () => ({
                    body: new Response(new Uint8Array(stored)).body,
                    totalSize: stored.length,
                    range: null,
                }),
            } as unknown as StorageProvider,
            { encryptWrites: false, masterKey: () => masterKey },
        );
        storage.downloadFile.mockImplementation((key: string) =>
            media.downloadFile(key),
        );
        // biome-ignore lint/complexity/useArrowFunction: mock must be constructable
        (OpenAI as unknown as Mock).mockImplementation(function () {
            return {
                audio: { transcriptions: { create: audioCreate } },
                chat: { completions: { create: chatCreate } },
            };
        });
    });

    it.each([
        "stop",
        "length",
    ] as const)("transcribes on OpenRouter without answer caps and rejects truncated output (%s)", async (finishReason) => {
        chatCreate.mockResolvedValue({
            choices: [
                {
                    message: {
                        content: "this is the transcript from openrouter",
                    },
                    finish_reason: finishReason,
                },
            ],
        });

        (db.select as Mock)
            // recording lookup
            .mockReturnValueOnce({
                from: vi.fn().mockReturnValue({
                    innerJoin: vi.fn().mockReturnValue({
                        where: vi.fn().mockReturnValue({
                            limit: vi.fn().mockResolvedValue([
                                {
                                    id: recordingId,
                                    userId,
                                    plaudFileId: "plaud-1",
                                    title: "Some Recording",
                                    storagePath: "rec-122.mp3",
                                    deletedAt: null,
                                },
                            ]),
                        }),
                    }),
                }),
            })
            // existing transcription
            .mockReturnValueOnce({
                from: vi.fn().mockReturnValue({
                    where: vi.fn().mockReturnValue({
                        limit: vi.fn().mockResolvedValue([]),
                    }),
                }),
            })
            // credentials
            .mockReturnValueOnce({
                from: vi.fn().mockReturnValue({
                    where: vi.fn().mockReturnValue({
                        limit: vi.fn().mockResolvedValue([
                            {
                                id: "creds-1",
                                userId,
                                provider: "OpenRouter",
                                apiKey: "encrypted-key",
                                baseUrl: "https://openrouter.ai/api/v1",
                                defaultModel: "google/gemini-2.5-flash-lite",
                                maxOutputTokens: 4096,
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
            // settings
            .mockReturnValueOnce({
                from: vi.fn().mockReturnValue({
                    where: vi.fn().mockReturnValue({
                        limit: vi.fn().mockResolvedValue([
                            {
                                autoGenerateTitle: false,
                                syncTitleToPlaud: false,
                                transcriptionQuality: "balanced",
                            },
                        ]),
                    }),
                }),
            });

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
                                        .mockResolvedValue([
                                            { deletedAt: null },
                                        ]),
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
            insert: vi.fn().mockReturnValue({
                values: vi.fn().mockResolvedValue(undefined),
            }),
            update: vi.fn().mockReturnValue({
                set: vi.fn().mockReturnValue({
                    where: vi.fn().mockResolvedValue(undefined),
                }),
            }),
        };
        (db.transaction as Mock).mockImplementation(
            async (cb: (t: typeof tx) => Promise<unknown>) => cb(tx),
        );

        const result = await transcribeRecording(userId, recordingId);

        const request = chatCreate.mock.calls[0]?.[0];
        expect(request).not.toHaveProperty("max_tokens");
        expect(request).not.toHaveProperty("max_completion_tokens");
        if (finishReason === "length") {
            expect(result).toMatchObject({
                success: false,
                errorCode: "TRANSCRIPTION_FAILED",
                error: expect.stringContaining(
                    "No partial transcript was saved",
                ),
            });
            expect(db.transaction).not.toHaveBeenCalled();
            expect(tx.insert).not.toHaveBeenCalled();
            return;
        }

        expect(result.success).toBe(true);
        expect(audioCreate).not.toHaveBeenCalled();
        expect(chatCreate).toHaveBeenCalledTimes(1);
        expect(OpenAI).toHaveBeenCalledWith(
            expect.objectContaining({ timeout: 60 * 60 * 1000, maxRetries: 0 }),
        );
        expect(chatCreate.mock.calls[0]?.[1]).toEqual({
            timeout: 60 * 60 * 1000,
        });

        const chatArgs = chatCreate.mock.calls[0]?.[0];
        expect(chatArgs?.model).toBe("google/gemini-2.5-flash-lite");
        const contentParts = chatArgs?.messages?.[0]?.content as Array<{
            type: string;
            input_audio?: { format: string; data: string };
        }>;
        expect(Array.isArray(contentParts)).toBe(true);
        const audioPart = contentParts.find((p) => p.type === "input_audio");
        expect(audioPart?.input_audio?.format).toBe("mp3");
        expect(
            Buffer.from(
                audioPart?.input_audio?.data ?? "",
                "base64",
            ).toString(),
        ).toBe("fake-mp3-bytes");
    });

    it("transcodes a .mp3 whose bytes are Ogg/Opus before chat.completions", async () => {
        const ogg = oggOpusBytes();
        const storage = createMediaStorage() as unknown as {
            downloadFile: Mock;
        };
        storage.downloadFile.mockResolvedValue(ogg);

        chatCreate.mockResolvedValue({
            choices: [{ message: { content: "opus became mp3" } }],
        });

        (db.select as Mock)
            .mockReturnValueOnce({
                from: vi.fn().mockReturnValue({
                    innerJoin: vi.fn().mockReturnValue({
                        where: vi.fn().mockReturnValue({
                            limit: vi.fn().mockResolvedValue([
                                {
                                    id: recordingId,
                                    userId,
                                    plaudFileId: "plaud-1",
                                    title: "2026-05-19 18-06-54.mp3",
                                    storagePath: "rec-122.mp3",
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
                        limit: vi.fn().mockResolvedValue([]),
                    }),
                }),
            })
            .mockReturnValueOnce({
                from: vi.fn().mockReturnValue({
                    where: vi.fn().mockReturnValue({
                        limit: vi.fn().mockResolvedValue([
                            {
                                id: "creds-1",
                                userId,
                                provider: "OpenRouter",
                                apiKey: "encrypted-key",
                                baseUrl: "https://openrouter.ai/api/v1",
                                defaultModel: "google/gemini-2.5-flash-lite",
                                maxOutputTokens: 4096,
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
                        limit: vi.fn().mockResolvedValue([
                            {
                                autoGenerateTitle: false,
                                syncTitleToPlaud: false,
                                transcriptionQuality: "balanced",
                            },
                        ]),
                    }),
                }),
            });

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
                                        .mockResolvedValue([
                                            { deletedAt: null },
                                        ]),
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
            insert: vi.fn().mockReturnValue({
                values: vi.fn().mockResolvedValue(undefined),
            }),
            update: vi.fn().mockReturnValue({
                set: vi.fn().mockReturnValue({
                    where: vi.fn().mockResolvedValue(undefined),
                }),
            }),
        };
        (db.transaction as Mock).mockImplementation(
            async (cb: (t: typeof tx) => Promise<unknown>) => cb(tx),
        );

        const result = await transcribeRecording(userId, recordingId);

        expect(result.success).toBe(true);
        expect(result.text).toBe("opus became mp3");
        expect(transcodeToMp3).toHaveBeenCalledTimes(1);
        expect(transcodeToMp3).toHaveBeenCalledWith(ogg);
        expect(audioCreate).not.toHaveBeenCalled();
        expect(chatCreate).toHaveBeenCalledTimes(1);
        const contentParts = chatCreate.mock.calls[0]?.[0]?.messages?.[0]
            ?.content as Array<{
            type: string;
            input_audio?: { format: string };
        }>;
        const audioPart = contentParts.find((p) => p.type === "input_audio");
        expect(audioPart?.input_audio?.format).toBe("mp3");
    });
});

vi.mock("@/db/queries/trim-state", () => ({
    resolveTrimInTx: vi.fn(async () => false),
}));
