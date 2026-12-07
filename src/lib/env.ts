import { z } from "zod";
import { isValidCalendarDateString } from "./date-validation";
import { KEYCLOAK_ISSUER_PATH } from "./identity/providers/keycloak/issuer";

const optionalStrictBoolean = z
    .string()
    .optional()
    .transform((val, ctx) => {
        if (val === undefined || val === "") return undefined;
        if (val === "true") return true;
        if (val === "false") return false;

        ctx.addIssue({
            code: "custom",
            message: 'must be either "true" or "false"',
        });
        return z.NEVER;
    });

/** An absolute http(s) URL; `host:port` alone parses as a URL with a scheme. */
function isHttpUrl(value: string): boolean {
    try {
        const { protocol } = new URL(value);
        return protocol === "http:" || protocol === "https:";
    } catch {
        return false;
    }
}

const PRIVATE_IPV4 =
    /^(10\.\d+|127\.\d+|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+$/;

/**
 * A host only a private network reaches: loopback, a private IPv4 address,
 * a single-label name (a compose service such as `keycloak`), or a `.local`
 * / `.internal` name. Plain http is tolerated there and nowhere else.
 */
function isInternalHost(hostname: string): boolean {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return (
        host === "localhost" ||
        host === "::1" ||
        PRIVATE_IPV4.test(host) ||
        !host.includes(".") ||
        host.endsWith(".localhost") ||
        host.endsWith(".local") ||
        host.endsWith(".internal")
    );
}

/** An https URL, or an http one on an internal host. */
function isSecureOrInternalUrl(value: string): boolean {
    const { protocol, hostname } = new URL(value);
    return protocol === "https:" || isInternalHost(hostname);
}

/** A positive integer variable with a default and a ceiling. */
function positiveIntEnv(name: string, fallback: number, max: number) {
    return z
        .string()
        .optional()
        .transform((val, ctx) => {
            const trimmed = val?.trim();
            if (!trimmed) return fallback;
            if (!/^\d+$/.test(trimmed)) {
                ctx.addIssue({
                    code: "custom",
                    message: `${name} must be a positive integer`,
                });
                return z.NEVER;
            }
            return Number(trimmed);
        })
        .pipe(z.number().int().min(1).max(max));
}

/** An HTTP header field name (RFC 9110 token). */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

const MIN_CONNECTOR_KEY_LENGTH = 32;

/** Public template and build values rejected as Better Auth signing secrets. */
export const BETTER_AUTH_SECRET_PLACEHOLDERS: readonly string[] = [
    "your-secret-key-here-generate-with-openssl-rand-hex-32",
    "<generated-secret>",
    "your-secret-here",
    "dummy-secret-for-build-only-not-used-in-production",
];

/** An optional Keycloak object id (UUID). */
function keycloakGroupId(name: string) {
    return z
        .string()
        .optional()
        .transform((val) => (val?.trim() ? val.trim() : undefined))
        .refine(
            (val) =>
                val === undefined ||
                /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
                    val,
                ),
            { message: `${name} must be a Keycloak group id (UUID)` },
        );
}

/** An empty value counts as unset, as compose passes `${VAR:-}`. */
function unsetIfEmpty(val: unknown): unknown {
    return typeof val === "string" && val.trim() === "" ? undefined : val;
}

/** A comma-separated list, trimmed, without empty entries. */
function commaList(val: string | undefined): string[] {
    return (val ?? "")
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean);
}

