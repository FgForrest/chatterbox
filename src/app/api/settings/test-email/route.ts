import { NextResponse } from "next/server";
import { z } from "zod";
import { requireApiSession } from "@/lib/auth-server";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { normalizeLocale } from "@/lib/i18n/config";
import { sendTestEmail } from "@/lib/notifications/email";
import {
    assertRateLimitAllowed,
    consumeRateLimitBucket,
} from "@/lib/rate-limit";

const TEST_EMAIL_WINDOW_MS = 60 * 60_000;
const emailSchema = z.email();

export const POST = apiHandler(async (request: Request) => {
    const session = await requireApiSession(request);

    // Tolerate malformed / null bodies: an unparseable JSON body is a
    // client input bug (400), not a server bug (500). Without the catch,
    // request.json() throws SyntaxError and apiHandler maps it to
    // INTERNAL_ERROR / 500.
    const body = (await request.json().catch(() => null)) as {
        email?: unknown;
    } | null;
    const email = body?.email;
    const trimmedEmail = typeof email === "string" ? email.trim() : "";

    if (!trimmedEmail) {
        throw new AppError(
            ErrorCode.MISSING_REQUIRED_FIELD,
            "Email address is required",
            400,
            { field: "email" },
        );
    }

    if (!emailSchema.safeParse(trimmedEmail).success) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Invalid email address",
            400,
            { field: "email" },
        );
    }

    assertRateLimitAllowed(
        await consumeRateLimitBucket(
            `settings:test-email:user:${session.user.id}`,
            { limit: 5, windowMs: TEST_EMAIL_WINDOW_MS },
        ),
    );
    assertRateLimitAllowed(
        await consumeRateLimitBucket(
            `settings:test-email:target:${trimmedEmail.toLowerCase()}`,
            { limit: 3, windowMs: TEST_EMAIL_WINDOW_MS },
        ),
    );

    // Send test email — sendTestEmail throws on failure; mapErrorToAppError
    // (SMTP* branches) converts the message to the right code/status.
    await sendTestEmail(trimmedEmail, normalizeLocale(session.user.uiLocale));

    return NextResponse.json({ success: true });
});
