import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type * as EncryptionFieldsModule from "@/lib/encryption/fields";
import type * as AgendaContextModule from "@/lib/meetings/pipeline-context";
import type * as AlmanacTermsModule from "@/lib/transcription/almanac-terms";
import type * as MeetingTermsModule from "@/lib/transcription/meeting-terms";
import { resolvedAudioProfile } from "@/tests/profiles/seeded-profile-fixture";

vi.mock("@/db", () => ({
    db: {
        select: vi.fn(),
        insert: vi.fn(),
        update: vi.fn(),
        transaction: vi.fn(),
    },
}));

vi.mock("@/lib/encryption", () => ({
    decrypt: vi.fn().mockReturnValue("sk_elevenlabs"),
    encrypt: vi.fn((plaintext: string) => `encrypted:${plaintext}`),
}));

vi.mock("@/lib/encryption/fields", async () => {
    const actual = await vi.importActual<typeof EncryptionFieldsModule>(
        "@/lib/encryption/fields",
    );
    return {
        ...actual,
        decryptText: vi.fn((value: string) => value),
        encryptText: vi.fn((value: string) => `enc:${value}`),
    };
});

vi.mock("@/lib/storage/factory", () => {
    const createStorage = vi.fn().mockReturnValue({
        downloadFile: vi.fn().mockResolvedValue(Buffer.from("fake-mp3-bytes")),
    });
    return {
        createMediaStorage: createStorage,
        createPlainStorage: createStorage,
    };
});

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
    transcodeToMp3: vi.fn(),
    ffmpegToOpus: vi.fn(),
    runFfmpeg: vi.fn(),
}));

vi.mock("@/lib/ai/generate-title", () => ({
    generateTitleFromTranscription: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/lib/plaud/client-factory", () => ({
    createPlaudClient: vi.fn(),
}));

vi.mock("@/lib/folders/item-scope", () => ({
    itemScopeFolderIds: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/lib/integrations/google/meeting-roster", () => ({
    resolveMeetingRoster: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/meetings/pipeline-context", async (importOriginal) => ({
    ...(await importOriginal<typeof AgendaContextModule>()),
    loadRecordingAgenda: vi.fn(async () => null),
}));

vi.mock("@/lib/transcription/almanac-terms", async () => {
    const actual = await vi.importActual<typeof AlmanacTermsModule>(
        "@/lib/transcription/almanac-terms",
    );
    return { ...actual, almanacTermsFor: vi.fn().mockResolvedValue([]) };
});

vi.mock("@/lib/transcription/meeting-terms", async () => {
    const actual = await vi.importActual<typeof MeetingTermsModule>(
        "@/lib/transcription/meeting-terms",
    );
    return { mergeMeetingTerms: vi.fn(actual.mergeMeetingTerms) };
});

vi.mock("@/lib/profiles/resolve", () => ({
    resolveItemProfile: vi.fn(async () =>
        resolvedAudioProfile({ defaultTranscriptionLanguage: "cs" }),
    ),
}));
vi.mock("@/lib/pipeline/trigger", () => ({
    requestAdvanceInTx: vi.fn().mockResolvedValue(null),
}));

import { db } from "@/db";
import { resolveMeetingRoster } from "@/lib/integrations/google/meeting-roster";
import { loadRecordingAgenda } from "@/lib/meetings/pipeline-context";
import { almanacTermsFor } from "@/lib/transcription/almanac-terms";
import { mergeMeetingTerms } from "@/lib/transcription/meeting-terms";
import { transcribeRecording } from "@/lib/transcription/transcribe-recording";

interface CredentialRow {
    provider: string;
    baseUrl: string | null;
    defaultModel: string | null;
}