const baseEnvSchema = z.object({
    /** True for the Riffado-operated hosted instance; default false (self-host). */
    IS_HOSTED: z
        .string()
        .optional()
        .transform((val) => val === "true"),

    /** Self-host topology. Ignored by hosted deployments. */
    SELF_HOST_MODE: z.enum(["local", "shared"]).optional().default("shared"),

    /**
     * Organization account for the shared Organization scope. Self-host with
     * SELF_HOST_MODE=shared only; both must be set to enable the scope.
     */
    ORG_ACCOUNT_EMAIL: z
        .string()
        .optional()
        .transform((val) => {
            const trimmed = val?.trim().toLowerCase();
            return trimmed ? trimmed : undefined;
        })
        .refine(
            (val) =>
                val === undefined || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val),
            { message: "ORG_ACCOUNT_EMAIL must be an email address" },
        ),
    ORG_ACCOUNT_PASSWORD: z
        .string()
        .optional()
        .transform((val) => (val === "" ? undefined : val))
        .refine((val) => val === undefined || val.length >= 12, {
            message: "ORG_ACCOUNT_PASSWORD must be at least 12 characters",
        }),
    /** Display name of the organization account. Defaults to "Organization". */
    ORG_ACCOUNT_NAME: z
        .string()
        .optional()
        .transform((val) => (val?.trim() ? val.trim() : undefined)),
    /** Hourly Organization-provider calls available to each member. */
    ORG_PROVIDER_CALLS_PER_MEMBER_PER_HOUR: positiveIntEnv(
        "ORG_PROVIDER_CALLS_PER_MEMBER_PER_HOUR",
        60,
        100_000,
    ),

    /**
     * OpenID Connect single sign-on (self-host only). With issuer, client id
     * and client secret set, the identity provider is the only way in:
     * email/password sign-in, sign-up and password reset are switched off.
     */
    OIDC_ISSUER_URL: z
        .string()
        .optional()
        .transform((val) =>
            val?.trim() ? val.trim().replace(/\/+$/, "") : undefined,
        )
        .refine((val) => val === undefined || isHttpUrl(val), {
            message: "OIDC_ISSUER_URL must be an http(s) URL",
        })
        // Riffado trusts the ID token because it comes straight from the
        // token endpoint, so that channel must be TLS off a private network.
        .refine(
            (val) =>
                val === undefined ||
                !isHttpUrl(val) ||
                isSecureOrInternalUrl(val),
            {
                message:
                    "OIDC_ISSUER_URL must use https unless the provider is on an internal host",
            },
        ),
    OIDC_CLIENT_ID: z
        .string()
        .optional()
        .transform((val) => (val?.trim() ? val.trim() : undefined)),
    OIDC_CLIENT_SECRET: z
        .string()
        .optional()
        .transform((val) => (val?.trim() ? val.trim() : undefined)),
    /** Name of the identity provider on the sign-in button. */
    OIDC_PROVIDER_NAME: z
        .string()
        .optional()
        .transform((val) => val?.trim() || "SSO"),
    /** Space- or comma-separated scopes; `openid` is always requested. */
    OIDC_SCOPES: z
        .string()
        .optional()
        .transform((val) => {
            const scopes = (val ?? "")
                .split(/[\s,]+/)
                .map((scope) => scope.trim())
                .filter(Boolean);
            const requested = scopes.length > 0 ? scopes : ["profile", "email"];
            return [...new Set(["openid", ...requested])];
        }),
    /**
     * Lifetime of a session started through the identity provider, in
     * seconds. Not extended by use, so a user disabled at the provider loses
     * access within this window. Default 24 hours.
     */
    OIDC_SESSION_MAX_AGE: z
        .string()
        .optional()
        .transform((val, ctx) => {
            const trimmed = val?.trim();
            if (!trimmed) return 24 * 60 * 60;
            if (!/^\d+$/.test(trimmed)) {
                ctx.addIssue({
                    code: "custom",
                    message: "OIDC_SESSION_MAX_AGE must be a positive integer",
                });
                return z.NEVER;
            }
            return Number(trimmed);
        })
        .pipe(
            z
                .number()
                .int()
                .min(5 * 60)
                .max(30 * 24 * 60 * 60),
        ),

    /**
     * External MCP server. The Keycloak client id of the resource whose
     * client roles grant access; unset, the server is off. Tokens come from
     * the single sign-on realm (OIDC_ISSUER_URL), which must be configured.
     */
    MCP_AUDIENCE: z
        .string()
        .optional()
        .transform((val) => (val?.trim() ? val.trim() : undefined)),
    /** Comma-separated `azp` allowlist; empty admits any client of the realm. */
    MCP_ALLOWED_CLIENTS: z.string().optional().transform(commaList),
    /**
     * Header the public reverse proxy sets on every request it forwards to
     * the MCP server (the internal route strips it). A request carrying it
     * is served only for the clients in MCP_PUBLIC_CLIENTS.
     */
    MCP_PUBLIC_INGRESS_HEADER: z
        .string()
        .optional()
        .transform((val) =>
            val?.trim() ? val.trim().toLowerCase() : undefined,
        )
        .refine((val) => val === undefined || HEADER_NAME.test(val), {
            message: "MCP_PUBLIC_INGRESS_HEADER must be an HTTP header name",
        }),
    /** Comma-separated `azp` served through the public entrance. */
    MCP_PUBLIC_CLIENTS: z.string().optional().transform(commaList),
    /**
     * Comma-separated `client=key` pairs: a token issued to `client` is
     * served only with an `X-API-Key: key` request header (a Claude
     * connector's request header).
     */
    MCP_CONNECTOR_KEYS: z
        .string()
        .optional()
        .transform((val, ctx) => {
            const keys: { client: string; key: string }[] = [];
            for (const entry of commaList(val)) {
                const split = entry.indexOf("=");
                const client = split > 0 ? entry.slice(0, split).trim() : "";
                const key = split > 0 ? entry.slice(split + 1).trim() : "";
                if (
                    !client ||
                    key.length < MIN_CONNECTOR_KEY_LENGTH ||
                    keys.some((known) => known.client === client)
                ) {
                    ctx.addIssue({
                        code: "custom",
                        message: `MCP_CONNECTOR_KEYS must be client=key pairs, one per client, each key at least ${MIN_CONNECTOR_KEY_LENGTH} characters`,
                    });
                    return z.NEVER;
                }
                keys.push({ client, key });
            }
            return keys;
        }),
    /**
     * Also accept tokens whose `aud` is the MCP resource URL
     * (`<APP_URL>/api/mcp`), as Keycloak issues them with its
     * resource-indicators feature on.
     */
    MCP_RESOURCE_AUDIENCE: optionalStrictBoolean,
    /**
     * Comma-separated service-only clients of the realm whose marked
     * service tokens act in the Organization's data context. A token of any
     * other client is a person's, whatever claims it carries.
     */
    MCP_SERVICE_CLIENTS: z.string().optional().transform(commaList),

    /**
     * Where authorization comes from. `local` (default): every account may
     * use the application and the organization account curates. `idp`: the
     * identity provider grants `use`, `org.curate` and `access.manage`;
     * needs single sign-on and IDENTITY_PROVIDER.
     */
    AUTHZ_MODE: z.preprocess(
        unsetIfEmpty,
        z.enum(["local", "idp"]).optional().default("local"),
    ),
    /** The identity provider adapter for AUTHZ_MODE=idp. */
    IDENTITY_PROVIDER: z.preprocess(
        unsetIfEmpty,
        z.enum(["keycloak"]).optional(),
    ),
    /** Keycloak client whose client roles carry the capabilities; default OIDC_CLIENT_ID. */
    KEYCLOAK_ROLES_CLIENT: z
        .string()
        .optional()
        .transform((val) => (val?.trim() ? val.trim() : undefined)),
    /** Ids of the Keycloak groups that grant `use`, `org.curate` and `access.manage`. */
    KEYCLOAK_GROUP_USE_ID: keycloakGroupId("KEYCLOAK_GROUP_USE_ID"),
    KEYCLOAK_GROUP_CURATE_ID: keycloakGroupId("KEYCLOAK_GROUP_CURATE_ID"),
    KEYCLOAK_GROUP_ACCESS_MANAGE_ID: keycloakGroupId(
        "KEYCLOAK_GROUP_ACCESS_MANAGE_ID",
    ),
    /**
     * Read-only service client (client credentials, `view-users` and `view-clients`) that
     * re-verifies a holder's access for API keys and MCP without their
     * interactive login.
     */
    KEYCLOAK_VERIFIER_CLIENT_ID: z
        .string()
        .optional()
        .transform((val) => (val?.trim() ? val.trim() : undefined)),
    KEYCLOAK_VERIFIER_CLIENT_SECRET: z
        .string()
        .optional()
        .transform((val) => (val?.trim() ? val.trim() : undefined)),
    /**
     * Seconds a verified authorization snapshot stays valid before the
     * provider is asked again. Default 30 minutes, at most one hour.
     */
    AUTHZ_VERIFICATION_MAX_AGE: positiveIntEnv(
        "AUTHZ_VERIFICATION_MAX_AGE",
        30 * 60,
        60 * 60,
    ),
    /**
     * Seconds since the administrator last authenticated at the provider
     * within which access management is allowed. Default 8 hours.
     */
    AUTHZ_ADMIN_MAX_AUTH_AGE: positiveIntEnv(
        "AUTHZ_ADMIN_MAX_AUTH_AGE",
        8 * 60 * 60,
        7 * 24 * 60 * 60,
    ),

    /** Days the MCP access log keeps a row. Default 90. */
    MCP_AUDIT_RETENTION_DAYS: z
        .string()
        .optional()
        .transform((val, ctx) => {
            const trimmed = val?.trim();
            if (!trimmed) return 90;
            if (!/^\d+$/.test(trimmed)) {
                ctx.addIssue({
                    code: "custom",
                    message:
                        "MCP_AUDIT_RETENTION_DAYS must be a positive integer",
                });
                return z.NEVER;
            }
            return Number(trimmed);
        })
        .pipe(z.number().int().min(1).max(3650)),

    /**
     * Inbound mail (Klepna): the domain the receiver accepts mail for, e.g.
     * `klepna.example`. Unset, mail is off. Needs single sign-on (an
     * address belongs to an identity-provider-verified email) and both mail
     * secrets.
     */
    MAIL_DOMAIN: z
        .string()
        .optional()
        .transform((val) => val?.trim().toLowerCase() || undefined)
        .refine(
            (val) =>
                val === undefined ||
                /^(?=.{1,253}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(val),
            { message: "MAIL_DOMAIN must be a domain name" },
        ),
    /** The Organization folders' address prefix (`<nick>-weekly@`). Default `org`. */
    MAIL_ORG_NICKNAME: z
        .string()
        .optional()
        .transform((val) => val?.trim().toLowerCase() || "org")
        .refine((val) => /^[a-z0-9]{1,20}$/.test(val), {
            message: "MAIL_ORG_NICKNAME must be 1-20 letters or digits",
        }),
    /** Former nicknames, comma-separated: kept reserved forever. */
    MAIL_FORMER_ORG_NICKNAMES: z
        .string()
        .optional()
        .transform((val) =>
            (val ?? "")
                .split(",")
                .map((nick) => nick.trim().toLowerCase())
                .filter(Boolean),
        ),
    /**
     * HMAC key of the address lookup hashes. Its own secret, so rotating
     * API_TOKEN_HASH_SECRET never unhooks every address.
     */
    MAIL_ADDRESS_HASH_SECRET: z
        .string()
        .optional()
        .transform((val) => val?.trim() || undefined)
        .refine((val) => val === undefined || val.length >= 32, {
            message: "MAIL_ADDRESS_HASH_SECRET must be at least 32 characters",
        }),
    /** Bearer secret the mail receiver presents to /api/internal/mail/*. */
    MAIL_INGEST_SECRET: z
        .string()
        .optional()
        .transform((val) => val?.trim() || undefined)
        .refine((val) => val === undefined || val.length >= 32, {
            message: "MAIL_INGEST_SECRET must be at least 32 characters",
        }),
    /** How old a DKIM signature (`t=`) may be. Default 72 hours. */
    MAIL_MAX_SIGNATURE_AGE_HOURS: positiveIntEnv(
        "MAIL_MAX_SIGNATURE_AGE_HOURS",
        72,
        720,
    ),
    /** Messages one owner may receive per day. Default 500. */
    MAIL_DAILY_LIMIT: positiveIntEnv("MAIL_DAILY_LIMIT", 500, 100_000),
    /** Largest message accepted, in MB. Default 36 (25 MB of attachments). */
    MAIL_MAX_MESSAGE_MB: positiveIntEnv("MAIL_MAX_MESSAGE_MB", 36, 150),
    /** Days without a single sign-on after which addresses pause. Default 180. */
    MAIL_INACTIVE_DAYS: positiveIntEnv("MAIL_INACTIVE_DAYS", 180, 3650),

    /**
     * Disable sign-up: email/password registration, and under single sign-on
     * the accounts the identity provider would otherwise create.
     */
    DISABLE_REGISTRATION: z
        .string()
        .optional()
        .transform((val) => val === "true"),

    /** Disable the self-host update-available check. */
    DISABLE_UPDATE_CHECK: z
        .string()
        .optional()
        .transform((val) => val === "true"),

    /**
     * The GitHub repository (`owner/name`) the docs' "Edit on GitHub" and
     * source links point at. Read when the docs are built, so an image
     * build sets it as a build argument.
     */
    DOCS_REPOSITORY: z
        .string()
        .optional()
        .transform((val) => val?.trim() || "FgForrest/chatterbox")
        .refine((val) => /^[\w.-]+\/[\w.-]+$/.test(val), {
            message: "DOCS_REPOSITORY must look like owner/name",
        }),

    DATABASE_URL: z.string().optional(),

    BETTER_AUTH_SECRET: z.string().optional(),
    API_TOKEN_HASH_SECRET: z
        .string()
        .optional()
        .transform((val) => (val === "" ? undefined : val))
        .refine((val) => val === undefined || val.length >= 32, {
            message: "API_TOKEN_HASH_SECRET must be at least 32 characters",
        }),
    APP_URL: z.string().url("APP_URL must be a valid URL").optional(),

    /** Require public HTTPS webhook targets. Defaults to IS_HOSTED. */
    WEBHOOKS_REQUIRE_PUBLIC_TARGETS: optionalStrictBoolean,

    /** Trust X-Forwarded-For for IP rate limiting; only enable behind a trusted proxy. */
    RATE_LIMIT_TRUST_PROXY_HEADERS: optionalStrictBoolean,
    RATE_LIMIT_CLIENT_IP_HEADER: z
        .string()
        .optional()
        .transform((val) => val?.trim().toLowerCase() || undefined)
        .refine((val) => val === undefined || HEADER_NAME.test(val), {
            message: "RATE_LIMIT_CLIENT_IP_HEADER must be an HTTP header name",
        }),

    ENCRYPTION_KEY: z.string().optional(),

    DEFAULT_STORAGE_TYPE: z.enum(["local", "s3"]).optional().default("local"),
    LOCAL_STORAGE_PATH: z.string().optional().default("./storage"),
    S3_ENDPOINT: z.string().optional(),
    S3_BUCKET: z.string().optional(),
    S3_REGION: z.string().optional(),
    S3_ACCESS_KEY_ID: z.string().optional(),
    S3_SECRET_ACCESS_KEY: z.string().optional(),

    /** Dedicated server-side root for folder filesystem exports. */
    FILESYSTEM_EXPORT_ROOT: z
        .string()
        .optional()
        .transform((val) => (val?.trim() ? val.trim() : undefined)),

    /**
     * Google integration (self-host only): an OAuth "Web application" client
     * of a consent screen with User Type Internal. With all four set, users
     * can connect their Google account and export folders to Google Drive.
     */
    GOOGLE_CLIENT_ID: z
        .string()
        .optional()
        .transform((val) => (val?.trim() ? val.trim() : undefined)),
    GOOGLE_CLIENT_SECRET: z
        .string()
        .optional()
        .transform((val) => (val?.trim() ? val.trim() : undefined)),
    /** Browser API key for the Google Picker (restrict it by HTTP referrer). */
    GOOGLE_PICKER_API_KEY: z
        .string()
        .optional()
        .transform((val) => (val?.trim() ? val.trim() : undefined)),
    /** Google Cloud project number: the Picker's app id. */
    GOOGLE_CLOUD_PROJECT_NUMBER: z
        .string()
        .optional()
        .transform((val) => (val?.trim() ? val.trim() : undefined))
        .refine((val) => val === undefined || /^\d+$/.test(val), {
            message: "GOOGLE_CLOUD_PROJECT_NUMBER must be numeric",
        }),
    /**
     * Learn (self-host only). The embedding service, an OpenAI-compatible
     * `embeddings` endpoint such as the compose `embeddings` service;
     * unset, Learn matches names by their words only.
     */
    EMBEDDING_BASE_URL: z
        .string()
        .optional()
        .transform((val) => (val?.trim() ? val.trim() : undefined))
        .refine((val) => val === undefined || isHttpUrl(val), {
            message: "EMBEDDING_BASE_URL must be an http(s) URL",
        }),
    EMBEDDING_MODEL: z
        .string()
        .optional()
        .transform((val) => val?.trim() || "bge-m3"),
    EMBEDDING_API_KEY: z
        .string()
        .optional()
        .transform((val) => (val?.trim() ? val.trim() : undefined)),
    /** Timeout for each embedding request, in milliseconds. */
    EMBEDDING_TIMEOUT_MS: positiveIntEnv(
        "EMBEDDING_TIMEOUT_MS",
        60_000,
        Number.MAX_SAFE_INTEGER,
    ),
    /**
     * How much memory, in MB, one process may hold of decrypted knowledge
     * before it evicts the least recently used scopes.
     */
    KNOWLEDGE_MEMORY_MB: z
        .string()
        .optional()
        .transform((val) => (val?.trim() ? Number(val.trim()) : 256))
        .refine((val) => Number.isInteger(val) && val >= 16 && val <= 16_384, {
            message:
                "KNOWLEDGE_MEMORY_MB must be a whole number from 16 to 16384",
        }),
    /**
     * This instance's agent bridge (its base URL, as a provider names it,
     * e.g. `http://agent-bridge:8787/v1`). Only a Claude Code or Codex
     * provider pointing exactly here takes Learn's bridge path and is sent
     * a run's token for the knowledge tools.
     */
    LEARN_BRIDGE_URL: z
        .string()
        .optional()
        .transform((val) => (val?.trim() ? val.trim() : undefined))
        .refine((val) => val === undefined || isHttpUrl(val), {
            message: "LEARN_BRIDGE_URL must be an http(s) URL",
        }),
    /**
     * The one URL of this app's read-only knowledge tools (MCP) the Learn
     * bridge may call back; nothing else is reachable from it.
     */
    LEARN_MCP_URL: z
        .string()
        .optional()
        .transform((val) => (val?.trim() ? val.trim() : undefined))
        .refine((val) => val === undefined || isHttpUrl(val), {
            message: "LEARN_MCP_URL must be an http(s) URL",
        }),

    /**
     * Comma-separated Google Workspace domains whose accounts may connect.
     * Unset, any account the consent screen admits may.
     */
    GOOGLE_WORKSPACE_DOMAINS: z
        .string()
        .optional()
        .transform((val) =>
            (val ?? "")
                .split(",")
                .map((domain) => domain.trim().toLowerCase())
                .filter(Boolean),
        ),

    /**
     * Where full-data backup archives are written. Unset, they go to the
     * same place as the recordings, which on a local install means the
     * zips land in the same folder as the audio they are a copy of --
     * doubling that folder's size and putting the backup on the same
     * disk as the original.
     *
     * Set it to a path on separate storage (an external disk, a NAS
     * mount) and archives go there instead, whatever backend the
     * recordings use. Always a local filesystem path: a backup you
     * cannot read without the app running is not much of a backup.
     */
    BACKUP_STORAGE_PATH: z.string().optional(),

    /**
     * Optional Webshare API key. When set, Plaud-bound outbound requests are
     * routed through a proxy from the configured Webshare account. Unset
     * (default) keeps every call on the direct egress path.
     */
    WEBSHARE_API_KEY: z
        .string()
        .optional()
        .transform((val) => (val === "" ? undefined : val)),

    /**
     * Which Plaud hosts route through the proxy. `all` (default) includes
     * `resource.plaud.ai` audio downloads; `api-only` skips them.
     * Inert when WEBSHARE_API_KEY is unset.
     */
    PLAUD_PROXY_SCOPE: z.enum(["all", "api-only"]).optional().default("all"),

    /** Per-user rate limit on POST /api/plaud/sync. Default 10, range 1..600. */
    PLAUD_SYNC_RATE_LIMIT_PER_MINUTE: z
        .string()
        .regex(
            /^\d+$/,
            "PLAUD_SYNC_RATE_LIMIT_PER_MINUTE must be a positive integer",
        )
        .optional()
        .transform((val) => (val ? Number(val) : 10))
        .pipe(z.number().int().positive().max(600)),

    /**
     * Master switch for the server-side background sync worker (#159).
     * Default true. Set false to opt out entirely -- e.g. a self-hoster who
     * wants sync to happen only when they have the app open, or who wants to
     * control Plaud API call timing themselves (cron hitting `POST
     * /api/plaud/sync`, per the issue's alternative ask). No effect on the
     * client-side `useAutoSync` polling, which is unaffected either way.
     * Rejects anything other than "true"/"false"/unset so a typo (e.g.
     * "flase") fails loudly instead of silently leaving sync enabled.
     */
    BACKGROUND_SYNC_ENABLED: z
        .string()
        .optional()
        .transform((val, ctx) => {
            if (val === undefined || val === "") return true;
            if (val === "true") return true;
            if (val === "false") return false;

            ctx.addIssue({
                code: "custom",
                message:
                    'BACKGROUND_SYNC_ENABLED must be either "true" or "false"',
            });
            return z.NEVER;
        }),

    /**
     * Tick interval (ms) for the server-side background sync worker, which
     * polls Plaud and processes new recordings independently of any open
     * browser tab (#159). Default 5 min, range 1..60 min. Runs for all users
     * on self-host; hosted restricts eligibility to `hosted_pro`. Note the
     * worker also skips any user synced in the last 4 minutes (regardless of
     * this interval), so setting this below 4 min doesn't sync any given
     * user more often -- it only makes the worker tick (and query the
     * database) more frequently for no benefit.
     */
    BACKGROUND_SYNC_INTERVAL_MS: z
        .string()
        .regex(
            /^\d+$/,
            "BACKGROUND_SYNC_INTERVAL_MS must be a positive integer",
        )
        .optional()
        .transform((val) => (val ? Number(val) : 5 * 60 * 1000))
        .pipe(
            z
                .number()
                .int()
                .min(60_000)
                .max(60 * 60_000),
        ),

    /**
     * Largest video upload accepted, in bytes. Videos stream to storage and
     * only their extracted audio is kept, so memory use does not grow with
     * this. Default 4 GiB.
     */
    VIDEO_UPLOAD_MAX_BYTES: z
        .string()
        .regex(/^\d+$/, "VIDEO_UPLOAD_MAX_BYTES must be a positive integer")
        .optional()
        .transform((val) => (val ? Number(val) : 4 * 1024 ** 3))
        .pipe(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)),

    /** Compress OpenAI-style transcription inputs above this byte threshold. */
    WHISPER_MAX_BYTES: z
        .string()
        .regex(/^\d+$/, "WHISPER_MAX_BYTES must be a positive integer")
        .optional()
        .transform((val) => (val ? Number(val) : 24 * 1024 * 1024))
        .pipe(
            z
                .number()
                .int()
                .positive()
                .max(25 * 1024 * 1024),
        ),

    /** Starting mono Opus bitrate for oversized transcription inputs. */
    WHISPER_COMPRESS_BITRATE_KBPS: z
        .string()
        .regex(
            /^\d+$/,
            "WHISPER_COMPRESS_BITRATE_KBPS must be a positive integer",
        )
        .optional()
        .transform((val) => (val ? Number(val) : 12))
        .pipe(z.number().int().positive()),

    /** OpenAI-compatible transcription request timeout (Whisper and chat-style). */
    WHISPER_REQUEST_TIMEOUT_MS: z
        .string()
        .regex(/^\d+$/, "WHISPER_REQUEST_TIMEOUT_MS must be a positive integer")
        .optional()
        .transform((val) => (val ? Number(val) : 60 * 60 * 1000))
        .pipe(z.number().int().positive()),

    // Per-user hourly cap on auto-generated summaries (post-transcription
    // path only -- the manual "Generate summary" button is not throttled).
    // Defaults to 60/hour. Caps the cost blast radius if a misconfigured
    // sync replays N recordings or an upstream provider keeps a quota
    // alive but degraded. Range 1..600.
    AUTO_SUMMARY_RATE_LIMIT_PER_HOUR: z
        .string()
        .regex(
            /^\d+$/,
            "AUTO_SUMMARY_RATE_LIMIT_PER_HOUR must be a positive integer",
        )
        .optional()
        .transform((val) => (val ? Number(val) : 60))
        .pipe(z.number().int().positive().max(600)),

    SMTP_HOST: z.string().optional(),
    SMTP_PORT: z
        .string()
        .optional()
        .transform((val) => (val ? parseInt(val, 10) : undefined)),
    SMTP_SECURE: z
        .string()
        .optional()
        .transform((val) => val === "true"),
    SMTP_USER: z.string().optional(),
    SMTP_PASSWORD: z.string().optional(),
    /** Rybbit analytics (hosted only). Inert unless both site id and host are set. */
    RYBBIT_SITE_ID: z.string().optional(),
    RYBBIT_HOST: z.string().url("RYBBIT_HOST must be a valid URL").optional(),

    /**
     * PostHog analytics (hosted-only, hard-gated on IS_HOSTED regardless of
     * whether this is set -- self-host never sends events to Riffado's
     * PostHog project). The project token; ingest host is hardcoded to the
     * EU cluster in src/lib/posthog-server.ts and src/lib/posthog/proxy.ts
     * -- Riffado only ever uses PostHog EU, so there's no second region to
     * make configurable. Inert unless this is set.
     */
    POSTHOG_KEY: z.string().optional(),

    SMTP_FROM: z
        .string()
        .optional()
        .refine(
            (val) => {
                if (!val) return true;
                const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
                const nameEmailRegex = /^.+ <[^\s@]+@[^\s@]+\.[^\s@]+>$/;
                return emailRegex.test(val) || nameEmailRegex.test(val);
            },
            {
                message:
                    'SMTP_FROM must be an email address (e.g., "user@example.com") or formatted as "Name <user@example.com>"',
            },
        ),

    /**
     * Hosted-only admin dashboard config. Inert when IS_HOSTED is unset.
     * `ADMIN_EMAILS`: comma-separated allowlist of operator emails (source of
     * truth for admin identity, kept out of the DB).
     */
    ADMIN_EMAILS: z
        .string()
        .optional()
        .transform((val) =>
            (val ?? "").split(",").flatMap((s) => {
                const trimmed = s.trim().toLowerCase();
                return trimmed ? [trimmed] : [];
            }),
        ),

    /** Optional CIDR allowlist for /admin/*. Empty/unset disables the check. */
    ADMIN_IP_ALLOWLIST: z
        .string()
        .optional()
        .transform((val) =>
            (val ?? "").split(",").flatMap((s) => {
                const trimmed = s.trim();
                return trimmed ? [trimmed] : [];
            }),
        ),

    /** Admin reauth cookie TTL (minutes). Default 30, max 1440. */
    ADMIN_REAUTH_TTL_MINUTES: z
        .string()
        .regex(/^\d+$/, "ADMIN_REAUTH_TTL_MINUTES must be a positive integer")
        .optional()
        .transform((val) => (val ? Number(val) : 30))
        .pipe(
            z
                .number()
                .int()
                .positive()
                .max(24 * 60),
        ),
    /** Tighter TTL required for admin mutations (minutes). Default 10, max 60. */
    ADMIN_MUTATION_TTL_MINUTES: z
        .string()
        .regex(/^\d+$/, "ADMIN_MUTATION_TTL_MINUTES must be a positive integer")
        .optional()
        .transform((val) => (val ? Number(val) : 10))
        .pipe(z.number().int().positive().max(60)),

    ADMIN_HOSTNAME: z
        .string()
        .optional()
        .transform((val) => {
            const trimmed = val?.trim().toLowerCase();
            return trimmed ? trimmed : undefined;
        })
        .refine(
            (val) =>
                val === undefined ||
                /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(
                    val,
                ),
            {
                message:
                    "ADMIN_HOSTNAME must be a bare hostname (e.g., admin.example.com) -- no scheme, port, or path",
            },
        ),

    REACHER_API_URL: z
        .string()
        .url("REACHER_API_URL must be a valid URL")
        .optional()
        .default("https://check-if-email-exists.stacked.rest/v0/check_email"),
    REACHER_API_KEY: z
        .string()
        .optional()
        .transform((val) => (val === "" ? undefined : val)),

    SMTP_MARKETING_FROM: z
        .string()
        .optional()
        .refine(
            (val) => {
                if (!val) return true;
                const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
                const nameEmailRegex = /^.+ <[^\s@]+@[^\s@]+\.[^\s@]+>$/;
                return emailRegex.test(val) || nameEmailRegex.test(val);
            },
            {
                message:
                    'SMTP_MARKETING_FROM must be an email address (e.g., "user@example.com") or formatted as "Name <user@example.com>"',
            },
        ),

    /**
     * Reply-To address applied to every outbound email (transactional,
     * marketing, and announcement). Distinct from SMTP_FROM/SMTP_MARKETING_FROM
     * -- lets the From: address stay a no-reply/branded sender while replies
     * land in a monitored inbox. Unset means no Reply-To header is added.
     */
    SMTP_REPLY_TO: z
        .string()
        .optional()
        .refine(
            (val) => {
                if (!val) return true;
                const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
                const nameEmailRegex = /^.+ <[^\s@]+@[^\s@]+\.[^\s@]+>$/;
                return emailRegex.test(val) || nameEmailRegex.test(val);
            },
            {
                message:
                    'SMTP_REPLY_TO must be an email address (e.g., "user@example.com") or formatted as "Name <user@example.com>"',
            },
        ),

    EMAIL_SEND_RATE_PER_SECOND: z
        .string()
        .regex(/^\d+$/, "EMAIL_SEND_RATE_PER_SECOND must be a positive integer")
        .optional()
        .transform((val) => (val ? Number(val) : 5))
        .pipe(z.number().int().positive().max(100)),

    STRIPE_SECRET_KEY: z
        .string()
        .optional()
        .transform((val) => (val === "" ? undefined : val))
        .refine(
            (val) =>
                val === undefined ||
                val.startsWith("sk_test_") ||
                val.startsWith("sk_live_") ||
                val.startsWith("rk_test_") ||
                val.startsWith("rk_live_"),
            {
                message:
                    "STRIPE_SECRET_KEY must start with 'sk_'/'rk_' and 'test_'/'live_'",
            },
        ),

    /** Stripe webhook signing secret (whsec_...). Required iff BILLING_ENABLED. */
    STRIPE_WEBHOOK_SECRET: z
        .string()
        .optional()
        .transform((val) => (val === "" ? undefined : val)),

    /** Stripe Price id (price_...) for the monthly USD Pro plan. */
    STRIPE_PRICE_ID_USD: z
        .string()
        .optional()
        .transform((val) => (val === "" ? undefined : val)),

    /** Stripe Price id (price_...) for the monthly EUR Pro plan. */
    STRIPE_PRICE_ID_EUR: z
        .string()
        .optional()
        .transform((val) => (val === "" ? undefined : val)),

    /** Stripe Price id (price_...) for the standard monthly USD Pro plan after founding capacity is gone. */
    STRIPE_STANDARD_PRICE_ID_USD: z
        .string()
        .optional()
        .transform((val) => (val === "" ? undefined : val)),

    /** Stripe Price id (price_...) for the standard monthly EUR Pro plan after founding capacity is gone. */
    STRIPE_STANDARD_PRICE_ID_EUR: z
        .string()
        .optional()
        .transform((val) => (val === "" ? undefined : val)),

    /** Stripe Price id (price_...) for the annual USD Pro plan. */
    STRIPE_PRICE_ID_USD_ANNUAL: z
        .string()
        .optional()
        .transform((val) => (val === "" ? undefined : val)),

    /** Stripe Price id (price_...) for the annual EUR Pro plan. */
    STRIPE_PRICE_ID_EUR_ANNUAL: z
        .string()
        .optional()
        .transform((val) => (val === "" ? undefined : val)),

    /** Historical Stripe Price ids that grant Pro but are not used for Checkout. */
    STRIPE_LEGACY_PRO_PRICE_IDS: z
        .string()
        .optional()
        .transform((val) =>
            (val ?? "").split(",").flatMap((entry) => {
                const trimmed = entry.trim();
                return trimmed ? [trimmed] : [];
            }),
        ),

    /**
     * Stripe Customer Portal configuration id (bpc_...). Optional -- when
     * unset the portal falls back to the account's default configuration.
     * Set it to pin the exact features (update card, invoices, cancel at
     * period end) regardless of the dashboard default.
     */
    STRIPE_PORTAL_CONFIGURATION_ID: z
        .string()
        .optional()
        .transform((val) => (val === "" ? undefined : val)),

    /**
     * Trusted edge header carrying the buyer's ISO-3166-1 alpha-2 country,
     * used only to pick presentment currency (EU/EEA -> EUR, else default).
     * The edge must strip client-supplied values before injecting it. When
     * unset, checkout uses BILLING_DEFAULT_CURRENCY.
     */
    GEO_COUNTRY_HEADER: z
        .string()
        .optional()
        .transform((val) =>
            val && val.trim() !== "" ? val.trim().toLowerCase() : undefined,
        ),

    /**
     * Master gate for the hosted billing surface. When false (default),
     * billing routes 404, checkout UI hides, cycle-close worker no-ops.
     * Self-host always leaves this unset.
     */
    BILLING_ENABLED: optionalStrictBoolean,

    /** Mynah transcription proxy base URL. Required iff BILLING_ENABLED. */
    MYNAH_BASE_URL: z
        .string()
        .url("MYNAH_BASE_URL must be a valid URL")
        .optional()
        .transform((val) =>
            val && val.trim() !== ""
                ? val.trim().replace(/\/+$/, "")
                : undefined,
        ),

    /** Shared service token for Mynah. Required iff BILLING_ENABLED. */
    MYNAH_SERVICE_TOKEN: z
        .string()
        .optional()
        .transform((val) => (val === "" ? undefined : val)),

    /** Mynah-seconds budget per cycle for hosted_pro. Default 54000 (15hr). */
    BILLING_PRO_INCLUDED_SECONDS: z
        .string()
        .regex(
            /^\d+$/,
            "BILLING_PRO_INCLUDED_SECONDS must be a non-negative integer",
        )
        .optional()
        .transform((val) => (val ? Number(val) : 54_000))
        .pipe(z.number().int().nonnegative()),

    /** Mynah-seconds budget per cycle for hosted_free. Default 0; set to 1800 for the OD-1 free 30min allotment. */
    BILLING_FREE_INCLUDED_SECONDS: z
        .string()
        .regex(
            /^\d+$/,
            "BILLING_FREE_INCLUDED_SECONDS must be a non-negative integer",
        )
        .optional()
        .transform((val) => (val ? Number(val) : 1800))
        .pipe(z.number().int().nonnegative()),

    /** Maximum number of users who can ever claim founding monthly pricing. */
    BILLING_FOUNDING_MEMBER_CAPACITY: z
        .string()
        .regex(
            /^\d+$/,
            "BILLING_FOUNDING_MEMBER_CAPACITY must be a positive integer",
        )
        .optional()
        .transform((val) => (val ? Number(val) : 100))
        .pipe(z.number().int().positive().max(100000)),

    /** Display price for the founding monthly USD Pro plan (decimal string). Keep in sync with STRIPE_PRICE_ID_USD. */
    BILLING_PRICE_USD: z
        .string()
        .regex(
            /^\d+\.\d{2}$/,
            "BILLING_PRICE_USD must be a decimal string with two digits after the point (e.g. '5.00')",
        )
        .optional()
        .default("5.00"),

    /** Display price for the founding monthly EUR Pro plan (decimal string). Keep in sync with STRIPE_PRICE_ID_EUR. */
    BILLING_PRICE_EUR: z
        .string()
        .regex(
            /^\d+\.\d{2}$/,
            "BILLING_PRICE_EUR must be a decimal string with two digits after the point (e.g. '5.00')",
        )
        .optional()
        .default("5.00"),

    /** Display price for the standard monthly USD Pro plan. */
    BILLING_STANDARD_PRICE_USD: z
        .string()
        .regex(
            /^\d+\.\d{2}$/,
            "BILLING_STANDARD_PRICE_USD must be a decimal string with two digits after the point (e.g. '9.00')",
        )
        .optional()
        .default("9.00"),

    /** Display price for the standard monthly EUR Pro plan. */
    BILLING_STANDARD_PRICE_EUR: z
        .string()
        .regex(
            /^\d+\.\d{2}$/,
            "BILLING_STANDARD_PRICE_EUR must be a decimal string with two digits after the point (e.g. '9.00')",
        )
        .optional()
        .default("9.00"),

    /** Optional display price for the annual USD Pro plan. */
    BILLING_PRICE_USD_ANNUAL: z
        .string()
        .regex(
            /^\d+\.\d{2}$/,
            "BILLING_PRICE_USD_ANNUAL must be a decimal string with two digits after the point (e.g. '60.00')",
        )
        .optional()
        .transform((val) => (val === "" ? undefined : val)),

    /** Optional display price for the annual EUR Pro plan. */
    BILLING_PRICE_EUR_ANNUAL: z
        .string()
        .regex(
            /^\d+\.\d{2}$/,
            "BILLING_PRICE_EUR_ANNUAL must be a decimal string with two digits after the point (e.g. '60.00')",
        )
        .optional()
        .transform((val) => (val === "" ? undefined : val)),

    /** Fallback currency when geo is unknown (worker emails, no-geo checkout). */
    BILLING_DEFAULT_CURRENCY: z.enum(["usd", "eur"]).optional().default("usd"),

    /** Display billing interval for the Pro plan (e.g. '1 month'). The Stripe Price is authoritative. */
    BILLING_PRO_INTERVAL: z
        .string()
        .regex(
            /^\d+\s+(day|week|month|year)s?$/i,
            "BILLING_PRO_INTERVAL must look like 'N day|week|month|year(s)'",
        )
        .optional()
        .default("1 month"),

    /** Local display description for the Pro plan. */
    BILLING_PRO_DESCRIPTION: z
        .string()
        .min(1)
        .max(255)
        .optional()
        .default("Riffado Hosted Pro"),

    /**
     * Trial length in days for new hosted sign-ups. All hosted accounts
     * start as Pro for this window. After it, accounts with a
     * card-on-file get charged automatically; accounts without one drop
     * into the trial-grace state.
     */
    BILLING_TRIAL_DAYS: z
        .string()
        .regex(/^\d+$/, "BILLING_TRIAL_DAYS must be a non-negative integer")
        .optional()
        .transform((val) => (val ? Number(val) : 14)),

    /**
     * Grace period in days for accounts that never converted from trial
     * to paid. After this window, the account is hard-deleted.
     */
    BILLING_TRIAL_GRACE_DAYS: z
        .string()
        .regex(
            /^\d+$/,
            "BILLING_TRIAL_GRACE_DAYS must be a non-negative integer",
        )
        .optional()
        .transform((val) => (val ? Number(val) : 7)),

    /**
     * Grace period in days for accounts that were paying customers and
     * later lapsed (canceled / payment-failed-out). Strictly larger
     * window than the trial grace since these users built a real
     * relationship and may want to come back.
     */
    BILLING_PAID_GRACE_DAYS: z
        .string()
        .regex(
            /^\d+$/,
            "BILLING_PAID_GRACE_DAYS must be a non-negative integer",
        )
        .optional()
        .transform((val) => (val ? Number(val) : 30)),

    /**
     * Hosted billing launch date (ISO `YYYY-MM-DD`). Users whose
     * `createdAt` predates this are grandfathered as Path B (paid)
     * grace policy regardless of payment history. Also used to gate
     * the founding-member window.
     */
    BILLING_LAUNCH_DATE: z
        .string()
        .regex(
            /^\d{4}-\d{2}-\d{2}$/,
            "BILLING_LAUNCH_DATE must be an ISO date (YYYY-MM-DD)",
        )
        .refine(isValidCalendarDateString, {
            message:
                "BILLING_LAUNCH_DATE must be a real calendar date (YYYY-MM-DD)",
        })
        .optional(),

    /**
     * Meeting Recorder extension defaults pushed to paired extensions.
     * All optional and inert when unset: the extension records nothing
     * automatically unless a platform is listed here or the user opts in.
     *
     * Comma-separated platform ids (see `src/lib/recorder/platforms.ts`) or
     * `all`. Unknown ids are logged and ignored by recorder config resolution.
     */
    RECORDER_AUTO_RECORD_PLATFORMS: z
        .string()
        .optional()
        .transform((val) => {
            if (!val || val.trim() === "") return [] as string[];
            return val
                .split(",")
                .map((part) => part.trim().toLowerCase())
                .filter((part) => part.length > 0);
        }),

    /** Seconds of tab silence before an auto-mode recording stops itself. */
    RECORDER_AUTO_STOP_QUIET_SECONDS: z
        .string()
        .regex(
            /^\d+$/,
            "RECORDER_AUTO_STOP_QUIET_SECONDS must be a positive integer",
        )
        .optional()
        .transform((val) => (val ? Number(val) : 180))
        .pipe(z.number().int().min(30).max(3600)),

    /** Recording-policy text shown by the extension before auto mode is enabled. */
    RECORDER_NOTICE_TEXT: z
        .string()
        .optional()
        .transform((val) =>
            val && val.trim() !== "" ? val.trim() : undefined,
        ),

    /** When true, users cannot turn a server-defaulted auto platform off. */
    RECORDER_LOCK_DEFAULTS: optionalStrictBoolean,

    /**
     * Chrome extension id of the Meeting Recorder, used by the web app to
     * detect and message the extension. Defaults to the published build's
     * pinned id; self-hosters who build their own extension override it.
     */
    NEXT_PUBLIC_RECORDER_EXTENSION_ID: z
        .string()
        .regex(
            /^[a-p]{32}$/,
            "NEXT_PUBLIC_RECORDER_EXTENSION_ID must be a 32-character Chrome extension id",
        )
        .optional(),
});

