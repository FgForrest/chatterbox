import nodemailer, { type Transporter } from "nodemailer";
import React from "react";
import { claimEmailSend, releaseEmailSend } from "@/db/queries/email-log";
import { deploymentProductName } from "@/lib/deployment-brand";
import { env } from "@/lib/env";
import {
    type AppLocale,
    defaultLocale,
    normalizeLocale,
} from "@/lib/i18n/config";
import { createEmailTranslator } from "@/lib/i18n/email-messages";
import { isSmtpConfigured, resolveFromAddress } from "@/lib/smtp";
import { EmailChangeConfirmEmail } from "./email-templates/email-change-confirm";
import { ExportReadyEmail } from "./email-templates/export-ready";
import { NewRecordingEmail } from "./email-templates/new-recording-email";
import { PasswordResetEmail } from "./email-templates/password-reset-email";
import { TestEmail } from "./email-templates/test-email";
import { VerifyEmailEmail } from "./email-templates/verify-email";
import { renderEmailHtml } from "./render-email";

interface EmailOptions {
    to: string;
    subject: string;
    html: string;
    text?: string;
}

let transporter: Transporter | null = null;

function resolveEmailLocale(locale: AppLocale | null | undefined): AppLocale {
    return normalizeLocale(locale) ?? defaultLocale;
}

function getTransporter(): Transporter | null {
    // Return null if SMTP is not configured
    if (!isSmtpConfigured()) {
        return null;
    }

    // Create transporter if it doesn't exist
    if (!transporter) {
        transporter = nodemailer.createTransport({
            host: env.SMTP_HOST,
            port: env.SMTP_PORT ?? (env.SMTP_SECURE ? 465 : 587),
            secure: env.SMTP_SECURE ?? false,
            auth: {
                user: env.SMTP_USER,
                pass: env.SMTP_PASSWORD,
            },
        });
    }

    return transporter;
}

/**
 * Send an email notification using SMTP
 * @returns true if successful, false otherwise
 */
export async function sendEmail(options: EmailOptions): Promise<boolean> {
    try {
        const mailer = getTransporter();

        if (!mailer) {
            console.warn(
                "Email notification skipped: SMTP not configured. Set SMTP_HOST, SMTP_USER, and SMTP_PASSWORD environment variables.",
            );
            return false;
        }

        const fromEmail = resolveFromAddress();

        await mailer.sendMail({
            from: fromEmail,
            to: options.to,
            replyTo: env.SMTP_REPLY_TO,
            subject: options.subject,
            html: options.html,
            text: options.text || options.html.replace(/<[^>]*>/g, ""), // Strip HTML if no text provided
        });

        return true;
    } catch (error) {
        console.error("Failed to send email:", error);
        return false;
    }
}

/**
 * Send an email notification using SMTP and throw errors with details
 * @throws Error with detailed message if sending fails
 */
export async function sendEmailWithError(options: EmailOptions): Promise<void> {
    const mailer = getTransporter();

    if (!mailer) {
        throw new Error(
            "SMTP not configured. Please set SMTP_HOST, SMTP_USER, and SMTP_PASSWORD environment variables.",
        );
    }

    const fromEmail = resolveFromAddress();

    try {
        await mailer.sendMail({
            from: fromEmail,
            to: options.to,
            replyTo: env.SMTP_REPLY_TO,
            subject: options.subject,
            html: options.html,
            text: options.text || options.html.replace(/<[^>]*>/g, ""),
        });
    } catch (error) {
        const err = error as Error & { code?: string; command?: string };
        let errorMessage = "Failed to send email";

        if (err.code === "ETIMEDOUT" || err.code === "ECONNREFUSED") {
            if (err.command === "CONN") {
                errorMessage = `Cannot connect to SMTP server at ${env.SMTP_HOST}:${env.SMTP_PORT ?? (env.SMTP_SECURE ? 465 : 587)}. Please check your SMTP_HOST and SMTP_PORT settings.`;
            } else {
                errorMessage = `Connection timeout to SMTP server. Please verify your SMTP_HOST and SMTP_PORT are correct.`;
            }
        } else if (err.code === "EAUTH") {
            errorMessage =
                "SMTP authentication failed. Please check your SMTP_USER and SMTP_PASSWORD.";
        } else if (err.message) {
            errorMessage = `SMTP error: ${err.message}`;
        }

        throw new Error(errorMessage);
    }
}

/**
 * Claim a once-only `(userId, kind)` email slot, build + send it, and
 * release the claim if the send fails (transient SMTP error) or `build`
 * throws (e.g. a render exception). Without the release, a single
 * transient failure permanently drops that email -- the claim row
 * already exists, so every future retry sees `claimed: false` and
 * skips sending forever.
 */
async function sendClaimedEmail(
    claim: { userId: string; kind: string },
    build: () => Promise<EmailOptions>,
): Promise<boolean> {
    const claimed = await claimEmailSend(claim);
    if (!claimed) return false;
    try {
        const options = await build();
        const sent = await sendEmail(options);
        if (!sent) await releaseEmailSend(claim);
        return sent;
    } catch (error) {
        await releaseEmailSend(claim);
        throw error;
    }
}

