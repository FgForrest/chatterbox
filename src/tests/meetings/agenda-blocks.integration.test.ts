import { and, eq } from "drizzle-orm";
import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import { z } from "zod";
import { PATCH as decideDraft } from "@/app/api/meetings/[id]/suggestions/[sid]/route";
import { POST as acceptDraft } from "@/app/api/meetings/[id]/suggestions/accept-all/route";
import { GET as recorderDetail } from "@/app/api/v1/recorder/agendas/[id]/route";
import { db } from "@/db";
import {
    agendaSuggestionUsesRecording,
    cancelAgendaSuggestionsForRecordingInTx,
} from "@/db/queries/agenda-suggestions";
import {
    agendaPoints,
    agendaSuggestions,
    agendaTasks,
    asyncJobs,
    chatterItems,
    itemShares,
    meetingAgendas,
    people,
    recordingFolderAssignments,
    recordingFolders,
    recordingTasks,
    users,
} from "@/db/schema";
import { requireApiSession } from "@/lib/auth-server";
import {
    decryptText,
    encryptText,
    isEncryptedJsonField,
    isEncryptedText,
} from "@/lib/encryption/fields";
import { ErrorCode } from "@/lib/errors";
import { collectArchivedMeetings } from "@/lib/export/meetings";
import { lookupHash } from "@/lib/knowledge/lookup-hash";
import type { McpCaller } from "@/lib/mcp/caller";
import { MEETING_TOOLS } from "@/lib/mcp/tools/meetings";
import type {
    BlockDraftLine,
    BlockDraftSuggestion,
} from "@/lib/meetings/block-draft";
import { AGENDA_TASK_POSITION_COMPACTION_BOUND } from "@/lib/meetings/positions";
import { restoreMeetings } from "@/lib/meetings/restore";
import * as meetingService from "@/lib/meetings/service";
import {
    acceptAllBlockSuggestions,
    acceptBlockSuggestion,
    addPoint,
    changeAgendaTask,
    changePoint,
    decideSuggestion,
    getMeeting,
    patchMeeting,
    prepareMeeting,
    replaceBlockSuggestionsInTx,
} from "@/lib/meetings/service";
import { insertRecordings } from "@/tests/integration/items";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const holder = vi.hoisted(() => ({
    current: null as Record<PropertyKey, unknown> | null,
}));
vi.mock("@/db", () => ({
    db: new Proxy(
        {},
        {
            get(_target, key) {
                const value = holder.current?.[key];
                return typeof value === "function"
                    ? value.bind(holder.current)
                    : value;
            },
        },
    ),
}));
vi.mock("@/lib/env", () => ({
    env: {
        ENCRYPTION_KEY:
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        BETTER_AUTH_SECRET: "agenda-blocks-test",
        AUTHZ_MODE: "local",
        SELF_HOST_MODE: "shared",
        APP_URL: "https://example.com",
    },
}));
vi.mock("@/lib/org/config", () => ({
    getOrgUserId: async () => "org",
    isOrgAccount: async (id: string) => id === "org",
    isOrgScopeVisible: () => true,
    isOrgScopeEnabled: () => true,
    assertOrgScopeWritable: () => undefined,
    assertNotOrgAccount: async () => undefined,
}));
vi.mock("@/lib/authz/curator", () => ({
    userCuratesOrganizationNow: async (id: string) => id === "org",
    actsForOrganization: async () => false,
}));
vi.mock("@/lib/auth-server", () => ({ requireApiSession: vi.fn() }));
vi.mock("@/lib/events/personal", () => ({
    notifyLibraryChanged: vi.fn().mockResolvedValue(undefined),
    notifyPersonShareChanged: async () => undefined,
}));
vi.mock("@/lib/meetings/suggestions-provider", () => ({
    agendaSuggestionsAvailability: async () => ({
        available: false,
        reason: null,
    }),
}));
vi.mock("@/lib/recording-sessions/route-gate", () => ({
    gateRecordingSessionRequest: async () => ({
        authn: { user: { id: "owner" } },
    }),
}));

const databaseUrl = getTestDatabaseUrl();
const at = new Date("2026-11-03T10:00:00Z");
const next = new Date("2026-11-04T10:00:00Z");
const stale = { statusCode: 409, code: ErrorCode.STALE_AGENDA_SUGGESTION };
const pointLine = (
    key: string,
    group: "delivered" | "discuss" = "discuss",
    itemIds: string[] = [],
): BlockDraftLine => ({
    key,
    kind: "point",
    text: key,
    group,
    sources: { itemIds, taskIds: [] },
});
const taskLine = (taskId: string): BlockDraftLine => ({
    key: taskId,
    kind: "task",
    taskId,
});
const block = (
    title: string,
    order: number,
    ...lines: BlockDraftLine[]
): BlockDraftSuggestion => ({ title, payload: { v: 1, order, lines } });
const caller = (mail = false): McpCaller => ({
    kind: "user",
    userId: "owner",
    email: "owner@example.com",
    subject: "owner",
    clientId: "test",
    orgUserId: "org",
    roles: new Set(
        mail
            ? ["tasks:read", "tasks:write", "mail:read"]
            : ["tasks:read", "tasks:write"],
    ),
});

