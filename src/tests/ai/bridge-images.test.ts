import { beforeEach, describe, expect, it, vi } from "vitest";

const providerFetch = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ai/provider-fetch", () => ({ providerFetch }));

import { imagesReachModel } from "@/lib/ai/bridge-images";

const bridge = {
    provider: "Claude Code",
    baseUrl: "http://agent-bridge:8787/v1",
};

beforeEach(() => {
    providerFetch.mockReset();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("imagesReachModel", () => {
    it("asks nothing of a provider without a bridge", async () => {
        expect(
            await imagesReachModel({ provider: "OpenAI", baseUrl: null }),
        ).toBe(true);
        expect(providerFetch).not.toHaveBeenCalled();
    });

    it.each([
        "http://agent-bridge:8787/v1",
        "http://agent-bridge:8787/v1/",
    ])("asks the bridge behind %s", async (baseUrl) => {
        providerFetch.mockResolvedValue(
            Response.json({ ok: true, images: true }),
        );
        expect(await imagesReachModel({ ...bridge, baseUrl })).toBe(true);
        expect(String(providerFetch.mock.calls[0][0])).toBe(
            "http://agent-bridge:8787/health",
        );
    });

    it.each([
        [
            "an older bridge",
            "rebuild it",
            async () => Response.json({ ok: true }),
        ],
        [
            "an error",
            "did not answer",
            async () => Response.json({ images: true }, { status: 502 }),
        ],
        ["another page", "did not answer", async () => new Response("<html>")],
        [
            "no answer",
            "did not answer",
            async () => {
                throw new Error("ECONNREFUSED");
            },
        ],
    ])("sends no images to %s", async (_name, warning, answer) => {
        providerFetch.mockImplementation(answer);
        expect(await imagesReachModel(bridge)).toBe(false);
        expect(console.warn).toHaveBeenCalledWith(
            expect.stringContaining(warning),
        );
    });
});
