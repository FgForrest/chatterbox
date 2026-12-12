import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import * as Y from "yjs";
import {
    DELETE as deleteAgenda,
    GET as webDetail,
} from "@/app/api/meetings/[id]/route";
import {
    GET as getText,
    POST as postText,
} from "@/app/api/meetings/[id]/text/route";
import { PATCH as recorderPoint } from "@/app/api/v1/recorder/agendas/[id]/points/[pointId]/route";
import { POST as recorderAddPoint } from "@/app/api/v1/recorder/agendas/[id]/points/route";
import { GET as recorderDetail } from "@/app/api/v1/recorder/agendas/[id]/route";
import { PATCH as recorderTask } from "@/app/api/v1/recorder/agendas/[id]/tasks/[taskId]/route";
import { POST as recorderPostText } from "@/app/api/v1/recorder/agendas/[id]/text/route";
import {
    agendaPoints,
    agendaSuggestions,
    agendaTasks,
    chatterItems,
    meetingAgendas,
    recordingTasks,
    users,
} from "@/db/schema";
import { encryptJsonField, encryptText } from "@/lib/encryption/fields";
import {
    acceptAllBlockSuggestions,
    acceptBlockSuggestion,
    addAgendaTask,
    addAgendaTasks,
    addPoint,
    changeAgendaTask,
    changePoint,
    decideSuggestion,
    getMeeting,
    patchMeeting,
    reorderAgendaTasks,
} from "@/lib/meetings/service";
import { agendaTaskGroupKey } from "@/lib/meetings/task-groups";
import {
    AGENDA_TEXT_NAME,
    agendaTextBase64,
    agendaTextBytes,
} from "@/lib/meetings/text-model";
import { insertRecordings } from "@/tests/integration/items";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const holder = vi.hoisted(() => ({
    db: null as Record<PropertyKey, unknown> | null,
}));
vi.mock("@/db", () => ({
    db: new Proxy(
        {},
        {
            get(_target, key) {
                const value = holder.db?.[key];
                return typeof value === "function"
                    ? value.bind(holder.db)
                    : value;
            },
        },
    ),
}));
vi.mock("@/lib/env", () => ({
    env: {
        ENCRYPTION_KEY:
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        BETTER_AUTH_SECRET: "agenda-structure-test",
        AUTHZ_MODE: "local",
        IS_HOSTED: false,
    },
}));
vi.mock("@/lib/org/config", () => ({
    getOrgUserId: async () => null,
    isOrgAccount: async () => false,
    isOrgScopeVisible: () => true,
    assertOrgScopeWritable: () => {},
}));
vi.mock("@/lib/authz/curator", () => ({
    actsForOrganization: async () => false,
    userCuratesOrganizationNow: async () => false,
}));
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: async () => ({ user: { id: "owner" } }),
}));
vi.mock("@/lib/recording-sessions/route-gate", () => ({
    gateRecordingSessionRequest: async () => ({
        authn: { user: { id: "owner" }, apiKeyId: "recorder" },
    }),
}));
vi.mock("@/lib/posthog-server", () => ({ captureServerException: vi.fn() }));
vi.mock("@/lib/integrations/google/calendar-events", () => ({
    getCalendarEvent: async () => {
        throw new Error("Calendar unavailable");
    },
}));

const databaseUrl = getTestDatabaseUrl();
const owner = "owner";
const id = "agenda";
const refusal = {
    code: "AGENDA_MEETING_LIVE",
    details: { reason: "meeting_live" },
};
const webUrl = "https://example.com/api/meetings/agenda";
const recorderUrl = "https://example.com/api/v1/recorder/agendas/agenda";
const context = (params: Record<string, string> = {}) => ({
    params: Promise.resolve({ id, ...params }),
});
const request = (url: string, method: string, body: unknown) =>
    new Request(url, { method, body: JSON.stringify(body) });

