import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/env", () => ({ env: { ADMIN_HOSTNAME: undefined } }));

import { config } from "@/proxy";

/**
 * regression: the middleware matcher previously excluded all `.js`
 * paths from the extension-exclusion list, so /api/int/script.js and
 * /api/int/replay.js (the Rybbit analytics proxy paths) never reached
 * the middleware at all -- skipping both admin-host isolation
 * (decideHostnameGate) and the auth-header stripping for those routes.
 */
describe("proxy middleware matcher", () => {
    const matches = (url: string) =>
        unstable_doesMiddlewareMatch({ config, url });

    it("still matches .js paths under /api/int/ (must stay gated)", () => {
        expect(matches("/api/int/script.js")).toBe(true);
        expect(matches("/api/int/replay.js")).toBe(true);
    });

    it("still excludes real static assets", () => {
        expect(matches("/favicon.ico")).toBe(false);
        expect(matches("/robots.txt")).toBe(false);
        expect(matches("/sitemap.xml")).toBe(false);
        expect(matches("/some/asset.css")).toBe(false);
        expect(matches("/some/asset.png")).toBe(false);
        expect(matches("/_next/static/chunk.js")).toBe(false);
    });

    it("still matches ordinary app/API routes", () => {
        expect(matches("/admin/billing")).toBe(true);
        expect(matches("/api/int/collect")).toBe(true);
        expect(matches("/dashboard")).toBe(true);
    });

    // Next buffers the whole body of any request the proxy runs on, so the
    // upload route must stay outside it. The route gates admin hosts itself.
    it("skips the upload route, and only that route", () => {
        expect(matches("/api/recordings/upload")).toBe(false);
        expect(matches("/api/recordings/uploads")).toBe(true);
        expect(matches("/api/recordings/upload/x")).toBe(true);
        expect(matches("/api/recordings")).toBe(true);
    });

    // The MCP route caps its body before reading it, after the token check.
    it("skips the MCP route, and only that route", () => {
        expect(matches("/api/mcp")).toBe(false);
        expect(matches("/api/mcp/x")).toBe(true);
        expect(matches("/.well-known/oauth-protected-resource/api/mcp")).toBe(
            true,
        );
    });

    // A handoff token is base64url segments joined by dots, so a segment
    // can read "png" or "css"; the generic pattern skips such a path.
    it("matches audio handoff links whatever their token holds", () => {
        for (const token of [
            "ah1.cmVjLTE.b3duZXI.1781510400.c2lnbmF0dXJl",
            "ah1.png.b3duZXI.1781510400.c2lnbmF0dXJl",
            "ah1.cmVjLTE.b3duZXI.1781510400.css",
            "ah1.cmVjLTE.map",
        ]) {
            expect(matches(`/api/audio/handoff/${token}`)).toBe(true);
        }
    });

    // A raw mail may be 36 MB: past 10 MB Next cuts a proxied body off.
    it("skips the two mail ingest routes, and only those", () => {
        expect(matches("/api/internal/mail/precheck")).toBe(false);
        expect(matches("/api/internal/mail/ingest")).toBe(false);
        expect(matches("/api/internal/mail/ingest/x")).toBe(true);
        expect(matches("/api/internal/mail")).toBe(true);
    });
});
