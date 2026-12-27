import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
    process.env.DATABASE_URL ??= "postgres://unused";
    process.env.BETTER_AUTH_SECRET ??= "test-secret-test-secret-test-secret-00";
    process.env.ENCRYPTION_KEY ??= "01".repeat(32);
    process.env.APP_URL ??= "https://app.example.test";
});

import { envSchema } from "@/lib/env";

describe("AUDIO_ENCRYPTION", () => {
    it.each([
        [undefined, "all"],
        ["", "all"],
        ["all", "all"],
        ["new", "new"],
        ["off", "off"],
    ])("reads %j as %s", (value, expected) => {
        expect(
            envSchema.parse({ AUDIO_ENCRYPTION: value }).AUDIO_ENCRYPTION,
        ).toBe(expected);
    });

    it("refuses an unknown value instead of writing plaintext", () => {
        expect(envSchema.safeParse({ AUDIO_ENCRYPTION: "false" }).success).toBe(
            false,
        );
    });
});