async function textEdit(field: string, value: string) {
    const seed = await getText(
        new Request(`${webUrl}/text?field=${encodeURIComponent(field)}`),
        context(),
    );
    expect(seed.status).toBe(200);
    const { update } = await seed.json();
    const doc = new Y.Doc();
    Y.applyUpdate(doc, agendaTextBytes(update));
    const text = doc.getText(AGENDA_TEXT_NAME);
    text.delete(0, text.length);
    text.insert(0, value);
    const edit = {
        field,
        update: agendaTextBase64(Y.encodeStateAsUpdate(doc)),
    };
    doc.destroy();
    return edit;
}

describe.skipIf(!databaseUrl)("live agenda structure (PostgreSQL)", () => {
    let database: TestPostgresDatabase;
    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            databaseUrl ?? "",
            "live_structure",
        );
        holder.db = database.db as unknown as Record<PropertyKey, unknown>;
    }, 120000);
    beforeEach(async () => {
        const { db } = database;
        await db.delete(users);
        await db
            .insert(users)
            .values({ id: owner, email: "owner@example.com" });
        await db.insert(chatterItems).values({
            id: "meeting",
            userId: owner,
            kind: "meeting",
            occurredAt: new Date(),
            title: encryptText("Planning"),
        });
        await insertRecordings(db, {
            id: "source",
            userId: owner,
            filename: encryptText("Previous meeting"),
            startTime: new Date(),
            endTime: new Date(),
            duration: 1000,
            filesize: 1,
            fileMd5: "a".repeat(32),
            storageType: "local",
            storagePath: "test.ogg",
            deviceSn: "test",
            plaudFileId: "test-source",
            plaudVersion: "1",
        });
        await db
            .insert(meetingAgendas)
            .values({ id, userId: owner, meetingItemId: "meeting" });
        await db.insert(agendaPoints).values(
            [
                { id: "first", position: 0 },
                { id: "second", position: 3 },
                { id: "child", position: 10, parentId: "first" },
            ].map((point) => ({
                ...point,
                agendaId: id,
                userId: owner,
                authorUserId: owner,
                text: encryptText(point.id),
            })),
        );
        await db.insert(recordingTasks).values(
            ["task", "older"].map((id) => ({
                id,
                userId: owner,
                itemId: "source",
                status: "open" as const,
                source: "manual" as const,
                text: encryptText(id),
            })),
        );
        await db.insert(agendaTasks).values({
            agendaId: id,
            taskId: "task",
            userId: owner,
            origin: "older",
        });
        await db.insert(agendaSuggestions).values(
            [
                {
                    id: "draft",
                    kind: "block" as const,
                    payload: encryptJsonField({
                        order: 0,
                        lines: [
                            {
                                key: "line",
                                kind: "point",
                                group: "discuss",
                                text: "Draft line",
                                sources: { itemIds: [], taskIds: [] },
                            },
                        ],
                    }),
                },
                { id: "suggestion", kind: "ai" as const },
            ].map((suggestion) => ({
                ...suggestion,
                agendaId: id,
                userId: owner,
                text: encryptText(suggestion.id),
                sources: { itemIds: [], taskIds: [] },
            })),
        );
        await patchMeeting(owner, id, { state: "live" });
    });
    afterAll(async () => {
        holder.db = null;
        await database?.dispose();
    }, 60000);

    it("refuses structural point writes, including collaborative renames and non-append additions", async () => {
        for (const patch of [
            { text: "Rename" },
            { parentId: "second" },
            { siblingIndex: 1 },
            { position: 4 },
        ]) {
            await expect(
                changePoint(owner, id, "first", { ...patch, version: 0 }),
            ).rejects.toMatchObject({ ...refusal, statusCode: 409 });
        }
        await expect(
            changePoint(
                owner,
                id,
                "first",
                { version: 0, mergeUp: true },
                true,
            ),
        ).rejects.toMatchObject({ ...refusal, statusCode: 409 });

        const body = await textEdit("point:first:text", "Collaborative rename");
        const response = await postText(
            request(`${webUrl}/text`, "POST", body),
            context(),
        );
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject(refusal);

        for (const patch of [
            { parentId: "first" },
            { siblingIndex: 2 },
            { groupKey: "discuss" as const },
            { position: 1 },
        ]) {
            await expect(
                addPoint(owner, id, { text: "New", ...patch }),
            ).rejects.toMatchObject({ ...refusal, statusCode: 409 });
        }
    });

    it("refuses task membership, placement, ordering, suggestion acceptance and source changes", async () => {
        const operations = [
            () => changeAgendaTask(owner, id, "task", { removed: true }),
            () => changeAgendaTask(owner, id, "task", { removed: false }),
            () =>
                changeAgendaTask(owner, id, "task", { blockPointId: "first" }),
            () => changeAgendaTask(owner, id, "task", { blockPointId: null }),
            () => addAgendaTask(owner, id, "older"),
            () => addAgendaTasks(owner, id, ["older"]),
            () =>
                reorderAgendaTasks(owner, id, {
                    groupKey: agendaTaskGroupKey(null),
                    taskIds: ["task"],
                }),
            () => acceptBlockSuggestion(owner, id, "draft", ["line"]),
            () => acceptAllBlockSuggestions(owner, id),
            () => decideSuggestion(owner, id, "draft", "added"),
            () => decideSuggestion(owner, id, "suggestion", "added"),
            () =>
                patchMeeting(owner, id, {
                    taskGroupOrder: [],
                    previous: { taskGroupOrder: [] },
                }),
            () => patchMeeting(owner, id, { taskSourceItemId: "source" }),
            () => patchMeeting(owner, id, { noTaskSource: true }),
            () => patchMeeting(owner, id, { calendarEventId: "event" }),
        ];
        for (const run of operations)
            await expect(run()).rejects.toMatchObject({
                ...refusal,
                statusCode: 409,
            });
        await expect(
            decideSuggestion(owner, id, "suggestion", "dismissed"),
        ).resolves.toBeUndefined();
    });

    it("keeps live web and recorder ticks, notes, task status and append working", async () => {
        const tick = await changePoint(owner, id, "first", {
            version: 0,
            discussed: true,
            note: "Web note",
        });
        expect(tick).toMatchObject({
            discussedAt: expect.any(Date),
            note: "Web note",
        });
        const recorderTick = await recorderPoint(
            request(`${recorderUrl}/points/first`, "PATCH", {
                version: tick?.version,
                discussed: false,
                note: "Recorder note",
            }),
            context({ pointId: "first" }),
        );
        expect(recorderTick.status).toBe(200);
        expect(await recorderTick.json()).toMatchObject({
            discussedAt: null,
            note: "Recorder note",
        });
        await changeAgendaTask(owner, id, "task", { note: "Review" });
        const pointNote = await postText(
            request(
                `${webUrl}/text`,
                "POST",
                await textEdit("point:first:note", "Point note"),
            ),
            context(),
        );
        expect(pointNote.status).toBe(200);
        const taskNote = await recorderPostText(
            request(
                `${recorderUrl}/text`,
                "POST",
                await textEdit("task:task:note", "Task note"),
            ),
            context(),
        );
        expect(taskNote.status).toBe(200);
        for (const [version, status] of ["done", "dropped", "open"].entries()) {
            const response = await recorderTask(
                request(`${recorderUrl}/tasks/task`, "PATCH", {
                    version,
                    status,
                }),
                context({ taskId: "task" }),
            );
            expect(response.status).toBe(200);
            expect(await response.json()).toMatchObject({ status });
        }
        const newPoint = await addPoint(owner, id, {
            text: "Raised today",
            origin: "manual",
            parentId: null,
            position: 11,
        });
        expect(newPoint).toMatchObject({
            position: 11,
            parentId: null,
            origin: "live",
        });
        const quickAdd = await recorderAddPoint(
            request(`${recorderUrl}/points`, "POST", {
                text: "Recorder quick add",
            }),
            context(),
        );
        expect(quickAdd.status).toBe(200);
        expect(await quickAdd.json()).toMatchObject({
            position: 12,
            parentId: null,
            origin: "live",
        });
        const response = await recorderDetail(
            new Request(recorderUrl),
            context(),
        );
        expect(response.status).toBe(200);
        const detail = await response.json();
        expect(detail.permissions.edit).toBe(true);
        expect(
            detail.points.map(
                ({
                    canEditText,
                    position,
                }: {
                    canEditText: boolean;
                    position: number;
                }) => [canEditText, position],
            ),
        ).toEqual([0, 3, 10, 11, 12].map((position) => [false, position]));
        expect(detail.points[0]).toMatchObject({ note: "Point note" });
        expect(detail.tasks[0]).toMatchObject({
            agendaNote: "Task note",
            status: "open",
        });
    });

    it("accepts live metadata edits and restores structural editing when held", async () => {
        const metadata = await patchMeeting(owner, id, {
            title: "Updated title",
            start: "2026-12-12T10:00:00Z",
            end: "2026-12-12T11:00:00Z",
            calendarEventId: null,
            taskSourceItemId: null,
            noTaskSource: false,
        });
        expect(metadata).toMatchObject({
            state: "live",
            title: "Updated title",
        });
        await expect(
            patchMeeting(owner, id, { state: "held" }),
        ).resolves.toMatchObject({
            state: "held",
        });
        const detail = await getMeeting(owner, id);
        if (detail.unchanged) throw new Error("Expected agenda detail");
        const second = detail.points.find((point) => point.id === "second");
        await expect(
            changePoint(owner, id, "second", {
                version: second?.version ?? 0,
                text: "Renamed",
            }),
        ).resolves.toMatchObject({ text: "Renamed" });
    });

    it("refuses to delete a live agenda and allows deletion once held", async () => {
        const remove = () =>
            deleteAgenda(new Request(webUrl, { method: "DELETE" }), context());
        const refused = await remove();
        expect(refused.status).toBe(409);
        expect(await refused.json()).toMatchObject(refusal);

        await patchMeeting(owner, id, { state: "held" });
        expect((await remove()).status).toBe(200);
        expect((await webDetail(new Request(webUrl), context())).status).toBe(
            404,
        );
    });

    it("accepts the task-backed draft cursor in both detail routes", async () => {
        await database.db.insert(agendaSuggestions).values({
            id: "task-draft",
            agendaId: id,
            userId: owner,
            kind: "block",
            text: encryptText("Review task"),
            payload: encryptJsonField({
                v: 1,
                order: 0,
                lines: [{ key: "review", kind: "task", taskId: "task" }],
            }),
            sources: { itemIds: [], taskIds: ["task"] },
        });
        const detail = await getMeeting(owner, id);
        expect(detail.cursor).toMatch(/:t[0-9a-f]{16}$/);

        for (const [get, url] of [
            [webDetail, webUrl],
            [recorderDetail, recorderUrl],
        ] as const) {
            const response = await get(
                new Request(
                    `${url}?since=${encodeURIComponent(detail.cursor)}`,
                ),
                context(),
            );
            expect(response.status).toBe(200);
            expect(await response.json()).toMatchObject({
                unchanged: true,
                cursor: detail.cursor,
            });
        }
    });

    it("appends a point without placement after sparse positions once held", async () => {
        await patchMeeting(owner, id, { state: "held" });
        const added = await addPoint(owner, id, { text: "Follow up" });
        expect(added).toMatchObject({ parentId: null, position: 11 });
        expect(await getMeeting(owner, id)).toMatchObject({
            points: [
                { id: "first", position: 0 },
                { id: "second", position: 3 },
                { id: "child", position: 10 },
                { id: added.id, position: 11 },
            ],
        });
    });
});