type BaseEnv = z.infer<typeof baseEnvSchema>;

/** The path of a URL; empty when it does not parse (reported by its own check). */
function urlPath(value: string): string {
    try {
        return new URL(value).pathname;
    } catch {
        return "";
    }
}

/**
 * The combinations of identity-provider authorization: `idp` needs single
 * sign-on and an adapter, and nothing about it may be half-configured; the
 * `local` mode has no provider administration at all.
 */
function validateAuthorization(
    parsed: BaseEnv,
    oidcConfigured: boolean,
    ctx: z.RefinementCtx,
): void {
    const issue = (path: string, message: string) =>
        ctx.addIssue({ code: "custom", path: [path], message });
    const groups = [
        parsed.KEYCLOAK_GROUP_USE_ID,
        parsed.KEYCLOAK_GROUP_CURATE_ID,
        parsed.KEYCLOAK_GROUP_ACCESS_MANAGE_ID,
    ];
    const providerOnly = {
        IDENTITY_PROVIDER: parsed.IDENTITY_PROVIDER,
        KEYCLOAK_ROLES_CLIENT: parsed.KEYCLOAK_ROLES_CLIENT,
        KEYCLOAK_GROUP_USE_ID: parsed.KEYCLOAK_GROUP_USE_ID,
        KEYCLOAK_GROUP_CURATE_ID: parsed.KEYCLOAK_GROUP_CURATE_ID,
        KEYCLOAK_GROUP_ACCESS_MANAGE_ID: parsed.KEYCLOAK_GROUP_ACCESS_MANAGE_ID,
        KEYCLOAK_VERIFIER_CLIENT_ID: parsed.KEYCLOAK_VERIFIER_CLIENT_ID,
        KEYCLOAK_VERIFIER_CLIENT_SECRET: parsed.KEYCLOAK_VERIFIER_CLIENT_SECRET,
    };

    if (parsed.AUTHZ_MODE === "local") {
        for (const [name, value] of Object.entries(providerOnly)) {
            if (value !== undefined) {
                issue(name, `${name} needs AUTHZ_MODE=idp`);
            }
        }
        return;
    }

    if (parsed.IS_HOSTED) {
        issue("AUTHZ_MODE", "AUTHZ_MODE=idp is self-host only");
    }
    if (!oidcConfigured) {
        issue(
            "AUTHZ_MODE",
            "AUTHZ_MODE=idp needs single sign-on (OIDC_ISSUER_URL, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET)",
        );
    }
    if (!parsed.IDENTITY_PROVIDER) {
        issue("IDENTITY_PROVIDER", "AUTHZ_MODE=idp needs IDENTITY_PROVIDER");
    }
    if (
        parsed.IDENTITY_PROVIDER === "keycloak" &&
        parsed.OIDC_ISSUER_URL &&
        !KEYCLOAK_ISSUER_PATH.test(urlPath(parsed.OIDC_ISSUER_URL))
    ) {
        issue(
            "OIDC_ISSUER_URL",
            "IDENTITY_PROVIDER=keycloak needs OIDC_ISSUER_URL of the form <base>/realms/<realm>",
        );
    }
    if (groups.some(Boolean) && !groups.every(Boolean)) {
        issue(
            "KEYCLOAK_GROUP_USE_ID",
            "KEYCLOAK_GROUP_USE_ID, KEYCLOAK_GROUP_CURATE_ID and KEYCLOAK_GROUP_ACCESS_MANAGE_ID must be set together",
        );
    }
    if (groups.every(Boolean) && new Set(groups).size !== groups.length) {
        issue(
            "KEYCLOAK_GROUP_USE_ID",
            "Each capability needs its own Keycloak group",
        );
    }
    if (
        Boolean(parsed.KEYCLOAK_VERIFIER_CLIENT_ID) !==
        Boolean(parsed.KEYCLOAK_VERIFIER_CLIENT_SECRET)
    ) {
        issue(
            "KEYCLOAK_VERIFIER_CLIENT_ID",
            "KEYCLOAK_VERIFIER_CLIENT_ID and KEYCLOAK_VERIFIER_CLIENT_SECRET must be set together",
        );
    }
    if (
        parsed.KEYCLOAK_VERIFIER_CLIENT_ID &&
        parsed.KEYCLOAK_VERIFIER_CLIENT_ID === parsed.OIDC_CLIENT_ID
    ) {
        issue(
            "KEYCLOAK_VERIFIER_CLIENT_ID",
            "The access verifier must be its own service client, not OIDC_CLIENT_ID",
        );
    }
    if (
        parsed.KEYCLOAK_VERIFIER_CLIENT_ID &&
        [...parsed.MCP_ALLOWED_CLIENTS, ...parsed.MCP_SERVICE_CLIENTS].includes(
            parsed.KEYCLOAK_VERIFIER_CLIENT_ID,
        )
    ) {
        issue(
            "KEYCLOAK_VERIFIER_CLIENT_ID",
            "The access verifier must not be an MCP client",
        );
    }
    if (parsed.MCP_AUDIENCE && parsed.MCP_ALLOWED_CLIENTS.length === 0) {
        issue(
            "MCP_ALLOWED_CLIENTS",
            "AUTHZ_MODE=idp with MCP needs MCP_ALLOWED_CLIENTS",
        );
    }
}

