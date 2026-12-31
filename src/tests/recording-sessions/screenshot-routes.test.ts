import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppError, ErrorCode } from "@/lib/errors";

const mocks = vi.hoisted(() => ({
    enabled: false,
    upload: vi.fn(),
    complete: vi.fn(),
    session: vi.fn(),
}));
vi.mock("@/lib/recording-sessions/screenshot-config", async (original) => {
    const actual = await original<Record<string, unknown>>();
    return {
        ...actual,
        get RECORDING_SCREENSHOTS_ENABLED() {
            return mocks.enabled;
        },
    };
});
vi.mock("@/lib/recording-sessions/route-gate", () => ({
    gateRecordingSessionRequest: async () => ({
        authn: { user: { id: "owner" }, apiKeyId: "recorder" },
    }),
}));
vi.mock("@/lib/recording-sessions/screenshot-upload", () => ({
    uploadRecordingScreenshot: mocks.upload,
}));
vi.mock("@/lib/recording-sessions/store", () => ({
    getRecordingSessionForUser: mocks.session,
    markRecordingSessionCompleting: mocks.complete,
}));
vi.mock("@/lib/recording-sessions/offline-key", () => ({
    getOrCreateRecorderOfflineKey: async () => null,
}));
vi.mock("@/lib/recorder/config", () => ({
    getRecorderServerConfig: () => ({}),
    serializeRecorderServerConfig: () => ({}),
}));
vi.mock("@/lib/org/config", () => ({ isOrgScopeVisible: () => false }));
vi.mock("@/lib/folders/folders", () => ({}));
vi.mock("@/lib/pipeline/state", () => ({}));
vi.mock("@/db", () => ({ db: {} }));
vi.mock("@/db/queries/recorder-credentials", () => ({
    claimInstallation: vi.fn(async () => {}),
}));
vi.mock("@/lib/env", () => ({ env: {} }));

import { GET as config } from "@/app/api/v1/recorder/config/route";
import { POST as complete } from "@/app/api/v1/recording-sessions/[id]/complete/route";
import { PUT as upload } from "@/app/api/v1/recording-sessions/[id]/screenshots/[shotId]/route";
import { FIRST_SHOT } from "@/tests/fixtures/recorder-screenshot";

const session = {
    id: "session",
    userId: "owner",
    apiKeyId: "recorder",
    status: "open",
    metadata: {},
};
const params = {
    params: Promise.resolve({ id: session.id, shotId: FIRST_SHOT }),
};

function finish(body: Record<string, unknown>) {
    return complete(
        new Request("https://example.test/complete", {
            method: "POST",
            body: JSON.stringify(body),
        }),
        params,
    );
}

beforeEach(() => {
    vi.clearAllMocks();
    mocks.enabled = false;
    mocks.session.mockResolvedValue(session);
    mocks.complete.mockResolvedValue({
        session: { ...session, status: "completing", jobId: "job" },
        chunks: [],
        kind: "fresh",
    });
});

describe("screenshot rollout gate", () => {
    it("omits the capability and limits until enabled", async () => {
        const response = await config(
            new Request("https://example.test/config"),
        );
        expect(response.headers.get("cache-control")).toBe("no-store");
        const closed = await response.json();
        expect(closed.features).not.toHaveProperty("screenshots");
        expect(closed).not.toHaveProperty("limits");

        mocks.enabled = true;
        const enabled = await (
            await config(new Request("https://example.test/config"))
        ).json();
        expect(enabled.features.screenshots).toBe(1);
        expect(enabled.limits).toEqual({
            max_screenshots: 100,
            max_screenshot_bytes: 3145728,
            max_session_screenshot_bytes: 67108864,
        });
    });

    it("rejects PUT and any manifest property before loading a session or touching storage", async () => {
        const request = new Request("https://example.test/upload", {
            method: "PUT",
            body: "unread",
        });
        const responses = [
            await upload(request, params),
            await finish({ screenshots: [] }),
            await finish({ screenshots: null }),
        ];
        for (const response of responses) {
            expect(response.status).toBe(404);
            expect(await response.json()).toMatchObject({
                code: "SCREENSHOTS_DISABLED",
            });
        }
        expect(request.bodyUsed).toBe(false);
        expect(mocks.session).not.toHaveBeenCalled();
        expect(mocks.upload).not.toHaveBeenCalled();
        expect(mocks.complete).not.toHaveBeenCalled();
    });

    it("still completes audio and exposes missing IDs in the enabled error envelope", async () => {
        expect((await finish({ chunkCount: 1 })).status).toBe(202);
        mocks.enabled = true;
        mocks.complete.mockRejectedValueOnce(
            new AppError(ErrorCode.SCREENSHOTS_MISSING, "Missing shots", 422, {
                missing: [FIRST_SHOT],
            }),
        );
        const response = await finish({
            chunkCount: 1,
            screenshots: [FIRST_SHOT],
        });
        expect(response.status).toBe(422);
        expect(await response.json()).toMatchObject({
            code: "SCREENSHOTS_MISSING",
            details: { missing: [FIRST_SHOT] },
        });
    });
});
