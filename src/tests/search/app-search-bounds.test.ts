import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    list: vi.fn(),
    knowledge: vi.fn(),
    rows: vi.fn(),
    items: vi.fn(),
}));
vi.mock("@/lib/identity/factory", () => ({ isIdpAuthorization: () => false }));
vi.mock("@/db", () => ({
    db: {
        select: () => ({
            from: () => ({
                where: () => ({ orderBy: () => ({ limit: mocks.rows }) }),
            }),
        }),
    },
}));
vi.mock("@/lib/tasks/tasks", () => ({ listCallerTasks: mocks.list }));
vi.mock("@/lib/knowledge/knowledge-loader", () => ({
    knowledgeView: mocks.knowledge,
}));
vi.mock("@/lib/knowledge/vocabulary", () => ({
    vocabularyVisibleTo: async () => ({ entityTypes: [] }),
}));
vi.mock("@/lib/org/config", () => ({
    getOrgUserId: async () => null,
    isOrgScopeVisible: () => false,
}));
vi.mock("@/lib/mail/redact", () => ({ secretAddressMasker: vi.fn() }));
vi.mock("@/lib/encryption/fields", () => ({
    decryptText: (text: string) => text,
}));
vi.mock("@/lib/search/item-search", () => ({
    foldForSearch: (text: string) => text.toLowerCase(),
    searchItemPage: mocks.items,
}));

import { searchApp, searchTasks } from "@/lib/search/app-search";
import type { TaskViewer } from "@/lib/tasks/access";

const viewer: TaskViewer = {
    userId: "alice",
    orgUserId: null,
    emailHash: "hash",
    isOrg: false,
    isCurator: false,
};
const tasks = Array.from({ length: 100 }, (_, index) => ({
    id: `task-${index}`,
    text: "Matching task",
    dueDate: null,
    createdAt: "2026-10-19T12:00:00Z",
    recording: { id: "source", title: "Recording", view: "private" },
}));

beforeEach(() => {
    vi.clearAllMocks();
    mocks.list.mockResolvedValue(tasks);
    mocks.rows.mockResolvedValue(
        Array.from({ length: 50 }, (_, index) => ({
            id: `item-${index}`,
            userId: "alice",
            title: "Matching item",
            kind: "audio",
        })),
    );
    mocks.knowledge.mockResolvedValue({
        items: Array.from({ length: 51 }, (_, index) => ({
            id: `person-${index}`,
            kind: "person",
            name: "Matching person",
            typeKey: "person",
            scope: "personal",
            description: null,
            names: [],
        })),
    });
    mocks.items.mockResolvedValue({
        hits: Array.from({ length: 50 }, (_, index) => ({
            id: `item-${index}`,
            matches: { private: null },
        })),
        complete: false,
        continueBefore: "older",
    });
});
afterEach(() => vi.restoreAllMocks());

describe("app search bounds", () => {
    it("stops task pagination at the deadline even without matches", async () => {
        let now = 0;
        vi.spyOn(Date, "now").mockImplementation(() => now);
        mocks.list.mockImplementation(async () => {
            now += 3000;
            return tasks;
        });
        const result = await searchTasks(viewer, "unmatched");
        expect(result).toEqual({ hits: [], limited: true });
        expect(mocks.list).toHaveBeenCalledTimes(2);
    });
    it("stops an aborted task scan before the next query", async () => {
        const controller = new AbortController();
        mocks.list.mockImplementation(async () => {
            controller.abort();
            return tasks;
        });
        await expect(
            searchTasks(viewer, "unmatched", controller.signal),
        ).rejects.toMatchObject({ name: "AbortError" });
        expect(mocks.list).toHaveBeenCalledOnce();
    });
    it("does no work for an already aborted search", async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(
            searchApp(viewer, "all", "Matching", controller.signal),
        ).rejects.toMatchObject({ name: "AbortError" });
        expect(mocks.list).not.toHaveBeenCalled();
        expect(mocks.rows).not.toHaveBeenCalled();
        expect(mocks.knowledge).not.toHaveBeenCalled();
    });
    it("keeps Chatter work tracked when another section fails", async () => {
        const finished = Promise.withResolvers<{
            hits: [];
            complete: true;
            continueBefore: null;
        }>();
        const started = Promise.withResolvers<void>();
        const error = new Error("Almanac failed");
        mocks.items.mockImplementationOnce(() => {
            started.resolve();
            return finished.promise;
        });
        mocks.knowledge.mockRejectedValueOnce(error);
        const settled = vi.fn();
        const search = searchApp(viewer, "all", "needle").catch(settled);
        await started.promise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(settled).not.toHaveBeenCalled();
        finished.resolve({ hits: [], complete: true, continueBefore: null });
        await search;
        expect(settled).toHaveBeenCalledWith(error);
    });
    it("continues through empty pages and past a partial hit within the Chatter deadline", async () => {
        vi.spyOn(performance, "now").mockReturnValue(0);
        for (let page = 1; page <= 6; page++) {
            mocks.items.mockResolvedValueOnce({
                hits: [],
                complete: false,
                continueBefore: String(page),
            });
        }
        mocks.items
            .mockResolvedValueOnce({
                hits: [{ id: "item-0", matches: { private: "needle" } }],
                complete: false,
                continueBefore: "7",
            })
            .mockResolvedValueOnce({
                hits: [],
                complete: true,
                continueBefore: null,
            });
        const result = await searchApp(viewer, "chatter", "needle");
        expect(result.chatter.map(({ id, snippet }) => [id, snippet])).toEqual([
            ["item-0", "needle"],
        ]);
        expect(result.limited).toBe(false);
        expect(
            mocks.items.mock.calls.map(([options]) => [
                options.before,
                options.maxResults,
            ]),
        ).toEqual([
            [null, 50],
            ["1", 50],
            ["2", 50],
            ["3", 50],
            ["4", 50],
            ["5", 50],
            ["6", 50],
            ["7", 49],
        ]);
    });
    it("returns the last finished Chatter page's hits when the deadline passes", async () => {
        let now = 0;
        vi.spyOn(performance, "now").mockImplementation(() => now);
        mocks.items.mockImplementation(async ({ before }) => {
            now += 400;
            return {
                hits:
                    before === "3"
                        ? [{ id: "item-0", matches: { private: "needle" } }]
                        : [],
                complete: false,
                continueBefore: String(Number(before) + 1),
            };
        });
        const result = await searchApp(viewer, "chatter", "needle");
        expect(result.chatter.map(({ id, snippet }) => [id, snippet])).toEqual([
            ["item-0", "needle"],
        ]);
        expect(result.limited).toBe(true);
        expect(mocks.items).toHaveBeenCalledTimes(4);
    });
    it("stops paging once the Chatter section fills", async () => {
        const result = await searchApp(viewer, "chatter", "Matching");
        expect(result.chatter).toHaveLength(50);
        expect(result.limited).toBe(true);
        expect(mocks.items).toHaveBeenCalledOnce();
    });
    it.each([
        "chatter",
        "almanac",
        "tasks",
    ] as const)("reports limits only after typing in %s", async (scope) => {
        const recent = await searchApp(viewer, scope, "");
        expect(recent[scope]).toHaveLength(50);
        expect(recent.limited).toBe(false);
        expect((await searchApp(viewer, scope, "Matching")).limited).toBe(true);
    });
});
