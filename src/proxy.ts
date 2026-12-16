import { type NextRequest, NextResponse } from "next/server";
import { LOGIN_RETURN_PATH_HEADER } from "@/lib/auth/return-path";
import { env } from "@/lib/env";
import { decideHostnameGate, isAdminPath } from "@/lib/hosted/hostname-gate";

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

function gatedResponse(request: NextRequest): NextResponse {
    const { pathname } = request.nextUrl;
    const adminPath = isAdminPath(pathname);
    if (adminPath && (!env.IS_HOSTED || !env.ADMIN_EMAILS.length)) {
        return new NextResponse(null, { status: 404 });
    }

    /* ── hostname gate (admin host isolation) ── */
    const requestHostname = (request.headers.get("host") ?? "")
        .split(":")[0]
        .toLowerCase();

    const decision = decideHostnameGate({
        requestHostname,
        pathname,
        adminHostname: env.ADMIN_HOSTNAME,
    });

    switch (decision.kind) {
        case "not-found":
            return new NextResponse(null, { status: 404 });
        case "redirect":
            return NextResponse.redirect(new URL(decision.to, request.url));
        case "next":
            break;
    }

    /* ── Rybbit analytics proxy: strip auth headers ── */
    if (pathname.startsWith("/api/int/")) {
        const headers = new Headers(request.headers);
        headers.delete("cookie");
        headers.delete("authorization");
        return NextResponse.next({ request: { headers } });
    }

    if (pathname.startsWith("/api/")) return NextResponse.next();

    const headers = new Headers(request.headers);
    headers.set(
        LOGIN_RETURN_PATH_HEADER,
        `${pathname}${request.nextUrl.search}`,
    );
    if (adminPath) {
        /* ── Admin: expose pathname to server components ── */
        headers.set("x-pathname", pathname);
    }
    return NextResponse.next({ request: { headers } });
}

export function proxy(request: NextRequest) {
    return withSecurityHeaders(
        gatedResponse(request),
        request.nextUrl.pathname,
    );
}

export const config = {
    // NOTE: "js" is deliberately NOT in this extension exclusion list.
    // /api/int/script.js and /api/int/replay.js (the Rybbit analytics
    // proxy paths) must still hit this middleware -- excluding .js would
    // skip both the admin-host isolation gate and the auth-header
    // stripping below for those routes.
    //
    // The upload, MCP, internal mail, and recorder screenshot/complete routes are excluded
    // because Next buffers the whole request body in memory for any route the
    // proxy runs on (and cuts it off past 10 MB): video uploads run to
    // gigabytes, /api/mcp bounds its body only after the caller's token
    // passed, and a raw mail may be 36 MB. Each route applies the admin-host
    // gate itself.
    //
    // Audio handoff links are matched on their own: their token can hold
    // ".png." or end in ".css", which the generic pattern below skips.
    matcher: [
        "/admin/:path*",
        "/api/audio/handoff/:path*",
        "/((?!api/recordings/upload$|api/mcp$|api/internal/mail/precheck$|api/internal/mail/ingest$|api/v1/recording-sessions/[^/]+/(?:complete|screenshots/[^/]+)/?$|_next/static|_next/image|favicon\\.ico|robots\\.txt|sitemap\\.xml|.*\\.(?:png|jpg|jpeg|gif|svg|webp|ico|css|woff|woff2|ttf|otf|map)).*)",
    ],
};