export async function sendNewRecordingEmail(
    email: string,
    count: number,
    recordingNames?: string[],
    requestedLocale?: AppLocale | null,
): Promise<boolean> {
    const locale = resolveEmailLocale(requestedLocale);
    const subject = createEmailTranslator(locale)("newRecording", { count });

    const baseUrl = env.APP_URL;
    const dashboardUrl = `${baseUrl}/dashboard`;
    const settingsUrl = `${baseUrl}/settings#notifications`;

    // Render React email component to HTML
    const html = await renderEmailHtml(
        React.createElement(NewRecordingEmail, {
            count,
            recordingNames: recordingNames || [],
            dashboardUrl,
            settingsUrl,
        }),
        locale,
    );

    return sendEmail({
        to: email,
        subject,
        html,
    });
}

export async function sendPasswordResetEmail(
    email: string,
    resetUrl: string,
    requestedLocale?: AppLocale | null,
): Promise<boolean> {
    const locale = resolveEmailLocale(requestedLocale);
    const subject = createEmailTranslator(locale)("passwordReset", {
        name: deploymentProductName(locale),
    });

    const html = await renderEmailHtml(
        React.createElement(PasswordResetEmail, {
            resetUrl,
        }),
        locale,
    );

    return sendEmail({
        to: email,
        subject,
        html,
    });
}

/**
 * Send a verification email. Called from the Better Auth
 * `emailVerification.sendVerificationEmail` callback on sign-up and
 * on explicit "resend verification" requests.
 */
export async function sendVerifyEmail(input: {
    email: string;
    verificationUrl: string;
    expiresInSeconds: number;
    locale?: AppLocale | null;
}): Promise<boolean> {
    const locale = resolveEmailLocale(input.locale);
    const expiresInHours = Math.max(
        1,
        Math.round(input.expiresInSeconds / 3600),
    );
    const html = await renderEmailHtml(
        React.createElement(VerifyEmailEmail, {
            verificationUrl: input.verificationUrl,
            expiresInHours,
        }),
        locale,
    );
    return sendEmail({
        to: input.email,
        subject: createEmailTranslator(locale)("verify", {
            name: deploymentProductName(locale),
        }),
        html,
    });
}

/**
 * Send the confirmation link for an email-address change. Called from
 * the Better Auth `user.changeEmail.sendChangeEmailVerification`
 * callback. Sent to the OLD address per Better Auth defaults so the
 * change can be canceled if the account was compromised.
 */
export async function sendEmailChangeConfirm(input: {
    /** Address the link is mailed to (the current address on file). */
    sendTo: string;
    newEmail: string;
    confirmUrl: string;
    expiresInSeconds: number;
    locale?: AppLocale | null;
}): Promise<boolean> {
    const locale = resolveEmailLocale(input.locale);
    const expiresInHours = Math.max(
        1,
        Math.round(input.expiresInSeconds / 3600),
    );
    const html = await renderEmailHtml(
        React.createElement(EmailChangeConfirmEmail, {
            confirmUrl: input.confirmUrl,
            newEmail: input.newEmail,
            expiresInHours,
        }),
        locale,
    );
    return sendEmail({
        to: input.sendTo,
        subject: createEmailTranslator(locale)("emailChange", {
            name: deploymentProductName(locale),
        }),
        html,
    });
}

/** Sent once per completed export job (dedup keyed on jobId). */
export async function sendExportReadyEmail(input: {
    userId: string;
    email: string;
    jobId: string;
    downloadUrl: string;
    publishedOnly?: boolean;
    locale?: AppLocale | null;
}): Promise<boolean> {
    return sendClaimedEmail(
        { userId: input.userId, kind: `export_ready:${input.jobId}` },
        async () => {
            const locale = resolveEmailLocale(input.locale);
            const html = await renderEmailHtml(
                React.createElement(ExportReadyEmail, {
                    downloadUrl: input.downloadUrl,
                    publishedOnly: input.publishedOnly,
                }),
                locale,
            );
            return {
                to: input.email,
                subject: createEmailTranslator(locale)("exportReady", {
                    name: deploymentProductName(locale),
                }),
                html,
            };
        },
    );
}

export async function sendTestEmail(
    email: string,
    requestedLocale?: AppLocale | null,
): Promise<void> {
    const locale = resolveEmailLocale(requestedLocale);
    const subject = createEmailTranslator(locale)("test", {
        name: deploymentProductName(locale),
    });

    const baseUrl = env.APP_URL;
    const dashboardUrl = `${baseUrl}/dashboard`;
    const settingsUrl = `${baseUrl}/settings#notifications`;

    // Render React email component to HTML
    const html = await renderEmailHtml(
        React.createElement(TestEmail, {
            dashboardUrl,
            settingsUrl,
        }),
        locale,
    );

    await sendEmailWithError({
        to: email,
        subject,
        html,
    });
}
