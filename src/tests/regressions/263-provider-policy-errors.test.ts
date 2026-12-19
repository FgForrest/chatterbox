import { APIConnectionError } from "openai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { lookup, resolveStepProvider, reserveCall, transport } = vi.hoisted(
    () => ({
        lookup: vi.fn(),
        resolveStepProvider: vi.fn(),
        reserveCall: vi.fn(),
        transport: vi.fn(),
    }),
);

vi.mock("node:dns/promises", () => ({ lookup }));
vi.mock("node:http", () => ({ request: transport }));
vi.mock("node:https", () => ({ request: transport }));
vi.mock("@/lib/env", () => ({ env: {} }));
vi.mock("@/lib/profiles/providers", () => ({ resolveStepProvider }));
vi.mock("@/lib/ai/usage-cost", () => ({ recordChatCompletionUsage: vi.fn() }));
vi.mock("@/lib/posthog-server", () => ({ captureServerException: vi.fn() }));

import { env } from "@/lib/env";
import { AppError, ErrorCode, mapErrorToAppError } from "@/lib/errors";
import { isRetryableError } from "@/lib/jobs/retryable";
import { learnChatClients } from "@/lib/learn/chat-clients";
import { parseAllowedHosts } from "@/lib/net/allowed-hosts";
import { runSummary, summaryModelFor } from "@/lib/summary/summary-model";

const REFUSAL_MESSAGE = expect.stringContaining(
    "does not allow AI requests to api.example.com.",
);

function mockProvider(baseUrl: string) {
    resolveStepProvider.mockResolvedValue({
        kind: "credential",
        credential: {
            id: "test-credential",
            provider: "Custom",
            apiKey: "test-key",
            baseUrl,
            defaultModel: "example-model",
        },
        payerUserId: "test-owner",
        reserveCall,
        organizationCredential: false,
    });
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    env.AI_PROVIDER_ALLOWED_HOSTS = parseAllowedHosts("public");
    lookup.mockResolvedValue([{ address: "10.0.0.1", family: 4 }]);
    reserveCall.mockResolvedValue(undefined);
    mockProvider("https://api.example.com/v1");
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it.each([
    ["summary", () => summaryModelFor("test-owner")],
    [
        "Learn",
        () =>
            learnChatClients({
                actorUserId: "test-owner",
                recordingId: "test-recording",
                ownerUserId: "test-owner",
                operation: "learn",
                schemaName: "example",
                signal: new AbortController().signal,
            }),
    ],
] as const)("%s rejects non-http(s) base URLs before fetch", async (_name, resolve) => {
    env.AI_PROVIDER_ALLOWED_HOSTS = undefined;
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    mockProvider("file:");

    const error = await resolve().catch((error: unknown) => error);
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({
        code: ErrorCode.INVALID_INPUT,
        statusCode: 400,
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(reserveCall).not.toHaveBeenCalled();
});

describe("provider refusals through the real OpenAI SDK", () => {
    it("preserves an AppError through multiple cause wrappers", () => {
        const error = new AppError(
            ErrorCode.INVALID_INPUT,
            "Policy refusal",
            400,
        );
        const wrapped = new APIConnectionError({
            cause: new Error("wrapped", { cause: error }),
        });
        expect(mapErrorToAppError(wrapped)).toBe(error);
    });

    it("terminates a cyclic cause chain without losing the outer mapping", () => {
        const error = new APIConnectionError({});
        error.cause = error;
        expect(mapErrorToAppError(error).code).toBe(
            ErrorCode.UPSTREAM_BAD_RESPONSE,
        );
    });

    it("keeps summary policy refusals permanent without retrying the pass", async () => {
        const model = await summaryModelFor("test-owner");
        const pending = runSummary({
            model,
            usage: {
                itemId: "test-recording",
                ownerUserId: "test-owner",
                actorUserId: "test-owner",
                payerUserId: "test-owner",
            },
            systemContent: "Summarize the supplied text.",
            prompt: "Example transcript.",
            mergeSystem: (prompt) => prompt,
            multiPass: null,
        }).catch((error: unknown) => error);
        await vi.runAllTimersAsync();
        const error = await pending;
        expect(error).toBeInstanceOf(APIConnectionError);
        expect(mapErrorToAppError(error)).toMatchObject({
            code: ErrorCode.INVALID_INPUT,
            statusCode: 400,
            message: REFUSAL_MESSAGE,
        });
        expect(isRetryableError(error)).toBe(false);
        expect(reserveCall).toHaveBeenCalledTimes(1);
        expect(lookup).toHaveBeenCalledTimes(3);
        expect(transport).not.toHaveBeenCalled();
    });

    it.each([
        "chat",
        "bridge",
    ] as const)("keeps Learn %s refusals permanent without retrying the call", async (path) => {
        const clients = await learnChatClients({
            actorUserId: "test-owner",
            recordingId: "test-recording",
            ownerUserId: "test-owner",
            operation: "learn",
            schemaName: "example",
            signal: new AbortController().signal,
        });
        const pending = (
            path === "chat"
                ? clients.chat.complete(
                      [{ role: "user", content: "Example" }],
                      100,
                  )
                : clients.bridge.complete({
                      system: "Read the supplied text.",
                      user: "Example",
                      schema: { type: "object" },
                      mcp: null,
                      maxTokens: 100,
                  })
        ).catch((error: unknown) => error);
        await vi.runAllTimersAsync();
        const error = await pending;
        expect(error).toBeInstanceOf(APIConnectionError);
        expect(mapErrorToAppError(error)).toMatchObject({
            code: ErrorCode.INVALID_INPUT,
            statusCode: 400,
            message: REFUSAL_MESSAGE,
        });
        expect(isRetryableError(error)).toBe(false);
        expect(reserveCall).toHaveBeenCalledTimes(1);
        expect(lookup).toHaveBeenCalledTimes(path === "chat" ? 3 : 1);
        expect(transport).not.toHaveBeenCalled();
    });
});
