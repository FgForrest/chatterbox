import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    type UpsertRateLimitBucketRow,
    upsertRateLimitBucket,
} from "@/db/queries/rate-limit";
import { enforceAuthRateLimit } from "@/lib/auth-rate-limit";
import {
    enforceV1AuthenticatedRateLimit,
    enforceV1IpRateLimit,
} from "@/lib/v1/rate-limit";

const mockEnv = vi.hoisted(() => ({
    BETTER_AUTH_SECRET: "test-bucket-secret-test-bucket-secret",
    RATE_LIMIT_TRUST_PROXY_HEADERS: undefined as boolean | undefined,
    RATE_LIMIT_CLIENT_IP_HEADER: "x-real-ip",
}));

vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/db/queries/rate-limit", () => ({ upsertRateLimitBucket: vi.fn() }));

const upsert = vi.mocked(upsertRateLimitBucket);

function signInRequest(email: string, ip?: string): Request {
    return new Request("https://example.com/api/auth/sign-in/email", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            ...(ip && { "x-real-ip": ip }),
        },
        body: JSON.stringify({ email, password: "example-password" }),
    });
}

describe("rate-limit dimensions", () => {
    beforeEach(() => {
        mockEnv.RATE_LIMIT_TRUST_PROXY_HEADERS = undefined;
        upsert.mockReset();
    });

    afterEach(() => vi.useRealTimers());

    it("locks sign-in per normalized address and client IP for 15 minutes", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        mockEnv.RATE_LIMIT_TRUST_PROXY_HEADERS = true;
        const buckets = new Map<string, UpsertRateLimitBucketRow>();
        upsert.mockImplementation(async ({ key, now, resetAt }) => {
            const previous = buckets.get(key);
            const next =
                previous && previous.resetAt > now
                    ? { count: previous.count + 1, resetAt: previous.resetAt }
                    : { count: 1, resetAt };
            buckets.set(key, next);
            return next;
        });

        for (let attempt = 0; attempt < 20; attempt++) {
            // Stay under the per-IP cap of 10 a minute.
            if (attempt > 0 && attempt % 10 === 0)
                vi.advanceTimersByTime(60_000);
            await expect(
                enforceAuthRateLimit(
                    signInRequest("Member@Example.com", "198.51.100.1"),
                ),
            ).resolves.toBeNull();
        }
        vi.advanceTimersByTime(60_000);

        const response = await enforceAuthRateLimit(
            signInRequest("member@example.com", "198.51.100.1"),
        );
        expect(response?.status).toBe(429);
        expect(response?.headers.get("X-RateLimit-Limit")).toBe("20");
        expect(response?.headers.get("Retry-After")).toBe("780");
        await expect(response?.json()).resolves.toMatchObject({
            code: "SIGN_IN_TEMPORARILY_LOCKED",
            message:
                "Your account is temporarily locked due to too many login attempts. Try again later.",
        });
        await expect(
            enforceAuthRateLimit(
                signInRequest("member@example.com", "198.51.100.2"),
            ),
        ).resolves.toBeNull();
        await expect(
            enforceAuthRateLimit(
                signInRequest("other@example.com", "198.51.100.1"),
            ),
        ).resolves.toBeNull();

        vi.advanceTimersByTime(780_000);
        await expect(
            enforceAuthRateLimit(
                signInRequest("member@example.com", "198.51.100.1"),
            ),
        ).resolves.toBeNull();
    });

    it("shares the sign-in bucket between form and JSON requests", async () => {
        upsert.mockImplementation(async ({ resetAt }) => ({
            count: 1,
            resetAt,
        }));
        const body = new URLSearchParams([
            ["email", "draft@example.com"],
            ["email", " Member@Example.com "],
            ["password", "example-password"],
        ]);
        const formRequest = new Request(
            "https://example.com/api/auth/sign-in/email",
            { method: "POST", body },
        );

        await expect(enforceAuthRateLimit(formRequest)).resolves.toBeNull();
        await expect(
            enforceAuthRateLimit(signInRequest("member@example.com")),
        ).resolves.toBeNull();
        expect(upsert).toHaveBeenCalledTimes(2);
        expect(upsert.mock.calls[0]?.[0].key).toBe(
            upsert.mock.calls[1]?.[0].key,
        );
        expect([...(await formRequest.formData())]).toEqual([...body]);
    });

    it.each([
        undefined,
        true,
    ])("skips a shared v1 pre-auth bucket when the IP is unknown (proxy trust %s)", async (trustProxy) => {
        mockEnv.RATE_LIMIT_TRUST_PROXY_HEADERS = trustProxy;
        const request = new Request("https://example.com/api/v1/recordings", {
            headers: { "x-forwarded-for": "198.51.100.1" },
        });

        await expect(enforceV1IpRateLimit(request)).resolves.toBeNull();
        expect(upsert).not.toHaveBeenCalled();

        upsert.mockImplementationOnce(async ({ resetAt }) => ({
            count: 601,
            resetAt,
        }));
        const response = await enforceV1AuthenticatedRateLimit({
            user: { id: "member" },
            via: "api-key",
            apiKeyId: "api-key",
        });
        expect(response?.status).toBe(429);
        expect(response?.headers.get("X-RateLimit-Limit")).toBe("600");
    });

    it("still limits v1 requests before auth when the client IP is known", async () => {
        mockEnv.RATE_LIMIT_TRUST_PROXY_HEADERS = true;
        upsert.mockImplementationOnce(async ({ resetAt }) => ({
            count: 1201,
            resetAt,
        }));
        const request = new Request("https://example.com/api/v1/recordings", {
            headers: { "x-real-ip": "198.51.100.1" },
        });

        const response = await enforceV1IpRateLimit(request);

        expect(response?.status).toBe(429);
        expect(response?.headers.get("X-RateLimit-Limit")).toBe("1200");
    });
});
