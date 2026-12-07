import { createHmac, randomInt } from "node:crypto";
import { and, eq, gt, isNull, or } from "drizzle-orm";
import { db } from "@/db";
import { apiKeys, users } from "@/db/schema";
import { auth } from "@/lib/auth";
import { sessionRefusalError } from "@/lib/auth-server";
import { holderAccess } from "@/lib/authz/access-state";
import { sessionAccess } from "@/lib/authz/session-access";
import { env } from "@/lib/env";
import { AppError, ErrorCode } from "@/lib/errors";
import { isIdpAuthorization } from "@/lib/identity/factory";

export type AuthenticatedRequest = {
    user: { id: string; email?: string };
    via: "session" | "api-key";
    apiKeyId?: string;
    /** Scopes of the API key that authenticated this request. Absent for sessions. */
    scopes?: ApiKeyScope[];
};

/**
 * Every scope an API key can carry.
 *
 * `read` is the original, implicit grant of every key. `recordings:write`
 * lets a key create recordings through the streaming upload surface
 * (`/api/v1/recording-sessions`); it is what the meeting recorder extension
 * is issued. On supporting servers it also reads visible agendas, adds live
 * points, changes discussed ticks and notes, and changes tasks the holder may
 * change through the existing task permissions. It cannot read recordings.
 */
export const API_KEY_SCOPES = ["read", "recordings:write"] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

function isApiKeyScope(value: unknown): value is ApiKeyScope {
    return (
        typeof value === "string" &&
        (API_KEY_SCOPES as readonly string[]).includes(value)
    );
}

export type ApiKeyRow = typeof apiKeys.$inferSelect;

const API_KEY_PREFIX = "op_";
const DISPLAY_PREFIX_LENGTH = 12;
const DEFAULT_PAYLOAD_LENGTH = 30;
const MIN_PAYLOAD_LENGTH = 20;
const MAX_PAYLOAD_LENGTH = 64;
const CHECKSUM_LENGTH = 4;

const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function randomBase62(n: number): string {
    let out = "";
    for (let i = 0; i < n; i++) {
        out += B62[randomInt(0, 62)];
    }
    return out;
}

function crc32(str: string): number {
    let c = ~0 >>> 0;
    for (let i = 0; i < str.length; i++) {
        c ^= str.charCodeAt(i);
        for (let k = 0; k < 8; k++) {
            const mask = -(c & 1);
            c = (c >>> 1) ^ (0xedb88320 & mask);
        }
    }
    return ~c >>> 0;
}

function toBase62Checksum(num: number): string {
    const n = num >>> 0;
    if (n === 0) return "0".padStart(CHECKSUM_LENGTH, "0");
    let out = "";
    let temp = n;
    while (temp > 0) {
        const idx = temp % 62;
        out = B62[idx] + out;
        temp = Math.floor(temp / 62);
    }
    if (out.length < CHECKSUM_LENGTH) {
        out = out.padStart(CHECKSUM_LENGTH, "0");
    }
    return out.slice(0, CHECKSUM_LENGTH);
}

/** Generate `op_{base62}{crc32-base62}`. Stored HMAC; legacy nanoid keys still authenticate. */
export function createApiKey(
    payloadLen: number = DEFAULT_PAYLOAD_LENGTH,
): string {
    const payloadLength = Math.max(
        MIN_PAYLOAD_LENGTH,
        Math.min(MAX_PAYLOAD_LENGTH, payloadLen),
    );
    const payload = randomBase62(payloadLength);
    const base = `${API_KEY_PREFIX}${payload}`;
    const checksum = toBase62Checksum(crc32(base));
    return `${base}${checksum}`;
}

/** CRC32-format check; rejects legacy nanoid keys. Not used in the auth path. */
export function validateApiKeyFormat(key: string): boolean {
    if (!key.startsWith(API_KEY_PREFIX)) return false;

    const body = key.slice(API_KEY_PREFIX.length);
    if (body.length < MIN_PAYLOAD_LENGTH + CHECKSUM_LENGTH) return false;
    if (body.length > MAX_PAYLOAD_LENGTH + CHECKSUM_LENGTH) return false;
    if (!/^[0-9A-Za-z]+$/.test(body)) return false;

    const payload = body.slice(0, -CHECKSUM_LENGTH);
    const providedChecksum = body.slice(-CHECKSUM_LENGTH);
    const expectedChecksum = toBase62Checksum(
        crc32(`${API_KEY_PREFIX}${payload}`),
    );
    return providedChecksum === expectedChecksum;
}

/** Mask a full key: first 12 + last 4 + bullets. */
export function maskApiKey(key: string): string {
    if (key.length < DISPLAY_PREFIX_LENGTH + CHECKSUM_LENGTH) return key;
    const head = key.slice(0, DISPLAY_PREFIX_LENGTH);
    const tail = key.slice(-CHECKSUM_LENGTH);
    const middle = "\u2022".repeat(
        key.length - DISPLAY_PREFIX_LENGTH - CHECKSUM_LENGTH,
    );
    return `${head}${middle}${tail}`;
}

