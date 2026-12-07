import { verifyPassword } from "better-auth/crypto";
import { and, eq } from "drizzle-orm";
import { headers as nextHeaders } from "next/headers";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { accounts } from "@/db/schema";
import { auth } from "@/lib/auth";
import { env } from "@/lib/env";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import {
    ADMIN_ELEVATED_COOKIE,
    signElevatedCookie,
} from "@/lib/hosted/admin/elevated-cookie";
import { isAdminEmail } from "@/lib/hosted/admin/guard";
import {
    clientIpFromHeaders,
    ipMatchesAllowlist,
} from "@/lib/hosted/admin/ip-allowlist";
import {
    assertRateLimitAllowed,
    consumeRateLimitBucket,
} from "@/lib/rate-limit";

/** Verify the current admin's password and elevate their current session. */
export const POST = apiHandler(async (request: Request) => {
    if (!env.IS_HOSTED || !env.ADMIN_EMAILS.length) {
        throw new AppError(ErrorCode.NOT_FOUND, "Not found", 404);
    }

    const hdrs = await nextHeaders();
    if (env.ADMIN_IP_ALLOWLIST.length > 0) {
        const ip = clientIpFromHeaders(hdrs);
        if (!ipMatchesAllowlist(ip, env.ADMIN_IP_ALLOWLIST)) {
            throw new AppError(ErrorCode.NOT_FOUND, "Not found", 404);
        }
    }

    const session = await auth.api.getSession({ headers: hdrs });
    if (
        session?.user?.emailVerified !== true ||
        !isAdminEmail(session.user.email)
    ) {
        throw new AppError(ErrorCode.NOT_FOUND, "Not found", 404);
    }

    let body: unknown;
    try {
        body = await request.json();
    } catch {
        return NextResponse.json({ error: "invalid_body" }, { status: 400 });
    }
    const password =
        body && typeof body === "object" && "password" in body
            ? body.password
            : undefined;
    if (typeof password !== "string" || password.length === 0) {
        return NextResponse.json(
            { error: "password_required" },
            { status: 400 },
        );
    }

    assertRateLimitAllowed(
        await consumeRateLimitBucket(`admin:reauth:user:${session.user.id}`, {
            limit: 5,
            windowMs: 10 * 60 * 1000,
        }),
    );

    // Verifying the stored hash keeps elevation bound to the existing session.
    const [credAccount] = await db
        .select({ password: accounts.password })
        .from(accounts)
        .where(
            and(
                eq(accounts.userId, session.user.id),
                eq(accounts.providerId, "credential"),
            ),
        )
        .limit(1);

    if (!credAccount?.password) {
        return NextResponse.json(
            { error: "invalid_password" },
            { status: 401 },
        );
    }

    const ok = await verifyPassword({
        hash: credAccount.password,
        password,
    });
    if (!ok) {
        return NextResponse.json(
            { error: "invalid_password" },
            { status: 401 },
        );
    }

    const cookie = signElevatedCookie(session.user.id, session.session.id);
    const ttlSec = env.ADMIN_REAUTH_TTL_MINUTES * 60;
    const res = NextResponse.json({ ok: true });
    res.cookies.set({
        name: ADMIN_ELEVATED_COOKIE,
        value: cookie,
        httpOnly: true,
        secure: env.IS_HOSTED || process.env.NODE_ENV === "production",
        sameSite: "strict",
        // Both /admin and /api/admin need the elevation cookie.
        path: "/",
        maxAge: ttlSec,
    });
    return res;
});
