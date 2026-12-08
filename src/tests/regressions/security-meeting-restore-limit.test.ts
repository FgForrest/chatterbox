import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/meetings/restore/route";

const { restoreMeetings } = vi.hoisted(() => ({
    restoreMeetings: vi.fn(),
}));

vi.mock("@/lib/auth-server", () => ({
    requireApiSession: async () => ({ user: { id: "example-user" } }),
}));
vi.mock("@/lib/meetings/restore", () => ({ restoreMeetings }));
vi.mock("@/lib/posthog-server", () => ({ captureServerException: vi.fn() }));
vi.mock("@/lib/recording-sessions/route-gate", () => ({}));

const MAX_BYTES = 32 * 1024 * 1024;
const url = "https://example.com/api/meetings/restore";

describe("meeting restore request size", () => {
    beforeEach(() => {
        restoreMeetings.mockReset();
    });

    it("passes the decoded archive and caller to restore", async () => {
        const archive = { meetings: [], itemIdMap: { first: "replacement" } };
        restoreMeetings.mockResolvedValue({ restored: [] });

        const response = await POST(
            new Request(url, {
                method: "POST",
                body: JSON.stringify(archive),
            }),
        );

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ restored: [] });
        expect(restoreMeetings).toHaveBeenCalledWith("example-user", archive);
    });

    it("returns the standard error envelope for an oversized declared length", async () => {
        const response = await POST(
            new Request(url, {
                method: "POST",
                headers: { "content-length": String(MAX_BYTES + 1) },
            }),
        );

        expect(response.status).toBe(413);
        expect(await response.json()).toEqual({
            code: "INVALID_INPUT",
            error: "Request too large",
        });
        expect(restoreMeetings).not.toHaveBeenCalled();
    });

    it("enforces the same limit on an undeclared streamed body", async () => {
        const cancel = vi.fn();
        const chunk = new Uint8Array(1024 * 1024);
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                controller.enqueue(chunk);
            },
            cancel,
        });
        const request = new Request(url, {
            method: "POST",
            body,
            duplex: "half",
        } as RequestInit);

        expect((await POST(request)).status).toBe(413);
        expect(cancel).toHaveBeenCalledOnce();
        expect(restoreMeetings).not.toHaveBeenCalled();
    });
});
