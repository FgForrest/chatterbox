import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AppError, ErrorCode } from "@/lib/errors";
import {
    type Decidable,
    decideWithConsent,
    decisionInput,
} from "@/lib/mcp/tools/deciding";

const change = (
    index: number,
    needsConsent = false,
    open = true,
): Decidable => ({
    index,
    open,
    needsConsent,
    effects: needsConsent ? [`Effect ${index}`] : [],
});

const applied = async () => ({ state: "applied" as const });

describe("deciding a proposal for a person", () => {
    afterEach(() => vi.restoreAllMocks());

    it("takes no call without the person's explicit consent", () => {
        const schema = z.object(decisionInput(5));
        const call = { proposal_id: "p", decision: "apply", changes: [0] };
        expect(schema.safeParse(call).success).toBe(false);
        expect(
            schema.safeParse({ ...call, explicit_user_consent: false }).success,
        ).toBe(false);
        expect(
            schema.safeParse({ ...call, explicit_user_consent: true }).success,
        ).toBe(true);
        expect(
            schema.safeParse({
                ...call,
                changes: [],
                explicit_user_consent: true,
            }).success,
        ).toBe(false);
    });

    it("leaves open what needs a consent to its effects and did not get it", async () => {
        const decide = vi.fn(applied);
        const answer = await decideWithConsent(
            { decision: "apply", changes: [1, 0] },
            [change(0), change(1, true)],
            decide,
        );
        expect(decide.mock.calls).toEqual([[0]]);
        expect(answer).toEqual({
            decided: [{ index: 0, state: "applied", stale_reason: null }],
            not_decided: [
                {
                    index: 1,
                    because: "needs_consent_to_effects",
                    effects: ["Effect 1"],
                },
            ],
        });
    });

    it("applies it with that consent, in a call of its own only", async () => {
        const decide = vi.fn(applied);
        const known = [change(0), change(1, true)];
        await expect(
            decideWithConsent(
                {
                    decision: "apply",
                    changes: [0, 1],
                    explicit_consent_to_effects: true,
                },
                known,
                decide,
            ),
        ).rejects.toThrow("Nothing was decided");
        expect(decide).not.toHaveBeenCalled();
        const { decided } = await decideWithConsent(
            {
                decision: "apply",
                changes: [1],
                explicit_consent_to_effects: true,
            },
            known,
            decide,
        );
        expect(decided).toEqual([
            { index: 1, state: "applied", stale_reason: null },
        ]);
    });

    it("declines anything without a consent to effects", async () => {
        const { decided, not_decided } = await decideWithConsent(
            { decision: "decline", changes: [0] },
            [change(0, true)],
            async () => ({ state: "declined" }),
        );
        expect(decided).toHaveLength(1);
        expect(not_decided).toEqual([]);
    });

    it("answers what became of a change decided earlier", async () => {
        const { decided } = await decideWithConsent(
            { decision: "apply", changes: [0] },
            [change(0, true, false)],
            async () => ({ state: "stale", reason: "changed" }),
        );
        expect(decided).toEqual([
            { index: 0, state: "stale", stale_reason: "changed" },
        ]);
    });

    it("decides nothing when one change does not exist", async () => {
        const decide = vi.fn(applied);
        await expect(
            decideWithConsent(
                { decision: "apply", changes: [0, 7] },
                [change(0)],
                decide,
            ),
        ).rejects.toMatchObject({ details: { changes: [7] } });
        expect(decide).not.toHaveBeenCalled();
    });

    it("says what was decided when the app fails on one of them", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const { decided, not_decided } = await decideWithConsent(
            { decision: "apply", changes: [0, 1, 2] },
            [change(0), change(1), change(2)],
            async (index) => {
                if (index === 1) throw new Error("connection lost");
                return { state: "applied" };
            },
        );
        expect(decided.map(({ index }) => index)).toEqual([0, 2]);
        expect(not_decided).toEqual([
            { index: 1, because: "failed", effects: [] },
        ]);
    });

    it("applies none when one of them can only be declined", async () => {
        const decide = vi.fn(applied);
        const known = [change(0, true), { ...change(1, true), unknown: true }];
        await expect(
            decideWithConsent(
                {
                    decision: "apply",
                    changes: [0, 1],
                    explicit_consent_to_effects: true,
                },
                known,
                decide,
            ),
        ).rejects.toMatchObject({ details: { changes: [1] } });
        expect(decide).not.toHaveBeenCalled();
        await decideWithConsent(
            { decision: "decline", changes: [1] },
            known,
            decide,
        );
        expect(decide).toHaveBeenCalledOnce();
    });

    it("tells a refusal after the first change from a failure", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const { decided, not_decided } = await decideWithConsent(
            { decision: "apply", changes: [0, 1] },
            [change(0), change(1)],
            async (index) => {
                if (index === 1) {
                    throw new AppError(ErrorCode.FORBIDDEN, "No", 403);
                }
                return { state: "applied" };
            },
        );
        expect(decided).toHaveLength(1);
        expect(not_decided[0]?.because).toBe("refused");
    });

    it("decides last what comes last, and says what waits for others or for another try", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const asked: number[] = [];
        const { not_decided } = await decideWithConsent(
            { decision: "apply", changes: [0, 1, 2] },
            [{ ...change(0), last: true }, change(1), change(2)],
            async (index) => {
                asked.push(index);
                throw new AppError(ErrorCode.CONFLICT, "Later", 409, {
                    retryable: true,
                    ...(index === 0 ? { waitsFor: "other_changes" } : {}),
                });
            },
        );
        expect(asked).toEqual([1, 2, 0]);
        expect(not_decided.map(({ because }) => because)).toEqual([
            "failed",
            "failed",
            "waits_for_others",
        ]);
    });

    it("is refused as a whole when the person may not decide", async () => {
        const refusal = new AppError(ErrorCode.FORBIDDEN, "No", 403);
        await expect(
            decideWithConsent(
                { decision: "apply", changes: [0] },
                [change(0)],
                async () => {
                    throw refusal;
                },
            ),
        ).rejects.toBe(refusal);
    });
});
