import { env } from "./env";

/**
 * Whether SMTP credentials are configured on this instance. Used by
 * server-rendered auth pages to decide whether to surface email-dependent
 * features like password reset. This only checks env presence -- it does not
 * verify that the SMTP server actually accepts connections.
 *
 * Lives in its own module (rather than `notifications/email.ts`) so server
 * components that only need the boolean don't pull `nodemailer` and the
 * email templates into the server bundle / cold-start path.
 */
export function isSmtpConfigured(): boolean {
    return Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASSWORD);
}

/**
 * The `From:` address of outgoing mail: `SMTP_FROM`, else the SMTP user, else
 * `noreply@` the application host.
 */
export function resolveFromAddress(): string {
    // Not `??`: docker-compose.yml passes an unset value as an empty string.
    return env.SMTP_FROM || env.SMTP_USER || fallbackFromAddress();
}

function fallbackFromAddress(): string {
    if (!env.APP_URL) return "noreply@localhost";

    try {
        const hostname = new URL(env.APP_URL).hostname;
        return hostname ? `noreply@${hostname}` : "noreply@localhost";
    } catch {
        return "noreply@localhost";
    }
}
