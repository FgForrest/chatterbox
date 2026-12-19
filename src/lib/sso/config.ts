import { env } from "@/lib/env";

/** Whether sign-in goes through the OpenID Connect provider, and only there. */
export function isSsoEnabled(): boolean {
    return Boolean(
        env.OIDC_ISSUER_URL && env.OIDC_CLIENT_ID && env.OIDC_CLIENT_SECRET,
    );
}

/** The OpenID discovery document of the configured issuer. */
export function ssoDiscoveryUrl(issuer: string): string {
    return `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`;
}

/**
 * better-auth endpoints that exist for passwords and local email addresses.
 * With single sign-on they are switched off on the server, not just hidden:
 * the identity provider owns credentials and email addresses.
 */
export const PASSWORD_AUTH_PATHS = [
    "/sign-in/email",
    "/sign-up/email",
    "/request-password-reset",
    "/reset-password",
    "/change-password",
    "/change-email",
    "/send-verification-email",
    "/verify-email",
    "/verify-password",
    "/link-social",
    "/unlink-account",
    "/oauth2/link",
] as const;

/**
 * better-auth endpoints that hand out or renew the provider's tokens of an
 * account. Chatterbox keeps those tokens server-side, per session; these
 * stay switched off.
 */
export const PROVIDER_TOKEN_PATHS = [
    "/get-access-token",
    "/refresh-token",
    "/account-info",
] as const;
