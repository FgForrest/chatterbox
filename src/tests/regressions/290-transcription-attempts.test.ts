import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchWithoutIdleTimeout } from "@/lib/ai/provider-fetch";
import { recordAiUsage } from "@/lib/ai/usage-cost";
import { reserveMynah } from "@/lib/hosted/billing/enforcement";
import { resolveMeetingRoster } from "@/lib/integrations/google/meeting-roster";
import { verifyAudioHandoffToken } from "@/lib/recordings/audio-handoff";
import { transcribeRecording } from "@/lib/transcription/transcribe-recording";
import { resolvedAudioProfile } from "@/tests/profiles/seeded-profile-fixture";

const mocks = vi.hoisted(() => ({
    select: vi.fn(),
    managed: false,
    provider: "Speechmatics",
    model: "enhanced",
    owner: "actor",
    transport: vi.fn(),
    env: {
        IS_HOSTED: true,
        MYNAH_BASE_URL: "https://example.com",
        MYNAH_SERVICE_TOKEN: "test",
        WHISPER_REQUEST_TIMEOUT_MS: 60_000,
        APP_URL: "https://app.example.com" as string | undefined,
        BETTER_AUTH_SECRET: "test-secret-at-least-32-characters-long",
    },
}));
vi.mock("@/db", () => ({ db: { select: mocks.select }, sqlClient: null }));
vi.mock("@/lib/env", () => ({ env: mocks.env }));
vi.mock("@/lib/ai/provider-fetch", () => ({
    providerFetch: mocks.transport,
    fetchWithoutIdleTimeout: mocks.transport,
}));
vi.mock("@/lib/ai/usage-cost", () => ({ recordAiUsage: vi.fn() }));
vi.mock("@/lib/hosted/billing/enforcement", () => ({
    reserveMynah: vi.fn(async () => ({
        reserved: true,
        userId: "actor",
        seconds: 60,
    })),
    commitMynahReservation: vi.fn(),
    releaseMynahReservation: vi.fn(),
}));
vi.mock("@/lib/sharing/run-context", () => ({
    resolveRunContext: vi.fn(async () => ({
        view: "private",
        ownerUserId: mocks.owner,
        contentUserId: mocks.owner,
        actorUserId: "actor",
        settingsUserId: mocks.owner,
    })),
}));
vi.mock("@/lib/sharing/writer", () => ({
    contentWriterRefusalNow: vi.fn(async () => null),
}));
vi.mock("@/lib/entitlements", () => ({
    isHostedLockedOut: vi.fn(async () => false),
}));
vi.mock("@/lib/profiles/resolve-manual", () => ({
    resolveManualItemProfile: vi.fn(async () => resolvedAudioProfile()),
}));
vi.mock("@/lib/profiles/providers", () => ({
    resolveStepProvider: vi.fn(async () => ({
        kind: mocks.managed ? "managed" : "credential",
        payerUserId: "actor",
        organizationCredential: false,
        reserveCall: async () => undefined,
        actorSettings: {},
        credential: mocks.managed
            ? null
            : {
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
vi.mock("@/lib/posthog-server", () => ({
    captureServerEvent: vi.fn(),
    captureServerException: vi.fn(),
}));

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
    mocks.managed = false;
    mocks.provider = "Speechmatics";
    mocks.model = "enhanced";
    mocks.owner = "actor";
    mocks.env.APP_URL = "https://app.example.com";
    mocks.transport.mockReset();
    mocks.select.mockReset();
    mocks.select
        .mockReturnValueOnce(
            rows([
                {
                    id: "item",
                    get userId() {
                        return mocks.owner;
                    },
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
    vi.useRealTimers();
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

    it.each([
        true,
        false,
    ])("records every Mynah retry without duplicating the final outcome (success=%s)", async (success) => {
        vi.useFakeTimers();
        mocks.managed = true;
        mocks.transport.mockImplementation(async () =>
            Response.json({ error: "unavailable" }, { status: 503 }),
        );
        if (success)
            mocks.transport
                .mockResolvedValueOnce(Response.json({}, { status: 503 }))
                .mockResolvedValueOnce(Response.json({}, { status: 502 }))
                .mockResolvedValueOnce(
                    Response.json({ text: "Transcript", language: "en" }),
                );
        const pending = transcribeRecording("actor", "item");
        await vi.runAllTimersAsync();
        const result = await pending;
        expect(result.success).toBe(success);
        expect(fetchWithoutIdleTimeout).toHaveBeenCalledTimes(3);
        expect(recordAiUsage).toHaveBeenCalledTimes(3);
        const values = vi
            .mocked(recordAiUsage)
            .mock.calls.map(([, value]) => value);
        expect(values.map((value) => value.outcome ?? "succeeded")).toEqual(
            success
                ? ["failed", "failed", "succeeded"]
                : ["failed", "failed", "failed"],
        );
        for (const [context] of vi.mocked(recordAiUsage).mock.calls)
            expect(context).toMatchObject({
                provider: "Mynah",
                model: "parakeet",
                payerUserId: "actor",
                ownerUserId: "actor",
            });
    });

    it("links Mynah to the owner's audio and bills the actor", async () => {
        mocks.managed = true;
        mocks.owner = "owner";
        mocks.transport.mockResolvedValueOnce(
            Response.json({ text: "Transcript", language: "en" }),
        );
        const result = await transcribeRecording("actor", "item");
        expect(result).toMatchObject({ success: true });
        expect(reserveMynah).toHaveBeenCalledWith({
            userId: "actor",
            seconds: 60,
        });
        const [, init] = mocks.transport.mock.calls[0] as [string, RequestInit];
        const { url } = JSON.parse(String(init.body)) as { url: string };
        const token = new URL(url).pathname.split("/").at(-1) ?? "";
        expect(verifyAudioHandoffToken(token, "mynah")).toMatchObject({
            recordingId: "item",
            ownerUserId: "owner",
        });
    });

    it.each([
        "budget",
        "audio link",
    ])("records no Mynah attempt for a %s refusal", async (reason) => {
        mocks.managed = true;
        if (reason === "budget")
            vi.mocked(reserveMynah).mockResolvedValueOnce({
                reserved: false,
                userId: "actor",
                seconds: 60,
            });
        else mocks.env.APP_URL = undefined;
        expect((await transcribeRecording("actor", "item")).success).toBe(
            false,
        );
        expect(mocks.transport).not.toHaveBeenCalled();
        expect(recordAiUsage).not.toHaveBeenCalled();
    });
});
