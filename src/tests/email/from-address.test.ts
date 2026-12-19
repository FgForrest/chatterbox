import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockEnv } = vi.hoisted(() => ({
    mockEnv: {} as {
        APP_URL?: string;
        SMTP_FROM?: string;
        SMTP_USER?: string;
    },
}));

vi.mock("@/lib/env", () => ({
    env: mockEnv,
}));

import { resolveFromAddress } from "@/lib/smtp";

beforeEach(() => {
    for (const key of Object.keys(mockEnv)) {
        delete mockEnv[key as keyof typeof mockEnv];
    }
});

describe("sender address resolution", () => {
    it("uses the application host for the fallback sender", () => {
        mockEnv.APP_URL = "https://chat.example.test:8443/dashboard";

        expect(resolveFromAddress()).toBe("noreply@chat.example.test");
    });

    it("uses localhost when the application URL is missing or invalid", () => {
        expect(resolveFromAddress()).toBe("noreply@localhost");

        mockEnv.APP_URL = "not a URL";
        expect(resolveFromAddress()).toBe("noreply@localhost");
    });

    it("keeps an explicitly configured sender, else the SMTP user", () => {
        mockEnv.APP_URL = "https://chat.example.test";
        mockEnv.SMTP_USER = "relay@example.test";
        expect(resolveFromAddress()).toBe("relay@example.test");

        mockEnv.SMTP_FROM = "Instance Mail <mail@example.test>";

        expect(resolveFromAddress()).toBe("Instance Mail <mail@example.test>");
    });

    it("treats an empty SMTP_FROM as unset, as Compose passes it", () => {
        mockEnv.SMTP_FROM = "";
        mockEnv.SMTP_USER = "relay@example.test";

        expect(resolveFromAddress()).toBe("relay@example.test");
    });
});
