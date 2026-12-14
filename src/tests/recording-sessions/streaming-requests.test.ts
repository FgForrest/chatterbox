import { once } from "node:events";
import { createServer, request } from "node:http";
import { unstable_doesMiddlewareMatch } from "next/dist/experimental/testing/server";
import {
    NodeNextRequest,
    NodeNextResponse,
} from "next/dist/server/base-http/node";
import { sendResponse } from "next/dist/server/send-response";
import {
    NextRequestAdapter,
    signalFromNodeResponse,
} from "next/dist/server/web/spec-extension/adapters/next-request";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as complete } from "@/app/api/v1/recording-sessions/[id]/complete/route";
import { PUT as screenshot } from "@/app/api/v1/recording-sessions/[id]/screenshots/[shotId]/route";
import { config } from "@/proxy";
import { FIRST_SHOT } from "@/tests/fixtures/recorder-screenshot";

const state = vi.hoisted(() => ({
    enabled: false,
    gate: vi.fn(),
    load: vi.fn(),
    captureKey: vi.fn(),
    reserve: vi.fn(),
}));
vi.mock("@/lib/env", () => ({
    env: {
        ADMIN_HOSTNAME: "admin.example.test",
        APP_URL: "https://example.test",
    },
}));
vi.mock("@/lib/posthog-server", () => ({ captureServerException: vi.fn() }));
vi.mock("@/lib/recording-sessions/route-gate", () => ({
    gateRecordingSessionRequest: state.gate,
}));
vi.mock("@/lib/recording-sessions/screenshot-config", async (original) => {
    const actual = await original<Record<string, unknown>>();
    return {
        ...actual,
        get RECORDING_SCREENSHOTS_ENABLED() {
            return state.enabled;
        },
    };
});
vi.mock("@/lib/recording-sessions/store", () => ({
    getRecordingSessionForUser: state.load,
    getRecordingCaptureKey: state.captureKey,
}));
vi.mock("@/db/queries/recording-screenshots", () => ({
    reserveScreenshot: state.reserve,
}));
vi.mock("@/lib/folders/folders", () => ({}));
vi.mock("@/lib/pipeline/state", () => ({}));
vi.mock("@/lib/storage/factory", () => ({}));

const path = "/api/v1/recording-sessions/session";
const completePath = `${path}/complete`;
const screenshotPath = `${path}/screenshots/${FIRST_SHOT}`;
const imageHeaders = {
    "X-Screenshot-Offset-Ms": "0",
    "X-Screenshot-Captured-At": "2026-12-14T08:20:30.040Z",
    "X-Screenshot-Type": "image/jpeg",
    "X-Screenshot-SHA256": "0".repeat(64),
};

describe("recorder streaming requests through the Next Node adapter", () => {
    const seen: Request[] = [];
    let server: ReturnType<typeof createServer>;
    let url: string;

    beforeEach(async () => {
        vi.clearAllMocks();
        seen.length = 0;
        state.enabled = false;
        state.gate.mockResolvedValue({
            authn: { user: { id: "owner" }, apiKeyId: "key" },
        });
        state.load.mockResolvedValue({
            id: "session",
            apiKeyId: "key",
            status: "open",
        });
        state.captureKey.mockResolvedValue(Buffer.alloc(32));
        server = createServer(async (incoming, outgoing) => {
            const nodeRequest = new NodeNextRequest(incoming);
            const adapted = NextRequestAdapter.fromBaseNextRequest(
                nodeRequest,
                signalFromNodeResponse(outgoing),
            );
            seen.push(adapted);
            try {
                const context = {
                    params: Promise.resolve({
                        id: "session",
                        shotId: FIRST_SHOT,
                    }),
                };
                const response = await (adapted.method === "PUT"
                    ? screenshot
                    : complete)(adapted, context);
                await sendResponse(
                    nodeRequest,
                    new NodeNextResponse(outgoing),
                    response,
                );
            } catch (error) {
                outgoing.destroy(
                    error instanceof Error
                        ? error
                        : new Error("Request failed"),
                );
            }
        }).listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        if (!address || typeof address === "string")
            throw new Error("Missing test port");
        url = `http://127.0.0.1:${address.port}`;
    });

    afterEach(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    async function sendPartial(
        method: string,
        pathname: string,
        bytes: number,
        headers: Record<string, string> = {},
    ) {
        const client = request(new URL(pathname, url), { method, headers });
        try {
            const response = once(client, "response");
            client.write(Buffer.alloc(bytes, "a"));
            const [incoming] = await response;
            const chunks: Buffer[] = [];
            for await (const part of incoming) chunks.push(part);
            return {
                status: incoming.statusCode,
                headers: incoming.headers,
                body: Buffer.concat(chunks).toString(),
            };
        } finally {
            client.destroy();
        }
    }

    it("excludes both endpoints from the Next proxy matcher and keeps the chunk route matched", () => {
        for (const endpoint of [
            completePath,
            screenshotPath,
            `${completePath}/`,
            `${screenshotPath}/`,
        ]) {
            expect(
                unstable_doesMiddlewareMatch({ config, url: endpoint }),
            ).toBe(false);
        }
        expect(
            unstable_doesMiddlewareMatch({ config, url: `${path}/chunks/0` }),
        ).toBe(true);
    });

    it("rejects a closed PUT before reading an unfinished 8 MiB request", async () => {
        const result = await sendPartial("PUT", screenshotPath, 8 * 1024 ** 2);
        expect(result.status).toBe(404);
        expect(JSON.parse(result.body).code).toBe("SCREENSHOTS_DISABLED");
        expect(result.headers["strict-transport-security"]).toBe(
            "max-age=31536000",
        );
        expect(seen[0].bodyUsed).toBe(false);
        expect(state.load).not.toHaveBeenCalled();
    });

    it("rejects an oversized chunked PUT and Complete before the client ends the body", async () => {
        state.enabled = true;
        const upload = await sendPartial(
            "PUT",
            screenshotPath,
            4 * 1024 ** 2,
            imageHeaders,
        );
        expect(upload.status).toBe(413);
        expect(JSON.parse(upload.body).code).toBe("FILE_TOO_LARGE");
        expect(state.reserve).not.toHaveBeenCalled();
        state.load.mockClear();
        const finish = await sendPartial("POST", completePath, 64 * 1024);
        expect(finish.status).toBe(413);
        expect(JSON.parse(finish.body).code).toBe("FILE_TOO_LARGE");
        expect(state.load).not.toHaveBeenCalled();
    });

    it.each([
        ["PUT", screenshotPath],
        ["POST", completePath],
    ])("preserves the admin-host 404 on %s", async (method, endpoint) => {
        expect(
            (
                await sendPartial(method, endpoint, 1, {
                    Host: "admin.example.test",
                })
            ).status,
        ).toBe(404);
        expect(seen[0].bodyUsed).toBe(false);
        expect(state.gate).not.toHaveBeenCalled();
    });
});
