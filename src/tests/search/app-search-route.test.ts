import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/app-search/route";
import { GET as GET_ITEMS } from "@/app/api/items/search/route";
import { AppError, ErrorCode } from "@/lib/errors";
import { ContentScanBusy, runContentScan } from "@/lib/search/content-scan";

const mocks = vi.hoisted(() => ({
    viewer: vi.fn(),
    search: vi.fn(),
    bucket: vi.fn(),
    chatter: vi.fn(),
    curator: vi.fn(),
    session: vi.fn(),
    items: vi.fn(),
}));
vi.mock("@/lib/tasks/route-helpers", () => ({
    requireTaskViewer: mocks.viewer,
}));
vi.mock("@/lib/rate-limit", () => ({ consumeRateLimitBucket: mocks.bucket }));
vi.mock("@/lib/search/app-search", () => ({
    searchApp: mocks.search,
    searchChatter: mocks.chatter,
}));
vi.mock("@/lib/auth-server", () => ({ requireApiSession: mocks.session }));
vi.mock("@/lib/authz/curator", () => ({
    userCuratesOrganizationNow: mocks.curator,
}));
vi.mock("@/lib/search/item-search", () => ({ searchItems: mocks.items }));
vi.mock("@/lib/posthog-server", () => ({ captureServerException: vi.fn() }));

const viewer = {
    userId: "alice",
    orgUserId: null,
    emailHash: "hash",
    isOrg: false,
    isCurator: false,
};
const results = { chatter: [], almanac: [], tasks: [], limited: false };

async function withOccupiedScanSlots(check: () => Promise<void>) {
    const unsettled = Promise.withResolvers<void>();
    const active = Array.from({ length: 2 }, () =>
        runContentScan(
            viewer.userId,
            undefined,
            undefined,
            () => unsettled.promise,
        ),
    );
    try {
        await check();
    } finally {
        unsettled.resolve();
        await Promise.all(active);
    }
}

beforeEach(() => {
    vi.clearAllMocks();
    mocks.viewer.mockResolvedValue(viewer);
    mocks.session.mockResolvedValue({ user: { id: viewer.userId } });
    mocks.curator.mockResolvedValue(false);
    mocks.chatter.mockResolvedValue({ hits: [], limited: false });
    mocks.items.mockResolvedValue({
        hits: [],
        scanned: 0,
        complete: true,
        continueBefore: null,
    });
    mocks.search.mockResolvedValue(results);
    mocks.bucket.mockResolvedValue({ allowed: true });
});

