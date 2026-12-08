import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/settings/test-email/route";
import { sendTestEmail } from "@/lib/notifications/email";

const state = vi.hoisted(() => ({
    userId: "user-a",
    buckets: new Map<string, { count: number; resetAt: Date }>(),
}));

vi.mock("@/lib/env", () => ({
    env: { BETTER_AUTH_SECRET: "test-secret-at-least-32-characters" },
}));
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: async () => ({
        user: { id: state.userId, uiLocale: "cs-CZ" },
    }),
}));
vi.mock("@/lib/notifications/email", () => ({ sendTestEmail: vi.fn() }));
vi.mock("@/lib/posthog-server", () => ({ captureServerException: vi.fn() }));
vi.mock("@/db/queries/rate-limit", () => ({
    upsertRateLimitBucket: async ({
        key,
        now,
        resetAt,
    }: {
        key: string;
        now: Date;
        resetAt: Date;
    }) => {
        const previous = state.buckets.get(key);
        const bucket =
            previous && previous.resetAt > now
                ? { ...previous, count: previous.count + 1 }
                : { count: 1, resetAt };
        state.buckets.set(key, bucket);
        return bucket;
    },
}));

function send(email: unknown) {
    return POST(
        new Request("https://app.example.com/api/settings/test-email", {
            method: "POST",
            body: JSON.stringify({ email }),
        }),
    );
}

describe("Test email rate limits", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
        state.userId = "user-a";
        state.buckets.clear();
    });

    afterEach(() => vi.useRealTimers());

    it("limits each user to five attempts per hour before consuming any additional target bucket", async () => {
        for (let i = 0; i < 5; i++) {
            expect((await send(`mailbox-${i}@example.com`)).status).toBe(200);
        }
        const bucketCount = state.buckets.size;
        const response = await send("other@example.com");
        expect(response.status).toBe(429);
        expect(response.headers.get("Retry-After")).toBe("3600");
        expect(response.headers.get("X-RateLimit-Limit")).toBe("5");
        await expect(response.json()).resolves.toMatchObject({
            code: "RATE_LIMITED",
        });
        expect(state.buckets.size).toBe(bucketCount);
        expect(sendTestEmail).toHaveBeenCalledTimes(5);
    });

    it("shares the three-send target limit across accounts and resets it after one hour", async () => {
        for (const [i, email] of [
            " Target@EXAMPLE.COM ",
            "target@example.com",
            "TARGET@example.com",
        ].entries()) {
            state.userId = `user-${i}`;
            expect((await send(email)).status).toBe(200);
        }
        state.userId = "user-other";
        const blocked = await send("target@example.com");
        expect(blocked.status).toBe(429);
        expect(blocked.headers.get("X-RateLimit-Limit")).toBe("3");
        expect(sendTestEmail).toHaveBeenCalledTimes(3);
        expect(sendTestEmail).toHaveBeenNthCalledWith(
            1,
            "Target@EXAMPLE.COM",
            "cs-CZ",
        );

        vi.advanceTimersByTime(60 * 60_000);
        expect((await send("target@example.com")).status).toBe(200);
        expect(sendTestEmail).toHaveBeenCalledTimes(4);
    });

    it.each([
        null,
        42,
        "not-an-address",
        "first@example.com, second@example.com",
    ])("rejects malformed or nonsingle recipients before taking quota (%j)", async (email) => {
        expect((await send(email)).status).toBe(400);
        expect(state.buckets.size).toBe(0);
        expect(sendTestEmail).not.toHaveBeenCalled();
    });
});
