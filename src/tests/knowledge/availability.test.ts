import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockEnv, resolution } = vi.hoisted(() => ({
    mockEnv: {
        EMBEDDING_BASE_URL: undefined as string | undefined,
    },
    resolution: { available: false },
}));

vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/lib/profiles/providers", () => ({
    resolveStepProviderSelection: async () => {
        if (!resolution.available) throw new Error("no provider");
        return {};
    },
}));

import {
    isEmbeddingAvailable,
    isLearnAvailableFor,
} from "@/lib/knowledge/availability";

describe("Learn availability", () => {
    beforeEach(() => {
        mockEnv.EMBEDDING_BASE_URL = undefined;
        resolution.available = false;
    });

    it("requires the shared Learn provider resolution to succeed", async () => {
        expect(await isLearnAvailableFor("user-1")).toBe(false);
        resolution.available = true;
        expect(await isLearnAvailableFor("user-1")).toBe(true);
    });

    it("matches by meaning only with an embedding service", () => {
        expect(isEmbeddingAvailable()).toBe(false);
        mockEnv.EMBEDDING_BASE_URL = "http://embeddings:8080/v1";
        expect(isEmbeddingAvailable()).toBe(true);
    });
});
