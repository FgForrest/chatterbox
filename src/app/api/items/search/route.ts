import { NextResponse } from "next/server";
import { requireApiSession } from "@/lib/auth-server";
import { userCuratesOrganizationNow } from "@/lib/authz/curator";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { searchChatter } from "@/lib/search/app-search";
import { ContentScanBusy, runContentScan } from "@/lib/search/content-scan";
import { type ItemSearchScope, searchItems } from "@/lib/search/item-search";
import { paletteRateLimit } from "@/lib/search/palette-rate-limit";
import {
    MAX_SEARCH_ITEM_ID_LENGTH,
    MAX_SEARCH_ITEM_IDS,
} from "@/lib/search/types";
import type { RecordingView } from "@/lib/sharing/view";

const MAX_QUERY = 200;
const ITEM_SEARCH_SCOPES = new Set<ItemSearchScope>([
    "title",
    "content",
    "summary",
]);

function parseScopes(value: string | null): ItemSearchScope[] | undefined {
    if (value === null) return undefined;
    const scopes = value.split(",").filter(Boolean);
    if (
        scopes.length === 0 ||
        scopes.some(
            (scope) => !ITEM_SEARCH_SCOPES.has(scope as ItemSearchScope),
        )
    ) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Invalid search scope",
            400,
        );
    }
    return scopes as ItemSearchScope[];
}

function isRecordingView(value: string): value is RecordingView {
    return value === "private" || value === "org" || value === "received";
}

/** Search selected item views with continuation, or return decorated palette hits. */
export const GET = apiHandler(async (request: Request) => {
    const { user } = await requireApiSession(request);
    const { searchParams } = new URL(request.url);
    const query = (searchParams.get("q") ?? "").trim();
    const palette = searchParams.get("mode") === "palette";
    const scopes = palette ? undefined : parseScopes(searchParams.get("scope"));
    const minQuery = !scopes || scopes.includes("content") ? 2 : 1;
    if (query.length < minQuery || query.length > MAX_QUERY) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            `q must be ${minQuery} to ${MAX_QUERY} characters`,
            400,
        );
    }
    const before = searchParams.get("before");
    const searchKey = searchParams.get("searchKey");
    const sequenceParam = searchParams.get("searchSequence");
    const sequence = Number(sequenceParam);
    const itemIds = searchParams.getAll("itemId");
    const invalidOrder =
        (searchKey === null) !== (sequenceParam === null) ||
        (searchKey !== null && !/^[a-z0-9-]{1,80}$/i.test(searchKey)) ||
        (sequenceParam !== null &&
            (!/^\d+$/.test(sequenceParam) ||
                !Number.isSafeInteger(sequence) ||
                sequence < 1));
    if (
        invalidOrder ||
        itemIds.length > MAX_SEARCH_ITEM_IDS ||
        itemIds.some((id) => !id || id.length > MAX_SEARCH_ITEM_ID_LENGTH)
    ) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Invalid search parameters",
            400,
        );
    }
    const order = searchKey === null ? undefined : { key: searchKey, sequence };
    const requestedViews = searchParams.getAll("view");
    const views = requestedViews.filter(isRecordingView);
    if (views.length !== requestedViews.length) {
        throw new AppError(ErrorCode.INVALID_INPUT, "Invalid search view", 400);
    }
    const headers = { "Cache-Control": "private, no-store" };
    try {
        request.signal.throwIfAborted();
        if (palette) {
            return await runContentScan(
                user.id,
                order,
                request.signal,
                async (signal) => {
                    const rateLimitResponse = await paletteRateLimit(
                        user.id,
                        true,
                    );
                    if (rateLimitResponse) return rateLimitResponse;
                    signal.throwIfAborted();
                    const isCurator = await userCuratesOrganizationNow(user.id);
                    const { hits, limited } = await searchChatter(
                        user.id,
                        query,
                        signal,
                        isCurator,
                    );
                    return NextResponse.json(
                        { chatter: hits, limited },
                        { headers },
                    );
                },
            );
        }
        const result = await searchItems({
            viewerUserId: user.id,
            view: views.length > 0 ? views : "private",
            query,
            before: before && before.length <= 512 ? before : null,
            scopes,
            itemIds: itemIds.length > 0 ? itemIds : undefined,
            order,
            signal: request.signal,
        });
        return NextResponse.json(result, { headers });
    } catch (error) {
        if (
            request.signal.aborted ||
            (error instanceof DOMException && error.name === "AbortError")
        )
            return new NextResponse(null, { status: 499, headers });
        if (error instanceof ContentScanBusy)
            return new NextResponse(null, {
                status: 429,
                headers: {
                    ...headers,
                    "Retry-After": "1",
                    "X-Search-Busy": "1",
                },
            });
        throw error;
    }
});