export const envSchema = baseEnvSchema.superRefine((parsed, ctx) => {
    const annualConfigPresent = Boolean(
        parsed.STRIPE_PRICE_ID_USD_ANNUAL ||
            parsed.STRIPE_PRICE_ID_EUR_ANNUAL ||
            parsed.BILLING_PRICE_USD_ANNUAL ||
            parsed.BILLING_PRICE_EUR_ANNUAL,
    );
    if (annualConfigPresent) {
        const currencies = [
            {
                monthlyId: parsed.STRIPE_PRICE_ID_USD,
                annualId: parsed.STRIPE_PRICE_ID_USD_ANNUAL,
                annualAmount: parsed.BILLING_PRICE_USD_ANNUAL,
                idField: "STRIPE_PRICE_ID_USD_ANNUAL",
                amountField: "BILLING_PRICE_USD_ANNUAL",
                label: "USD",
            },
            {
                monthlyId: parsed.STRIPE_PRICE_ID_EUR,
                annualId: parsed.STRIPE_PRICE_ID_EUR_ANNUAL,
                annualAmount: parsed.BILLING_PRICE_EUR_ANNUAL,
                idField: "STRIPE_PRICE_ID_EUR_ANNUAL",
                amountField: "BILLING_PRICE_EUR_ANNUAL",
                label: "EUR",
            },
        ] as const;

        for (const currency of currencies) {
            if (
                !currency.monthlyId &&
                (currency.annualId || currency.annualAmount)
            ) {
                ctx.addIssue({
                    code: "custom",
                    path: [currency.idField],
                    message: `Annual ${currency.label} billing requires the monthly ${currency.label} Price`,
                });
            }
            if (currency.monthlyId && !currency.annualId) {
                ctx.addIssue({
                    code: "custom",
                    path: [currency.idField],
                    message: `Annual billing requires an annual Price for every supported monthly currency (${currency.label} missing)`,
                });
            }
            if (currency.monthlyId && !currency.annualAmount) {
                ctx.addIssue({
                    code: "custom",
                    path: [currency.amountField],
                    message: `Annual billing requires a display amount for every supported monthly currency (${currency.label} missing)`,
                });
            }
        }
    }

    const oidcFields = [
        parsed.OIDC_ISSUER_URL,
        parsed.OIDC_CLIENT_ID,
        parsed.OIDC_CLIENT_SECRET,
    ];
    const oidcConfigured = oidcFields.every(Boolean);
    if (oidcFields.some(Boolean) && !oidcConfigured) {
        ctx.addIssue({
            code: "custom",
            path: ["OIDC_ISSUER_URL"],
            message:
                "OIDC_ISSUER_URL, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET must be set together",
        });
    }

    if (parsed.MCP_AUDIENCE) {
        if (!oidcConfigured) {
            ctx.addIssue({
                code: "custom",
                path: ["MCP_AUDIENCE"],
                message:
                    "MCP_AUDIENCE needs single sign-on (OIDC_ISSUER_URL, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET)",
            });
        }
        if (!parsed.APP_URL) {
            ctx.addIssue({
                code: "custom",
                path: ["APP_URL"],
                message: "MCP_AUDIENCE needs APP_URL",
            });
        }
    }
    if (
        parsed.OIDC_CLIENT_ID &&
        parsed.MCP_ALLOWED_CLIENTS.includes(parsed.OIDC_CLIENT_ID)
    ) {
        ctx.addIssue({
            code: "custom",
            path: ["MCP_ALLOWED_CLIENTS"],
            message:
                "The web sign-in client (OIDC_CLIENT_ID) cannot be an MCP client",
        });
    }
    if (parsed.MCP_SERVICE_CLIENTS.length > 0) {
        if (!parsed.MCP_AUDIENCE) {
            ctx.addIssue({
                code: "custom",
                path: ["MCP_SERVICE_CLIENTS"],
                message: "MCP_SERVICE_CLIENTS needs MCP_AUDIENCE",
            });
        }
        const notAllowed = parsed.MCP_SERVICE_CLIENTS.filter(
            (client) =>
                parsed.MCP_ALLOWED_CLIENTS.length > 0 &&
                !parsed.MCP_ALLOWED_CLIENTS.includes(client),
        );
        if (notAllowed.length > 0) {
            ctx.addIssue({
                code: "custom",
                path: ["MCP_SERVICE_CLIENTS"],
                message: `MCP_SERVICE_CLIENTS lists ${notAllowed.join(", ")}, which MCP_ALLOWED_CLIENTS does not`,
            });
        }
        if (
            parsed.OIDC_CLIENT_ID &&
            parsed.MCP_SERVICE_CLIENTS.includes(parsed.OIDC_CLIENT_ID)
        ) {
            ctx.addIssue({
                code: "custom",
                path: ["MCP_SERVICE_CLIENTS"],
                message:
                    "The web sign-in client (OIDC_CLIENT_ID) cannot be an MCP service client",
            });
        }
    }
    if (
        parsed.MCP_PUBLIC_CLIENTS.length > 0 &&
        !parsed.MCP_PUBLIC_INGRESS_HEADER
    ) {
        ctx.addIssue({
            code: "custom",
            path: ["MCP_PUBLIC_CLIENTS"],
            message: "MCP_PUBLIC_CLIENTS needs MCP_PUBLIC_INGRESS_HEADER",
        });
    }
    if (
        parsed.MCP_PUBLIC_CLIENTS.length > 0 &&
        parsed.MCP_ALLOWED_CLIENTS.length === 0
    ) {
        ctx.addIssue({
            code: "custom",
            path: ["MCP_ALLOWED_CLIENTS"],
            message:
                "MCP_ALLOWED_CLIENTS must be set when MCP_PUBLIC_CLIENTS is set",
        });
    }

    validateAuthorization(parsed, oidcConfigured, ctx);

    if (parsed.MAIL_DOMAIN) {
        if (!oidcConfigured) {
            ctx.addIssue({
                code: "custom",
                path: ["MAIL_DOMAIN"],
                message:
                    "MAIL_DOMAIN needs single sign-on (OIDC_ISSUER_URL, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET)",
            });
        }
        for (const key of [
            "MAIL_ADDRESS_HASH_SECRET",
            "MAIL_INGEST_SECRET",
        ] as const) {
            if (!parsed[key]) {
                ctx.addIssue({
                    code: "custom",
                    path: [key],
                    message: `MAIL_DOMAIN needs ${key}`,
                });
            }
        }
    }

    // With single sign-on nobody signs in with a password, the organization
    // account included, so its password is optional.
    const orgPasswordRequired = !(oidcConfigured && !parsed.IS_HOSTED);
    if (
        (parsed.ORG_ACCOUNT_PASSWORD && !parsed.ORG_ACCOUNT_EMAIL) ||
        (parsed.ORG_ACCOUNT_EMAIL &&
            !parsed.ORG_ACCOUNT_PASSWORD &&
            orgPasswordRequired)
    ) {
        ctx.addIssue({
            code: "custom",
            path: ["ORG_ACCOUNT_PASSWORD"],
            message:
                "ORG_ACCOUNT_EMAIL and ORG_ACCOUNT_PASSWORD must be set together",
        });
    }

    const currentPriceIds = [
        parsed.STRIPE_PRICE_ID_USD,
        parsed.STRIPE_PRICE_ID_EUR,
        parsed.STRIPE_STANDARD_PRICE_ID_USD,
        parsed.STRIPE_STANDARD_PRICE_ID_EUR,
        parsed.STRIPE_PRICE_ID_USD_ANNUAL,
        parsed.STRIPE_PRICE_ID_EUR_ANNUAL,
    ].flatMap((priceId) => (priceId ? [priceId] : []));
    if (
        parsed.STRIPE_LEGACY_PRO_PRICE_IDS.some((priceId) =>
            currentPriceIds.includes(priceId),
        )
    ) {
        ctx.addIssue({
            code: "custom",
            path: ["STRIPE_LEGACY_PRO_PRICE_IDS"],
            message:
                "STRIPE_LEGACY_PRO_PRICE_IDS must not include current Stripe Price ids",
        });
    }
});