describe.skipIf(!databaseUrl)("agenda block drafts (PostgreSQL)", () => {
    let database: TestPostgresDatabase;

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            databaseUrl ?? "",
            "agenda_blocks",
        );
        holder.current = database.db as unknown as Record<PropertyKey, unknown>;
    }, 120000);

    afterAll(async () => {
        holder.current = null;
        await database?.dispose();
    }, 60000);

    beforeEach(async () => {
        await db.delete(users);
        await db.insert(users).values(
            ["owner", "other", "org"].map((id) => ({
                id,
                name: id,
                email: `${id}@example.com`,
                role: id === "org" ? ("org" as const) : ("user" as const),
            })),
        );
        await db.insert(recordingFolders).values(
            [
                {
                    id: "private-root",
                    userId: "owner",
                    kind: "private" as const,
                },
                {
                    id: "private-folder",
                    userId: "owner",
                    parentId: "private-root",
                },
                { id: "org-folder", userId: "org" },
                { id: "restricted-folder", userId: "org", restrictedAt: at },
            ].map((folder) => ({
                ...folder,
                name: encryptText(folder.id),
                nameHash: lookupHash(folder.id),
            })),
        );
        await db.insert(chatterItems).values({
            id: "meeting",
            userId: "owner",
            kind: "meeting",
            title: encryptText("Planning"),
            occurredAt: next,
        });
        await db.insert(meetingAgendas).values({
            id: "agenda",
            userId: "owner",
            meetingItemId: "meeting",
            plannedStart: next,
            timeSet: true,
        });
        await file("meeting", "private-folder");
    });

    async function file(itemId: string, folderId: string, withheld = false) {
        await db
            .insert(recordingFolderAssignments)
            .values({ itemId, userId: "owner", folderId, withheld });
    }

    async function source(id: string, folderId?: string) {
        await insertRecordings(database.db, {
            id,
            userId: "owner",
            filename: encryptText(id),
            startTime: at,
            endTime: at,
            duration: 0,
            filesize: 1,
            fileMd5: "a".repeat(32),
            storageType: "local",
            storagePath: `${id}.ogg`,
            deviceSn: "test",
            plaudFileId: id,
            plaudVersion: "1",
        });
        if (folderId)
            await file(id, folderId, folderId === "restricted-folder");
    }

    async function task(
        id: string,
        itemId: string,
        status: "open" | "done" | "dropped" = "open",
    ) {
        await db.insert(recordingTasks).values({
            id,
            itemId,
            userId: "owner",
            createdByUserId: "owner",
            status,
            source: "manual",
            text: encryptText(`Task ${id}`),
        });
    }

    async function share(...itemIds: string[]) {
        await db.insert(itemShares).values(
            itemIds.map((itemId) => ({
                itemId,
                userId: "owner",
                receiverUserId: "other",
                state: "accepted" as const,
            })),
        );
    }

    async function detail(
        userId = "owner",
        agendaId = "agenda",
        web = true,
        service = false,
    ) {
        const result = await getMeeting(
            userId,
            agendaId,
            undefined,
            web,
            service,
        );
        if (result.unchanged) throw new Error("Missing agenda detail");
        return result;
    }

    async function replace(...blocks: BlockDraftSuggestion[]) {
        await db.transaction(async (tx) => {
            const [agenda] = await tx
                .select()
                .from(meetingAgendas)
                .where(
                    and(
                        eq(meetingAgendas.id, "agenda"),
                        eq(meetingAgendas.userId, "owner"),
                    ),
                )
                .for("update");
            await replaceBlockSuggestionsInTx(tx, agenda, blocks, "owner");
        });
        return db
            .select()
            .from(agendaSuggestions)
            .where(
                and(
                    eq(agendaSuggestions.agendaId, "agenda"),
                    eq(agendaSuggestions.state, "open"),
                ),
            );
    }

    async function mcp(
        name: string,
        input: Record<string, unknown> = {},
        principal = caller(),
    ) {
        const tool = MEETING_TOOLS.find((entry) => entry.name === name);
        if (!tool) throw new Error("Tool missing");
        return tool.run(
            { caller: principal, touched: [] },
            z
                .object(tool.input(principal))
                .parse({ meetingId: "agenda", ...input }),
        );
    }

    it("replaces only open block rows, encrypts content and bumps once", async () => {
        const rows = await replace(
            block("Added", 0),
            block("Dismissed", 1),
            block("Old", 2),
        );
        const getId = (title: string) => {
            const row = rows.find((row) => decryptText(row.text) === title);
            if (!row) throw new Error("Missing suggestion");
            return row.id;
        };
        await decideSuggestion("owner", "agenda", getId("Added"), "added");
        await decideSuggestion(
            "owner",
            "agenda",
            getId("Dismissed"),
            "dismissed",
        );
        const before = await detail();
        await source("source");
        await task("review", "source");
        const [current] = await replace(
            block(
                "New",
                0,
                pointLine("Line", "discuss", ["source"]),
                taskLine("review"),
            ),
        );
        expect(current).toMatchObject({
            kind: "block",
            sources: { itemIds: ["source"], taskIds: ["review"] },
            createdByUserId: "owner",
        });
        expect(isEncryptedText(current.text)).toBe(true);
        expect(isEncryptedJsonField(current.payload)).toBe(true);
        expect(JSON.stringify(current)).not.toContain("Line");
        const after = await detail();
        expect(after.version).toBe(before.version + 1);
        expect(
            after.suggestions.map(({ text, state }) => [text, state]),
        ).toEqual(
            expect.arrayContaining([
                ["Added", "added"],
                ["Dismissed", "dismissed"],
                ["New", "open"],
            ]),
        );
        expect(after.suggestions).toHaveLength(3);
        expect(
            after.suggestions.find(({ id }) => id === current.id),
        ).toMatchObject({
            block: {
                order: 0,
                lines: [
                    pointLine("Line", "discuss", ["source"]),
                    taskLine("review"),
                ],
            },
        });
        expect(after.suggestions.every((row) => !("payload" in row))).toBe(
            true,
        );
    });

    it("matches and cancels recording-sourced drafts even when they cite only a task", async () => {
        await source("source");
        await task("review", "source");
        await replace(
            block("Task source", 0, taskLine("review")),
            block("No source", 1, pointLine("Discuss")),
        );
        await db.insert(asyncJobs).values({
            id: "draft-job",
            userId: "owner",
            kind: "agenda.suggestions",
            subjectId: "agenda",
        });
        const matches = await db.transaction(async (tx) => {
            await cancelAgendaSuggestionsForRecordingInTx(
                tx,
                "owner",
                "source",
            );
            return tx
                .select({ text: agendaSuggestions.text })
                .from(agendaSuggestions)
                .where(
                    and(
                        eq(agendaSuggestions.agendaId, "agenda"),
                        agendaSuggestionUsesRecording(tx, "owner", "source"),
                    ),
                );
        });
        expect(matches.map(({ text }) => decryptText(text))).toEqual([
            "Task source",
        ]);
        expect(
            await db.select({ status: asyncJobs.status }).from(asyncJobs),
        ).toEqual([{ status: "failed" }]);
    });

    it("accepts a whole block with grouped points, live task metadata and attribution", async () => {
        await source("source");
        await task("open", "source");
        await task("done", "source", "done");
        await db.insert(people).values({
            id: "assignee",
            userId: "owner",
            displayName: encryptText("Jitka Dvořáková"),
        });
        await db
            .update(recordingTasks)
            .set({ assigneePersonId: "assignee", dueDate: "2026-11-05" })
            .where(eq(recordingTasks.id, "open"));
        const draft = block(
            "Launch",
            0,
            pointLine("Discuss timeline", "discuss", ["source"]),
            taskLine("done"),
            pointLine("Delivered designs", "delivered", ["source"]),
            taskLine("open"),
            pointLine("Discuss review"),
        );
        draft.payload.window = {
            since: at.toISOString(),
            until: next.toISOString(),
            predecessorItemId: "source",
        };
        const [suggestion] = await replace(draft);
        const before = await detail();
        expect(before.suggestions[0].block?.window).toEqual(
            draft.payload.window,
        );
        expect(before.suggestionTasks).toContainEqual(
            expect.objectContaining({
                id: "open",
                text: "Task open",
                status: "open",
                assignee: { personId: "assignee", name: "Jitka Dvořáková" },
                dueDate: "2026-11-05",
            }),
        );
        const nonWeb = await detail("owner", "agenda", false);
        expect(nonWeb).not.toHaveProperty("suggestionTasks");
        expect(JSON.stringify(nonWeb.suggestions)).not.toContain("Jitka");
        expect(JSON.stringify(nonWeb.suggestions)).not.toContain("Task open");

        await acceptBlockSuggestion("owner", "agenda", suggestion.id);
        const after = await detail();
        const [root] = after.pointTree;
        expect(after.version).toBe(before.version + 1);
        expect(root).toMatchObject({
            text: "Launch",
            origin: "ai",
            groupKey: null,
            authorUserId: "owner",
            updatedByUserId: "owner",
            children: [
                {
                    text: "Delivered designs",
                    groupKey: "delivered",
                    origin: "ai",
                },
                { text: "Discuss timeline", groupKey: "discuss", origin: "ai" },
                { text: "Discuss review", groupKey: "discuss", origin: "ai" },
            ],
        });
        const [savedRoot] = await db
            .select()
            .from(agendaPoints)
            .where(eq(agendaPoints.id, root.id));
        expect(savedRoot.sources).toEqual({
            itemIds: ["source"],
            taskIds: ["done", "open"],
        });
        expect(isEncryptedText(savedRoot.text)).toBe(true);
        expect(after.tasks).toMatchObject([
            {
                id: "done",
                blockPointId: root.id,
                blockPosition: 0,
                agendaOrigin: "draft",
                status: "done",
            },
            {
                id: "open",
                blockPointId: root.id,
                blockPosition: 1,
                agendaOrigin: "draft",
                status: "open",
            },
        ]);
        expect(
            after.taskGroups
                .flatMap(({ tasks }) => tasks.map(({ id }) => id))
                .sort(),
        ).toEqual(["done", "open"]);
        expect(after.suggestions[0].state).toBe("added");
        const [agenda] = await db
            .select()
            .from(meetingAgendas)
            .where(eq(meetingAgendas.id, "agenda"));
        expect(agenda.calendarSnapshot).toMatchObject({
            editorUserIds: ["owner"],
        });
        await acceptBlockSuggestion("owner", "agenda", suggestion.id);
        expect((await detail()).version).toBe(after.version);
    });

    it("validates the requested keys and refuses a title with a missing unselected source", async () => {
        await source("keep");
        await task("missing-task", "keep");
        const [suggestion] = await replace(
            block(
                "Selected",
                0,
                pointLine("Missing source", "delivered", ["missing"]),
                pointLine("Keep line", "discuss", ["keep"]),
                taskLine("missing-task"),
            ),
        );
        await db
            .delete(recordingTasks)
            .where(eq(recordingTasks.id, "missing-task"));
        const before = await detail();
        await expect(
            acceptBlockSuggestion("owner", "agenda", suggestion.id, {
                lineKeys: ["unknown"],
            }),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect((await detail()).version).toBe(before.version);
        await expect(
            acceptBlockSuggestion("owner", "agenda", suggestion.id, {
                lineKeys: ["Keep line"],
            }),
        ).rejects.toMatchObject(stale);
        expect((await detail()).pointTree).toEqual([]);
    });

    it.each([
        { lineKeys: ["Audio line"] },
        { lineKeys: [] },
    ])("keeps mail provenance on a title with selection $lineKeys", async ({
        lineKeys,
    }) => {
        await source("audio");
        await db.insert(chatterItems).values({
            id: "mail",
            userId: "owner",
            kind: "mail",
            title: encryptText("Mail"),
            occurredAt: at,
        });
        const [suggestion] = await replace(
            block(
                "Shared topic title",
                0,
                pointLine("Mail line", "delivered", ["mail"]),
                pointLine("Audio line", "discuss", ["audio"]),
            ),
        );
        await acceptBlockSuggestion("owner", "agenda", suggestion.id, {
            lineKeys,
        });
        const points = await db
            .select()
            .from(agendaPoints)
            .where(eq(agendaPoints.agendaId, "agenda"));
        expect(
            points.find((point) => point.parentId === null)?.sources,
        ).toEqual(suggestion.sources);
        expect(
            points
                .filter((point) => point.parentId !== null)
                .map((point) => point.sources),
        ).toEqual(lineKeys.length ? [{ itemIds: ["audio"], taskIds: [] }] : []);
        expect(JSON.stringify(await mcp("get_meeting"))).not.toContain(
            "Shared topic title",
        );
        expect(
            JSON.stringify(await mcp("get_meeting", {}, caller(true))),
        ).toContain("Shared topic title");
    });

    it("accepts all open blocks in payload order with one agenda revision", async () => {
        await addPoint("owner", "agenda", { text: "Existing", position: 100 });
        await replace(
            block("Third", 2, pointLine("Third line")),
            block("First", 0),
            block("Second", 1, pointLine("Second line")),
        );
        const before = await detail();
        await acceptAllBlockSuggestions("owner", "agenda");
        const after = await detail();
        expect(after.pointTree.map(({ text }) => text)).toEqual([
            "Existing",
            "First",
            "Second",
            "Third",
        ]);
        expect(after.version).toBe(before.version + 1);
        expect(after.suggestions.map(({ state }) => state)).toEqual([
            "added",
            "added",
            "added",
        ]);
        await acceptAllBlockSuggestions("owner", "agenda");
        expect((await detail()).version).toBe(after.version);
    });

    it("validates and applies per-block selections through the batch route", async () => {
        vi.mocked(requireApiSession).mockResolvedValue({
            user: { id: "owner" },
        } as Awaited<ReturnType<typeof requireApiSession>>);
        const [second, first, leftOpen] = await replace(
            block("Second", 1, pointLine("Skip this")),
            block("First", 0, pointLine("Keep this"), pointLine("Skip that")),
            block("Left open", 2, pointLine("Another line")),
        );
        const post = (body?: unknown) =>
            acceptDraft(
                new Request(
                    "https://example.com/api/meetings/agenda/suggestions/accept-all",
                    {
                        method: "POST",
                        body: body === undefined ? "" : JSON.stringify(body),
                    },
                ),
                { params: Promise.resolve({ id: "agenda" }) },
            );
        const before = await detail();
        const selected = [
            { id: second.id, lineKeys: [] },
            { id: first.id, lineKeys: ["Keep this"] },
        ];
        for (const body of [
            { blocks: [{ id: first.id }] },
            { blocks: [selected[0], selected[0]] },
            {
                blocks: [
                    { ...selected[1], lineKeys: ["unknown"] },
                    selected[0],
                ],
            },
        ]) {
            expect((await post(body)).status).toBe(400);
        }
        const staleReply = await post({
            blocks: [...selected, { id: "replaced", lineKeys: [] }],
        });
        expect(staleReply.status).toBe(409);
        expect(await staleReply.json()).toMatchObject({
            code: ErrorCode.STALE_AGENDA_SUGGESTION,
        });
        expect(await detail()).toMatchObject({
            points: [],
            version: before.version,
        });
        const accepted = await post({ blocks: selected });
        expect(accepted.status).toBe(200);
        expect(await accepted.json()).toMatchObject({
            agenda: { version: before.version + 1, suggestionTasks: [] },
        });
        const after = await detail();
        expect(after.version).toBe(before.version + 1);
        expect(after.pointTree).toMatchObject([
            { text: "First", children: [{ text: "Keep this" }] },
            { text: "Second", children: [] },
        ]);
        expect(
            after.suggestions.find(({ id }) => id === leftOpen.id)?.state,
        ).toBe("open");
        expect((await post()).status).toBe(200);
        expect((await detail()).pointTree.at(-1)).toMatchObject({
            text: "Left open",
            children: [{ text: "Another line" }],
        });
    });

    describe("existing points", () => {
        const arranged = (
            suggestion: BlockDraftSuggestion,
            payload: Partial<BlockDraftSuggestion["payload"]>,
        ): BlockDraftSuggestion => ({
            title: payload.rootPointId ? null : suggestion.title,
            payload: { ...suggestion.payload, ...payload },
        });
        const texts = async (userId = "owner") =>
            (await detail(userId)).pointTree.map(({ text, children }) => [
                text,
                ...children.map((child) => child.text),
            ]);

        async function outline() {
            const holidays = await addPoint("owner", "agenda", {
                text: "Holidays",
            });
            const budget = await addPoint("owner", "agenda", {
                text: "Budget",
            });
            const testing = await addPoint("owner", "agenda", {
                text: "Testing",
            });
            await addPoint("owner", "agenda", {
                text: "Who tests",
                parentId: testing.id,
            });
            await changePoint("owner", "agenda", testing.id, {
                note: "Ask first",
                discussed: true,
                version: testing.version,
            });
            await replace(
                arranged(block("", 0, pointLine("Raise it")), {
                    rootPointId: budget.id,
                }),
                arranged(block("Release", 1, pointLine("Migration done")), {
                    pointIds: [testing.id],
                }),
            );
            return { holidays, budget, testing };
        }

        it("arranges them with the whole draft and keeps their content", async () => {
            const { testing } = await outline();
            const before = await detail();
            expect(
                before.suggestions.map(({ text, block }) => [
                    text,
                    block?.pointIds,
                ]),
            ).toEqual(
                expect.arrayContaining([
                    ["Budget", undefined],
                    ["Release", [testing.id]],
                ]),
            );
            await acceptAllBlockSuggestions("owner", "agenda", undefined, {
                arrange: true,
            });
            expect(await texts()).toEqual([
                ["Holidays"],
                ["Budget", "Raise it"],
                ["Release", "Migration done", "Testing"],
            ]);
            const after = await detail();
            expect(after.version).toBe(before.version + 1);
            const old = before.points.find(({ id }) => id === testing.id);
            const moved = after.points.find(({ id }) => id === testing.id);
            expect(moved).toMatchObject({
                text: "Testing",
                note: "Ask first",
                origin: "manual",
                discussedAt: old?.discussedAt,
                authorUserId: "owner",
                version: (old?.version ?? 0) + 1,
            });
            expect(
                after.points.find(({ text }) => text === "Who tests"),
            ).toMatchObject({ parentId: testing.id });
        });

        it("moves none of them unless asked, and then only the chosen ones", async () => {
            const { testing } = await outline();
            const open = (await detail()).suggestions;
            const release = open.find(({ text }) => text === "Release");
            await acceptBlockSuggestion(
                "owner",
                "agenda",
                release?.id ?? "",
                { pointIds: [] },
                { arrange: true },
            );
            await acceptAllBlockSuggestions("owner", "agenda");
            expect(await texts()).toEqual([
                ["Holidays"],
                ["Budget", "Raise it"],
                ["Testing", "Who tests"],
                ["Release", "Migration done"],
            ]);
            expect(
                (await detail()).points.find(({ id }) => id === testing.id),
            ).toMatchObject({ parentId: null });
        });

        it("adds a single block without reordering the point it builds on", async () => {
            await outline();
            const budget = (await detail()).suggestions.find(
                ({ text }) => text === "Budget",
            );
            await decideSuggestion(
                "owner",
                "agenda",
                budget?.id ?? "",
                "added",
                {
                    arrange: true,
                },
            );
            expect(await texts()).toEqual([
                ["Holidays"],
                ["Budget", "Raise it"],
                ["Testing", "Who tests"],
            ]);
        });

        it("skips a block whose point is gone, and refuses it when chosen", async () => {
            const { budget } = await outline();
            const open = (await detail()).suggestions;
            const chosen = open.find(({ text }) => text === "Budget");
            await changePoint(
                "owner",
                "agenda",
                budget.id,
                { version: budget.version },
                true,
            );
            expect(
                (await detail()).suggestions.map(({ text }) => text),
            ).toEqual(["Release"]);
            await expect(
                decideSuggestion("owner", "agenda", chosen?.id ?? "", "added"),
            ).rejects.toMatchObject(stale);
            await acceptAllBlockSuggestions("owner", "agenda", undefined, {
                arrange: true,
            });
            expect(await texts()).toEqual([
                ["Holidays"],
                ["Release", "Migration done", "Testing"],
            ]);
        });

        it("leaves a colleague's points alone for someone who cannot manage", async () => {
            await outline();
            await share("meeting");
            const own = await addPoint("other", "agenda", { text: "Mine" });
            const theirs = (await detail()).points.find(
                ({ text }) => text === "Testing",
            );
            await replace(
                arranged(block("Topic", 0, pointLine("Line")), {
                    pointIds: [own.id, theirs?.id ?? ""],
                }),
            );
            expect(
                (await detail("other")).suggestions[0].block?.pointIds,
            ).toEqual([own.id]);
            await acceptAllBlockSuggestions("other", "agenda", undefined, {
                arrange: true,
            });
            expect(await texts("other")).toEqual([
                ["Holidays"],
                ["Budget"],
                ["Testing", "Who tests"],
                ["Topic", "Line", "Mine"],
            ]);
        });

        it("keeps a moved point visible to a viewer who cannot see its block", async () => {
            await outline();
            await share("meeting");
            await source("private-audio", "private-folder");
            await task("private-task", "private-audio");
            const testing = (await detail()).points.find(
                ({ text }) => text === "Testing",
            );
            await replace(
                arranged(block("Hidden topic", 0, taskLine("private-task")), {
                    pointIds: [testing?.id ?? ""],
                }),
            );
            await acceptAllBlockSuggestions("owner", "agenda", undefined, {
                arrange: true,
            });
            expect(await texts("other")).not.toContainEqual(["Hidden topic"]);
            expect(await texts("other")).toContainEqual([
                "Testing",
                "Who tests",
            ]);
        });

        it("places tasks after the ones the existing block already holds", async () => {
            await source("audio", "private-folder");
            await task("first", "audio");
            await task("second", "audio");
            await replace(block("Topic", 0, taskLine("first")));
            await acceptAllBlockSuggestions("owner", "agenda");
            const root = (await detail()).pointTree[0];
            await replace(
                arranged(block("", 0, taskLine("second")), {
                    rootPointId: root.id,
                }),
            );
            await acceptAllBlockSuggestions("owner", "agenda");
            expect(
                (await detail()).tasks.map(
                    ({ id, blockPointId, blockPosition }) => [
                        id,
                        blockPointId,
                        blockPosition,
                    ],
                ),
            ).toEqual([
                ["first", root.id, 0],
                ["second", root.id, 1],
            ]);
        });

        it("keeps a block that only groups points open until they may move", async () => {
            const { budget, testing } = await outline();
            const grouping = arranged(block("Money", 0), {
                pointIds: [budget.id],
            });
            await replace(grouping, block("Other", 1, pointLine("Line")));
            const id = (await detail()).suggestions.find(
                ({ text }) => text === "Money",
            )?.id;
            await expect(
                decideSuggestion("owner", "agenda", id ?? "", "added"),
            ).rejects.toMatchObject({ statusCode: 400 });
            await acceptAllBlockSuggestions("owner", "agenda");
            expect(
                (await detail()).suggestions.find(
                    (suggestion) => suggestion.id === id,
                )?.state,
            ).toBe("open");
            await expect(
                acceptBlockSuggestion(
                    "owner",
                    "agenda",
                    id ?? "",
                    { pointIds: [testing.id] },
                    { arrange: true },
                ),
            ).rejects.toMatchObject({ statusCode: 400 });
            await decideSuggestion("owner", "agenda", id ?? "", "added", {
                arrange: true,
            });
            expect(await texts()).toContainEqual(["Money", "Budget"]);

            await replace(
                arranged(block("Title only", 0), { pointIds: [testing.id] }),
            );
            const last = (await detail()).suggestions.find(
                ({ state }) => state === "open",
            );
            await acceptBlockSuggestion(
                "owner",
                "agenda",
                last?.id ?? "",
                { lineKeys: [], pointIds: [] },
                { arrange: true },
            );
            expect(await texts()).toContainEqual(["Title only"]);
            expect(await texts()).toContainEqual(["Testing", "Who tests"]);
        });

        it("hides a title written from a point its viewer may not see", async () => {
            const { budget } = await outline();
            await share("meeting");
            await source("private-audio", "private-folder");
            await task("private-task", "private-audio");
            await replace({
                ...arranged(block("Private topic", 0), {
                    pointIds: [budget.id],
                }),
                titleSources: { itemIds: [], taskIds: ["private-task"] },
            });
            expect((await detail("other")).suggestions).toEqual([]);
            await acceptAllBlockSuggestions("owner", "agenda", undefined, {
                arrange: true,
            });
            expect(await texts()).toContainEqual(["Private topic", "Budget"]);
            const seen = await texts("other");
            expect(seen).toHaveLength(3);
            expect(seen).toEqual(
                expect.arrayContaining([
                    ["Holidays"],
                    ["Budget"],
                    ["Testing", "Who tests"],
                ]),
            );
        });

        it("reorders what a viewer sees around a block hidden from them", async () => {
            await share("meeting");
            await source("private-audio", "private-folder");
            await task("private-task", "private-audio");
            const moved = [
                await addPoint("other", "agenda", { text: "A" }),
                await addPoint("other", "agenda", { text: "B" }),
            ];
            const first = await addPoint("other", "agenda", { text: "First" });
            await addPoint("other", "agenda", { text: "Last" });
            await replace(
                arranged(block("Hidden", 0, taskLine("private-task")), {
                    pointIds: moved.map(({ id }) => id),
                }),
            );
            await acceptAllBlockSuggestions("owner", "agenda", undefined, {
                arrange: true,
            });
            const seen = await detail("other");
            const order = [...seen.pointTree].map(({ text }) => text);
            expect([...order].sort()).toEqual(["A", "B", "First", "Last"]);
            const point = (text: string) => {
                const found = seen.points.find((entry) => entry.text === text);
                if (!found) throw new Error(`Missing ${text}`);
                return found;
            };
            expect(point("A")).toMatchObject({
                parentId: null,
                inHiddenBlock: true,
            });
            await changePoint("other", "agenda", first.id, {
                parentId: null,
                siblingIndex: order.length - 1,
                version: point("First").version,
            });
            expect((await texts()).map(([text]) => text)).toEqual([
                "Last",
                "First",
                "Hidden",
            ]);
            await expect(
                changePoint("other", "agenda", point("A").id, {
                    parentId: null,
                    siblingIndex: 0,
                    version: point("A").version,
                }),
            ).rejects.toMatchObject({ statusCode: 403 });
        });

        it("lets an MCP caller without mail reorder around a hidden block", async () => {
            await share("meeting");
            await source("private-audio", "private-folder");
            await task("private-task", "private-audio");
            await db.insert(chatterItems).values({
                id: "mail",
                userId: "owner",
                kind: "mail",
                title: encryptText("Mail"),
                occurredAt: at,
            });
            const first = await addPoint("other", "agenda", { text: "A" });
            const second = await addPoint("other", "agenda", { text: "C" });
            const mail = await addPoint("other", "agenda", { text: "Mail" });
            await db
                .update(agendaPoints)
                .set({ sources: { itemIds: ["mail"], taskIds: [] } })
                .where(eq(agendaPoints.id, mail.id));
            const inside = await addPoint("other", "agenda", { text: "P" });
            await replace(
                arranged(block("Hidden", 0, taskLine("private-task")), {
                    pointIds: [inside.id],
                }),
            );
            await acceptAllBlockSuggestions("owner", "agenda", undefined, {
                arrange: true,
            });
            const seen = (await detail("other")).pointTree.map(
                ({ text }) => text,
            );
            await mcp(
                "edit_agenda",
                {
                    operations: [
                        {
                            action: "update_point",
                            pointId: second.id,
                            version: second.version,
                            siblingIndex: seen.indexOf("A"),
                        },
                    ],
                },
                Object.assign(caller(), { userId: "other" }),
            );
            expect((await texts()).map(([text]) => text)).toEqual([
                "C",
                first.text,
                "Mail",
                "Hidden",
            ]);
        });

        it("adds the visible draft over MCP when another block is hidden", async () => {
            await share("meeting");
            await source("private-audio", "private-folder");
            await task("private-task", "private-audio");
            await replace(
                block("Hidden", 0, taskLine("private-task")),
                block("Seen", 1, pointLine("Line")),
            );
            await mcp(
                "edit_agenda",
                { operations: [{ action: "add_draft" }] },
                Object.assign(caller(true), {
                    userId: "other",
                    email: "other@example.com",
                }),
            );
            expect(await texts()).toEqual([["Seen", "Line"]]);
        });

        it("takes the arrangement through both routes", async () => {
            vi.mocked(requireApiSession).mockResolvedValue({
                user: { id: "owner" },
            } as Awaited<ReturnType<typeof requireApiSession>>);
            const { testing } = await outline();
            const open = (await detail()).suggestions;
            const id = (text: string) =>
                open.find((entry) => entry.text === text)?.id ?? "";
            const single = await decideDraft(
                new Request("https://example.com/", {
                    method: "PATCH",
                    body: JSON.stringify({
                        state: "added",
                        lineKeys: [],
                        pointIds: [testing.id],
                        arrange: true,
                    }),
                }),
                {
                    params: Promise.resolve({
                        id: "agenda",
                        sid: id("Release"),
                    }),
                },
            );
            expect(single.status).toBe(200);
            const batch = await acceptDraft(
                new Request("https://example.com/", {
                    method: "POST",
                    body: JSON.stringify({
                        blocks: [
                            { id: id("Budget"), lineKeys: [], pointIds: [] },
                        ],
                        arrange: true,
                    }),
                }),
                { params: Promise.resolve({ id: "agenda" }) },
            );
            expect(batch.status).toBe(200);
            expect(await texts()).toEqual([
                ["Holidays"],
                ["Release", "Testing"],
                ["Budget"],
            ]);
        });

        it("adds the draft over MCP and moves points only when asked", async () => {
            await outline();
            await mcp("edit_agenda", { operations: [{ action: "add_draft" }] });
            expect(await texts()).toEqual([
                ["Holidays"],
                ["Budget", "Raise it"],
                ["Testing", "Who tests"],
                ["Release", "Migration done"],
            ]);
            const testing = (await detail()).points.find(
                ({ text }) => text === "Testing",
            );
            await replace(
                arranged(block("Quality", 0, pointLine("Plan")), {
                    pointIds: [testing?.id ?? ""],
                }),
            );
            await mcp("edit_agenda", {
                operations: [{ action: "add_draft", arrange: true }],
            });
            expect(await texts()).toContainEqual([
                "Quality",
                "Plan",
                "Testing",
            ]);
        });

        it("keeps mail-derived points out of an MCP caller's arrangement", async () => {
            const { budget, testing } = await outline();
            await db.insert(chatterItems).values({
                id: "mail",
                userId: "owner",
                kind: "mail",
                title: encryptText("Mail"),
                occurredAt: at,
            });
            const child = (await detail()).points.find(
                ({ parentId }) => parentId === testing.id,
            );
            for (const id of [budget.id, child?.id ?? ""])
                await db
                    .update(agendaPoints)
                    .set({ sources: { itemIds: ["mail"], taskIds: [] } })
                    .where(eq(agendaPoints.id, id));
            expect(await mcp("get_meeting")).toMatchObject({
                meeting: {
                    suggestions: [{ text: "Release", block: { pointIds: [] } }],
                },
            });
            await mcp("edit_agenda", {
                operations: [{ action: "add_draft", arrange: true }],
            });
            expect(await texts()).toEqual([
                ["Holidays"],
                ["Budget"],
                ["Testing", "Who tests"],
                ["Release", "Migration done"],
            ]);
            await mcp(
                "edit_agenda",
                { operations: [{ action: "add_draft", arrange: true }] },
                caller(true),
            );
            expect(await texts()).toEqual([
                ["Holidays"],
                ["Testing", "Who tests"],
                ["Release", "Migration done"],
                ["Budget", "Raise it"],
            ]);
        });
    });

    it("applies a single block selection through the existing suggestion route", async () => {
        vi.mocked(requireApiSession).mockResolvedValue({
            user: { id: "owner" },
        } as Awaited<ReturnType<typeof requireApiSession>>);
        const [chosen] = await replace(
            block("Block", 0, pointLine("Keep this"), pointLine("Skip this")),
        );
        const response = await decideDraft(
            new Request(
                `https://example.com/api/meetings/agenda/suggestions/${chosen.id}`,
                {
                    method: "PATCH",
                    body: JSON.stringify({
                        state: "added",
                        lineKeys: ["Keep this"],
                    }),
                },
            ),
            { params: Promise.resolve({ id: "agenda", sid: chosen.id }) },
        );
        expect(response.status).toBe(200);
        expect((await detail()).pointTree).toMatchObject([
            { text: "Block", children: [{ text: "Keep this" }] },
        ]);
    });

    const oversizedLineKeys = Array.from(
        { length: 101 },
        (_, index) => `line-${index}`,
    );

    it.each([
        {
            field: "blocks",
            handler: acceptDraft,
            method: "POST",
            sid: "accept-all",
            body: {
                blocks: Array.from({ length: 101 }, (_, index) => ({
                    id: `block-${index}`,
                    lineKeys: [],
                })),
            },
        },
        {
            field: "lineKeys in a batch block",
            handler: acceptDraft,
            method: "POST",
            sid: "accept-all",
            body: { blocks: [{ id: "block", lineKeys: oversizedLineKeys }] },
        },
        {
            field: "lineKeys on a single block",
            handler: decideDraft,
            method: "PATCH",
            sid: "block",
            body: { state: "added", lineKeys: oversizedLineKeys },
        },
    ])("rejects 101 entries for $field before calling the acceptance service", async ({
        handler,
        method,
        sid,
        body,
    }) => {
        vi.mocked(requireApiSession).mockResolvedValue({
            user: { id: "owner" },
        } as Awaited<ReturnType<typeof requireApiSession>>);
        const acceptOne = vi
            .spyOn(meetingService, "acceptBlockSuggestion")
            .mockResolvedValue();
        const acceptAll = vi
            .spyOn(meetingService, "acceptAllBlockSuggestions")
            .mockResolvedValue();
        try {
            const response = await handler(
                new Request(
                    `https://example.com/api/meetings/agenda/suggestions/${sid}`,
                    { method, body: JSON.stringify(body) },
                ),
                { params: Promise.resolve({ id: "agenda", sid }) },
            );
            expect.soft(response.status).toBe(400);
            expect.soft(acceptOne).not.toHaveBeenCalled();
            expect.soft(acceptAll).not.toHaveBeenCalled();
        } finally {
            acceptOne.mockRestore();
            acceptAll.mockRestore();
        }
    });

    it("returns invalid input when accepting a flat suggestion with line keys", async () => {
        vi.mocked(requireApiSession).mockResolvedValue({
            user: { id: "owner" },
        } as Awaited<ReturnType<typeof requireApiSession>>);
        await db.insert(agendaSuggestions).values({
            id: "flat",
            agendaId: "agenda",
            userId: "owner",
            kind: "ai",
            text: encryptText("Flat suggestion"),
            sources: { itemIds: [], taskIds: [] },
        });
        const response = await decideDraft(
            new Request(
                "https://example.com/api/meetings/agenda/suggestions/flat",
                {
                    method: "PATCH",
                    body: JSON.stringify({
                        state: "added",
                        lineKeys: ["line"],
                    }),
                },
            ),
            { params: Promise.resolve({ id: "agenda", sid: "flat" }) },
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
            code: ErrorCode.INVALID_INPUT,
            error: "Only block suggestions accept line keys",
        });
        expect(await detail()).toMatchObject({
            points: [],
            suggestions: [{ id: "flat", state: "open" }],
        });
    });

    it("returns a stale 409 when regeneration replaces a block before Add block", async () => {
        vi.mocked(requireApiSession).mockResolvedValue({
            user: { id: "owner" },
        } as Awaited<ReturnType<typeof requireApiSession>>);
        await replace(block("Old draft", 0, pointLine("Old line")));
        const [preview] = (await detail()).suggestions;
        const [replacement] = await replace(
            block("New draft", 0, pointLine("New line")),
        );
        const response = await decideDraft(
            new Request(
                `https://example.com/api/meetings/agenda/suggestions/${preview.id}`,
                {
                    method: "PATCH",
                    body: JSON.stringify({
                        state: "added",
                        lineKeys: ["Old line"],
                    }),
                },
            ),
            { params: Promise.resolve({ id: "agenda", sid: preview.id }) },
        );
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({
            code: ErrorCode.STALE_AGENDA_SUGGESTION,
        });
        expect(await detail()).toMatchObject({
            points: [],
            suggestions: [{ id: replacement.id, text: "New draft" }],
        });
    });

    it("reuses and restores a snapshot membership, preserves it on refresh, and unplaces on block deletion", async () => {
        await source("source");
        await task("review", "source");
        await patchMeeting("owner", "agenda", { taskSourceItemId: "source" });
        await changeAgendaTask("owner", "agenda", "review", {
            note: "Keep the note",
            removed: true,
        });
        const before = await detail();
        const [suggestion] = await replace(
            block("Review", 0, taskLine("review")),
        );
        await acceptBlockSuggestion("owner", "agenda", suggestion.id);
        let after = await detail();
        const [root] = after.pointTree;
        const placed = {
            id: "review",
            removedAt: null,
            agendaOrigin: "last_meeting",
            agendaNote: "Keep the note",
            position: before.tasks[0].position,
            blockPointId: root.id,
            blockPosition: 0,
        };
        expect(after.tasks).toMatchObject([placed]);
        await patchMeeting("owner", "agenda", { noTaskSource: true });
        after = await detail();
        expect(after.tasks).toMatchObject([placed]);
        await changePoint(
            "owner",
            "agenda",
            root.id,
            { version: root.version },
            true,
        );
        expect((await detail()).tasks).toMatchObject([
            { ...placed, blockPointId: null, blockPosition: null },
        ]);
        const [membership] = await db
            .select()
            .from(agendaTasks)
            .where(eq(agendaTasks.taskId, "review"));
        expect(decryptText(membership.note)).toBe("Keep the note");
    });

    it("unplaces tasks when a block becomes a child and preserves its memberships", async () => {
        await source("source");
        await task("review", "source");
        await patchMeeting("owner", "agenda", { taskSourceItemId: "source" });
        const parent = await addPoint("owner", "agenda", { text: "Parent" });
        const root = await addPoint("owner", "agenda", { text: "Block" });
        await changeAgendaTask("owner", "agenda", "review", {
            blockPointId: root.id,
            note: "Keep the note",
        });
        const [before] = (await detail()).tasks;
        await changePoint("owner", "agenda", root.id, {
            version: root.version,
            parentId: parent.id,
            siblingIndex: 0,
        });
        expect((await detail()).tasks).toMatchObject([
            {
                id: before.id,
                agendaOrigin: before.agendaOrigin,
                agendaNote: before.agendaNote,
                position: before.position,
                blockPointId: null,
                blockPosition: null,
            },
        ]);
        const [membership] = await db
            .select()
            .from(agendaTasks)
            .where(eq(agendaTasks.agendaId, "agenda"));
        expect(membership.blockPointId).toBeNull();
    });

    it.each([
        "dropped",
        "hidden",
    ] as const)("rolls back explicit selections when a task is %s", async (failure) => {
        await file("meeting", "org-folder");
        await source("source", "org-folder");
        await task("review", "source");
        const rows = await replace(
            block("Valid", 0, pointLine("Line")),
            block("Stale", 1, taskLine("review")),
        );
        expect((await detail("other")).suggestions).toHaveLength(2);
        if (failure === "dropped") {
            await db
                .update(recordingTasks)
                .set({ status: "dropped" })
                .where(eq(recordingTasks.id, "review"));
        } else {
            await db
                .delete(recordingFolderAssignments)
                .where(eq(recordingFolderAssignments.itemId, "source"));
        }
        const before = await detail("other");
        await expect(
            acceptAllBlockSuggestions(
                "other",
                "agenda",
                rows.map((row) => ({
                    id: row.id,
                    lineKeys: [
                        decryptText(row.text) === "Stale" ? "review" : "Line",
                    ],
                })),
            ),
        ).rejects.toMatchObject(stale);
        const suggestion = rows.find(
            (row) => decryptText(row.text) === "Stale",
        );
        if (!suggestion) throw new Error("Missing stale block");
        await expect(
            acceptBlockSuggestion("other", "agenda", suggestion.id, {
                lineKeys: ["review"],
            }),
        ).rejects.toMatchObject(stale);
        expect(await detail("other")).toMatchObject({
            version: before.version,
            points: [],
            tasks: [],
        });
        expect(
            await db
                .select({ state: agendaSuggestions.state })
                .from(agendaSuggestions),
        ).toEqual([{ state: "open" }, { state: "open" }]);
    });

    it("invalidates unchanged polling when a draft-only task changes", async () => {
        await source("source");
        await task("review", "source");
        await db.insert(people).values({
            id: "assignee",
            userId: "owner",
            displayName: encryptText("Jitka Dvořáková"),
        });
        await replace(
            block("Review", 0, pointLine("Discuss"), taskLine("review")),
        );
        const before = await detail();
        expect(before.tasks).toEqual([]);
        expect(
            await getMeeting("owner", "agenda", before.cursor, true),
        ).toMatchObject({ unchanged: true });
        await db
            .update(recordingTasks)
            .set({
                text: encryptText("Revised review"),
                dueDate: "2026-11-06",
                assigneePersonId: "assignee",
                status: "done",
                updatedAt: new Date(),
            })
            .where(eq(recordingTasks.id, "review"));
        const updated = await getMeeting(
            "owner",
            "agenda",
            before.cursor,
            true,
        );
        expect(updated).toMatchObject({
            unchanged: false,
            suggestionTasks: [
                {
                    id: "review",
                    text: "Revised review",
                    dueDate: "2026-11-06",
                    status: "done",
                    assignee: { name: "Jitka Dvořáková" },
                },
            ],
        });
        await db
            .update(recordingTasks)
            .set({
                status: "dropped",
                updatedAt: new Date(),
            })
            .where(eq(recordingTasks.id, "review"));
        for (const since of [updated.cursor, updated.version]) {
            expect(
                await getMeeting("owner", "agenda", since, true),
            ).toMatchObject({
                unchanged: false,
                suggestionTasks: [],
                suggestions: [{ block: { lines: [pointLine("Discuss")] } }],
            });
        }
    });

    it("omits a dropped task from a refreshed projection but rejects its explicit stale key", async () => {
        await source("source");
        await task("review", "source");
        const [draft] = await replace(
            block("Review", 0, pointLine("Discuss"), taskLine("review")),
        );
        expect((await detail()).suggestionTasks).toMatchObject([
            { id: "review" },
        ]);
        await db
            .update(recordingTasks)
            .set({ status: "dropped" })
            .where(eq(recordingTasks.id, "review"));
        await expect(
            acceptBlockSuggestion("owner", "agenda", draft.id, {
                lineKeys: ["Discuss", "review"],
            }),
        ).rejects.toMatchObject(stale);
        expect(await detail()).toMatchObject({
            suggestionTasks: [],
            suggestions: [{ block: { lines: [pointLine("Discuss")] } }],
        });
        await acceptBlockSuggestion("owner", "agenda", draft.id, {
            lineKeys: ["Discuss"],
        });
        expect((await detail()).pointTree).toMatchObject([
            { text: "Review", children: [{ text: "Discuss" }] },
        ]);
    });

    it.each([
        "single",
        "decision",
        "MCP",
        "batch route",
    ])("skips a dropped task when accepting through %s without a selection", async (entryPoint) => {
        await source("source");
        await task("review", "source");
        const [draft] = await replace(
            block("Review", 0, pointLine("Discuss"), taskLine("review")),
        );
        await db
            .update(recordingTasks)
            .set({ status: "dropped" })
            .where(eq(recordingTasks.id, "review"));
        switch (entryPoint) {
            case "single":
                await acceptBlockSuggestion("owner", "agenda", draft.id);
                break;
            case "decision":
                await decideSuggestion("owner", "agenda", draft.id, "added");
                break;
            case "MCP":
                await mcp("edit_agenda", {
                    operations: [
                        { action: "add_suggestion", suggestionId: draft.id },
                    ],
                });
                break;
            default: {
                vi.mocked(requireApiSession).mockResolvedValue({
                    user: { id: "owner" },
                } as Awaited<ReturnType<typeof requireApiSession>>);
                const response = await acceptDraft(
                    new Request(
                        "https://example.com/api/meetings/agenda/suggestions/accept-all",
                        { method: "POST" },
                    ),
                    { params: Promise.resolve({ id: "agenda" }) },
                );
                expect(response.status).toBe(200);
            }
        }
        expect(await detail()).toMatchObject({
            pointTree: [{ text: "Review", children: [{ text: "Discuss" }] }],
            tasks: [],
            suggestions: [{ id: draft.id, state: "added" }],
        });
    });

    it.each([
        "predecessor",
        "first part",
    ])("omits the draft window when only the editor can see the %s", async (hidden) => {
        await source("private-predecessor");
        await share("meeting");
        if (hidden === "first part") {
            await source("shared-predecessor");
            await share("shared-predecessor");
        }
        const draft = block("Review", 0, pointLine("Discuss"));
        draft.payload.window = {
            since: at.toISOString(),
            until: next.toISOString(),
            ...(hidden === "first part"
                ? {
                      predecessorItemId: "shared-predecessor",
                      sinceItemId: "private-predecessor",
                  }
                : { predecessorItemId: "private-predecessor" }),
        };
        await replace(draft);
        const { sinceItemId: _sinceItemId, ...window } = draft.payload.window;
        expect((await detail()).suggestions[0].block?.window).toEqual(window);
        const [received] = (await detail("other")).suggestions;
        expect(received.block?.lines).toEqual(draft.payload.lines);
        expect(received.block).not.toHaveProperty("window");
    });

    it("hides restricted and private sources from outside viewers and Organization-only callers", async () => {
        await file("meeting", "org-folder");
        await source("restricted", "restricted-folder");
        await source("private");
        const rows = await replace(
            block(
                "Restricted block",
                0,
                pointLine("Restricted", "discuss", ["restricted"]),
            ),
            block(
                "Private block",
                1,
                pointLine("Private", "discuss", ["private"]),
            ),
            block("Public block", 2, pointLine("Public")),
        );
        expect((await detail()).suggestions).toHaveLength(3);
        expect(
            (await detail("other")).suggestions.map(({ text }) => text),
        ).toEqual(["Public block"]);
        const restricted = rows.find(
            (row) => decryptText(row.text) === "Restricted block",
        );
        if (!restricted) throw new Error("Missing restricted block");
        await expect(
            acceptBlockSuggestion("other", "agenda", restricted.id),
        ).rejects.toMatchObject(stale);
        await expect(
            acceptBlockSuggestion("owner", "agenda", restricted.id),
        ).rejects.toMatchObject(stale);
        expect(
            (await detail("org", "agenda", false, true)).suggestions.map(
                ({ text }) => text,
            ),
        ).toEqual(["Public block"]);
    });

    it("shows a personally received block only when every source is visible", async () => {
        await source("shared");
        await source("unshared");
        await task("received-task", "shared");
        await share("meeting", "shared");
        await replace(
            block(
                "Visible block",
                0,
                pointLine("Shared", "discuss", ["shared"]),
                taskLine("received-task"),
            ),
            block(
                "Hidden block",
                1,
                pointLine("Mixed", "discuss", ["shared", "unshared"]),
            ),
        );
        const received = await detail("other");
        expect(received.suggestions.map(({ text }) => text)).toEqual([
            "Visible block",
        ]);
        expect(received.suggestionTasks?.map(({ id }) => id)).toEqual([
            "received-task",
        ]);
        await acceptBlockSuggestion(
            "other",
            "agenda",
            received.suggestions[0].id,
        );
        expect((await detail("other")).tasks).toMatchObject([
            { id: "received-task", agendaOrigin: "draft" },
        ]);
        await share("unshared");
        expect(
            (await detail("other")).suggestions.map(({ text }) => text),
        ).toEqual(expect.arrayContaining(["Visible block", "Hidden block"]));
    });

    it("filters mail from MCP and accepts an entire block through edit_agenda", async () => {
        await db.insert(chatterItems).values({
            id: "mail",
            userId: "owner",
            kind: "mail",
            title: encryptText("Mail"),
            occurredAt: at,
        });
        await task("mail-task", "mail");
        const visible = block("Visible block", 1, pointLine("Discuss"));
        const mail = block(
            "Mail block",
            0,
            pointLine("Mail line", "delivered", ["mail"]),
            taskLine("mail-task"),
        );
        const rows = await replace(mail, visible);
        const mailId = rows.find(
            (row) => decryptText(row.text) === mail.title,
        )?.id;
        expect(await mcp("get_meeting")).toMatchObject({
            meeting: {
                suggestions: [
                    {
                        text: visible.title,
                        block: { order: 1, lines: visible.payload.lines },
                    },
                ],
            },
        });
        await expect(
            mcp("edit_agenda", {
                operations: [
                    { action: "add_suggestion", suggestionId: mailId },
                ],
            }),
        ).rejects.toMatchObject({ outcome: "not_found" });
        const mcpWithMail = await mcp("get_meeting", {}, caller(true));
        expect(mcpWithMail).toMatchObject({
            meeting: {
                suggestions: expect.arrayContaining([
                    expect.objectContaining({
                        text: mail.title,
                        block: { order: 0, lines: mail.payload.lines },
                    }),
                ]),
            },
        });
        expect(JSON.stringify(mcpWithMail)).not.toContain("suggestionTasks");
        expect(JSON.stringify(mcpWithMail)).not.toContain("Task mail-task");
        await mcp(
            "edit_agenda",
            {
                operations: [
                    { action: "add_suggestion", suggestionId: mailId },
                ],
            },
            caller(true),
        );
        expect((await detail()).pointTree).toMatchObject([
            {
                text: "Mail block",
                origin: "ai",
                children: [{ text: "Mail line" }],
            },
        ]);
        expect((await detail()).tasks).toMatchObject([
            { id: "mail-task", agendaOrigin: "draft" },
        ]);

        await db.insert(agendaSuggestions).values({
            id: "legacy",
            agendaId: "agenda",
            userId: "owner",
            kind: "ai",
            text: encryptText("Legacy point"),
            sources: { itemIds: [], taskIds: [] },
        });
        await decideSuggestion("owner", "agenda", "legacy", "added");
        expect(
            (await detail()).pointTree.map(({ text, origin }) => [
                text,
                origin,
            ]),
        ).toContainEqual(["Legacy point", "ai"]);
    });

    it("skips delivered lines during carry-over and clears the group when a child becomes a root", async () => {
        const root = await addPoint("owner", "agenda", { text: "Block" });
        const delivered = await addPoint("owner", "agenda", {
            text: "Delivered",
            parentId: root.id,
            groupKey: "delivered",
        });
        const discussion = await addPoint("owner", "agenda", {
            text: "Discuss",
            parentId: root.id,
            groupKey: "discuss",
        });
        await expect(
            addPoint("owner", "agenda", {
                text: "Invalid root",
                groupKey: "delivered",
            }),
        ).rejects.toMatchObject({ statusCode: 400 });
        await expect(
            addPoint("owner", "agenda", {
                text: "Invalid depth",
                parentId: discussion.id,
                groupKey: "delivered",
            }),
        ).rejects.toMatchObject({ statusCode: 400 });
        await patchMeeting("owner", "agenda", { state: "held" });
        await db
            .update(meetingAgendas)
            .set({ createdAt: at, plannedStart: at })
            .where(eq(meetingAgendas.id, "agenda"));
        const following = await prepareMeeting("owner", {
            folderId: "private-folder",
            title: "Next",
            start: next.toISOString(),
        });
        const first = await detail("owner", following.id);
        expect(first.suggestions.map(({ text }) => text).sort()).toEqual([
            "Block",
            "Discuss",
        ]);
        const carry = first.suggestions.find(
            ({ originPointId }) => originPointId === discussion.id,
        );
        if (!carry) throw new Error("Missing carry-over suggestion");
        await decideSuggestion("owner", following.id, carry.id, "added");
        expect((await detail("owner", following.id)).points).toMatchObject([
            { text: "Discuss", origin: "carry_over" },
        ]);
        const moved = await changePoint("owner", "agenda", delivered.id, {
            version: delivered.version,
            parentId: null,
        });
        expect(moved).toMatchObject({ parentId: null, groupKey: null });
    });

    it.each([
        "block",
        "plain root",
    ])("keeps a group on reorder and clears it when moving to a different %s", async (target) => {
        const origin = await addPoint("owner", "agenda", {
            text: "Original block",
        });
        const destination = await addPoint("owner", "agenda", {
            text: "Destination",
        });
        const existing = await addPoint("owner", "agenda", {
            text: "Existing child",
            parentId: destination.id,
            ...(target === "block" ? { groupKey: "discuss" } : {}),
        });
        await addPoint("owner", "agenda", {
            text: "Another delivery",
            parentId: origin.id,
            groupKey: "delivered",
        });
        const child = await addPoint("owner", "agenda", {
            text: "Delivery",
            parentId: origin.id,
            groupKey: "delivered",
        });

        const reordered = await changePoint("owner", "agenda", child.id, {
            version: child.version,
            parentId: origin.id,
            siblingIndex: 0,
        });
        expect(reordered).toMatchObject({
            parentId: origin.id,
            groupKey: "delivered",
        });
        expect(
            (await detail()).pointTree.find(({ id }) => id === origin.id)
                ?.children[0],
        ).toMatchObject({ id: child.id, groupKey: "delivered" });

        const moved = await changePoint("owner", "agenda", child.id, {
            version: reordered?.version ?? child.version,
            parentId: destination.id,
            siblingIndex: 1,
        });
        expect.soft(moved).toMatchObject({
            parentId: destination.id,
            groupKey: null,
        });
        expect(
            (await detail()).pointTree.find(({ id }) => id === destination.id)
                ?.children,
        ).toMatchObject([
            { id: existing.id, groupKey: existing.groupKey },
            { id: child.id, groupKey: null },
        ]);
    });

    it("places existing memberships at the end of a block and validates its root", async () => {
        await source("source");
        await task("first", "source");
        await task("second", "source");
        await patchMeeting("owner", "agenda", { taskSourceItemId: "source" });
        const root = await addPoint("owner", "agenda", { text: "Root" });
        const child = await addPoint("owner", "agenda", {
            text: "Child",
            parentId: root.id,
        });
        const foreign = await prepareMeeting("owner", {
            folderId: "private-folder",
            title: "Foreign",
        });
        const foreignRoot = await addPoint("owner", foreign.id, {
            text: "Foreign root",
        });
        for (const id of [child.id, foreignRoot.id])
            await expect(
                changeAgendaTask("owner", "agenda", "first", {
                    blockPointId: id,
                }),
            ).rejects.toMatchObject({ statusCode: 400 });
        await changeAgendaTask("owner", "agenda", "first", {
            blockPointId: root.id,
        });
        await db
            .update(agendaTasks)
            .set({ blockPosition: AGENDA_TASK_POSITION_COMPACTION_BOUND })
            .where(
                and(
                    eq(agendaTasks.agendaId, "agenda"),
                    eq(agendaTasks.taskId, "first"),
                ),
            );
        await changeAgendaTask("owner", "agenda", "second", {
            blockPointId: root.id,
        });
        expect((await detail()).tasks).toMatchObject([
            { id: "first", blockPointId: root.id, blockPosition: 0 },
            { id: "second", blockPointId: root.id, blockPosition: 1 },
        ]);
        await changeAgendaTask("owner", "agenda", "first", {
            blockPointId: null,
        });
        expect((await detail()).tasks[0]).toMatchObject({
            blockPointId: null,
            blockPosition: null,
        });
    });

    it("round-trips groups and placements and restores legacy or missing placements as unplaced", async () => {
        await source("source");
        await task("review", "source");
        const [suggestion] = await replace(
            block(
                "Review",
                0,
                pointLine("Delivered", "delivered"),
                taskLine("review"),
            ),
        );
        await acceptBlockSuggestion("owner", "agenda", suggestion.id);
        await db
            .update(agendaTasks)
            .set({ blockPosition: 7 })
            .where(eq(agendaTasks.taskId, "review"));
        const [archive] = await collectArchivedMeetings({
            kind: "personal",
            userId: "owner",
        });
        expect(archive).not.toHaveProperty("suggestions");
        expect(
            archive.points.find(({ parentId }) => parentId !== null)?.groupKey,
        ).toBe("delivered");
        expect(archive.tasks[0]).toMatchObject({
            blockPointId: archive.points.find(
                ({ parentId }) => parentId === null,
            )?.id,
            blockPosition: 7,
        });
        const restore = async (meeting: unknown) => {
            const result = await restoreMeetings("owner", {
                meetings: [meeting],
                folderIdMap: { "private-folder": "private-folder" },
                taskIdMap: { review: "review" },
            });
            expect(result.skipped).toEqual([]);
            return detail("owner", result.restored[0].id);
        };
        const roundTrip = await restore(archive);
        const [root] = roundTrip.pointTree;
        expect(root.id).not.toBe(archive.tasks[0].blockPointId);
        expect(root.children).toMatchObject([{ groupKey: "delivered" }]);
        expect(roundTrip.tasks).toMatchObject([
            { blockPointId: root.id, blockPosition: 7, agendaOrigin: "draft" },
        ]);
        const legacy = await restore({
            ...archive,
            id: "old-agenda",
            points: archive.points.map(
                ({ groupKey: _groupKey, ...point }) => point,
            ),
            tasks: archive.tasks.map(
                ({
                    blockPointId: _blockPointId,
                    blockPosition: _blockPosition,
                    ...task
                }) => ({
                    ...task,
                    origin: "last_meeting",
                }),
            ),
        });
        expect(legacy.pointTree[0].children).toMatchObject([
            { groupKey: null },
        ]);
        expect(legacy.tasks).toMatchObject([
            { blockPointId: null, blockPosition: null },
        ]);
        const missing = await restore({
            ...archive,
            id: "missing-block",
            tasks: [{ ...archive.tasks[0], blockPointId: "missing" }],
        });
        expect(missing.tasks).toMatchObject([
            { blockPointId: null, blockPosition: null },
        ]);
        const child = await restore({
            ...archive,
            id: "child-placement",
            tasks: [
                {
                    ...archive.tasks[0],
                    blockPointId: archive.points.find(
                        (point) => point.parentId !== null,
                    )?.id,
                },
            ],
        });
        const [restoredLink] = await db
            .select()
            .from(agendaTasks)
            .where(eq(agendaTasks.agendaId, child.id));
        expect(restoredLink).toMatchObject({
            blockPointId: null,
            blockPosition: 0,
        });
    });

    it("serves the recorder's legacy fields for grouped points and placed tasks", async () => {
        await source("source");
        await task("review", "source");
        const [suggestion] = await replace(
            block(
                "Accepted block",
                0,
                pointLine("Delivered", "delivered"),
                taskLine("review"),
            ),
        );
        await decideSuggestion("owner", "agenda", suggestion.id, "added");
        await replace(block("Open block", 0, pointLine("Discuss")));
        await db.insert(agendaSuggestions).values({
            id: "flat",
            agendaId: "agenda",
            userId: "owner",
            kind: "ai",
            text: encryptText("Flat suggestion"),
            sources: { itemIds: [], taskIds: [] },
        });
        const response = await recorderDetail(
            new Request("https://example.com/api/v1/recorder/agendas/agenda"),
            { params: Promise.resolve({ id: "agenda" }) },
        );
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body).toMatchObject({
            points: expect.arrayContaining([
                expect.objectContaining({ text: "Delivered" }),
            ]),
            tasks: [{ id: "review" }],
            taskGroups: [{ tasks: [{ id: "review" }] }],
            suggestions: [{ id: "flat", text: "Flat suggestion", kind: "ai" }],
        });
        expect(JSON.stringify(body)).not.toMatch(
            /"groupKey"|"blockPointId"|"blockPosition"|"block"|"payload"/u,
        );
        expect(body).not.toHaveProperty("pointTree");
    });
});
