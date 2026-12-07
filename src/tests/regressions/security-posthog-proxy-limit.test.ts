import { afterEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/psthg/[...path]/route";

const { env } = vi.hoisted(() => ({
    env: { IS_HOSTED: true, POSTHOG_KEY: "example-key" },
}));
vi.mock("@/lib/env", () => ({ env }));

const MAX_BYTES = 4 * 1024 * 1024;
const url = "https://example.com/psthg/e/?compression=gzip-js";
const context = { params: Promise.resolve({ path: ["e", ""] }) };

afterEach(() => {
    env.IS_HOSTED = true;
    vi.unstubAllGlobals();
});

describe("hosted PostHog ingest request size", () => {
    it("forwards a binary body at the byte limit", async () => {
        const body = new Uint8Array(MAX_BYTES);
        body.set([31, 139, 255]);
        const fetch = vi.fn(async (_url: string, init: RequestInit) => {
            const data = new Uint8Array(
                await new Response(init.body).arrayBuffer(),
            );
            expect(data.byteLength).toBe(body.byteLength);
            expect(data.slice(0, 3)).toEqual(body.slice(0, 3));
            return new Response(null, { status: 204 });
        });
        vi.stubGlobal("fetch", fetch);

        const response = await POST(
            new Request(url, {
                method: "POST",
                body,
                headers: { "content-type": "text/plain" },
            }),
            context,
        );

        expect(response.status).toBe(204);
        expect(fetch).toHaveBeenCalledWith(
            "https://eu.i.posthog.com/e/?compression=gzip-js",
            expect.objectContaining({ method: "POST" }),
        );
    });

    it.each([
        undefined,
        "1",
    ])("rejects excess bytes with Content-Length %s", async (length) => {
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);
        const cancel = vi.fn();
        const chunk = new Uint8Array(MAX_BYTES / 2);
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
            headers: length ? { "content-length": length } : undefined,
        } as RequestInit);

        expect((await POST(request, context)).status).toBe(413);
        expect(cancel).toHaveBeenCalledOnce();
        expect(fetch).not.toHaveBeenCalled();
    });

    it("returns 404 on self-host before considering body size", async () => {
        env.IS_HOSTED = false;
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);

        const request = new Request(url, {
            method: "POST",
            headers: { "content-length": String(MAX_BYTES + 1) },
        });
        expect((await POST(request, context)).status).toBe(404);
        expect((await GET(new Request(url), context)).status).toBe(404);
        expect(fetch).not.toHaveBeenCalled();
    });
});
