import { type NextRequest, NextResponse } from "next/server";
import { LOGIN_RETURN_PATH_HEADER } from "@/lib/auth/return-path";
import { env } from "@/lib/env";

function withSecurityHeaders(response: NextResponse, pathname: string) {
    if (env.APP_URL?.startsWith("https://")) {
        response.headers.set("Strict-Transport-Security", "max-age=31536000");
    }
    if (!pathname.startsWith("/api/")) {
        response.headers.set(
            "Content-Security-Policy",
            "frame-ancestors 'self'",
        );
    }
    return response;
}

function withReturnPath(request: NextRequest): NextResponse {
    const { pathname } = request.nextUrl;
    if (pathname.startsWith("/api/")) return NextResponse.next();

    const headers = new Headers(request.headers);
    headers.set(
        LOGIN_RETURN_PATH_HEADER,
        `${pathname}${request.nextUrl.search}`,
    );
    return NextResponse.next({ request: { headers } });
}

export function proxy(request: NextRequest) {
    return withSecurityHeaders(
        withReturnPath(request),
        request.nextUrl.pathname,
    );
}

export const config = {
    // The upload, MCP, internal mail, and recorder screenshot/complete routes are excluded
    // because Next buffers the whole request body in memory for any route the
    // proxy runs on (and cuts it off past 10 MB): video uploads run to
    // gigabytes, /api/mcp bounds its body only after the caller's token
    // passed, and a raw mail may be 36 MB.
    //
    // Audio handoff links are matched on their own: their token can hold
    // ".png." or end in ".css", which the generic pattern below skips.
    matcher: [
        "/api/audio/handoff/:path*",
        "/((?!api/recordings/upload$|api/mcp$|api/internal/mail/precheck$|api/internal/mail/ingest$|api/v1/recording-sessions/[^/]+/(?:complete|screenshots/[^/]+)/?$|_next/static|_next/image|favicon\\.ico|robots\\.txt|sitemap\\.xml|.*\\.(?:png|jpg|jpeg|gif|svg|webp|ico|css|woff|woff2|ttf|otf|map)).*)",
    ],
};