describe("GET /api/app-search", () => {
    it.each([
        "chatter",
        "almanac",
        "tasks",
        "all",
        "almanac-tasks",
    ])("passes the authenticated viewer and %s scope", async (scope) => {
        const request = new Request(
            `http://localhost/api/app-search?scope=${scope}&q=%20hello%20`,
        );
        const response = await GET(request);
        expect(mocks.viewer).toHaveBeenCalledWith(request);
        expect(mocks.search).toHaveBeenCalledWith(
            viewer,
            scope,
            "hello",
            scope === "chatter" || scope === "all"
                ? expect.any(AbortSignal)
                : request.signal,
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        expect(await response.json()).toEqual(results);
    });
    it("defaults to Chatter and accepts an empty query for recent results", async () => {
        await GET(new Request("http://localhost/api/app-search"));
        expect(mocks.search).toHaveBeenCalledWith(
            viewer,
            "chatter",
            "",
            expect.any(AbortSignal),
        );
    });
    it.each([
        "scope=private",
        "q=x",
        "q=%20x%20",
        `q=${"x".repeat(201)}`,
    ])("rejects invalid input: %s", async (query) => {
        const response = await GET(
            new Request(`http://localhost/api/app-search?${query}`),
        );
        expect(response.status).toBe(400);
        expect(mocks.search).not.toHaveBeenCalled();
    });
    it("limits decrypting searches per user and returns Retry-After", async () => {
        mocks.bucket.mockResolvedValue({
            allowed: false,
            resetAt: new Date(Date.now() + 30_000),
        });
        const response = await GET(
            new Request("http://localhost/api/app-search?q=hello"),
        );
        expect(response.status).toBe(429);
        expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        expect(mocks.bucket).toHaveBeenCalledWith("app-search:alice", {
            limit: 10,
            windowMs: 60_000,
        });
        expect(mocks.search).not.toHaveBeenCalled();
    });
    it.each([
        "chatter",
        "all",
    ])("returns a busy 429 without consuming a token for %s", async (scope) => {
        await withOccupiedScanSlots(async () => {
            const response = await GET(
                new Request(
                    `http://localhost/api/app-search?scope=${scope}&q=hello`,
                ),
            );
            expect(response.status).toBe(429);
            expect(response.headers.get("Retry-After")).toBe("1");
            expect(response.headers.get("X-Search-Busy")).toBe("1");
            expect(response.headers.get("Cache-Control")).toBe(
                "private, no-store",
            );
            expect(mocks.bucket).not.toHaveBeenCalled();
            expect(mocks.search).not.toHaveBeenCalled();
        });
    });
    it("requires a signed-in, authorized viewer", async () => {
        mocks.viewer.mockRejectedValue(
            new AppError(ErrorCode.AUTH_SESSION_MISSING, "Unauthorized", 401),
        );
        expect(
            (
                await GET(
                    new Request("http://localhost/api/app-search?scope=all"),
                )
            ).status,
        ).toBe(401);
        expect(mocks.search).not.toHaveBeenCalled();
    });
});

describe("GET /api/items/search", () => {
    it("requires a signed-in user", async () => {
        mocks.session.mockRejectedValueOnce(
            new AppError(ErrorCode.AUTH_SESSION_MISSING, "Unauthorized", 401),
        );
        const response = await GET_ITEMS(
            new Request("http://localhost/api/items/search?q=hello"),
        );
        expect(response.status).toBe(401);
        expect(mocks.items).not.toHaveBeenCalled();
    });

    it.each([
        "mode=palette",
        "scope=content",
    ])("enforces the two-character content floor in %s", async (params) => {
        const request = new Request(
            `http://localhost/api/items/search?${params}&q=x`,
        );
        expect((await GET_ITEMS(request)).status).toBe(400);
        expect(mocks.chatter).not.toHaveBeenCalled();
        expect(mocks.items).not.toHaveBeenCalled();
    });

    it("uses the existing Chatter rate limit in palette mode", async () => {
        mocks.bucket.mockResolvedValue({
            allowed: false,
            resetAt: new Date(Date.now() + 30_000),
        });
        const response = await GET_ITEMS(
            new Request(
                "http://localhost/api/items/search?mode=palette&q=hello",
            ),
        );
        expect(response.status).toBe(429);
        expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        expect(mocks.bucket).toHaveBeenCalledWith("app-search:alice", {
            limit: 10,
            windowMs: 60_000,
        });
        expect(mocks.chatter).not.toHaveBeenCalled();
    });

    it("passes the exact list views and request signal through to the scan", async () => {
        const request = new Request(
            "http://localhost/api/items/search?view=org&view=received&q=hello&scope=content&itemId=one&itemId=two&searchKey=list-1&searchSequence=23",
        );
        expect((await GET_ITEMS(request)).status).toBe(200);
        expect(mocks.items).toHaveBeenCalledWith(
            expect.objectContaining({
                view: ["org", "received"],
                query: "hello",
                scopes: ["content"],
                itemIds: ["one", "two"],
                order: { key: "list-1", sequence: 23 },
                signal: request.signal,
            }),
        );
    });

    it.each([
        "searchKey=list-1",
        "searchSequence=1",
        "searchKey=list-1&searchSequence=0",
        "searchKey=list-1&searchSequence=9007199254740992",
        "searchKey=list-1&searchSequence=1e5",
    ])("rejects invalid request ordering: %s", async (params) => {
        const request = new Request(
            `http://localhost/api/items/search?q=hello&${params}`,
        );
        expect((await GET_ITEMS(request)).status).toBe(400);
        expect(mocks.items).not.toHaveBeenCalled();
    });

    it("returns a retryable 429 when the user's scan slots are occupied", async () => {
        mocks.items.mockRejectedValueOnce(new ContentScanBusy());
        const request = new Request(
            "http://localhost/api/items/search?q=hello",
        );
        const response = await GET_ITEMS(request);
        expect(response.status).toBe(429);
        expect(response.headers.get("Retry-After")).toBe("1");
        expect(response.headers.get("X-Search-Busy")).toBe("1");
    });

    it("returns a busy 429 in palette mode without consuming a token", async () => {
        await withOccupiedScanSlots(async () => {
            const response = await GET_ITEMS(
                new Request(
                    "http://localhost/api/items/search?mode=palette&q=hello",
                ),
            );
            expect(response.status).toBe(429);
            expect(response.headers.get("Retry-After")).toBe("1");
            expect(response.headers.get("X-Search-Busy")).toBe("1");
            expect(response.headers.get("Cache-Control")).toBe(
                "private, no-store",
            );
            expect(mocks.bucket).not.toHaveBeenCalled();
            expect(mocks.chatter).not.toHaveBeenCalled();
        });
    });

    it("treats a superseded scan as a canceled request", async () => {
        mocks.items.mockRejectedValueOnce(
            new DOMException("Aborted", "AbortError"),
        );
        const request = new Request(
            "http://localhost/api/items/search?view=private&q=hello&scope=content",
        );
        expect((await GET_ITEMS(request)).status).toBe(499);
    });
});