function mockDbForCredential(
    credential: CredentialRow,
    accountLanguage = "cs",
    confirmedLanguage: string | null = null,
): void {
    (db.select as Mock)
        // recording lookup
        .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
                innerJoin: vi.fn().mockReturnValue({
                    where: vi.fn().mockReturnValue({
                        limit: vi.fn().mockResolvedValue([
                            {
                                id: "rec-el",
                                userId: "user-el",
                                plaudFileId: "plaud-1",
                                title: "Board meeting",
                                confirmedLanguage,
                                storagePath: "rec-el.mp3",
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
        // default transcription credentials
        .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
                where: vi.fn().mockReturnValue({
                    limit: vi.fn().mockResolvedValue([
                        {
                            id: "creds-el",
                            userId: "user-el",
                            apiKey: "encrypted-key",
                            isDefaultTranscription: true,
                            isDefaultEnhancement: false,
                            isDefaultLearn: false,
                            inputUsdPerMillion: null,
                            outputUsdPerMillion: null,
                            audioUsdPerHour: null,
                            disabledAt: null,
                            createdAt: new Date("2026-01-01T00:00:00.000Z"),
                            updatedAt: new Date("2026-01-01T00:00:00.000Z"),
                            ...credential,
                        },
                    ]),
                }),
            }),
        })
        // user settings
        .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
                where: vi.fn().mockReturnValue({
                    limit: vi.fn().mockResolvedValue([
                        {
                            autoGenerateTitle: false,
                            syncTitleToPlaud: false,
                            autoSummarize: false,
                            transcriptionQuality: "balanced",
                            defaultTranscriptionLanguage: accountLanguage,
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
}

function scribeResponse(): Response {
    return new Response(
        JSON.stringify({
            text: "transcript from scribe",
            language_code: "cs",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
    );
}

describe("ElevenLabs credentials route to Scribe, not the OpenAI SDK", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        audioCreate.mockReset();
        chatCreate.mockReset();
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(scribeResponse()));
    });

    it("calls /v1/speech-to-text with the configured model and language", async () => {
        mockDbForCredential({
            provider: "ElevenLabs",
            baseUrl: null,
            defaultModel: "scribe_v2",
        });

        const result = await transcribeRecording("user-el", "rec-el");

        expect(result.success).toBe(true);
        expect(result.text).toBe("transcript from scribe");
        expect(result.detectedLanguage).toBe("cs");
        expect(audioCreate).not.toHaveBeenCalled();
        expect(chatCreate).not.toHaveBeenCalled();

        const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0] as [
            string,
            RequestInit,
        ];
        expect(url).toBe("https://api.elevenlabs.io/v1/speech-to-text");
        expect(init.headers).toEqual({ "xi-api-key": "sk_elevenlabs" });
        const form = init.body as FormData;
        expect(form.get("model_id")).toBe("scribe_v2");
        expect(form.get("language_code")).toBe("cs");
    });

    it("uses the account transcription language for a manual run", async () => {
        mockDbForCredential(
            {
                provider: "ElevenLabs",
                baseUrl: null,
                defaultModel: "scribe_v2",
            },
            "de",
        );

        await transcribeRecording("user-el", "rec-el", { trigger: "manual" });

        const [, init] = vi.mocked(globalThis.fetch).mock.calls[0] as [
            string,
            RequestInit,
        ];
        expect((init.body as FormData).get("language_code")).toBe("de");
    });

    it("uses the profile transcription language for an automatic run", async () => {
        mockDbForCredential(
            {
                provider: "ElevenLabs",
                baseUrl: null,
                defaultModel: "scribe_v2",
            },
            "de",
        );

        await transcribeRecording("user-el", "rec-el", { trigger: "sync" });

        const [, init] = vi.mocked(globalThis.fetch).mock.calls[0] as [
            string,
            RequestInit,
        ];
        expect((init.body as FormData).get("language_code")).toBe("cs");
    });

    it("falls back to the preset default model when the credential has none", async () => {
        mockDbForCredential({
            provider: "ElevenLabs",
            baseUrl: null,
            defaultModel: null,
        });

        await transcribeRecording("user-el", "rec-el");

        const [, init] = vi.mocked(globalThis.fetch).mock.calls[0] as [
            string,
            RequestInit,
        ];
        expect((init.body as FormData).get("model_id")).toBe("scribe_v2");
    });

    it("honours a residency base URL stored on the credential", async () => {
        mockDbForCredential({
            provider: "ElevenLabs",
            baseUrl: "https://api.eu.residency.elevenlabs.io",
            defaultModel: "scribe_v2+diarize",
        });

        await transcribeRecording("user-el", "rec-el");

        const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0] as [
            string,
            RequestInit,
        ];
        expect(url).toBe(
            "https://api.eu.residency.elevenlabs.io/v1/speech-to-text",
        );
        const form = init.body as FormData;
        expect(form.get("model_id")).toBe("scribe_v2");
        expect(form.get("diarize")).toBe("true");
    });

    it.each([
        "scribe_v2+diarize",
        "scribe_v3+diarize",
    ])("sends the Almanac's names as keyterms to %s", async (model) => {
        vi.mocked(almanacTermsFor).mockResolvedValueOnce([
            { text: "Zefira", soundsLike: ["Zefyra"] },
            { text: "Blue Harbor", soundsLike: [] },
        ]);
        mockDbForCredential({
            provider: "ElevenLabs",
            baseUrl: null,
            defaultModel: model,
        });

        await transcribeRecording("user-el", "rec-el");

        expect(almanacTermsFor).toHaveBeenCalledWith({
            ownerUserId: "user-el",
            shared: false,
            language: "cs",
            itemId: "rec-el",
            scopeFolderIds: [],
        });
        const [, init] = vi.mocked(globalThis.fetch).mock.calls[0] as [
            string,
            RequestInit,
        ];
        expect((init.body as FormData).getAll("keyterms")).toEqual([
            "Zefira",
            "Blue Harbor",
        ]);
    });

    it.each([
        [undefined, "cs", "cs"],
        ["sk", "cs", "sk"],
        [undefined, null, "de"],
    ])("uses run override %s before confirmation %s for keyterms", async (language, confirmedLanguage, expected) => {
        mockDbForCredential(
            {
                provider: "ElevenLabs",
                baseUrl: null,
                defaultModel: "scribe_v2",
            },
            "de",
            confirmedLanguage,
        );
        const result = await transcribeRecording("user-el", "rec-el", {
            trigger: "manual",
            force: true,
            ...(language ? { language } : {}),
        });
        expect(result.success).toBe(true);
        expect(almanacTermsFor).toHaveBeenCalledWith(
            expect.objectContaining({ language: expected }),
        );
        const [, init] = vi.mocked(globalThis.fetch).mock.calls[0] as [
            string,
            RequestInit,
        ];
        expect((init.body as FormData).get("language_code")).toBe(
            language ?? "de",
        );
    });

    it("sends roster names once with the Almanac spelling in the provider request", async () => {
        vi.mocked(resolveMeetingRoster).mockResolvedValueOnce({
            eventId: "meeting",
            attendees: [
                { name: "jitka dvorakova", source: "calendar" },
                { name: "Míra Luvin", source: "meet" },
            ],
        });
        vi.mocked(almanacTermsFor).mockResolvedValueOnce([
            { text: "Jitka Dvořáková", soundsLike: ["Jituška"] },
            { text: "Zefira", soundsLike: [] },
        ]);
        mockDbForCredential({
            provider: "ElevenLabs",
            baseUrl: null,
            defaultModel: "scribe_v2",
        });
        (db.select as Mock).mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
                where: vi.fn().mockReturnValue({
                    limit: vi.fn().mockResolvedValue([{ email: null }]),
                }),
            }),
        });

        const result = await transcribeRecording("user-el", "rec-el");

        expect(result.success).toBe(true);
        expect(resolveMeetingRoster).toHaveBeenCalledWith({
            ownerUserId: "user-el",
            itemId: "rec-el",
            shared: false,
        });
        const [, init] = vi.mocked(globalThis.fetch).mock.calls[0] as [
            string,
            RequestInit,
        ];
        expect((init.body as FormData).getAll("keyterms")).toEqual([
            "Jitka Dvořáková",
            "Míra Luvin",
            "Zefira",
        ]);
    });

    it("does not read the Almanac for Scribe v1, which takes no keyterms", async () => {
        mockDbForCredential({
            provider: "ElevenLabs",
            baseUrl: null,
            defaultModel: "scribe_v1",
        });

        await transcribeRecording("user-el", "rec-el");

        expect(almanacTermsFor).not.toHaveBeenCalled();
        const [, init] = vi.mocked(globalThis.fetch).mock.calls[0] as [
            string,
            RequestInit,
        ];
        expect((init.body as FormData).getAll("keyterms")).toEqual([]);
    });
    it("sends agenda words as keyterms without a Calendar roster", async () => {
        vi.mocked(loadRecordingAgenda).mockResolvedValueOnce({
            id: "agenda",
            userId: "user-el",
            version: 0,
            calendarEventId: null,
            points: [
                {
                    id: "p1",
                    parentId: null,
                    position: 0,
                    text: "Acme roadmap",
                    note: null,
                    discussedAt: null,
                },
            ],
            tasks: [],
        });
        mockDbForCredential({
            provider: "ElevenLabs",
            baseUrl: null,
            defaultModel: "scribe_v2",
        });
        (db.select as Mock).mockReturnValueOnce({
            from: () => ({
                where: () => ({ limit: async () => [{ email: null }] }),
            }),
        });
        expect((await transcribeRecording("user-el", "rec-el")).success).toBe(
            true,
        );
        const [, init] = vi.mocked(globalThis.fetch).mock.calls[0] as [
            string,
            RequestInit,
        ];
        expect((init.body as FormData).getAll("keyterms")).toEqual([
            "Acme",
            "roadmap",
        ]);
    });

    it("transcribes without keyterms when the Almanac cannot be read", async () => {
        vi.mocked(almanacTermsFor).mockRejectedValueOnce(new Error("down"));
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});
        mockDbForCredential({
            provider: "ElevenLabs",
            baseUrl: null,
            defaultModel: "scribe_v2",
        });

        const result = await transcribeRecording("user-el", "rec-el");

        expect(result.success).toBe(true);
        const [, init] = vi.mocked(globalThis.fetch).mock.calls[0] as [
            string,
            RequestInit,
        ];
        expect((init.body as FormData).getAll("keyterms")).toEqual([]);
        logged.mockRestore();
    });

    it("transcribes with the plain Almanac terms when the roster cannot be merged", async () => {
        const failure = new Error("roster unreadable");
        vi.mocked(resolveMeetingRoster).mockResolvedValueOnce({
            eventId: "meeting",
            attendees: [{ name: "Míra Luvin", source: "meet" }],
        });
        vi.mocked(almanacTermsFor).mockResolvedValueOnce([
            { text: "Zefira", soundsLike: [] },
        ]);
        vi.mocked(mergeMeetingTerms).mockImplementationOnce(() => {
            throw failure;
        });
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});
        mockDbForCredential({
            provider: "ElevenLabs",
            baseUrl: null,
            defaultModel: "scribe_v2",
        });
        (db.select as Mock).mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
                where: vi.fn().mockReturnValue({
                    limit: vi.fn().mockResolvedValue([{ email: null }]),
                }),
            }),
        });

        const result = await transcribeRecording("user-el", "rec-el");

        expect(result.success).toBe(true);
        expect(mergeMeetingTerms).toHaveBeenCalledOnce();
        expect(logged).toHaveBeenCalledWith(
            "[transcription] Almanac terms unavailable:",
            failure,
        );
        const [, init] = vi.mocked(globalThis.fetch).mock.calls[0] as [
            string,
            RequestInit,
        ];
        expect((init.body as FormData).getAll("keyterms")).toEqual(["Zefira"]);
        logged.mockRestore();
    });
});

vi.mock("@/db/queries/trim-state", () => ({
    resolveTrimInTx: vi.fn(async () => false),
}));
