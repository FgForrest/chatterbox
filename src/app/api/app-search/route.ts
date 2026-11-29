import { NextResponse } from "next/server";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { searchApp } from "@/lib/search/app-search";
import { ContentScanBusy, runContentScan } from "@/lib/search/content-scan";
import { paletteRateLimit } from "@/lib/search/palette-rate-limit";
import { requireTaskViewer } from "@/lib/tasks/route-helpers";

const SCOPES = ["chatter", "almanac", "tasks", "all", "almanac-tasks"] as const;

/** Search the requested sections of the signed-in palette. */
export const GET = apiHandler(async (request) => {
    const viewer = await requireTaskViewer(request);
    const params = new URL(request.url).searchParams;
    const requestedScope = params.get("scope") ?? "chatter";
    const scope = SCOPES.find((scope) => scope === requestedScope);
    const query = (params.get("q") ?? "").trim();
    if (!scope || query.length > 200 || query.length === 1) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Invalid search scope or query",
            400,
        );
    }
    if (request.signal.aborted) return new NextResponse(null, { status: 499 });
    const includesChatter = scope === "all" || scope === "chatter";
    const search = async (signal: AbortSignal) => {
        const rateLimitResponse = await paletteRateLimit(
            viewer.userId,
            includesChatter,
        );
        if (rateLimitResponse) return rateLimitResponse;
        signal.throwIfAborted();
        return NextResponse.json(
            await searchApp(viewer, scope, query, signal),
            { headers: { "Cache-Control": "private, no-store" } },
        );
    };
    try {
        return includesChatter
            ? await runContentScan(
                  viewer.userId,
                  undefined,
                  request.signal,
                  search,
              )
            : await search(request.signal);
    } catch (error) {
        if (
            request.signal.aborted ||
            (error instanceof DOMException && error.name === "AbortError")
        )
            return new NextResponse(null, { status: 499 });
        if (error instanceof ContentScanBusy)
            return new NextResponse(null, {
                status: 429,
                headers: {
                    "Cache-Control": "private, no-store",
                    "Retry-After": "1",
                    "X-Search-Busy": "1",
                },
            });
        throw error;
    }
});
