import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordAiUsage } from "@/lib/ai/usage-cost";
import { resolveMeetingRoster } from "@/lib/integrations/google/meeting-roster";
import { transcribeRecording } from "@/lib/transcription/transcribe-recording";
import { resolvedAudioProfile } from "@/tests/profiles/seeded-profile-fixture";

const mocks = vi.hoisted(() => ({
    select: vi.fn(),
    provider: "Speechmatics",
    model: "enhanced",
    transport: vi.fn(),
    env: { IS_HOSTED: false, WHISPER_REQUEST_TIMEOUT_MS: 60_000 },
}));
vi.mock("@/db", () => ({ db: { select: mocks.select }, sqlClient: null }));
vi.mock("@/lib/env", () => ({ env: mocks.env }));
vi.mock("@/lib/ai/provider-fetch", () => ({
    providerFetch: mocks.transport,
}));
vi.mock("@/lib/ai/usage-cost", () => ({ recordAiUsage: vi.fn() }));
vi.mock("@/lib/sharing/run-context", () => ({
    resolveRunContext: vi.fn(async () => ({
        view: "private",
        ownerUserId: "actor",
        contentUserId: "actor",
        actorUserId: "actor",
        settingsUserId: "actor",
    })),
}));
vi.mock("@/lib/sharing/writer", () => ({
    contentWriterRefusalNow: vi.fn(async () => null),
}));
vi.mock("@/lib/profiles/resolve-manual", () => ({
    resolveManualItemProfile: vi.fn(async () => resolvedAudioProfile()),
}));
vi.mock("@/lib/profiles/providers", () => ({
    resolveStepProvider: vi.fn(async () => ({
        payerUserId: "actor",
        organizationCredential: false,
        reserveCall: async () => undefined,
        actorSettings: {},
        credential: {
            id: "card",
            apiKey: "test",
            provider: mocks.provider,
            defaultModel: mocks.model,
        },
    })),
}));
vi.mock("@/lib/storage/factory", () => {
    const createStorage = vi.fn(() => ({
        downloadFile: async () => Buffer.from("audio"),
    }));
    return {
        createMediaStorage: createStorage,
        createPlainStorage: createStorage,
    };
});
vi.mock("@/lib/encryption/fields", () => ({
    decryptText: (s: string) => s,
    decryptJsonField: (value: unknown) => value,
}));
vi.mock("@/lib/integrations/google/meeting-roster", () => ({
    resolveMeetingRoster: vi.fn(async () => null),
}));
vi.mock("@/lib/transcription/persist", () => ({
    upsertTranscription: vi.fn(async () => ({ committed: true })),
}));
vi.mock("@/lib/export/document-sidecars", () => ({
    exportRecordingSidecarsIfEnabled: vi.fn(),
    removeRecordingSidecar: vi.fn(),
}));
vi.mock("@/lib/sharing/notify", () => ({ notifyItemChanged: vi.fn() }));
vi.mock("@/lib/webhooks/emit", () => ({ emitEvent: vi.fn() }));

function rows(value: unknown[]) {
    const query = {
        from: vi.fn(),
        innerJoin: vi.fn(),
        where: vi.fn(),
        limit: vi.fn(async () => value),
    };
    query.from.mockReturnValue(query);
    query.innerJoin.mockReturnValue(query);
    query.where.mockReturnValue(query);
    return query;
}

beforeEach(() => {
    vi.clearAllMocks();
    mocks.provider = "Speechmatics";
    mocks.model = "enhanced";
    mocks.transport.mockReset();
    mocks.select.mockReset();
    mocks.select
        .mockReturnValueOnce(
            rows([
                {
                    id: "item",
                    userId: "actor",
                    title: "Example",
                    storagePath: "audio.mp3",
                    fileMd5: "0123456789abcdef0123456789abcdef",
                    cutAt: null,
                    duration: 60_000,
                },
            ]),
        )
        .mockReturnValueOnce(rows([]));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
    vi.restoreAllMocks();
});

describe("transcription usage boundaries", () => {
    it("does not record an Almanac preparation failure before Speechmatics is called", async () => {
        vi.mocked(resolveMeetingRoster).mockRejectedValueOnce(
            new Error("Almanac unavailable"),
        );
        const result = await transcribeRecording("actor", "item");
        expect(result).toMatchObject({
            success: false,
            error: "Almanac unavailable",
        });
        expect(mocks.transport).not.toHaveBeenCalled();
        expect(recordAiUsage).not.toHaveBeenCalled();
    });

    it("does not record Gemini model validation as a provider attempt", async () => {
        mocks.provider = "Google Gemini";
        mocks.model = "../invalid";
        const result = await transcribeRecording("actor", "item");
        expect(result.success).toBe(false);
        expect(result.error).toContain("not a Google Gemini model id");
        expect(mocks.transport).not.toHaveBeenCalled();
        expect(recordAiUsage).not.toHaveBeenCalled();
    });
});
