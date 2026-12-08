import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AdminReauthPage from "@/app/(hosted)/admin/reauth/page";
import { POST } from "@/app/(hosted)/api/admin/reauth/route";
import {
    ADMIN_ELEVATED_COOKIE,
    verifyElevatedCookie,
} from "@/lib/hosted/admin/elevated-cookie";

const state = vi.hoisted(() => ({
    userId: "admin-a",
    emailVerified: true,
    sessionId: "session-a",
    buckets: new Map<string, { count: number; resetAt: Date }>(),
    select: vi.fn(),
    verifyPassword: vi.fn(),
}));

vi.mock("@/lib/env", () => ({
    env: {
        IS_HOSTED: true,
        ADMIN_EMAILS: ["admin@example.com"],
        ADMIN_IP_ALLOWLIST: [],
        ADMIN_REAUTH_TTL_MINUTES: 30,
        BETTER_AUTH_SECRET: "test-secret-at-least-32-characters",
    },
}));
vi.mock("@/lib/auth", () => ({
    auth: {
        api: {
            getSession: async () => ({
                user: {
                    id: state.userId,
                    email: "admin@example.com",
                    emailVerified: state.emailVerified,
                },
                session: { id: state.sessionId },
            }),
        },
    },
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/db", () => ({ db: { select: state.select } }));
vi.mock("better-auth/crypto", () => ({ verifyPassword: state.verifyPassword }));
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

function reauth() {
    return POST(
        new Request("https://example.com/api/admin/reauth", {
            method: "POST",
            body: JSON.stringify({ password: "example-password" }),
        }),
    );
}

describe("admin password reauth", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
        state.userId = "admin-a";
        state.sessionId = "session-a";
        state.emailVerified = true;
        state.buckets.clear();
        state.select.mockReturnValue({
            from: () => ({
                where: () => ({ limit: async () => [{ password: "hash" }] }),
            }),
        });
        state.verifyPassword.mockResolvedValue(false);
    });

    afterEach(() => vi.useRealTimers());

    it("refuses an unverified allowlisted user on the page and API", async () => {
        state.emailVerified = false;
        await expect(
            AdminReauthPage({ searchParams: Promise.resolve({}) }),
        ).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
        expect((await reauth()).status).toBe(404);
        expect(state.buckets.size).toBe(0);
        expect(state.select).not.toHaveBeenCalled();
        expect(state.verifyPassword).not.toHaveBeenCalled();
    });

    it("renders the reprompt and issues elevation for the verified session", async () => {
        await expect(
            AdminReauthPage({ searchParams: Promise.resolve({}) }),
        ).resolves.toBeTruthy();
        state.verifyPassword.mockResolvedValue(true);
        const response = await reauth();
        expect(response.status).toBe(200);
        const cookie = response.headers.get("set-cookie");
        expect(cookie).toContain(`${ADMIN_ELEVATED_COOKIE}=`);
        const encodedValue = cookie?.split(";")[0]?.split("=")[1];
        expect(
            verifyElevatedCookie(decodeURIComponent(encodedValue ?? "")),
        ).toMatchObject({ userId: "admin-a", sessionId: "session-a" });
    });

    it("caps password checks per user across sessions and resets after ten minutes", async () => {
        for (let attempt = 0; attempt < 5; attempt++) {
            expect((await reauth()).status).toBe(401);
        }
        state.sessionId = "session-b";
        const denied = await reauth();
        expect(denied.status).toBe(429);
        expect(denied.headers.get("retry-after")).toBe("600");
        await expect(denied.json()).resolves.toMatchObject({
            code: "RATE_LIMITED",
        });
        expect(state.select).toHaveBeenCalledTimes(5);
        expect(state.verifyPassword).toHaveBeenCalledTimes(5);
        state.userId = "admin-b";
        expect((await reauth()).status).toBe(401);
        state.userId = "admin-a";
        vi.advanceTimersByTime(600_000);
        expect((await reauth()).status).toBe(401);
    });
});
