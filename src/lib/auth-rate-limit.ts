import { ErrorCode } from "@/lib/errors";
import {
    consumeRateLimitBucket,
    getClientIp,
    type RateLimitResult,
} from "@/lib/rate-limit";

const WINDOW_MS = 60_000;
const EMAIL_DELIVERY_LIMIT = { limit: 3, windowMs: WINDOW_MS };
const SENSITIVE_ACTION_IP_LIMIT = { ipLimit: 3, ipWindowMs: 10_000 };

interface AuthRateRule {
    ipLimit: number;
    ipWindowMs?: number;
    emailLimit?: { limit: number; windowMs: number };
    accountLimit?: { limit: number; windowMs: number };
}

/** Keyed by the better-auth endpoint path (the part after `/api/auth`). */
const RULES: Record<string, AuthRateRule> = {
    "/sign-in/email": {
        ipLimit: 10,
        accountLimit: { limit: 20, windowMs: 15 * WINDOW_MS },
    },
    "/sign-in/social": SENSITIVE_ACTION_IP_LIMIT,
    "/sign-up/email": { ipLimit: 5 },
    "/change-password": SENSITIVE_ACTION_IP_LIMIT,
    "/change-email": SENSITIVE_ACTION_IP_LIMIT,
    "/request-password-reset": { ipLimit: 5, emailLimit: EMAIL_DELIVERY_LIMIT },
    "/reset-password": { ipLimit: 5 },
    "/send-verification-email": {
        ipLimit: 5,
        emailLimit: EMAIL_DELIVERY_LIMIT,
    },
};

function authPath(request: Request): string {
    const { pathname } = new URL(request.url);
    const marker = "/api/auth";
    const index = pathname.indexOf(marker);
    const authRelativePath =
        index === -1 ? pathname : pathname.slice(index + marker.length);

    try {
        return decodeURIComponent(authRelativePath)
            .replace(/\\/g, "/")
            .replace(/\/{2,}/g, "/");
    } catch {
        return authRelativePath;
    }
}

async function readEmail(request: Request): Promise<string | null> {
    // Clone so better-auth still gets an unconsumed body downstream.
    try {
        const copy = request.clone();
        const mediaType = request.headers
            .get("content-type")
            ?.split(";", 1)[0]
            ?.trim()
            .toLowerCase();
        const body: unknown =
            mediaType === "application/x-www-form-urlencoded"
                ? Object.fromEntries(await copy.formData())
                : await copy.json();
        if (
            body &&
            typeof body === "object" &&
            "email" in body &&
            typeof body.email === "string"
        ) {
            return body.email.trim().toLowerCase() || null;
        }
    } catch {
        // Malformed/empty body -- let better-auth reject it; no email bucket.
    }
    return null;
}

function tooManyRequests(
    result: RateLimitResult,
    code: ErrorCode = ErrorCode.RATE_LIMITED,
): Response {
    const retryAfter = Math.max(
        1,
        Math.ceil((result.resetAt.getTime() - Date.now()) / 1000),
    );

    const text =
        code === ErrorCode.SIGN_IN_TEMPORARILY_LOCKED
            ? "Your account is temporarily locked due to too many login attempts. Try again later."
            : `Too many attempts. Please wait ${retryAfter}s and try again.`;
    return Response.json(
        {
            // `error` is the app's standard envelope field (AppErrorJSON); a
            // direct API client expecting `{ error, code }` reads it. `message`
            // is kept so better-auth's better-fetch surfaces it as
            // `result.error.message` in the auth forms.
            error: text,
            message: text,
            code,
        },
        {
            status: 429,
            headers: {
                "Retry-After": retryAfter.toString(),
                "X-RateLimit-Limit": result.limit.toString(),
                "X-RateLimit-Remaining": result.remaining.toString(),
                "X-RateLimit-Reset": Math.ceil(
                    result.resetAt.getTime() / 1000,
                ).toString(),
            },
        },
    );
}

/**
 * Enforce auth rate limits through the shared DB-backed bucket store.
 * Password reset requests and verification email resends also use
 * per-address buckets across IPs; email sign-in uses a bucket per address
 * and client IP, refused with `SIGN_IN_TEMPORARILY_LOCKED`. Returns a 429
 * `Response` when a limit is exceeded, or `null` to let the request through.
 */
export async function enforceAuthRateLimit(
    request: Request,
): Promise<Response | null> {
    const path = authPath(request);
    const rule = RULES[path];
    if (!rule) return null;

    const clientIp = getClientIp(request);
    // A shared "unknown" IP bucket would let one client lock out everyone.
    if (clientIp !== "unknown") {
        const ipResult = await consumeRateLimitBucket(
            `auth:ip:${path}:${clientIp}`,
            { limit: rule.ipLimit, windowMs: rule.ipWindowMs ?? WINDOW_MS },
        );
        if (!ipResult.allowed) return tooManyRequests(ipResult);
    }

    if (!rule.emailLimit && !rule.accountLimit) return null;
    const email = await readEmail(request);
    if (!email) return null;

    if (rule.emailLimit) {
        const emailResult = await consumeRateLimitBucket(
            `auth:email:${path}:${email}`,
            rule.emailLimit,
        );
        if (!emailResult.allowed) return tooManyRequests(emailResult);
    }

    if (rule.accountLimit) {
        // Without a trusted IP this is one bucket per address, so guessing stays capped.
        const accountResult = await consumeRateLimitBucket(
            `auth:account:${path}:${email}:${clientIp}`,
            rule.accountLimit,
        );
        if (!accountResult.allowed) {
            return tooManyRequests(
                accountResult,
                ErrorCode.SIGN_IN_TEMPORARILY_LOCKED,
            );
        }
    }

    return null;
}
