import { describe, expect, it, vi } from "vitest";

const { envMock } = vi.hoisted(() => ({
    envMock: {
        SMTP_HOST: undefined as string | undefined,
        SMTP_USER: undefined as string | undefined,
        SMTP_PASSWORD: undefined as string | undefined,
    },
}));
vi.mock("@/lib/env", () => ({ env: envMock }));

import { isSmtpConfigured } from "@/lib/smtp";

describe("isSmtpConfigured", () => {
    it("returns false without SMTP", () => {
        envMock.SMTP_HOST = undefined;
        envMock.SMTP_USER = undefined;
        envMock.SMTP_PASSWORD = undefined;
        expect(isSmtpConfigured()).toBe(false);
    });

    it("returns true once all three SMTP fields are configured", () => {
        envMock.SMTP_HOST = "smtp.example.com";
        envMock.SMTP_USER = "u";
        envMock.SMTP_PASSWORD = "p";
        expect(isSmtpConfigured()).toBe(true);
    });

    it.each([
        ["host only", "smtp.example.com", undefined, undefined],
        ["user only", undefined, "u", undefined],
        ["password only", undefined, undefined, "p"],
        ["host + user, no password", "smtp.example.com", "u", undefined],
    ])("returns false with partial SMTP config (%s)", (_label, host, user, password) => {
        envMock.SMTP_HOST = host;
        envMock.SMTP_USER = user;
        envMock.SMTP_PASSWORD = password;
        expect(isSmtpConfigured()).toBe(false);
    });
});
