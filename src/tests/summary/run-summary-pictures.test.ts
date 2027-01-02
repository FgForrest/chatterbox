import { APIConnectionError, APIError } from "openai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppError, ErrorCode } from "@/lib/errors";
import {
    type RunSummaryInput,
    runSummary,
    summaryOutputTokens,
} from "@/lib/summary/summary-model";

vi.mock("@/db", () => ({ db: {} }));
vi.mock("@/lib/env", () => ({ env: {} }));
vi.mock("@/lib/ai/usage-attempt", () => ({
    usageAttemptFetch: vi.fn(),
    chatCompletionWithUsage: (_context: unknown, run: () => unknown) => run(),
}));

const create = vi.fn();
const reserveCall = vi.fn(async (): Promise<void> => undefined);
const picture = {
    ordinal: 3,
    offsetMs: 65_000,
    dataUrl: "data:image/webp;base64,AAAA",
};

function run(overrides: Partial<RunSummaryInput> = {}) {
    return runSummary({
        model: {
            openai: { chat: { completions: { create } } },
            model: "vision-model",
            credentials: { id: "card", provider: "Example", baseUrl: null },
            payerUserId: "payer",
            reserveCall,
            organizationCredential: false,
        } as unknown as RunSummaryInput["model"],
        usage: {
            itemId: "rec",
            ownerUserId: "owner",
            actorUserId: "owner",
            payerUserId: "payer",
        },
        systemContent: "SYSTEM",
        prompt: "PROMPT",
        mergeSystem: (prompt) => prompt,
        multiPass: null,
        ...overrides,
    });
}

const reply = {
    choices: [
        {
            message: { content: '{"summary":"s","keyPoints":[]}' },
            finish_reason: "stop",
        },
    ],
};
const answer = (summary: string) => ({
    choices: [
        {
            message: { content: JSON.stringify({ summary, keyPoints: [] }) },
            finish_reason: "stop",
        },
    ],
});
const refusal = (status: number, body: object = { message: "no" }) =>
    new APIError(status, body, undefined, undefined);
const carriesPicture = ([request]: unknown[]) =>
    JSON.stringify(request).includes(picture.dataUrl);

beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    create.mockReset().mockResolvedValue(reply);
    reserveCall.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe("a summary with screenshots", () => {
    it("asks exactly as before for a recording without any", async () => {
        expect((await run()).picturesRead).toBe(false);
        expect(create.mock.calls[0][0].messages).toEqual([
            { role: "system", content: "SYSTEM" },
            { role: "user", content: "PROMPT" },
        ]);
    });

    it("tells a model without images that it sees only the markers", async () => {
        const { picturesRead } = await run({ screenshots: { pictures: [] } });
        expect(picturesRead).toBe(false);
        const [system, user] = create.mock.calls[0][0].messages;
        expect(system.content).toContain("You cannot see these pictures");
        expect(user.content).toBe("PROMPT");
    });

    it("sends each picture after its number, without raising the output allowance", async () => {
        const { picturesRead } = await run({
            screenshots: { pictures: [picture] },
        });
        expect(picturesRead).toBe(true);
        const [request] = create.mock.calls[0];
        expect(request.messages[1].content).toEqual([
            { type: "text", text: "PROMPT" },
            { type: "text", text: "Screenshot 3, 01:05:" },
            { type: "image_url", image_url: { url: picture.dataUrl } },
        ]);
        expect(request.max_tokens).toBe(summaryOutputTokens("PROMPT".length));
    });

    it("sends them in the first of several passes only and has the merge keep the embeds", async () => {
        await run({
            screenshots: { pictures: [picture] },
            multiPass: { rounds: 3, mergePrompt: "MY MERGE" },
        });
        expect(create).toHaveBeenCalledTimes(4);
        expect(create.mock.calls.map(carriesPicture)).toEqual([
            true,
            false,
            false,
            false,
        ]);
        const merge = create.mock.calls[3][0].messages[0].content;
        expect(merge).toMatch(/^MY MERGE/);
        expect(merge).toContain("Keep these embeds");
    });

    it.each([
        ["400", refusal(400)],
        ["404", refusal(404)],
        ["413", refusal(413)],
        [
            "a full context",
            refusal(400, { code: "context_length_exceeded", message: "long" }),
        ],
    ])("continues without pictures after %s", async (_name, error) => {
        create
            .mockReset()
            .mockRejectedValueOnce(error)
            .mockResolvedValue(reply);
        const { payload, picturesRead } = await run({
            screenshots: { pictures: [picture] },
        });
        expect(payload.summary).toBe("s");
        expect(picturesRead).toBe(false);
        expect(create.mock.calls.map(carriesPicture)).toEqual([true, false]);
        expect(create.mock.calls[1][0].messages[0].content).toContain(
            "You cannot see these pictures",
        );
    });

    it("drops an embed of a pass that saw no pictures before the merge", async () => {
        create.mockImplementation(async (request) =>
            answer(
                carriesPicture([request])
                    ? "![seen](#screenshot-3)"
                    : "![guess](#screenshot-3)",
            ),
        );
        await run({
            screenshots: { pictures: [picture] },
            multiPass: { rounds: 2, mergePrompt: null },
        });
        const merge = create.mock.calls[2][0].messages[1].content;
        expect(merge).toContain("![seen](#screenshot-3)");
        expect(merge).not.toContain("![guess]");
    });

    it("does not send the pictures again after a 500", async () => {
        create
            .mockReset()
            .mockRejectedValueOnce(refusal(500))
            .mockResolvedValue(reply);
        await run({ screenshots: { pictures: [picture] } });
        expect(create.mock.calls.map(carriesPicture)).toEqual([true, false]);
        expect(create.mock.calls[0][1]).toEqual({ maxRetries: 0 });
    });

    it.each([
        ["a 502", () => refusal(502)],
        ["a closed connection", () => new APIConnectionError({})],
    ])("continues without pictures when they always end in %s", async (_name, failure) => {
        create.mockImplementation(async (request) => {
            if (carriesPicture([request])) throw failure();
            return reply;
        });
        const result = run({ screenshots: { pictures: [picture] } });
        await vi.advanceTimersByTimeAsync(60_000);
        expect((await result).picturesRead).toBe(false);
        expect(create.mock.calls.map(carriesPicture)).toEqual([
            true,
            true,
            true,
            false,
        ]);
    });

    it.each([401, 403])("does not ask again after %i", async (status) => {
        create.mockReset().mockRejectedValue(refusal(status));
        await expect(
            run({ screenshots: { pictures: [picture] } }),
        ).rejects.toThrow();
        expect(create).toHaveBeenCalledTimes(1);
    });

    it("counts the additional call against the Organization's limit", async () => {
        create.mockImplementation(async (request) => {
            if (carriesPicture([request])) throw refusal(400);
            return reply;
        });
        const organization: Partial<RunSummaryInput> = {
            screenshots: { pictures: [picture] },
            model: {
                openai: { chat: { completions: { create } } },
                model: "vision-model",
                credentials: { id: "card", provider: "Example", baseUrl: null },
                payerUserId: "payer",
                reserveCall,
                organizationCredential: true,
            } as unknown as RunSummaryInput["model"],
            multiPass: { rounds: 2, mergePrompt: null },
        };
        await run(organization);
        expect(create).toHaveBeenCalledTimes(4);
        expect(reserveCall).toHaveBeenCalledTimes(4);

        // Without a call left for the fallback, the other pass still counts.
        reserveCall.mockClear();
        for (let call = 0; call < 3; call += 1)
            reserveCall.mockResolvedValueOnce(undefined);
        reserveCall.mockRejectedValue(
            new AppError(ErrorCode.AI_RATE_LIMITED, "limit", 403),
        );
        const limited = run(organization);
        await vi.advanceTimersByTimeAsync(60_000);
        expect((await limited).multiPass?.passesUsed).toBe(1);
    });
});
