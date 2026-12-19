/**
 * The HTML every email template renders, kept as files: a change to the
 * markup (a component, a style, a template) shows as a diff of what
 * recipients' mail clients get.
 */

import path from "node:path";
import React from "react";
import { describe, expect, it, vi } from "vitest";

const mockEnv = vi.hoisted(() => ({
    APP_URL: "https://app.example.test",
    IS_HOSTED: true,
}));

vi.mock("@/lib/env", () => ({
    env: mockEnv,
}));

import { createEmailTranslator } from "@/lib/i18n/email-messages";
import { EmailChangeConfirmEmail } from "@/lib/notifications/email-templates/email-change-confirm";
import { ExportReadyEmail } from "@/lib/notifications/email-templates/export-ready";
import { NewRecordingEmail } from "@/lib/notifications/email-templates/new-recording-email";
import { PasswordResetEmail } from "@/lib/notifications/email-templates/password-reset-email";
import { TestEmail } from "@/lib/notifications/email-templates/test-email";
import { VerifyEmailEmail } from "@/lib/notifications/email-templates/verify-email";
import { renderEmailHtml } from "@/lib/notifications/render-email";

const app = "https://app.example.test";

function brandedSubjects(locale: "en" | "cs-CZ", name: string): string[] {
    const t = createEmailTranslator(locale);
    return [
        t("emailChange", { name }),
        t("exportReady", { name }),
        t("passwordReset", { name }),
        t("test", { name }),
        t("verify", { name }),
    ];
}

const templates: Record<string, React.ReactElement> = {
    "email-change-confirm": React.createElement(EmailChangeConfirmEmail, {
        confirmUrl: `${app}/confirm?t=1`,
        newEmail: "new@example.test",
        expiresInHours: 24,
    }),
    "export-ready": React.createElement(ExportReadyEmail, {
        downloadUrl: `${app}/export/1`,
    }),
    "new-recording": React.createElement(NewRecordingEmail, {
        count: 2,
        recordingNames: ["Weekly sync", "Call with Eva"],
        dashboardUrl: `${app}/dashboard`,
        settingsUrl: `${app}/settings`,
    }),
    "password-reset": React.createElement(PasswordResetEmail, {
        resetUrl: `${app}/reset?t=1`,
    }),
    test: React.createElement(TestEmail, {
        dashboardUrl: `${app}/dashboard`,
        settingsUrl: `${app}/settings`,
    }),
    "verify-email": React.createElement(VerifyEmailEmail, {
        verificationUrl: `${app}/verify?t=1`,
        expiresInHours: 24,
    }),
};

describe("email templates' HTML", () => {
    it.each([
        {
            label: "hosted English",
            isHosted: true,
            locale: "en" as const,
            expected: "Riffado",
            unexpected: ["Chatterbox", "Klepna"],
        },
        {
            label: "hosted Czech",
            isHosted: true,
            locale: "cs-CZ" as const,
            expected: "Riffado",
            unexpected: ["Chatterbox", "Klepna"],
        },
        {
            label: "self-hosted English",
            isHosted: false,
            locale: "en" as const,
            expected: "Chatterbox",
            unexpected: ["Riffado", "Klepna"],
        },
        {
            label: "self-hosted Czech",
            isHosted: false,
            locale: "cs-CZ" as const,
            expected: "Klepna",
            unexpected: ["Riffado", "Chatterbox"],
        },
    ])("uses only the deployment brand in $label emails", async (mode) => {
        mockEnv.IS_HOSTED = mode.isHosted;
        const rendered = await Promise.all(
            Object.values(templates).map((element) =>
                renderEmailHtml(element, mode.locale),
            ),
        );
        const subjects = brandedSubjects(mode.locale, mode.expected);

        for (const value of [...rendered, ...subjects]) {
            expect(value).toContain(mode.expected);
            for (const unexpected of mode.unexpected) {
                expect(value).not.toContain(unexpected);
            }
        }
    });

    for (const [name, element] of Object.entries(templates)) {
        for (const locale of ["en", "cs-CZ"] as const) {
            it(`${name} (${locale})`, async () => {
                mockEnv.IS_HOSTED = true;
                const html = await renderEmailHtml(element, locale);
                await expect(html).toMatchFileSnapshot(
                    path.join(
                        __dirname,
                        "__snapshots__",
                        "templates",
                        `${name}.${locale}.html`,
                    ),
                );
            });
        }
    }
});
