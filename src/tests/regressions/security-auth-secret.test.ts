import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
    vi.stubEnv("NEXT_PHASE", "phase-production-build");
});

import { BETTER_AUTH_SECRET_PLACEHOLDERS, validateEnv } from "@/lib/env";

describe("Better Auth signing secret", () => {
    beforeEach(() => {
        vi.stubEnv("NEXT_PHASE", undefined);
        vi.stubEnv("DATABASE_URL", "postgresql://test:test@localhost/test");
        vi.stubEnv("APP_URL", "http://localhost:3000");
        vi.stubEnv("ENCRYPTION_KEY", randomBytes(32).toString("hex"));
    });

    afterEach(() => vi.unstubAllEnvs());

    it.each(
        BETTER_AUTH_SECRET_PLACEHOLDERS,
    )("rejects the shipped value %s at runtime", (secret) => {
        vi.stubEnv("BETTER_AUTH_SECRET", secret);
        expect(validateEnv).toThrow(
            /BETTER_AUTH_SECRET is a placeholder\. Generate a new value with `openssl rand -hex 32`/,
        );
    });

    it.each(
        BETTER_AUTH_SECRET_PLACEHOLDERS,
    )("exempts the shipped value %s during next build", (secret) => {
        vi.stubEnv("NEXT_PHASE", "phase-production-build");
        vi.stubEnv("BETTER_AUTH_SECRET", secret);
        expect(validateEnv().BETTER_AUTH_SECRET).toBe(secret);
    });

    it.each([
        "riffado-e2e-auth-secret-for-local-testing-only",
        "chatterbox-local-test-secret-at-least-32-characters",
    ])("accepts the disposable runtime value %s", (secret) => {
        vi.stubEnv("BETTER_AUTH_SECRET", secret);
        expect(validateEnv().BETTER_AUTH_SECRET).toBe(secret);
    });

    it("allows signing-secret rotation while preserving fallback HMAC values", () => {
        const secret = randomBytes(32).toString("hex");
        const previousSecret = BETTER_AUTH_SECRET_PLACEHOLDERS[0];
        vi.stubEnv("BETTER_AUTH_SECRET", secret);
        vi.stubEnv("API_TOKEN_HASH_SECRET", previousSecret);

        expect(validateEnv()).toMatchObject({
            BETTER_AUTH_SECRET: secret,
            API_TOKEN_HASH_SECRET: previousSecret,
        });
    });
});
