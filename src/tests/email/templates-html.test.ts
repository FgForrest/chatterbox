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
}));

vi.mock("@/lib/env", () => ({
    env: mockEnv,
}));

import { createEmailTranslator } from "@/lib/i18n/email-messages";
import { ExportReadyEmail } from "@/lib/notifications/email-templates/export-ready";
import { NewRecordingEmail } from "@/lib/notifications/email-templates/new-recording-email";
import { PasswordResetEmail } from "@/lib/notifications/email-templates/password-reset-email";
import { TestEmail } from "@/lib/notifications/email-templates/test-email";
import { renderEmailHtml } from "@/lib/notifications/render-email";

const app = "https://app.example.test";

function brandedSubjects(locale: "en" | "cs-CZ", name: string): string[] {
    const t = createEmailTranslator(locale);
    return [
        t("exportReady", { name }),
        t("passwordReset", { name }),
        t("test", { name }),
    ];
}

const templates: Record<string, React.ReactElement> = {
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
};

describe("email templates' HTML", () => {
    it.each([
        {
            label: "English",
            locale: "en" as const,
            expected: "Chatterbox",
            unexpected: ["Riffado", "Klepna"],
        },
        {
            label: "Czech",
            locale: "cs-CZ" as const,
            expected: "Klepna",
            unexpected: ["Riffado", "Chatterbox"],
        },
    ])("uses only the product name of the language in $label emails", async (mode) => {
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