export function hashApiKey(apiKey: string): string {
    const key = env.API_TOKEN_HASH_SECRET ?? env.BETTER_AUTH_SECRET;
    if (!key) {
        throw new Error("API key hash secret is not configured");
    }
    return createHmac("sha256", key).update(apiKey).digest("hex");
}

export function getApiKeyPrefix(apiKey: string): string {
    return apiKey.slice(0, DISPLAY_PREFIX_LENGTH);
}

export function isApiKeyActive(
    apiKey: Pick<ApiKeyRow, "expiresAt" | "revokedAt">,
    now = new Date(),
): boolean {
    if (apiKey.revokedAt) return false;
    if (apiKey.expiresAt && apiKey.expiresAt <= now) return false;
    return true;
}

export function normalizeApiKeyScopes(scopes: unknown): ApiKeyScope[] {
    if (!Array.isArray(scopes)) return ["read"];
    const normalized = [...new Set(scopes.filter(isApiKeyScope))];
    return normalized.length > 0 ? normalized : ["read"];
}

/**
 * Whether the request may perform an action needing `scope`.
 *
 * A browser session is the user themselves and is never scope-limited; an
 * API key is limited to exactly what it was issued with.
 */
export function hasApiScope(
    authn: AuthenticatedRequest,
    scope: ApiKeyScope,
): boolean {
    if (authn.via === "session") return true;
    return (authn.scopes ?? []).includes(scope);
}

/** Throw a 403 unless the request carries `scope`. */
export function requireApiScope(
    authn: AuthenticatedRequest,
    scope: ApiKeyScope,
): void {
    if (hasApiScope(authn, scope)) return;
    throw new AppError(
        ErrorCode.FORBIDDEN,
        `This API key does not have the ${scope} scope`,
        403,
        { requiredScope: scope },
    );
}

function getBearerToken(request: Request): string | null {
    const authorization = request.headers.get("authorization");
    if (!authorization) return null;

    const match = authorization.match(/^Bearer\s+(.+)$/i);
    return match?.[1]?.trim() || null;
}

async function assertUserNotSuspended(userId: string, includeEmail = false) {
    const [user] = await db
        .select({
            suspendedAt: users.suspendedAt,
            ...(includeEmail ? { email: users.email } : {}),
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

    if (user?.suspendedAt) {
        throw new AppError(
            ErrorCode.ACCOUNT_SUSPENDED,
            "Account suspended",
            403,
        );
    }
    return user?.email;
}

/**
 * With identity-provider authorization an API key is only as good as its
 * holder's verified access: `use`, renewed by the access verifier at most
 * AUTHZ_VERIFICATION_MAX_AGE after the last verification, independently of
 * the holder's web sign-ins. Refusals are 403 (access withdrawn) or 503
 * (cannot be verified now: the client keeps its data and retries).
 */
async function assertHolderAccess(userId: string): Promise<void> {
    if (!isIdpAuthorization()) return;
    const access = await holderAccess(userId);
    if (access.ok) return;
    if (access.reason === "not-granted" || access.reason === "disabled") {
        throw new AppError(
            ErrorCode.ACCESS_NOT_GRANTED,
            "The key's holder no longer has access to this application",
            403,
        );
    }
    throw new AppError(
        ErrorCode.ACCESS_UNVERIFIABLE,
        "The key holder's access could not be verified right now",
        503,
    );
}

export async function authenticateRequest(
    request: Request,
    { includeUserEmail = false }: { includeUserEmail?: boolean } = {},
): Promise<AuthenticatedRequest | null> {
    const bearerToken = getBearerToken(request);

    if (bearerToken?.startsWith(API_KEY_PREFIX)) {
        const keyHash = hashApiKey(bearerToken);
        const now = new Date();

        const [apiKey] = await db
            .select()
            .from(apiKeys)
            .where(
                and(
                    eq(apiKeys.keyHash, keyHash),
                    isNull(apiKeys.revokedAt),
                    or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, now)),
                ),
            )
            .limit(1);

        if (!apiKey) return null;
        const email = await assertUserNotSuspended(
            apiKey.userId,
            includeUserEmail,
        );
        await assertHolderAccess(apiKey.userId);

        void db
            .update(apiKeys)
            .set({ lastUsedAt: now, updatedAt: now })
            .where(
                and(
                    eq(apiKeys.id, apiKey.id),
                    eq(apiKeys.userId, apiKey.userId),
                ),
            )
            .catch((error) => {
                console.error("Failed to update API key last_used_at:", error);
            });

        return {
            user: { id: apiKey.userId, ...(email ? { email } : {}) },
            via: "api-key",
            apiKeyId: apiKey.id,
            scopes: normalizeApiKeyScopes(apiKey.scopes),
        };
    }

    const session = await auth.api.getSession({
        headers: request.headers,
    });

    if (!session?.user) return null;
    const access = await sessionAccess({
        id: session.session.id,
        userId: session.user.id,
    });
    if (!access.ok) throw sessionRefusalError(access.reason);
    await assertUserNotSuspended(session.user.id);

    return {
        user: {
            id: session.user.id,
            ...(includeUserEmail ? { email: session.user.email } : {}),
        },
        via: "session",
    };
}
