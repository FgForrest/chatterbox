import { NextResponse } from "next/server";
import { ErrorCode } from "@/lib/errors";
import { consumeRateLimitBucket } from "@/lib/rate-limit";

/** Keep each branch of the palette within its per-user search budget. */
export async function paletteRateLimit(
    userId: string,
    includesChatter: boolean,
) {
    const prefix = includesChatter ? "app-search" : "app-search:almanac-tasks";
    const bucket = await consumeRateLimitBucket(`${prefix}:${userId}`, {
        limit: 10,
        windowMs: 60_000,
    });
    if (bucket.allowed) return null;
    const retryAfter = Math.max(
        1,
        Math.ceil((bucket.resetAt.getTime() - Date.now()) / 1000),
    );
    return NextResponse.json(
        { error: "Rate limit exceeded", code: ErrorCode.RATE_LIMITED },
        {
            status: 429,
            headers: {
                "Cache-Control": "private, no-store",
                "Retry-After": String(retryAfter),
            },
        },
    );
}