export type Env = z.infer<typeof envSchema>;

type EnvInputKey = keyof z.input<typeof baseEnvSchema>;

/** Environment keys consumed by the schema. */
export const envSchemaKeys = Object.keys(baseEnvSchema.shape) as EnvInputKey[];

/** Reads every schema input through an explicit access for Edge bundling. */
export function readEnvInput(): Record<EnvInputKey, string | undefined> {
    return {
        IS_HOSTED: process.env.IS_HOSTED,
        SELF_HOST_MODE: process.env.SELF_HOST_MODE,
        ORG_ACCOUNT_EMAIL: process.env.ORG_ACCOUNT_EMAIL,
        ORG_ACCOUNT_PASSWORD: process.env.ORG_ACCOUNT_PASSWORD,
        ORG_ACCOUNT_NAME: process.env.ORG_ACCOUNT_NAME,
        ORG_PROVIDER_CALLS_PER_MEMBER_PER_HOUR:
            process.env.ORG_PROVIDER_CALLS_PER_MEMBER_PER_HOUR,
        OIDC_ISSUER_URL: process.env.OIDC_ISSUER_URL,
        OIDC_CLIENT_ID: process.env.OIDC_CLIENT_ID,
        OIDC_CLIENT_SECRET: process.env.OIDC_CLIENT_SECRET,
        OIDC_PROVIDER_NAME: process.env.OIDC_PROVIDER_NAME,
        OIDC_SCOPES: process.env.OIDC_SCOPES,
        OIDC_SESSION_MAX_AGE: process.env.OIDC_SESSION_MAX_AGE,
        MCP_AUDIENCE: process.env.MCP_AUDIENCE,
        MCP_ALLOWED_CLIENTS: process.env.MCP_ALLOWED_CLIENTS,
        MCP_PUBLIC_INGRESS_HEADER: process.env.MCP_PUBLIC_INGRESS_HEADER,
        MCP_PUBLIC_CLIENTS: process.env.MCP_PUBLIC_CLIENTS,
        MCP_CONNECTOR_KEYS: process.env.MCP_CONNECTOR_KEYS,
        MCP_RESOURCE_AUDIENCE: process.env.MCP_RESOURCE_AUDIENCE,
        MCP_AUDIT_RETENTION_DAYS: process.env.MCP_AUDIT_RETENTION_DAYS,
        MCP_SERVICE_CLIENTS: process.env.MCP_SERVICE_CLIENTS,
        AUTHZ_MODE: process.env.AUTHZ_MODE,
        IDENTITY_PROVIDER: process.env.IDENTITY_PROVIDER,
        KEYCLOAK_ROLES_CLIENT: process.env.KEYCLOAK_ROLES_CLIENT,
        KEYCLOAK_GROUP_USE_ID: process.env.KEYCLOAK_GROUP_USE_ID,
        KEYCLOAK_GROUP_CURATE_ID: process.env.KEYCLOAK_GROUP_CURATE_ID,
        KEYCLOAK_GROUP_ACCESS_MANAGE_ID:
            process.env.KEYCLOAK_GROUP_ACCESS_MANAGE_ID,
        KEYCLOAK_VERIFIER_CLIENT_ID: process.env.KEYCLOAK_VERIFIER_CLIENT_ID,
        KEYCLOAK_VERIFIER_CLIENT_SECRET:
            process.env.KEYCLOAK_VERIFIER_CLIENT_SECRET,
        AUTHZ_VERIFICATION_MAX_AGE: process.env.AUTHZ_VERIFICATION_MAX_AGE,
        AUTHZ_ADMIN_MAX_AUTH_AGE: process.env.AUTHZ_ADMIN_MAX_AUTH_AGE,
        MAIL_DOMAIN: process.env.MAIL_DOMAIN,
        MAIL_ORG_NICKNAME: process.env.MAIL_ORG_NICKNAME,
        MAIL_FORMER_ORG_NICKNAMES: process.env.MAIL_FORMER_ORG_NICKNAMES,
        MAIL_ADDRESS_HASH_SECRET: process.env.MAIL_ADDRESS_HASH_SECRET,
        MAIL_INGEST_SECRET: process.env.MAIL_INGEST_SECRET,
        MAIL_MAX_SIGNATURE_AGE_HOURS: process.env.MAIL_MAX_SIGNATURE_AGE_HOURS,
        MAIL_DAILY_LIMIT: process.env.MAIL_DAILY_LIMIT,
        MAIL_MAX_MESSAGE_MB: process.env.MAIL_MAX_MESSAGE_MB,
        MAIL_INACTIVE_DAYS: process.env.MAIL_INACTIVE_DAYS,
        DISABLE_REGISTRATION: process.env.DISABLE_REGISTRATION,
        DISABLE_UPDATE_CHECK: process.env.DISABLE_UPDATE_CHECK,
        DOCS_REPOSITORY: process.env.DOCS_REPOSITORY,
        DATABASE_URL: process.env.DATABASE_URL,
        BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
        API_TOKEN_HASH_SECRET: process.env.API_TOKEN_HASH_SECRET,
        APP_URL: process.env.APP_URL,
        WEBHOOKS_REQUIRE_PUBLIC_TARGETS:
            process.env.WEBHOOKS_REQUIRE_PUBLIC_TARGETS,
        RATE_LIMIT_TRUST_PROXY_HEADERS:
            process.env.RATE_LIMIT_TRUST_PROXY_HEADERS,
        RATE_LIMIT_CLIENT_IP_HEADER: process.env.RATE_LIMIT_CLIENT_IP_HEADER,
        ENCRYPTION_KEY: process.env.ENCRYPTION_KEY,
        DEFAULT_STORAGE_TYPE: process.env.DEFAULT_STORAGE_TYPE,
        LOCAL_STORAGE_PATH: process.env.LOCAL_STORAGE_PATH,
        S3_ENDPOINT: process.env.S3_ENDPOINT,
        S3_BUCKET: process.env.S3_BUCKET,
        S3_REGION: process.env.S3_REGION,
        S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID,
        S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY,
        FILESYSTEM_EXPORT_ROOT: process.env.FILESYSTEM_EXPORT_ROOT,
        GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
        EMBEDDING_BASE_URL: process.env.EMBEDDING_BASE_URL,
        EMBEDDING_MODEL: process.env.EMBEDDING_MODEL,
        EMBEDDING_API_KEY: process.env.EMBEDDING_API_KEY,
        EMBEDDING_TIMEOUT_MS: process.env.EMBEDDING_TIMEOUT_MS,
        LEARN_MCP_URL: process.env.LEARN_MCP_URL,
        LEARN_BRIDGE_URL: process.env.LEARN_BRIDGE_URL,
        KNOWLEDGE_MEMORY_MB: process.env.KNOWLEDGE_MEMORY_MB,
        GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
        GOOGLE_PICKER_API_KEY: process.env.GOOGLE_PICKER_API_KEY,
        GOOGLE_CLOUD_PROJECT_NUMBER: process.env.GOOGLE_CLOUD_PROJECT_NUMBER,
        GOOGLE_WORKSPACE_DOMAINS: process.env.GOOGLE_WORKSPACE_DOMAINS,
        BACKUP_STORAGE_PATH: process.env.BACKUP_STORAGE_PATH,
        WEBSHARE_API_KEY: process.env.WEBSHARE_API_KEY,
        PLAUD_PROXY_SCOPE: process.env.PLAUD_PROXY_SCOPE,
        PLAUD_SYNC_RATE_LIMIT_PER_MINUTE:
            process.env.PLAUD_SYNC_RATE_LIMIT_PER_MINUTE,
        BACKGROUND_SYNC_ENABLED: process.env.BACKGROUND_SYNC_ENABLED,
        BACKGROUND_SYNC_INTERVAL_MS: process.env.BACKGROUND_SYNC_INTERVAL_MS,
        VIDEO_UPLOAD_MAX_BYTES: process.env.VIDEO_UPLOAD_MAX_BYTES,
        WHISPER_MAX_BYTES: process.env.WHISPER_MAX_BYTES,
        WHISPER_COMPRESS_BITRATE_KBPS:
            process.env.WHISPER_COMPRESS_BITRATE_KBPS,
        WHISPER_REQUEST_TIMEOUT_MS: process.env.WHISPER_REQUEST_TIMEOUT_MS,
        AUTO_SUMMARY_RATE_LIMIT_PER_HOUR:
            process.env.AUTO_SUMMARY_RATE_LIMIT_PER_HOUR,
        SMTP_HOST: process.env.SMTP_HOST,
        SMTP_PORT: process.env.SMTP_PORT,
        SMTP_SECURE: process.env.SMTP_SECURE,
        RYBBIT_SITE_ID: process.env.RYBBIT_SITE_ID,
        RYBBIT_HOST: process.env.RYBBIT_HOST,
        POSTHOG_KEY: process.env.POSTHOG_KEY,
        SMTP_USER: process.env.SMTP_USER,
        SMTP_PASSWORD: process.env.SMTP_PASSWORD,
        SMTP_FROM: process.env.SMTP_FROM,
        ADMIN_EMAILS: process.env.ADMIN_EMAILS,
        ADMIN_IP_ALLOWLIST: process.env.ADMIN_IP_ALLOWLIST,
        ADMIN_REAUTH_TTL_MINUTES: process.env.ADMIN_REAUTH_TTL_MINUTES,
        ADMIN_MUTATION_TTL_MINUTES: process.env.ADMIN_MUTATION_TTL_MINUTES,
        ADMIN_HOSTNAME: process.env.ADMIN_HOSTNAME,
        REACHER_API_URL: process.env.REACHER_API_URL,
        REACHER_API_KEY: process.env.REACHER_API_KEY,
        SMTP_MARKETING_FROM: process.env.SMTP_MARKETING_FROM,
        SMTP_REPLY_TO: process.env.SMTP_REPLY_TO,
        EMAIL_SEND_RATE_PER_SECOND: process.env.EMAIL_SEND_RATE_PER_SECOND,
        STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
        STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET,
        STRIPE_PRICE_ID_USD: process.env.STRIPE_PRICE_ID_USD,
        STRIPE_PRICE_ID_EUR: process.env.STRIPE_PRICE_ID_EUR,
        STRIPE_STANDARD_PRICE_ID_USD: process.env.STRIPE_STANDARD_PRICE_ID_USD,
        STRIPE_STANDARD_PRICE_ID_EUR: process.env.STRIPE_STANDARD_PRICE_ID_EUR,
        STRIPE_PRICE_ID_USD_ANNUAL: process.env.STRIPE_PRICE_ID_USD_ANNUAL,
        STRIPE_PRICE_ID_EUR_ANNUAL: process.env.STRIPE_PRICE_ID_EUR_ANNUAL,
        STRIPE_LEGACY_PRO_PRICE_IDS: process.env.STRIPE_LEGACY_PRO_PRICE_IDS,
        STRIPE_PORTAL_CONFIGURATION_ID:
            process.env.STRIPE_PORTAL_CONFIGURATION_ID,
        GEO_COUNTRY_HEADER: process.env.GEO_COUNTRY_HEADER,
        BILLING_ENABLED: process.env.BILLING_ENABLED,
        MYNAH_BASE_URL: process.env.MYNAH_BASE_URL,
        MYNAH_SERVICE_TOKEN: process.env.MYNAH_SERVICE_TOKEN,
        BILLING_PRO_INCLUDED_SECONDS: process.env.BILLING_PRO_INCLUDED_SECONDS,
        BILLING_FREE_INCLUDED_SECONDS:
            process.env.BILLING_FREE_INCLUDED_SECONDS,
        BILLING_FOUNDING_MEMBER_CAPACITY:
            process.env.BILLING_FOUNDING_MEMBER_CAPACITY,
        BILLING_PRICE_USD: process.env.BILLING_PRICE_USD,
        BILLING_PRICE_EUR: process.env.BILLING_PRICE_EUR,
        BILLING_STANDARD_PRICE_USD: process.env.BILLING_STANDARD_PRICE_USD,
        BILLING_STANDARD_PRICE_EUR: process.env.BILLING_STANDARD_PRICE_EUR,
        BILLING_PRICE_USD_ANNUAL: process.env.BILLING_PRICE_USD_ANNUAL,
        BILLING_PRICE_EUR_ANNUAL: process.env.BILLING_PRICE_EUR_ANNUAL,
        BILLING_DEFAULT_CURRENCY: process.env.BILLING_DEFAULT_CURRENCY,
        BILLING_PRO_INTERVAL: process.env.BILLING_PRO_INTERVAL,
        BILLING_PRO_DESCRIPTION: process.env.BILLING_PRO_DESCRIPTION,
        BILLING_TRIAL_DAYS: process.env.BILLING_TRIAL_DAYS,
        BILLING_TRIAL_GRACE_DAYS: process.env.BILLING_TRIAL_GRACE_DAYS,
        BILLING_PAID_GRACE_DAYS: process.env.BILLING_PAID_GRACE_DAYS,
        BILLING_LAUNCH_DATE: process.env.BILLING_LAUNCH_DATE,
        RECORDER_AUTO_RECORD_PLATFORMS:
            process.env.RECORDER_AUTO_RECORD_PLATFORMS,
        RECORDER_AUTO_STOP_QUIET_SECONDS:
            process.env.RECORDER_AUTO_STOP_QUIET_SECONDS,
        RECORDER_NOTICE_TEXT: process.env.RECORDER_NOTICE_TEXT,
        RECORDER_LOCK_DEFAULTS: process.env.RECORDER_LOCK_DEFAULTS,
        NEXT_PUBLIC_RECORDER_EXTENSION_ID:
            process.env.NEXT_PUBLIC_RECORDER_EXTENSION_ID,
    };
}

