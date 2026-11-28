import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { storePairing } from "../../../extensions/recorder/lib/pairing.js";

const mocks = vi.hoisted(() => ({
    listRecordingSessions: vi.fn(),
    readToken: vi.fn(),
    storeToken: vi.fn(),
    confirmPairing: vi.fn(),
    getSettings: vi.fn(),
    listLocalSessions: vi.fn(),
    readLocalMeta: vi.fn(),
}));

vi.mock("../../../extensions/recorder/lib/api.js", () => ({
    listRecordingSessions: mocks.listRecordingSessions,
    confirmPairing: mocks.confirmPairing,
}));
vi.mock("../../../extensions/recorder/lib/chunk-store.js", () => ({
    listLocalSessions: mocks.listLocalSessions,
    readLocalMeta: mocks.readLocalMeta,
}));
vi.mock("../../../extensions/recorder/lib/agendas.js", () => ({
    clearAgendas: vi.fn(),
}));
vi.mock("../../../extensions/recorder/lib/settings.js", () => ({
    getSettings: mocks.getSettings,
}));
vi.mock("../../../extensions/recorder/lib/token-vault.js", () => ({
    readToken: mocks.readToken,
    storeToken: mocks.storeToken,
}));

const serverUrl = "https://recorder.example";
const request = { serverUrl, apiKey: "new-key", allowPendingRecovery: true };
const oldAuth = { serverUrl, apiKey: "old-key" };
const intent = { startedAt: "2026-11-28T09:00:00.000Z", clientVersion: "1.0" };
const refusal =
    "Finish or discard pending encrypted recordings before changing the recorder key";

beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSettings.mockResolvedValue({
        serverUrl,
        hasApiKey: true,
        dataUseAcknowledgedAt: intent.startedAt,
    });
    mocks.readToken.mockResolvedValue(oldAuth.apiKey);
    mocks.listLocalSessions.mockResolvedValue(["capture"]);
    mocks.readLocalMeta.mockResolvedValue({
        serverUrl,
        protocol: 1,
        stoppedAt: "2026-11-28T09:05:00.000Z",
        createOutcome: "unknown",
        createIntent: intent,
    });
    vi.stubGlobal("chrome", {
        permissions: { contains: vi.fn(async () => true) },
        scripting: { getRegisteredContentScripts: vi.fn(async () => []) },
        storage: {
            local: {
                get: vi.fn(async () => ({ installationId: "installation" })),
                set: vi.fn(),
                remove: vi.fn(),
            },
            session: { get: vi.fn(async () => ({})) },
        },
    });
});

afterEach(() => vi.unstubAllGlobals());

it("allows replacing the recorder key when the old key can find the ambiguous session", async () => {
    mocks.listRecordingSessions.mockImplementation(async ({ apiKey }) =>
        apiKey === oldAuth.apiKey
            ? [
                  {
                      started_at: intent.startedAt,
                      metadata: { clientVersion: intent.clientVersion },
                  },
              ]
            : [],
    );
    mocks.storeToken.mockImplementation(() =>
        mocks.getSettings.mockResolvedValue({
            serverUrl,
            hasApiKey: true,
        }),
    );
    mocks.confirmPairing.mockResolvedValue(undefined);

    await storePairing(request);

    expect(mocks.listRecordingSessions).toHaveBeenCalledExactlyOnceWith(
        oldAuth,
    );
    expect(mocks.storeToken).toHaveBeenCalledExactlyOnceWith(request.apiKey);
});

it.each([
    ["no matching session", []],
    [
        "refused credential",
        Object.assign(new Error("Key revoked"), { status: 401 }),
    ],
    ["network failure", new TypeError("Failed to fetch")],
])("keeps the old pairing on %s", async (_condition, outcome) => {
    if (outcome instanceof Error)
        mocks.listRecordingSessions.mockRejectedValueOnce(outcome);
    else mocks.listRecordingSessions.mockResolvedValueOnce(outcome);

    await expect(storePairing(request)).rejects.toThrow(refusal);
    expect(mocks.listRecordingSessions).toHaveBeenCalledExactlyOnceWith(
        oldAuth,
    );
    expect(mocks.storeToken).not.toHaveBeenCalled();
});
