import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/auth/[...all]/route";
import { upsertRateLimitBucket } from "@/db/queries/rate-limit";
import { auth } from "@/lib/auth";

const mockEnv = vi.hoisted(() => ({
    APP_URL: "https://example.com",
    BETTER_AUTH_SECRET: "test-auth-limiter-secret-for-regression",
    IS_HOSTED: false,
    RATE_LIMIT_CLIENT_IP_HEADER: "x-real-ip",
    RATE_LIMIT_TRUST_PROXY_HEADERS: true,
}));

vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/db", () => ({ db: {}, sqlClient: null }));
vi.mock("@/db/queries/rate-limit", () => ({ upsertRateLimitBucket: vi.fn() }));

const upsert = vi.mocked(upsertRateLimitBucket);

function authPost(path: string, body: object): Request {
    return new Request(`https://example.com/api/auth${path}`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "x-real-ip": "198.51.100.1",
        },
        body: JSON.stringify(body),
    });
}

describe("Better Auth rate limiting", () => {
    beforeEach(() => {
        mockEnv.RATE_LIMIT_TRUST_PROXY_HEADERS = true;
        upsert.mockReset();
    });

    it("explicitly disables the built-in limiter", async () => {
        expect(auth.options.rateLimit?.enabled).toBe(false);
        expect((await auth.$context).rateLimit.enabled).toBe(false);
    });

    it.each([
        ["/change-password", { currentPassword: "old", newPassword: "new" }],
        ["/change-email", { newEmail: "member@example.com" }],
        ["/sign-in/social", { provider: "oidc" }],
    ])("caps %s at three attempts per trusted IP in ten seconds", async (path, body) => {
        upsert.mockImplementationOnce(async ({ resetAt }) => ({
            count: 4,
            resetAt,
        }));

        const response = await POST(authPost(path, body));

        expect(response.status).toBe(429);
        expect(response.headers.get("X-RateLimit-Limit")).toBe("3");
        expect(upsert).toHaveBeenCalledTimes(1);
        const [bucket] = upsert.mock.calls[0];
        expect(bucket.resetAt.getTime() - bucket.now.getTime()).toBe(10_000);
    });

    it("skips the password change IP bucket when proxy headers are untrusted", async () => {
        mockEnv.RATE_LIMIT_TRUST_PROXY_HEADERS = false;

        const response = await POST(
            authPost("/change-password", {
                currentPassword: "old",
                newPassword: "new",
            }),
        );

        expect(response.status).toBe(401);
        expect(upsert).not.toHaveBeenCalled();
    });

    it("allows a session read without a client IP or a rate limit bucket", async () => {
        const response = await GET(
            new Request("https://example.com/api/auth/get-session"),
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toBeNull();
        expect(upsert).not.toHaveBeenCalled();
    });
});