/** Validates the server environment for the current Next.js phase. */
export function validateEnv(): Env {
    if (typeof window !== "undefined") {
        throw new Error(
            "Environment variables cannot be accessed on the client side. " +
                "This module should only be imported in server-side code (API routes, server components, etc.).",
        );
    }

    try {
        const parsed = envSchema.parse(readEnvInput());

        const isProductionBuildPhase =
            process.env.NEXT_PHASE === "phase-production-build";

        if (!isProductionBuildPhase) {
            if (!parsed.DATABASE_URL) {
                throw new Error(
                    "DATABASE_URL must be set in non-build runtime (dev/prod server)",
                );
            }

            if (!parsed.BETTER_AUTH_SECRET) {
                throw new Error(
                    "BETTER_AUTH_SECRET must be set in non-build runtime (dev/prod server)",
                );
            }
            if (
                BETTER_AUTH_SECRET_PLACEHOLDERS.includes(
                    parsed.BETTER_AUTH_SECRET,
                )
            ) {
                throw new Error(
                    "BETTER_AUTH_SECRET is a placeholder. Generate a new value with `openssl rand -hex 32` and restart the app.\n" +
                        "Rotation signs users out, interrupts in-progress SSO and invalidates admin elevation cookies and outstanding email verification, email change and unsubscribe links.\n" +
                        "If API_TOKEN_HASH_SECRET was unset, this also invalidates API keys, recorder keys, stored lookup hashes and Learn tokens and fingerprints, and resets rate-limit buckets.\n" +
                        "To preserve the hashes and other HMAC values, pass the old secret as API_TOKEN_HASH_SECRET.",
                );
            }
            if (parsed.BETTER_AUTH_SECRET.length < 32) {
                throw new Error(
                    "BETTER_AUTH_SECRET must be at least 32 characters",
                );
            }

            if (!parsed.APP_URL) {
                throw new Error(
                    "APP_URL must be set in non-build runtime (dev/prod server)",
                );
            }

            if (parsed.BILLING_ENABLED && !parsed.IS_HOSTED) {
                throw new Error(
                    "BILLING_ENABLED=true requires IS_HOSTED=true; billing is a hosted-only surface",
                );
            }
            if (parsed.BILLING_ENABLED && !parsed.STRIPE_SECRET_KEY) {
                throw new Error(
                    "BILLING_ENABLED=true requires STRIPE_SECRET_KEY to be set",
                );
            }
            if (parsed.BILLING_ENABLED && !parsed.STRIPE_WEBHOOK_SECRET) {
                throw new Error(
                    "BILLING_ENABLED=true requires STRIPE_WEBHOOK_SECRET to be set",
                );
            }
            if (
                parsed.BILLING_ENABLED &&
                !parsed.STRIPE_STANDARD_PRICE_ID_USD &&
                !parsed.STRIPE_STANDARD_PRICE_ID_EUR
            ) {
                throw new Error(
                    "BILLING_ENABLED=true requires at least one of STRIPE_STANDARD_PRICE_ID_USD / STRIPE_STANDARD_PRICE_ID_EUR for post-founding monthly checkout",
                );
            }
            if (
                parsed.BILLING_ENABLED &&
                !parsed.STRIPE_PRICE_ID_USD &&
                !parsed.STRIPE_PRICE_ID_EUR
            ) {
                throw new Error(
                    "BILLING_ENABLED=true requires at least one of STRIPE_PRICE_ID_USD / STRIPE_PRICE_ID_EUR for founding monthly checkout",
                );
            }
            if (parsed.BILLING_ENABLED && !parsed.MYNAH_BASE_URL) {
                throw new Error(
                    "BILLING_ENABLED=true requires MYNAH_BASE_URL to be set",
                );
            }
            if (parsed.BILLING_ENABLED && !parsed.MYNAH_SERVICE_TOKEN) {
                throw new Error(
                    "BILLING_ENABLED=true requires MYNAH_SERVICE_TOKEN to be set",
                );
            }

            if (
                parsed.IS_HOSTED &&
                parsed.RATE_LIMIT_TRUST_PROXY_HEADERS !== true
            ) {
                throw new Error(
                    "RATE_LIMIT_TRUST_PROXY_HEADERS=true must be set when IS_HOSTED=true so /api/v1/* rate limits use a per-client IP bucket",
                );
            }

            if (parsed.ADMIN_HOSTNAME && parsed.APP_URL) {
                let appHost: string;
                try {
                    appHost = new URL(parsed.APP_URL).hostname.toLowerCase();
                } catch {
                    throw new Error(
                        "APP_URL must be a valid URL when ADMIN_HOSTNAME is set",
                    );
                }
                if (appHost === parsed.ADMIN_HOSTNAME) {
                    throw new Error(
                        `ADMIN_HOSTNAME (${parsed.ADMIN_HOSTNAME}) must differ from APP_URL host (${appHost}). Configure a dedicated subdomain such as admin.${appHost}.`,
                    );
                }
            }

            const key = parsed.ENCRYPTION_KEY;
            if (!key) {
                throw new Error(
                    "ENCRYPTION_KEY must be set in non-build runtime (dev/prod server)",
                );
            }
            const isValidHexKey = /^[0-9a-fA-F]{64}$/.test(key);
            if (!isValidHexKey) {
                throw new Error(
                    "ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes)",
                );
            }
        }

        return parsed;
    } catch (error) {
        if (error instanceof z.ZodError) {
            const issues = error.issues
                .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
                .join("\n");
            throw new Error(`Environment validation failed:\n${issues}`);
        }
        throw error;
    }
}

export const env = validateEnv();
