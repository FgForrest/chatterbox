import type { Readable } from "node:stream";
import { eq } from "drizzle-orm";
import { Open } from "unzipper";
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
import { PATCH as decideItemProposal } from "@/app/api/recordings/[id]/tasks/updates/[updateId]/route";
import { POST as postMerge } from "@/app/api/tasks/[taskId]/merge/route";
import { PATCH as patchTask } from "@/app/api/tasks/[taskId]/route";
import { PATCH as decideProposal } from "@/app/api/tasks/proposals/[proposalId]/route";
import { GET as getTaskList, POST as postTask } from "@/app/api/tasks/route";
import {
    agendaSuggestionInputs,
    blockTaskEligibility,
} from "@/db/queries/agenda-suggestions";
import { deleteUser } from "@/db/queries/billing";
import { listMeetingRows } from "@/db/queries/meetings";
import {
    agendaPoints,
    agendaSuggestions,
    agendaTasks,
    agendaTextDocs,
    chatterItems,
    itemShares,
    mailAddresses,
    meetingAgendas,
    people,
    recordingFolderAssignments,
    recordingFolders,
    recordingTasks,
    restrictedFolderMembers,
    taskMentions,
    taskUpdateProposals,
    users,
} from "@/db/schema";
import { encryptText } from "@/lib/encryption/fields";
import { buildAndUploadExportArchive } from "@/lib/export/build-archive";
import { collectArchivedMeetings } from "@/lib/export/meetings";
import { deleteFolder, moveFolder } from "@/lib/folders/folders";
import * as googleCalendar from "@/lib/integrations/google/calendar-events";
import * as googleConnection from "@/lib/integrations/google/connection";
import { lookupHash } from "@/lib/knowledge/lookup-hash";
import { mergePeople } from "@/lib/knowledge/people";
import { localPartHash } from "@/lib/mail/hash";
import type { McpCaller } from "@/lib/mcp/caller";
import { MEETING_TOOLS } from "@/lib/mcp/tools/meetings";
import { TASK_TOOLS } from "@/lib/mcp/tools/tasks";
import * as meetingCalendar from "@/lib/meetings/calendar";
import { meetingMarkdown } from "@/lib/meetings/export";
import { nextRecorderMeeting } from "@/lib/meetings/next-meeting";
import { agendaTaskShareDisclosure } from "@/lib/meetings/person-sharing";
import { loadRecordingAgenda } from "@/lib/meetings/pipeline-context";
import { restoreMeetings } from "@/lib/meetings/restore";
import {
    addAgendaTask,
    changePoint,
    getMeeting,
    listMeetings,
    olderTasks,
    prepareMeeting,
    refreshMeetingFolderContext,
    replaceBlockSuggestionsInTx,
} from "@/lib/meetings/service";
import { getAgendaText } from "@/lib/meetings/text-documents";
import { assertOrgScopeWritable } from "@/lib/org/config";
import { searchTasks } from "@/lib/search/app-search";
import type { TaskViewer } from "@/lib/tasks/access";
import {
    personalTasksForArchive,
    taskMentionsForArchive,
} from "@/lib/tasks/archive";
import { loadTaskFolders } from "@/lib/tasks/folders";
import {
    loadTasksPromptContext,
    searchAssignedMergeCandidates,
} from "@/lib/tasks/proposals";
import { restoreTaskArchive } from "@/lib/tasks/restore";
import {
    countRoutedTaskProposals,
    listRoutedTaskProposals,
    movePendingTaskProposalsInTx,
    routeAwaitingShareTaskProposalsInTx,
} from "@/lib/tasks/routing";
import { writeTaskProposalsInTx } from "@/lib/tasks/store";
import {
    acceptReview,
    addTask,
    countNewTasks,
    createPersonalTask,
    followTask,
    getCallerTask,
    getVisibleTask,
    listTasks,
    mergeTaskIntoTask,
    previewTaskMerge,
    type TaskTab,
    tickUpdateProposal,
    updateTask,
} from "@/lib/tasks/tasks";
import { waitingTaskDecisions } from "@/lib/tasks/waiting-review";
import { localActor } from "@/tests/helpers/session-actor";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const { ref, proxy } = vi.hoisted(() => {
    const ref: { current: Record<PropertyKey, unknown> | null } = {
        current: null,
    };
    return {
        ref,
        proxy: new Proxy(
            {},
            {
                get: (_target, key) => {
                    const value = ref.current?.[key];
                    return typeof value === "function"
                        ? value.bind(ref.current)
                        : value;
                },
            },
        ),
    };
});
vi.mock("@/db", () => ({ db: proxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({
    env: {
        IS_HOSTED: false,
        SELF_HOST_MODE: "shared",
        AUTHZ_MODE: "local",
        ENCRYPTION_KEY:
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        BETTER_AUTH_SECRET: "assignee-tasks-tests",
        DATABASE_URL: "postgres://unused",
        APP_URL: "https://example.test",
        MAIL_DOMAIN: "mail.example.test",
        MAIL_ADDRESS_HASH_SECRET: "test-mail-address-hash-secret",
        MCP_SERVICE_CLIENTS: [],
        MCP_ALLOWED_CLIENTS: [],
    },
}));
vi.mock("@/lib/org/config", () => ({
    getOrgUserId: async () => "org",
    isOrgAccount: async (id: string) => id === "org",
    assertOrgScopeWritable: vi.fn(),
    isOrgScopeEnabled: () => true,
    isOrgScopeVisible: () => true,
}));
vi.mock("@/lib/authz/curator", () => ({
    userCuratesOrganizationNow: async (id: string) =>
        id === "curator" || id === "org",
    actsForOrganization: async (actor: { actorId: string }) =>
        actor.actorId === "curator" || actor.actorId === "org",
}));
vi.mock("@/lib/export/document-sidecars", () => ({
    exportRecordingSidecarsIfEnabled: vi.fn(),
    refreshExistingRecordingSidecars: vi.fn(),
    removeRecordingSidecar: vi.fn(),
}));
vi.mock("@/lib/sharing/notify", () => ({ notifyItemChanged: vi.fn() }));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/auth-server", () => ({
    requireApiSessionActor: async (request: Request) => {
        const id = request.headers.get("x-test-user") ?? "author";
        return {
            session: { user: { id, email: `${id}@example.test` } },
            actor: localActor(id),
        };
    },
}));
vi.mock("@/lib/folder-exports/jobs", () => ({
    enqueueExportPlansForUser: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/org/events", () => ({ notifyOrgChange: vi.fn() }));
vi.mock("@/lib/mcp/rate-limit", () => ({ allowMcpScan: async () => true }));
vi.mock("@/lib/posthog-server", () => ({ captureServerException: vi.fn() }));

const url = getTestDatabaseUrl();
function viewer(userId: string): TaskViewer {
    return {
        userId,
        emailHash: lookupHash(`${userId}@example.test`),
        isOrg: userId === "org" || userId === "organization-client",
        isCurator: userId === "curator" || userId === "org",
        orgUserId: "org",
    };
}
function caller(userId: string, mail = false): McpCaller {
    const base = {
        subject: userId,
        clientId: "test",
        roles: new Set([
            "tasks:read",
            "tasks:write",
            ...(mail ? ["mail:read" as const] : []),
        ] as const),
        orgUserId: "org",
    };
    return userId === "organization-client"
        ? { ...base, kind: "service" }
        : { ...base, kind: "user", userId, email: `${userId}@example.test` };
}
async function call(
    name: string,
    userId: string,
    input: Record<string, unknown>,
    mail = false,
) {
    const tool = TASK_TOOLS.find((tool) => tool.name === name);
    if (!tool) throw new Error("Missing task tool");
    const identity = caller(userId, mail);
    const result = await tool.run(
        { caller: identity, touched: [] },
        z.object(tool.input(identity)).parse(input),
    );
    return z.object(tool.output).parse(result);
}

describe.skipIf(!url)("Direct tasks", () => {
    let database: TestPostgresDatabase;
    const db = () => database.db;
    beforeAll(async () => {
        database = await createMigratedTestDatabase(url ?? "", "direct_tasks");
        ref.current = database.db as unknown as Record<PropertyKey, unknown>;
    }, 120_000);
    afterAll(async () => {
        ref.current = null;
        await database?.dispose();
    });
    beforeEach(async () => {
        vi.mocked(assertOrgScopeWritable).mockReset();
        await db().delete(mailAddresses);
        await db().delete(users);
        await db()
            .insert(users)
            .values(
                ["author", "assignee", "member", "curator", "org"].map(
                    (id) => ({
                        id,
                        email: `${id}@example.test`,
                        name: id,
                        role:
                            id === "org" ? ("org" as const) : ("user" as const),
                    }),
                ),
            );
        await db()
            .insert(recordingFolders)
            .values([
                {
                    id: "org-root",
                    userId: "org",
                    name: encryptText("Organization"),
                    nameHash: "org-root",
                    kind: "public",
                },
                {
                    id: "team",
                    userId: "org",
                    parentId: "org-root",
                    name: encryptText("Team"),
                    nameHash: "team",
                    kind: "custom",
                },
            ]);
        await db()
            .insert(people)
            .values({
                id: "assigned-person",
                userId: "org",
                displayName: encryptText("Luma Veln"),
                primaryEmail: encryptText("assignee@example.test"),
                primaryEmailHash: lookupHash("assignee@example.test"),
            });
        for (const id of ["private", "shared", "other"]) {
            await db()
                .insert(chatterItems)
                .values({
                    id,
                    userId: "author",
                    kind: "mail",
                    title: encryptText(id),
                    occurredAt: new Date("2026-10-01T10:00:00Z"),
                });
            if (id !== "private")
                await db()
                    .insert(recordingFolderAssignments)
                    .values({ itemId: id, userId: "author", folderId: "team" });
        }
    });
    const list = (
        id: string,
        tab: TaskTab,
        organization = false,
        folderId: string | null = null,
    ) =>
        listTasks(viewer(id), {
            tab,
            state: "all",
            folderId,
            due: null,
            today: null,
            sort: "created",
            organization,
        });
    const itemTask = (itemId = "shared", text = "Send the revised plan") =>
        addTask(viewer("author"), itemId, {
            text,
            assigneePersonId: "assigned-person",
            status: "open",
        });

    const assignment = "assigned-person";
    async function directTask() {
        const own = await createPersonalTask(viewer("author"), {
            text: "Direct task sentinel",
        });
        return updateTask(viewer("author"), own.id, {
            version: own.version,
            assigneePersonId: assignment,
        });
    }

    it.each([
        "author",
        "assignee",
        "member",
        "curator",
        "org",
        "organization-client",
    ])("scopes direct task reads and writes for %s", async (id) => {
        const task = await directTask();
        const author = id === "author";
        const assignee = id === "assignee";
        const visible = author || assignee;
        expect((await list(id, "mine")).map((row) => row.id)).toEqual(
            assignee ? [task.id] : [],
        );
        expect((await list(id, "followed")).map((row) => row.id)).toEqual(
            author ? [task.id] : [],
        );
        expect(await list(id, "followed", true)).toEqual([]);
        expect(await list(id, "all")).toHaveLength(visible ? 1 : 0);
        if (id !== "organization-client") {
            for (const [tab, count] of [
                ["mine", assignee ? 1 : 0],
                ["followed", author ? 1 : 0],
                ["all", visible ? 1 : 0],
            ] as const) {
                const response = await getTaskList(
                    new Request(`https://example.test/api/tasks?tab=${tab}`, {
                        headers: { "x-test-user": id },
                    }),
                );
                expect(response.status).toBe(200);
                expect((await response.json()).tasks).toHaveLength(count);
            }
            const organization = await getTaskList(
                new Request(
                    "https://example.test/api/tasks?tab=followed&organization=true",
                    { headers: { "x-test-user": id } },
                ),
            );
            expect((await organization.json()).tasks).toEqual([]);
        }
        const detail = await getCallerTask(viewer(id), task.id);
        expect(Boolean(detail)).toBe(visible);
        expect((await searchTasks(viewer(id), task.text)).hits).toHaveLength(
            visible ? 1 : 0,
        );
        expect(
            (await call("list_tasks", id, { status: "all" })).tasks,
        ).toHaveLength(visible ? 1 : 0);
        expect(
            (await call("search_tasks", id, { query: task.text })).tasks,
        ).toHaveLength(visible ? 1 : 0);

        const patch = {
            task: task.id,
            version: task.version,
            status: "done",
            note: "Resolved",
        };
        if (visible) {
            expect(detail).toMatchObject({
                canEdit: author,
                canClose: true,
                canMerge: author,
            });
            expect(
                (await call("follow_task", id, { task: task.id, follow: true }))
                    .task,
            ).toMatchObject({ following: true });
            const updated = await call("update_task", id, patch);
            expect(updated.task).toMatchObject({
                status: "done",
                note: "Resolved",
                kind: "direct",
                assigned_by: { name: "author" },
            });
            const reopened = await updateTask(viewer(id), task.id, {
                version: task.version + 1,
                status: "open",
                note: null,
            });
            expect(reopened).toMatchObject({ status: "open", note: null });
            if (assignee) {
                for (const change of [
                    { text: "Edit" },
                    { dueDate: "2026-12-07" },
                    { assigneePersonId: null },
                    { status: "dropped" as const },
                    { folderId: null },
                ]) {
                    await expect(
                        updateTask(viewer(id), task.id, {
                            version: reopened.version,
                            ...change,
                        }),
                    ).rejects.toMatchObject({ statusCode: 403 });
                }
            }
        } else {
            await expect(call("update_task", id, patch)).rejects.toMatchObject({
                outcome: "not_found",
            });
            await expect(
                call("follow_task", id, { task: task.id, follow: true }),
            ).rejects.toMatchObject({
                outcome: viewer(id).isOrg ? "denied" : "not_found",
            });
        }
    });

    it("lets a tasks-only MCP client filter visible direct tasks by their assignee", async () => {
        const task = await directTask();
        for (const id of ["author", "assignee"]) {
            expect(
                (await call("list_tasks", id, { assignee: assignment })).tasks,
            ).toEqual([expect.objectContaining({ id: task.id })]);
            expect(
                (
                    await call("search_tasks", id, {
                        query: task.text,
                        assignee: "Luma Veln",
                    })
                ).tasks,
            ).toEqual([expect.objectContaining({ id: task.id })]);
        }
        await expect(
            call("list_tasks", "member", { assignee: assignment }),
        ).rejects.toMatchObject({ outcome: "not_found" });
    });

    it("creates and converts tasks through the web handlers", async () => {
        const headers = {
            "content-type": "application/json",
            "x-test-user": "author",
        };
        const created = await postTask(
            new Request("https://example.test/api/tasks", {
                method: "POST",
                headers,
                body: JSON.stringify({
                    text: "Web assignment",
                    assigneePersonId: assignment,
                }),
            }),
        );
        expect(created.status).toBe(201);
        const task = await created.json();
        expect(task).toMatchObject({ source: "direct", version: 0 });
        const context = { params: Promise.resolve({ taskId: task.id }) };
        const request = (id: string, change: object) =>
            new Request(`https://example.test/api/tasks/${task.id}`, {
                method: "PATCH",
                headers: { ...headers, "x-test-user": id },
                body: JSON.stringify({ version: task.version, ...change }),
            });
        expect(
            (
                await patchTask(
                    request("assignee", { assigneePersonId: null }),
                    context,
                )
            ).status,
        ).toBe(403);
        expect(
            (await patchTask(request("curator", { status: "done" }), context))
                .status,
        ).toBe(404);
        expect(
            await (
                await patchTask(
                    request("author", { assigneePersonId: null }),
                    context,
                )
            ).json(),
        ).toMatchObject({ source: "personal", version: 1 });
        const rejected = await postTask(
            new Request("https://example.test/api/tasks", {
                method: "POST",
                headers,
                body: JSON.stringify({
                    text: "Web assignment",
                    assigneePersonId: "unknown",
                }),
            }),
        );
        expect(rejected.status).toBe(400);
        expect(await rejected.json()).toMatchObject({
            code: "INVALID_INPUT",
            details: { field: "assigneePersonId" },
        });
    });

    it("converts with versions and badges, hides withdrawn follows, and validates people", async () => {
        let task = await directTask();
        expect(task).toMatchObject({
            source: "direct",
            own: false,
            version: 1,
        });
        expect(await countNewTasks(viewer("assignee"))).toBe(1);
        expect(await countNewTasks(viewer("author"))).toBe(0);
        await followTask(viewer("assignee"), task.id, true);
        await db()
            .insert(people)
            .values([
                {
                    id: "member-person",
                    userId: "org",
                    displayName: encryptText("Vilém Novák"),
                    primaryEmailHash: viewer("member").emailHash,
                },
                {
                    id: "author-person",
                    userId: "org",
                    displayName: encryptText("Jitka Dvořáková"),
                    primaryEmailHash: viewer("author").emailHash,
                },
                {
                    id: "private-person",
                    userId: "author",
                    displayName: encryptText("Private contact"),
                },
            ]);
        await expect(
            updateTask(viewer("author"), task.id, {
                version: 0,
                assigneePersonId: null,
            }),
        ).rejects.toMatchObject({ statusCode: 409 });
        await expect(
            updateTask(viewer("author"), task.id, {
                version: task.version,
                assigneePersonId: "private-person",
            }),
        ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_INPUT" });
        task = await updateTask(viewer("author"), task.id, {
            version: task.version,
            assigneePersonId: "member-person",
        });
        expect(await getCallerTask(viewer("assignee"), task.id)).toBeNull();
        expect(await list("assignee", "followed")).toEqual([]);
        expect(await list("member", "mine")).toHaveLength(1);
        task = await updateTask(viewer("author"), task.id, {
            version: task.version,
            assigneePersonId: assignment,
        });
        expect(await list("assignee", "followed")).toHaveLength(1);
        task = await updateTask(viewer("author"), task.id, {
            version: task.version,
            assigneePersonId: null,
        });
        expect(task).toMatchObject({
            source: "personal",
            own: true,
            assignee: null,
        });
        task = await updateTask(viewer("author"), task.id, {
            version: task.version,
            assigneePersonId: assignment,
        });
        task = await updateTask(viewer("author"), task.id, {
            version: task.version,
            assigneePersonId: "author-person",
        });
        expect(task).toMatchObject({
            source: "personal",
            own: true,
            assignee: null,
        });
        expect(await getCallerTask(viewer("assignee"), task.id)).toBeNull();
    });

    it("checks current email and preserves an unassigned direct task after person deletion", async () => {
        const task = await directTask();
        await db()
            .update(people)
            .set({ primaryEmailHash: viewer("member").emailHash })
            .where(eq(people.id, assignment));
        expect(await getCallerTask(viewer("assignee"), task.id)).toBeNull();
        expect(await list("member", "mine")).toHaveLength(1);
        await db().delete(people).where(eq(people.id, assignment));
        expect(await list("member", "mine")).toEqual([]);
        expect(await list("author", "followed")).toEqual([
            expect.objectContaining({
                id: task.id,
                source: "direct",
                assignee: null,
            }),
        ]);
    });

    it("keeps the assignment when an Organization person is merged into a survivor without a primary email", async () => {
        const task = await directTask();
        await db()
            .insert(people)
            .values({
                id: "surviving-person",
                userId: "org",
                displayName: encryptText("Jitka Dvořáková"),
            });
        await mergePeople("org", "surviving-person", assignment);
        expect(await getCallerTask(viewer("assignee"), task.id)).toMatchObject({
            assignee: { personId: "surviving-person" },
        });
        const redirected = await createPersonalTask(viewer("author"), {
            text: "Assignment through a redirect",
            assigneePersonId: assignment,
        });
        expect(redirected.assignee?.personId).toBe("surviving-person");
        expect(
            (
                await call("create_task", "author", {
                    text: "MCP assignment through a redirect",
                    assignee: assignment,
                })
            ).task,
        ).toMatchObject({ assignee: { id: "surviving-person" } });

        const [archived] = await personalTasksForArchive({
            kind: "personal",
            userId: "author",
        });
        await db()
            .delete(recordingTasks)
            .where(eq(recordingTasks.id, archived.id));
        const originalReference = {
            ...archived,
            assignee: { personId: assignment, name: "Luma Veln" },
        };
        expect(
            await restoreTaskArchive(viewer("author"), {
                personal: [originalReference],
            }),
        ).toMatchObject({ tasks: 1, skipped: 0 });
        expect(
            await getCallerTask(viewer("assignee"), archived.id),
        ).toMatchObject({ assignee: { personId: "surviving-person" } });
    });

    it("keeps the author's Private folder out of assignee outputs and clears it on deletion", async () => {
        let task = await directTask();
        await db()
            .insert(recordingFolders)
            .values([
                {
                    id: "private-root",
                    userId: "author",
                    kind: "private",
                    name: encryptText("Private"),
                    nameHash: "private-root",
                },
                {
                    id: "public-root",
                    userId: "author",
                    kind: "public",
                    name: encryptText("Public"),
                    nameHash: "public-root",
                },
                {
                    id: "private-tasks",
                    parentId: "private-root",
                    userId: "author",
                    kind: "custom",
                    name: encryptText("Private task folder"),
                    nameHash: "private-task-folder",
                },
            ]);
        task = await updateTask(viewer("author"), task.id, {
            version: task.version,
            folderId: "private-tasks",
        });
        expect(
            (await list("author", "followed", false, "private-tasks"))[0]
                ?.folder,
        ).toMatchObject({ id: "private-tasks" });
        expect(
            (await getCallerTask(viewer("assignee"), task.id))?.folder,
        ).toBeFalsy();
        expect(
            (await call("list_tasks", "assignee", { list: "mine" })).tasks,
        ).toEqual([expect.objectContaining({ folder: null })]);
        await moveFolder({
            userId: "author",
            folderId: "private-tasks",
            parentId: "public-root",
        });
        expect(
            (await getCallerTask(viewer("author"), task.id))?.folder,
        ).toBeFalsy();
        await moveFolder({
            userId: "author",
            folderId: "private-tasks",
            parentId: "private-root",
        });
        task = await updateTask(viewer("author"), task.id, {
            version: task.version + 1,
            folderId: "private-tasks",
        });
        await deleteFolder("author", "private-tasks");
        expect(
            (await getCallerTask(viewer("author"), task.id))?.folder,
        ).toBeFalsy();
    });

    async function filedTask(assigneePersonId?: string) {
        const task = await createPersonalTask(viewer("author"), {
            text: assigneePersonId
                ? "Deliver the revised plan"
                : "Approve the budget",
            assigneePersonId,
        });
        await db()
            .update(recordingTasks)
            .set({ folderId: "team" })
            .where(eq(recordingTasks.id, task.id));
        return task;
    }

    async function addSource(
        userId: string,
        kind: "audio" | "mail" | "meeting",
    ) {
        const id = `${kind}-${userId}`;
        const occurredAt = new Date(Date.now() + 60_000);
        await db()
            .insert(chatterItems)
            .values({
                id,
                userId,
                kind,
                occurredAt,
                title: encryptText("Planning"),
            });
        await db()
            .insert(recordingFolderAssignments)
            .values({ itemId: id, userId, folderId: "team" });
        return { id, userId, occurredAt, timezone: null, zonemins: null };
    }

    it("files both kinds in an Organization folder and exposes its path only to authorized task viewers", async () => {
        await db()
            .insert(recordingFolders)
            .values({
                id: "restricted",
                userId: "org",
                parentId: "team",
                name: encryptText("Restricted"),
                nameHash: "restricted",
                kind: "custom",
                restrictedAt: new Date(),
            });
        await expect(
            createPersonalTask(viewer("author"), {
                text: "Restricted",
                folderId: "restricted",
            }),
        ).rejects.toMatchObject({ statusCode: 403 });
        const own = await createPersonalTask(viewer("author"), {
            text: "Own task",
            folderId: "team",
        });
        const direct = await directTask();
        const filed = await updateTask(viewer("author"), direct.id, {
            folderId: "team",
            version: direct.version,
        });
        expect(filed.folder).toMatchObject({ id: "team", name: "Team" });
        expect(
            (await list("author", "all", false, "team")).map((task) => task.id),
        ).toEqual(expect.arrayContaining([own.id, direct.id]));
        expect(await list("assignee", "all", false, "team")).toEqual([
            expect.objectContaining({
                id: direct.id,
                folder: expect.objectContaining({ name: "Team" }),
            }),
        ]);
        expect(
            (await call("list_tasks", "assignee", { list: "mine" })).tasks,
        ).toEqual([
            expect.objectContaining({
                folder: expect.objectContaining({ name: "Team" }),
            }),
        ]);
        for (const id of ["member", "curator", "org"]) {
            const response = await getTaskList(
                new Request(
                    "https://example.test/api/tasks?tab=all&folder=team",
                    { headers: { "x-test-user": id } },
                ),
            );
            expect((await response.json()).tasks).toEqual([]);
            expect(await list(id, "all", false, "team")).toEqual([]);
        }
        const [archived] = (
            await personalTasksForArchive({
                kind: "personal",
                userId: "author",
            })
        ).filter((task) => task.id === direct.id);
        await db()
            .delete(recordingTasks)
            .where(eq(recordingTasks.id, direct.id));
        await restoreTaskArchive(viewer("author"), {
            personal: [archived],
            folders: [{ id: "team", restoredId: "team" }],
        });
        expect(
            (await getCallerTask(viewer("assignee"), direct.id))?.folder,
        ).toMatchObject({ id: "team" });
        await db()
            .insert(recordingFolders)
            .values({
                id: "parent",
                userId: "org",
                parentId: "org-root",
                name: encryptText("Planning"),
                nameHash: "parent",
                kind: "custom",
            });
        await moveFolder({
            userId: "curator",
            canCurate: true,
            folderId: "team",
            parentId: "parent",
        });
        expect(
            await getCallerTask(viewer("assignee"), direct.id),
        ).toMatchObject({
            folder: { id: "team", path: "Organization / Planning / Team" },
        });
        await db()
            .update(recordingFolders)
            .set({ restrictedAt: new Date() })
            .where(eq(recordingFolders.id, "team"));
        for (const id of ["author", "assignee"]) {
            expect(await getCallerTask(viewer(id), direct.id)).toMatchObject({
                id: direct.id,
                folder: null,
            });
            expect(await list(id, "all", false, "team")).toEqual([]);
        }
        expect(
            await db()
                .select({ folderId: recordingTasks.folderId })
                .from(recordingTasks)
                .where(eq(recordingTasks.id, direct.id)),
        ).toEqual([{ folderId: "team" }]);
    });

    it.each([
        "audio",
        "mail",
    ] as const)("recognizes only visible filed tasks in later %s", async (kind) => {
        const own = await filedTask();
        const direct = await filedTask(assignment);
        const unfiled = await directTask();
        for (const id of ["author", "assignee", "member"]) {
            const recording = await addSource(id, kind);
            for (const orgView of [false, true]) {
                const context = await loadTasksPromptContext({
                    recording,
                    transcriptionId: null,
                    orgView,
                    reviewer: viewer(id),
                    noun: kind === "mail" ? "mail" : "recording",
                    itemText: `${own.text} ${direct.text} ${unfiled.text}`,
                });
                expect([...context.refs.values()].sort()).toEqual(
                    (orgView || id === "member"
                        ? []
                        : id === "author"
                          ? [own.id, direct.id]
                          : [direct.id]
                    ).sort(),
                );
            }
        }
    });

    it("routes an edit to the author and lets the reviewing assignee complete a direct task", async () => {
        const task = await filedTask(assignment);
        const completing = await filedTask(assignment);
        const record = await addSource("assignee", "mail");
        await db().transaction((tx) =>
            writeTaskProposalsInTx(tx, {
                recordingId: record.id,
                ownerUserId: "assignee",
                actorUserId: "assignee",
                proposals: {
                    source: "riffado",
                    reviewer: viewer("assignee"),
                    fingerprintOf: (text) => text,
                    tasks: [],
                    updates: [
                        {
                            taskId: completing.id,
                            kind: "done",
                            quote: "Completed the plan",
                            dueDate: null,
                            duePhrase: null,
                            evidenceStartMs: null,
                        },
                        {
                            taskId: task.id,
                            kind: "due",
                            quote: "Due next month",
                            dueDate: "2027-01-15",
                            duePhrase: "next month",
                            evidenceStartMs: null,
                        },
                    ],
                },
            }),
        );
        const proposals = await db().select().from(taskUpdateProposals);
        expect(proposals.map((proposal) => proposal.kind).sort()).toEqual([
            "done",
            "due",
        ]);
        for (const proposal of proposals) {
            await tickUpdateProposal(
                viewer("assignee"),
                record.id,
                proposal.id,
                true,
                proposal.version,
            );
        }
        await acceptReview(viewer("assignee"), record.id);
        await db()
            .update(recordingFolderAssignments)
            .set({ withheld: true })
            .where(eq(recordingFolderAssignments.itemId, record.id));
        expect(await listRoutedTaskProposals(viewer("assignee"))).toEqual([]);
        const [due] = await listRoutedTaskProposals(viewer("author"));
        expect(due).toMatchObject({
            taskId: task.id,
            kind: "due",
            sourceItemId: null,
            quote: null,
            duePhrase: null,
        });
        expect(await countRoutedTaskProposals(viewer("member"))).toBe(0);
        const response = await decideProposal(
            new Request("https://example.test/api/tasks/proposals", {
                method: "PATCH",
                body: JSON.stringify({ decision: "apply" }),
            }),
            { params: Promise.resolve({ proposalId: due.id }) },
        );
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
            state: "applied",
        });
        expect(await getCallerTask(viewer("author"), task.id)).toMatchObject({
            dueDate: "2027-01-15",
            duePhrase: null,
            version: task.version + 1,
        });
        expect(
            await getCallerTask(viewer("assignee"), completing.id),
        ).toMatchObject({ status: "done", version: completing.version + 1 });
        expect(
            await db()
                .select()
                .from(taskMentions)
                .where(eq(taskMentions.taskId, completing.id)),
        ).toEqual([expect.objectContaining({ matchDecision: "accepted" })]);
        expect(
            await taskMentionsForArchive(
                { kind: "personal", userId: "assignee" },
                new Set(),
                new Set([record.id]),
            ),
        ).toEqual([]);
    });

    it("keeps private mention evidence and legacy row evidence from the assignee", async () => {
        const task = await directTask();
        const record = await addSource("author", "audio");
        await db()
            .delete(recordingFolderAssignments)
            .where(eq(recordingFolderAssignments.itemId, record.id));
        await db()
            .insert(taskMentions)
            .values({
                taskId: task.id,
                itemId: record.id,
                userId: "author",
                view: "private",
                quote: encryptText("Private mention"),
                statementAt: new Date(),
                matchDecision: "accepted",
            });
        await db()
            .update(recordingTasks)
            .set({
                quote: encryptText("Legacy evidence"),
                duePhrase: encryptText("Legacy phrase"),
            })
            .where(eq(recordingTasks.id, task.id));
        expect(await getCallerTask(viewer("author"), task.id)).toMatchObject({
            quote: "Private mention",
            evidenceItemId: record.id,
        });
        expect(await getCallerTask(viewer("assignee"), task.id)).toMatchObject({
            quote: null,
            duePhrase: null,
            evidenceItemId: null,
        });
    });

    it("keeps mail guardrails when a historical own task with a mail note becomes direct", async () => {
        const address = "owner.secret";
        await db()
            .insert(mailAddresses)
            .values({
                localPart: encryptText(address),
                localPartHash: localPartHash(address),
                kind: "secret",
                status: "blocked",
            });
        const own = await createPersonalTask(viewer("author"), {
            text: "Mail follow-up",
        });
        await db()
            .update(recordingTasks)
            .set({ note: encryptText(`Reply to ${address}@mail.example.test`) })
            .where(eq(recordingTasks.id, own.id));
        await db().insert(taskMentions).values({
            taskId: own.id,
            itemId: "private",
            userId: "author",
            view: "private",
            statementAt: new Date(),
            matchDecision: "home",
        });
        const task = await updateTask(viewer("author"), own.id, {
            version: own.version,
            assigneePersonId: assignment,
        });
        const withMail = await call(
            "list_tasks",
            "assignee",
            { list: "mine" },
            true,
        );
        expect(withMail.tasks).toEqual([
            expect.objectContaining({
                untrusted: true,
                note: expect.stringContaining("Reply to"),
            }),
        ]);
        expect(JSON.stringify(withMail)).not.toContain(address);
        await expect(
            call("update_task", "assignee", {
                task: task.id,
                version: task.version,
                note: null,
            }),
        ).rejects.toMatchObject({ outcome: "denied" });
        expect(
            (
                await call(
                    "update_task",
                    "assignee",
                    { task: task.id, version: task.version, note: null },
                    true,
                )
            ).task,
        ).toMatchObject({ note: null });
    });

    it("includes visible filed tasks in agenda selection, drafts and manual links", async () => {
        const own = await filedTask();
        const direct = await filedTask(assignment);
        for (const id of ["author", "assignee", "member"]) {
            const record = await addSource(id, "meeting");
            const [agenda] = await db()
                .insert(meetingAgendas)
                .values({ id: record.id, meetingItemId: record.id, userId: id })
                .returning();
            const expected =
                id === "author"
                    ? [own.id, direct.id]
                    : id === "assignee"
                      ? [direct.id]
                      : [];
            const { draft } = await agendaSuggestionInputs({
                agenda,
                folderId: "team",
                userId: id,
                orgUserId: "org",
                viewer: viewer(id),
            });
            expect(draft.tasks.map((task) => task.id).sort()).toEqual(
                expected.sort(),
            );
            const older = await olderTasks(id, record.id, "all");
            expect(older.map((task) => task.id).sort()).toEqual(
                expected.sort(),
            );
            const eligible = await db()
                .select({ id: recordingTasks.id })
                .from(recordingTasks)
                .leftJoin(
                    chatterItems,
                    eq(chatterItems.id, recordingTasks.itemId),
                )
                .where(blockTaskEligibility(viewer(id), record.id));
            expect(eligible.map((task) => task.id).sort()).toEqual(expected);
            for (const taskId of expected)
                await addAgendaTask(id, record.id, taskId);
            expect(await getMeeting(id, record.id)).toMatchObject({
                tasks: expect.arrayContaining(
                    expected.map((taskId) =>
                        expect.objectContaining({ id: taskId }),
                    ),
                ),
            });
        }
    });

    it("snapshots filed own and direct tasks when preparing an agenda", async () => {
        const own = await filedTask();
        const direct = await filedTask(assignment);
        for (const [userId, ids] of [
            ["author", [own.id, direct.id]],
            ["assignee", [direct.id]],
        ] as const) {
            const { id: agendaId, meeting } = await prepareMeeting(userId, {
                folderId: "team",
                title: "Follow-up",
            });
            expect(meeting).toMatchObject({
                tasks: expect.arrayContaining(
                    ids.map((id) =>
                        expect.objectContaining({
                            id,
                            agendaOrigin: "last_meeting",
                        }),
                    ),
                ),
            });
            const listed = await listMeetings(userId, { includePast: true });
            expect(listed.find(({ id }) => id === agendaId)).toMatchObject({
                counts: { tasks: ids.length },
            });
        }
    });

    it("discloses inaccessible carry-over even when the recipient can see the snapshot source", async () => {
        const own = await filedTask();
        const direct = await filedTask(assignment);
        const previous = await addSource("author", "audio");
        const meeting = await addSource("author", "meeting");
        await db().insert(meetingAgendas).values({
            id: meeting.id,
            meetingItemId: meeting.id,
            userId: "author",
            snapshotSourceItemId: previous.id,
        });
        await db().insert(itemShares).values({
            itemId: meeting.id,
            userId: "author",
            receiverUserId: "member",
            state: "accepted",
        });
        await db()
            .insert(agendaTasks)
            .values(
                [own, direct].map((task, position) => ({
                    agendaId: meeting.id,
                    taskId: task.id,
                    userId: "author",
                    origin: "last_meeting" as const,
                    position,
                })),
            );
        expect(
            await agendaTaskShareDisclosure("author", meeting.id),
        ).toMatchObject({ count: 2 });
        expect(await getMeeting("member", meeting.id)).toMatchObject({
            tasks: [],
        });
        await db()
            .update(meetingAgendas)
            .set({ recordingItemId: previous.id, absorbedAt: new Date() })
            .where(eq(meetingAgendas.id, meeting.id));
        expect(await loadRecordingAgenda("author", previous.id)).toMatchObject({
            tasks: expect.arrayContaining([
                expect.objectContaining({ id: direct.id }),
                expect.objectContaining({ id: own.id }),
            ]),
        });
        expect(
            await loadRecordingAgenda("author", previous.id, {
                organizationOnly: true,
            }),
        ).toMatchObject({ tasks: [] });
    });

    it.each([
        ["item", "direct", "item"],
        ["direct", "item", "item"],
        ["own", "item", "item"],
        ["own", "direct", "direct"],
        ["direct", "own", "direct"],
        ["direct", "another-direct", "another-direct"],
        ["own", "another-own", "another-own"],
    ] as const)("merges %s into %s and keeps %s", async (from, to, keep) => {
        const tasks = {
            item: await itemTask(),
            direct: await directTask(),
            "another-direct": await createPersonalTask(viewer("author"), {
                text: "Second assignment",
                assigneePersonId: assignment,
            }),
            own: await createPersonalTask(viewer("author"), {
                text: "Own task",
            }),
            "another-own": await createPersonalTask(viewer("author"), {
                text: "Second own task",
            }),
        };
        const source = tasks[from];
        const target = tasks[to];
        const preview = await previewTaskMerge(
            viewer("author"),
            source.id,
            target.id,
        );
        expect(preview).toMatchObject({
            keepId: tasks[keep].id,
            privateToShared: !["another-direct", "another-own"].includes(keep),
        });
        const survivor = await mergeTaskIntoTask(
            viewer("author"),
            source.id,
            target.id,
            {
                sourceVersion: source.version,
                targetVersion: target.version,
                confirmPrivateToShared: true,
            },
        );
        expect(survivor.id).toBe(tasks[keep].id);
        expect(survivor.text).toContain(source.text);
        expect(survivor.text).toContain(target.text);
    });

    it("allows the assignee to append their own task while requiring confirmation only on the web", async () => {
        const direct = await directTask();
        const own = await createPersonalTask(viewer("assignee"), {
            text: "Assignee's own task",
        });
        const item = await itemTask();
        await expect(
            previewTaskMerge(viewer("assignee"), direct.id, item.id),
        ).rejects.toMatchObject({ statusCode: 403 });
        const preview = await previewTaskMerge(
            viewer("assignee"),
            own.id,
            direct.id,
        );
        expect(preview).toMatchObject({
            keepId: direct.id,
            privateToShared: true,
            audience: { kind: "person", name: "author" },
        });
        const body = {
            targetTaskId: direct.id,
            sourceVersion: own.version,
            targetVersion: direct.version,
        };
        const mergeWeb = (confirmPrivateToShared: boolean) =>
            postMerge(
                new Request("https://example.test/api/tasks/merge", {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        "x-test-user": "assignee",
                    },
                    body: JSON.stringify({ ...body, confirmPrivateToShared }),
                }),
                { params: Promise.resolve({ taskId: own.id }) },
            );
        expect((await mergeWeb(false)).status).toBe(403);
        expect((await mergeWeb(true)).status).toBe(200);
        const second = await createPersonalTask(viewer("assignee"), {
            text: "Second own task",
        });
        const result = await call("merge_tasks", "assignee", {
            keep: direct.id,
            merge: second.id,
            keep_version: direct.version + 1,
            merge_version: second.version,
        });
        expect(result.task).toMatchObject({
            id: direct.id,
            text: expect.stringContaining(second.text),
        });
        expect(await getCallerTask(viewer("member"), direct.id)).toBeNull();
    });

    it.each([
        ["author", false],
        ["author", true],
        ["assignee", false],
        ["assignee", true],
    ] as const)("keeps the direct task for %s with chosen direct target=%s", async (actor, directTarget) => {
        const direct = await directTask();
        const item =
            actor === "author"
                ? { id: "private" }
                : await addSource(actor, "mail");
        if (actor === "assignee")
            await db()
                .delete(recordingFolderAssignments)
                .where(eq(recordingFolderAssignments.itemId, item.id));
        const task = await addTask(viewer(actor), item.id, {
            text: "Item task",
            status: "open",
        });
        const [from, to] = directTarget ? [task, direct] : [direct, task];
        expect(
            await previewTaskMerge(viewer(actor), from.id, to.id),
        ).toMatchObject({
            keepId: direct.id,
            audience: {
                kind: "person",
                name: actor === "author" ? "assignee" : "author",
            },
        });
        expect(
            await mergeTaskIntoTask(viewer(actor), from.id, to.id, {
                confirmPrivateToShared: true,
            }),
        ).toMatchObject({ id: direct.id });
    });

    it.each([
        false,
        true,
    ])("keeps the chosen private target with item target=%s", async (itemTarget) => {
        const own = await createPersonalTask(viewer("author"), {
            text: "Own task",
        });
        const item = await itemTask("private");
        const [from, to] = itemTarget ? [own, item] : [item, own];
        expect(
            await previewTaskMerge(viewer("author"), from.id, to.id),
        ).toMatchObject({
            keepId: to.id,
        });
    });

    it("reports the former direct assignee and requires confirmation for a loss alone", async () => {
        const direct = await directTask();
        const own = await createPersonalTask(viewer("author"), {
            text: "Private duplicate",
        });
        expect(
            await previewTaskMerge(viewer("author"), direct.id, own.id),
        ).toMatchObject({
            keepId: direct.id,
        });
        await db()
            .insert(people)
            .values({
                id: "second-assignee",
                userId: "org",
                displayName: encryptText("Second assignee"),
                primaryEmail: encryptText("member@example.test"),
                primaryEmailHash: lookupHash("member@example.test"),
            });
        const other = await createPersonalTask(viewer("author"), {
            text: "Another direct task",
            assigneePersonId: "second-assignee",
        });
        expect(
            await previewTaskMerge(viewer("author"), direct.id, other.id),
        ).toMatchObject({
            keepId: other.id,
            audience: { kind: "person", name: "member" },
            losses: [{ kind: "person", name: "assignee" }],
        });
        await db()
            .update(recordingTasks)
            .set({ assigneePersonId: null })
            .where(eq(recordingTasks.id, other.id));
        const response = await postMerge(
            new Request("https://example.test/api/tasks/merge", {
                method: "POST",
                body: JSON.stringify({
                    targetTaskId: other.id,
                    sourceVersion: direct.version,
                    targetVersion: other.version,
                }),
            }),
            { params: Promise.resolve({ taskId: direct.id }) },
        );
        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({
            details: { field: "confirmPrivateToShared" },
        });
        await db()
            .update(recordingTasks)
            .set({ assigneePersonId: "second-assignee" })
            .where(eq(recordingTasks.id, other.id));
        const merged = await call("merge_tasks", "author", {
            keep: other.id,
            merge: direct.id,
            keep_version: other.version,
            merge_version: direct.version,
        });
        expect(merged.task).toMatchObject({ id: other.id });
        expect(await getCallerTask(viewer("assignee"), other.id)).toBeNull();
        expect(await getCallerTask(viewer("member"), other.id)).toMatchObject({
            text: expect.stringContaining(direct.text),
        });
    });

    it.each([
        "person",
        "restricted",
    ] as const)("reports lost %s access when an item task merges into direct", async (kind) => {
        const direct = await directTask();
        const item = await itemTask("private");
        if (kind === "person") {
            await db().insert(itemShares).values({
                userId: "author",
                receiverUserId: "member",
                itemId: "private",
                state: "accepted",
            });
        } else {
            await db()
                .update(recordingFolders)
                .set({ restrictedAt: new Date() })
                .where(eq(recordingFolders.id, "team"));
            await db()
                .insert(restrictedFolderMembers)
                .values({ folderId: "team", userId: "member" });
            await db().insert(recordingFolderAssignments).values({
                itemId: "private",
                userId: "author",
                folderId: "team",
                withheld: false,
                releasedAt: new Date(),
            });
        }
        expect(
            await previewTaskMerge(viewer("author"), item.id, direct.id),
        ).toMatchObject({
            keepId: direct.id,
            losses: [
                {
                    kind:
                        kind === "person" ? "itemShares" : "restrictedFolders",
                },
            ],
        });
        const own = await createPersonalTask(viewer("author"), {
            text: "Own task",
        });
        expect(
            await previewTaskMerge(viewer("author"), own.id, item.id),
        ).toMatchObject({
            audience: { kind: "item" },
        });
        expect(
            await getVisibleTask(
                { ...viewer("member"), includeReceived: true },
                item.id,
            ),
        ).not.toBeNull();
        await mergeTaskIntoTask(viewer("author"), item.id, direct.id, {
            confirmPrivateToShared: true,
        });
        expect(await getCallerTask(viewer("member"), direct.id)).toBeNull();
        expect(
            await getCallerTask(viewer("assignee"), direct.id),
        ).toMatchObject({
            text: expect.stringContaining(item.text),
        });
    });

    it("warns before merging into a released placement in a restricted folder", async () => {
        await db()
            .update(recordingFolders)
            .set({ restrictedAt: new Date() })
            .where(eq(recordingFolders.id, "team"));
        await db()
            .insert(restrictedFolderMembers)
            .values({ folderId: "team", userId: "member" });
        await db()
            .update(recordingFolderAssignments)
            .set({ withheld: false, releasedAt: new Date() })
            .where(eq(recordingFolderAssignments.itemId, "shared"));
        const item = await itemTask();
        const own = await createPersonalTask(viewer("author"), {
            text: "Own task",
        });
        expect(
            await previewTaskMerge(viewer("author"), own.id, item.id),
        ).toMatchObject({
            keepId: item.id,
            audience: { kind: "item" },
            privateToShared: true,
        });
        await expect(
            mergeTaskIntoTask(viewer("author"), own.id, item.id),
        ).rejects.toMatchObject({
            statusCode: 403,
            details: { field: "confirmPrivateToShared" },
        });
    });

    it("refuses an item-less task into an Organization survivor the caller cannot edit", async () => {
        const task = await itemTask();
        const own = await createPersonalTask(viewer("member"), {
            text: "My task",
        });
        await expect(
            previewTaskMerge(viewer("member"), own.id, task.id),
        ).rejects.toMatchObject({ statusCode: 403 });
        expect(
            (
                await searchAssignedMergeCandidates(viewer("member"), own.id, {
                    text: "",
                    offset: 0,
                    limit: 20,
                })
            )?.candidates,
        ).toEqual([]);
    });

    async function agendaWithPrivatePoint() {
        const own = await filedTask();
        const meeting = await addSource("author", "meeting");
        await db().insert(meetingAgendas).values({
            id: meeting.id,
            meetingItemId: meeting.id,
            userId: "author",
        });
        await db()
            .insert(agendaPoints)
            .values({
                id: "private-point",
                agendaId: meeting.id,
                userId: "author",
                authorUserId: "author",
                text: encryptText("Sensitive agenda point"),
                position: 0,
                sources: { itemIds: [], taskIds: [own.id] },
            });
        await addAgendaTask("author", meeting.id, own.id);
        return { own, meeting };
    }

    it("exports and counts only points visible to the archive scope or list viewer", async () => {
        const { meeting } = await agendaWithPrivatePoint();
        const personal = await collectArchivedMeetings({
            kind: "personal",
            userId: "author",
        });
        expect(
            personal.find((agenda) => agenda.id === meeting.id)?.points,
        ).toHaveLength(1);
        const org = await collectArchivedMeetings({
            kind: "organization",
            orgUserId: "org",
        });
        expect(org.find((agenda) => agenda.id === meeting.id)?.points).toEqual(
            [],
        );
        const meetings = await listMeetings("member", { includePast: true });
        expect(
            meetings.find((agenda) => agenda.id === meeting.id)?.counts.points,
        ).toBe(0);
    });

    it("keeps item-less tasks and derived points in the download only", async () => {
        const { meeting, own } = await agendaWithPrivatePoint();
        const direct = await filedTask(assignment);
        await addAgendaTask("author", meeting.id, direct.id);
        const detail = await getMeeting("author", meeting.id);
        if (detail.unchanged) throw new Error("Missing agenda");
        const download = meetingMarkdown(detail);
        const calendar = meetingMarkdown(detail, true, "en", true);
        for (const text of [own.text, direct.text, "Sensitive agenda point"]) {
            expect(download).toContain(text);
            expect(calendar).not.toContain(text);
        }
    });

    it("puts the sub-points of a point left out of the calendar in its place", async () => {
        const { meeting } = await agendaWithPrivatePoint();
        await db()
            .update(agendaPoints)
            .set({ position: 1 })
            .where(eq(agendaPoints.id, "private-point"));
        const point = (
            id: string,
            position: number,
            parentId: string | null = null,
        ) => ({
            id,
            agendaId: meeting.id,
            userId: "author",
            authorUserId: "author",
            text: encryptText(`Point ${id}`),
            position,
            parentId,
        });
        await db()
            .insert(agendaPoints)
            .values([
                point("first", 0),
                point("last", 2),
                point("child-a", 0, "private-point"),
                point("child-b", 1, "private-point"),
                point("grandchild", 0, "child-a"),
            ]);
        const detail = await getMeeting("author", meeting.id);
        if (detail.unchanged) throw new Error("Missing agenda");
        const points = (markdown: string) =>
            markdown
                .split("\n")
                .filter((line) => /^\s*- (Point|Sensitive)/u.test(line));
        expect(points(meetingMarkdown(detail, false, "en", true))).toEqual([
            "- Point first",
            "- Point child-a",
            "  - Point grandchild",
            "- Point child-b",
            "- Point last",
        ]);
        expect(points(meetingMarkdown(detail, false))).toEqual([
            "- Point first",
            "- Sensitive agenda point",
            "  - Point child-a",
            "    - Point grandchild",
            "  - Point child-b",
            "- Point last",
        ]);
    });

    it("preserves agenda provenance and editing when an own task is merged", async () => {
        const { own, meeting } = await agendaWithPrivatePoint();
        const survivor = await createPersonalTask(viewer("author"), {
            text: "Survivor",
        });
        const before = await getMeeting("author", meeting.id);
        await db()
            .insert(agendaSuggestions)
            .values({
                id: "private-suggestion",
                userId: "author",
                agendaId: meeting.id,
                text: encryptText("Derived task suggestion"),
                kind: "ai",
                sources: { itemIds: [], taskIds: [own.id, survivor.id] },
            });
        await mergeTaskIntoTask(viewer("author"), own.id, survivor.id);
        expect(
            await db()
                .select({ sources: agendaPoints.sources })
                .from(agendaPoints)
                .where(eq(agendaPoints.id, "private-point")),
        ).toEqual([{ sources: { itemIds: [], taskIds: [survivor.id] } }]);
        expect(
            await db()
                .select({ sources: agendaSuggestions.sources })
                .from(agendaSuggestions)
                .where(eq(agendaSuggestions.id, "private-suggestion")),
        ).toEqual([{ sources: { taskIds: [survivor.id], itemIds: [] } }]);
        expect(
            await getMeeting("author", meeting.id, before.cursor),
        ).toMatchObject({
            points: [expect.objectContaining({ id: "private-point" })],
        });
        expect(await getMeeting("member", meeting.id)).toMatchObject({
            points: [],
        });
        await expect(
            getAgendaText("author", meeting.id, "point:private-point:text"),
        ).resolves.toBeDefined();
        await changePoint("author", meeting.id, "private-point", {
            version: 0,
            text: "Edited agenda point",
        });
        expect(await getMeeting("author", meeting.id)).toMatchObject({
            points: [expect.objectContaining({ text: "Edited agenda point" })],
        });
    });

    it("removes dependent points and suggestions before deleting a task author's account", async () => {
        const direct = await directTask();
        const meeting = await addSource("assignee", "meeting");
        await db().insert(meetingAgendas).values({
            id: meeting.id,
            meetingItemId: meeting.id,
            userId: "assignee",
        });
        const sources = { itemIds: [], taskIds: [direct.id] };
        await db()
            .insert(agendaPoints)
            .values({
                id: "foreign-point",
                agendaId: meeting.id,
                userId: "assignee",
                authorUserId: "assignee",
                text: encryptText("Derived private point"),
                sources,
            });
        await db()
            .insert(agendaSuggestions)
            .values({
                id: "foreign-suggestion",
                agendaId: meeting.id,
                userId: "assignee",
                text: encryptText("Derived private suggestion"),
                kind: "ai",
                sources,
            });
        expect(await getMeeting("assignee", meeting.id)).toMatchObject({
            points: [expect.objectContaining({ id: "foreign-point" })],
        });
        expect(await deleteUser("author")).toBe(true);
        expect(await getMeeting("member", meeting.id)).toMatchObject({
            points: [],
            suggestions: [],
        });
        expect(
            await db()
                .select()
                .from(agendaSuggestions)
                .where(eq(agendaSuggestions.id, "foreign-suggestion")),
        ).toEqual([]);
    });

    async function blockedQuery(pid: number) {
        let query = "";
        await expect
            .poll(
                async () => {
                    const [row] = await database.sql<{ query: string }[]>`
                select query from pg_stat_activity where datname = current_database()
                    and ${pid} = any(pg_blocking_pids(pid))`;
                    query = row?.query ?? "";
                    return Boolean(query);
                },
                { timeout: 1500 },
            )
            .toBe(true);
        return query;
    }

    async function whileRowLocked<T>(
        lock: (
            connection: Awaited<ReturnType<typeof database.sql.reserve>>,
        ) => Promise<unknown>,
        run: () => Promise<T>,
        check: (blockedQuery: string) => Promise<void>,
    ) {
        const locker = await database.sql.reserve();
        const [backend] = await locker<
            { pid: number }[]
        >`select pg_backend_pid() as pid`;
        await locker`begin`;
        await lock(locker);
        const running = run();
        void running.catch(() => {});
        try {
            await check(await blockedQuery(backend.pid));
        } finally {
            await locker`rollback`;
            locker.release();
            await running;
        }
        return running;
    }

    async function expectTasksLockable(taskIds: string[]) {
        const probe = await database.sql.reserve();
        await probe`begin`;
        try {
            const rows = await probe`select id from recording_tasks
                where id = any(${taskIds}::text[]) for update nowait`;
            expect(rows).toHaveLength(taskIds.length);
        } finally {
            await probe`rollback`;
            probe.release();
        }
    }

    it("waits for a citing agenda before taking either merge task lock", async () => {
        const { own, meeting } = await agendaWithPrivatePoint();
        const survivor = await filedTask();
        await whileRowLocked(
            (locker) =>
                locker`select id from meeting_agendas where id = ${meeting.id} for update`,
            () => mergeTaskIntoTask(viewer("author"), own.id, survivor.id),
            () => expectTasksLockable([own.id, survivor.id]),
        );
        const [point] = await db().select().from(agendaPoints);
        expect(point?.sources?.taskIds).toEqual([survivor.id]);
    });

    it("waits for a linked agenda before taking a task lock for status changes", async () => {
        const { own, meeting } = await agendaWithPrivatePoint();
        await whileRowLocked(
            (locker) =>
                locker`select id from meeting_agendas where id = ${meeting.id} for update`,
            () =>
                updateTask(viewer("author"), own.id, {
                    status: "done",
                    version: own.version,
                }),
            () => expectTasksLockable([own.id]),
        );
        expect(await getCallerTask(viewer("author"), own.id)).toMatchObject({
            status: "done",
        });
    });

    it("waits for a citing agenda before taking account task locks and bumps it once", async () => {
        const own = await filedTask();
        const direct = await directTask();
        const meeting = await addSource("member", "meeting");
        await db().insert(meetingAgendas).values({
            id: meeting.id,
            meetingItemId: meeting.id,
            userId: "member",
        });
        const sources = { taskIds: [own.id, direct.id], itemIds: [] };
        await db()
            .insert(agendaPoints)
            .values({
                agendaId: meeting.id,
                userId: "member",
                text: encryptText("Derived"),
                sources,
            });
        await db()
            .insert(agendaSuggestions)
            .values({
                agendaId: meeting.id,
                userId: "member",
                kind: "ai",
                text: encryptText("Draft"),
                sources,
            });
        const result = await whileRowLocked(
            (locker) =>
                locker`select id from meeting_agendas where id = ${meeting.id} for update`,
            () => deleteUser("author"),
            () => expectTasksLockable([own.id, direct.id]),
        );
        expect(result).toBe(true);
        expect(await db().select().from(agendaPoints)).toEqual([]);
        expect(await db().select().from(agendaSuggestions)).toEqual([]);
        const [updated] = await db().select().from(meetingAgendas);
        expect(updated?.version).toBe(1);
    });

    it.each([
        "merge",
        "account deletion",
    ] as const)("restarts %s when a writer commits a new citing agenda during task lock acquisition", async (operation) => {
        const own = await filedTask();
        const survivor = await createPersonalTask(viewer("author"), {
            text: "Survivor",
        });
        const meeting = await addSource("member", "meeting");
        await db().insert(meetingAgendas).values({
            id: meeting.id,
            userId: "member",
            meetingItemId: meeting.id,
        });
        const writer = await database.sql.reserve();
        const [backend] = await writer<
            { pid: number }[]
        >`select pg_backend_pid() as pid`;
        await writer`begin`;
        await writer`select id from meeting_agendas where id = ${meeting.id} for update`;
        await writer`select id from recording_tasks where id = ${own.id} for key share`;
        const running =
            operation === "merge"
                ? mergeTaskIntoTask(viewer("author"), own.id, survivor.id)
                : deleteUser("author");
        void running.catch(() => {});
        let committed = false;
        try {
            expect(await blockedQuery(backend.pid)).toMatch(
                /^select "(recording_tasks|id)"/,
            );
            await writer`insert into agenda_points (id, agenda_id, user_id, text, sources)
                    values ('late-point', ${meeting.id}, 'member', ${encryptText("New point")},
                        ${JSON.stringify({ taskIds: [own.id], itemIds: [] })}::jsonb)`;
            await writer`commit`;
            committed = true;
        } finally {
            if (!committed) await writer`rollback`;
            writer.release();
            await running;
        }
        const [point] = await db()
            .select()
            .from(agendaPoints)
            .where(eq(agendaPoints.id, "late-point"));
        if (operation === "merge")
            expect(point?.sources?.taskIds).toEqual([survivor.id]);
        else expect(point).toBeUndefined();
    });

    it("restarts deferred share routing when a writer links a new agenda during task lock acquisition", async () => {
        const task = await filedTask();
        await db()
            .insert(taskUpdateProposals)
            .values({
                taskId: task.id,
                itemId: "private",
                userId: "author",
                kind: "due",
                statementAt: new Date("2026-10-01T10:00:00Z"),
                state: "awaiting_share",
                dueDate: "2027-01-15",
                version: task.version,
            });
        const meeting = await addSource("member", "meeting");
        await db().insert(meetingAgendas).values({
            id: meeting.id,
            userId: "member",
            meetingItemId: meeting.id,
        });
        const writer = await database.sql.reserve();
        const [backend] = await writer<
            { pid: number }[]
        >`select pg_backend_pid() as pid`;
        await writer`begin`;
        await writer`select id from meeting_agendas where id = ${meeting.id} for update`;
        await writer`select id from recording_tasks where id = ${task.id} for key share`;
        const running = db().transaction((tx) =>
            routeAwaitingShareTaskProposalsInTx(tx, "private"),
        );
        void running.catch(() => {});
        let committed = false;
        try {
            expect(await blockedQuery(backend.pid)).toMatch(
                /^select "(recording_tasks|id)"/,
            );
            await writer`insert into agenda_tasks (user_id, agenda_id, task_id, origin)
                    values ('member', ${meeting.id}, ${task.id}, 'older')`;
            await writer`commit`;
            committed = true;
        } finally {
            if (!committed) await writer`rollback`;
            writer.release();
        }
        await running;
        expect(await getCallerTask(viewer("author"), task.id)).toMatchObject({
            dueDate: "2027-01-15",
        });
    });

    it("promotes surviving sub-points in place and retains their documents and visibility", async () => {
        const own = await filedTask();
        const privateItem = await addSource("member", "mail");
        await db()
            .delete(recordingFolderAssignments)
            .where(eq(recordingFolderAssignments.itemId, privateItem.id));
        const item = await addTask(viewer("member"), privateItem.id, {
            text: "Member's task",
            status: "open",
        });
        const meeting = await addSource("member", "meeting");
        await db().insert(meetingAgendas).values({
            id: meeting.id,
            meetingItemId: meeting.id,
            userId: "member",
        });
        await db()
            .insert(agendaPoints)
            .values(
                [
                    { id: "before", position: 0 },
                    {
                        id: "derived",
                        position: 1,
                        sources: { itemIds: [], taskIds: [own.id] },
                    },
                    {
                        id: "manual",
                        position: 0,
                        parentId: "derived",
                        groupKey: "discuss" as const,
                    },
                    {
                        id: "sourced",
                        position: 1,
                        parentId: "derived",
                        sources: { itemIds: [], taskIds: [item.id] },
                    },
                    { id: "after", position: 2 },
                ].map((point) => ({
                    ...point,
                    agendaId: meeting.id,
                    userId: "member",
                    text: encryptText(point.id),
                })),
            );
        await db()
            .insert(agendaTextDocs)
            .values(
                ["derived", "manual", "sourced"].flatMap((point) =>
                    ["text", "note"].map((field) => ({
                        agendaId: meeting.id,
                        userId: "member",
                        field: `point:${point}:${field}`,
                        state: encryptText("Document"),
                    })),
                ),
            );
        expect(await deleteUser("author")).toBe(true);
        const points = await db()
            .select()
            .from(agendaPoints)
            .orderBy(agendaPoints.position);
        expect(
            points.map(({ id, parentId, groupKey }) => [
                id,
                parentId,
                groupKey,
            ]),
        ).toEqual([
            ["before", null, null],
            ["manual", null, null],
            ["sourced", null, null],
            ["after", null, null],
        ]);
        expect(points[2].sources?.taskIds).toEqual([item.id]);
        const docs = await db()
            .select({ field: agendaTextDocs.field })
            .from(agendaTextDocs)
            .orderBy(agendaTextDocs.field);
        expect(docs.map(({ field }) => field)).toEqual([
            "point:manual:note",
            "point:manual:text",
            "point:sourced:note",
            "point:sourced:text",
        ]);
        expect(await getMeeting("assignee", meeting.id)).toMatchObject({
            points: ["before", "manual", "after"].map((id) =>
                expect.objectContaining({ id }),
            ),
        });
    });

    it("locks manual link candidates before inserting their agenda links", async () => {
        const { meeting } = await agendaWithPrivatePoint();
        const own = await filedTask();
        await whileRowLocked(
            (locker) =>
                locker`select id from recording_tasks where id = ${own.id} for update`,
            () => addAgendaTask("author", meeting.id, own.id),
            async (query) => {
                expect(query).toMatch(/^select "recording_tasks"\."id"/);
            },
        );
        expect(
            await db()
                .select()
                .from(agendaTasks)
                .where(eq(agendaTasks.taskId, own.id)),
        ).toHaveLength(1);
    });

    it("locks snapshot candidates before inserting their agenda links", async () => {
        const { own, meeting } = await agendaWithPrivatePoint();
        await db().delete(agendaTasks).where(eq(agendaTasks.taskId, own.id));
        await whileRowLocked(
            (locker) =>
                locker`select id from recording_tasks where id = ${own.id} for update`,
            () => refreshMeetingFolderContext("author", meeting.id),
            async (query) => {
                expect(query).toMatch(/^select "recording_tasks"\."id"/);
            },
        );
        expect(
            await db()
                .select()
                .from(agendaTasks)
                .where(eq(agendaTasks.taskId, own.id)),
        ).toHaveLength(1);
    });

    it("locks task provenance when publishing a block draft", async () => {
        const { own, meeting } = await agendaWithPrivatePoint();
        await whileRowLocked(
            (locker) =>
                locker`select id from recording_tasks where id = ${own.id} for update`,
            () =>
                db().transaction(async (tx) => {
                    const [agenda] = await tx
                        .select()
                        .from(meetingAgendas)
                        .where(eq(meetingAgendas.id, meeting.id))
                        .for("update");
                    await replaceBlockSuggestionsInTx(
                        tx,
                        agenda,
                        [
                            {
                                title: "Budget review",
                                payload: {
                                    v: 1,
                                    order: 0,
                                    lines: [
                                        {
                                            kind: "task",
                                            key: "task",
                                            taskId: own.id,
                                        },
                                    ],
                                },
                            },
                        ],
                        "author",
                    );
                }),
            async () => {
                await expect(database.sql`select id from meeting_agendas
                    where id = ${meeting.id} for update nowait`).rejects.toMatchObject(
                    { code: "55P03" },
                );
            },
        );
        const [suggestion] = await db().select().from(agendaSuggestions);
        expect(suggestion?.sources.taskIds).toEqual([own.id]);
    });

    it("locks cited task rows before saving carry-over suggestions", async () => {
        const { own, meeting } = await agendaWithPrivatePoint();
        await db()
            .update(meetingAgendas)
            .set({ state: "held" })
            .where(eq(meetingAgendas.id, meeting.id));
        const next = await addSource("member", "meeting");
        await db()
            .insert(meetingAgendas)
            .values({
                id: next.id,
                userId: "member",
                meetingItemId: next.id,
                plannedStart: new Date("2099-01-01"),
                createdAt: new Date(Date.now() + 1000),
                noTaskSource: true,
            });
        await whileRowLocked(
            (locker) =>
                locker`select id from recording_tasks where id = ${own.id} for update`,
            () => refreshMeetingFolderContext("member", next.id),
            async () => {
                await expect(database.sql`select id from meeting_agendas
                    where id = ${next.id} for update nowait`).rejects.toMatchObject(
                    { code: "55P03" },
                );
            },
        );
        const [suggestion] = await db()
            .select()
            .from(agendaSuggestions)
            .where(eq(agendaSuggestions.originPointId, "private-point"));
        expect(suggestion).toMatchObject({
            agendaId: next.id,
            sources: { taskIds: [own.id] },
        });
        expect(meeting.id).not.toBe(next.id);
    });

    it("locks mapped task provenance while restoring an agenda point", async () => {
        const { own } = await agendaWithPrivatePoint();
        const [archived] = await collectArchivedMeetings({
            kind: "personal",
            userId: "author",
        });
        await whileRowLocked(
            (locker) =>
                locker`select id from recording_tasks where id = ${own.id} for update`,
            () =>
                restoreMeetings("author", {
                    meetings: [
                        {
                            ...archived,
                            id: "restored-agenda",
                            calendarEventId: null,
                            folderIds: [],
                            placements: [],
                            tasks: [],
                        },
                    ],
                    taskIdMap: { [own.id]: own.id },
                }),
            () => Promise.resolve(),
        );
        const points = await db().select().from(agendaPoints);
        expect(points).toHaveLength(2);
        expect(
            points.every(({ sources }) => sources?.taskIds.includes(own.id)),
        ).toBe(true);
    });

    it("uses the MCP caller identity to count meeting points without a users query", async () => {
        await agendaWithPrivatePoint();
        const tool = MEETING_TOOLS.find(({ name }) => name === "list_meetings");
        if (!tool) throw new Error("Missing meeting list tool");
        const identity = caller("member");
        const select = vi.spyOn(db(), "select");
        try {
            const result = await tool.run(
                { caller: identity, touched: [] },
                z.object(tool.input(identity)).parse({}),
            );
            expect(result).toMatchObject({
                meetings: [
                    expect.objectContaining({
                        counts: expect.objectContaining({ points: 0 }),
                    }),
                ],
            });
            expect(
                select.mock.calls.filter(
                    ([fields]) => fields && "email" in fields,
                ),
            ).toHaveLength(0);
        } finally {
            select.mockRestore();
        }
    });

    it("lists the recorder's matching agenda without reading the login again", async () => {
        const { meeting } = await agendaWithPrivatePoint();
        await db()
            .update(meetingAgendas)
            .set({ calendarEventId: "next-event" })
            .where(eq(meetingAgendas.id, meeting.id));
        const at = new Date("2026-12-06T12:00:00Z");
        const reason = vi
            .spyOn(meetingCalendar, "calendarUnavailableReason")
            .mockResolvedValue(null);
        const connection = vi
            .spyOn(googleConnection, "getGoogleConnectionStatus")
            .mockResolvedValue({
                email: "calendar@example.test",
                subject: "calendar-account",
                hostedDomain: null,
                status: "active",
                scopes: [],
            });
        const events = vi
            .spyOn(googleCalendar, "listUpcomingCalendarEvents")
            .mockResolvedValue([
                {
                    id: "next-event",
                    title: "Budget review",
                    attendees: [],
                    meetingCode: "abc-defg-hij",
                    start: "2026-12-06T12:30:00Z",
                    end: "2026-12-06T13:00:00Z",
                },
            ]);
        const select = vi.spyOn(db(), "select");
        try {
            expect(
                await nextRecorderMeeting("member", at, "member@example.test"),
            ).toMatchObject({
                data: {
                    agendaId: meeting.id,
                    accountEmail: "calendar@example.test",
                },
            });
            expect(
                select.mock.calls.filter(
                    ([fields]) => fields && "email" in fields,
                ),
            ).toHaveLength(0);
        } finally {
            select.mockRestore();
            events.mockRestore();
            connection.mockRestore();
            reason.mockRestore();
        }
    });

    it("marks a saved task folder restricted while its restriction is pending", async () => {
        await db()
            .update(recordingFolders)
            .set({ restrictingAt: new Date() })
            .where(eq(recordingFolders.id, "team"));
        expect(
            (await loadTaskFolders(viewer("org"), db())).get("team")
                ?.restricted,
        ).toBe(true);
    });

    it("applies an inbox proposal from a recording received through a person share", async () => {
        const task = await filedTask(assignment);
        const recording = await addSource("assignee", "audio");
        await db()
            .delete(recordingFolderAssignments)
            .where(eq(recordingFolderAssignments.itemId, recording.id));
        await db().insert(itemShares).values({
            itemId: recording.id,
            userId: "assignee",
            receiverUserId: "author",
            state: "accepted",
        });
        const [proposal] = await db()
            .insert(taskUpdateProposals)
            .values({
                taskId: task.id,
                itemId: recording.id,
                userId: "assignee",
                kind: "due",
                statementAt: recording.occurredAt,
                state: "awaiting_target_review",
                routedTo: ["author"],
                dueDate: "2027-01-15",
                version: task.version,
            })
            .returning();
        expect(await listRoutedTaskProposals(viewer("author"))).toMatchObject([
            { id: proposal.id, sourceItemId: recording.id },
        ]);
        const request = (path: string) =>
            new Request(`https://example.test${path}`, {
                method: "PATCH",
                body: JSON.stringify({ decision: "apply" }),
            });
        const received = await decideItemProposal(
            request(
                `/api/recordings/${recording.id}/tasks/updates/${proposal.id}`,
            ),
            {
                params: Promise.resolve({
                    id: recording.id,
                    updateId: proposal.id,
                }),
            },
        );
        expect(received.status).toBe(403);
        const inbox = await decideProposal(
            request(`/api/tasks/proposals/${proposal.id}`),
            {
                params: Promise.resolve({ proposalId: proposal.id }),
            },
        );
        expect(inbox.status).toBe(200);
        await expect(inbox.json()).resolves.toMatchObject({ state: "applied" });
        expect(await getCallerTask(viewer("author"), task.id)).toMatchObject({
            dueDate: "2027-01-15",
        });
    });

    it("does not reveal a hidden agenda point in an edit conflict", async () => {
        const { meeting } = await agendaWithPrivatePoint();
        await expect(
            changePoint("member", meeting.id, "private-point", {
                version: 1,
                text: "Stale edit",
            }),
        ).rejects.toMatchObject({ statusCode: 404 });
    });

    it("keeps historical points with missing task IDs visible and editable", async () => {
        const { meeting } = await agendaWithPrivatePoint();
        await db()
            .update(agendaPoints)
            .set({
                sources: { itemIds: [], taskIds: ["missing-historical-task"] },
            })
            .where(eq(agendaPoints.id, "private-point"));
        expect(await getMeeting("member", meeting.id)).toMatchObject({
            points: [expect.objectContaining({ id: "private-point" })],
        });
        await expect(
            getAgendaText("author", meeting.id, "point:private-point:text"),
        ).resolves.toBeDefined();
    });

    it("ignores the Organization filter outside Followed", async () => {
        const own = await createPersonalTask(viewer("curator"), {
            text: "My task",
        });
        expect(await list("curator", "mine", true)).toEqual([
            expect.objectContaining({ id: own.id }),
        ]);
        expect(await list("curator", "all", true)).toEqual([
            expect.objectContaining({ id: own.id }),
        ]);
        expect(await list("curator", "followed", true)).toEqual([]);
    });

    it("bumps filed task versions when deleting their Organization folder", async () => {
        const direct = await filedTask(assignment);
        const old = new Date("2026-01-01T00:00:00Z");
        await db()
            .update(recordingTasks)
            .set({ updatedAt: old })
            .where(eq(recordingTasks.id, direct.id));
        await deleteFolder("curator", "team", { canCurate: true });
        const [row] = await db()
            .select()
            .from(recordingTasks)
            .where(eq(recordingTasks.id, direct.id));
        expect(row.folderId).toBeNull();
        expect(row.version).toBe(direct.version + 1);
        expect(row.updatedAt.getTime()).toBeGreaterThan(old.getTime());
    });

    it("restores a task unfiled after the author loses placement access", async () => {
        await db()
            .update(recordingFolders)
            .set({ restrictedAt: new Date() })
            .where(eq(recordingFolders.id, "team"));
        await db()
            .insert(restrictedFolderMembers)
            .values({ folderId: "team", userId: "author" });
        const task = await createPersonalTask(viewer("author"), {
            text: "Filed task",
            folderId: "team",
        });
        await db()
            .delete(restrictedFolderMembers)
            .where(eq(restrictedFolderMembers.folderId, "team"));
        const personal = await personalTasksForArchive({
            kind: "personal",
            userId: "author",
        });
        expect(personal).toMatchObject([{ id: task.id, folderId: "team" }]);
        await db().delete(recordingTasks).where(eq(recordingTasks.id, task.id));
        await expect(
            restoreTaskArchive(viewer("author"), {
                personal,
                folders: [{ id: "team", restoredId: "team" }],
            }),
        ).resolves.toMatchObject({ tasks: 1, skipped: 1 });
        expect(await getCallerTask(viewer("author"), task.id)).toMatchObject({
            folder: null,
        });
    });

    it("hides assignee hints, evidence and people on withheld routed proposals", async () => {
        const task = await directTask();
        const source = await addSource("assignee", "mail");
        await db()
            .update(recordingFolderAssignments)
            .set({ withheld: true })
            .where(eq(recordingFolderAssignments.itemId, source.id));
        await db()
            .insert(taskUpdateProposals)
            .values({
                taskId: task.id,
                itemId: source.id,
                userId: "assignee",
                kind: "assignee",
                proposedAssigneePersonId: assignment,
                proposedAssigneeHint: encryptText("A hidden name"),
                quote: encryptText("Hidden quote"),
                evidenceStartMs: 200,
                statementAt: source.occurredAt,
                state: "awaiting_target_review",
                routedTo: ["author"],
                version: task.version,
            });
        expect(await listRoutedTaskProposals(viewer("author"))).toMatchObject([
            {
                taskId: task.id,
                sourceItemId: null,
                proposedAssignee: null,
                proposedAssigneeHint: null,
                quote: null,
                evidenceStartMs: null,
            },
        ]);
    });

    it("stores no private person in a proposal for a task without an item", async () => {
        const task = await filedTask(assignment);
        const source = await addSource("assignee", "mail");
        await db()
            .insert(people)
            .values({
                id: "private-person",
                userId: "assignee",
                displayName: encryptText("Private contact"),
            });
        await db().transaction((tx) =>
            writeTaskProposalsInTx(tx, {
                recordingId: source.id,
                ownerUserId: "assignee",
                actorUserId: "assignee",
                proposals: {
                    source: "riffado",
                    reviewer: viewer("assignee"),
                    fingerprintOf: (text) => text,
                    tasks: [],
                    updates: [
                        {
                            kind: "assignee",
                            taskId: task.id,
                            assigneePersonId: "private-person",
                            dueDate: null,
                            duePhrase: null,
                            evidenceStartMs: null,
                            quote: "Assign it",
                        },
                    ],
                },
            }),
        );
        expect(await db().select().from(taskUpdateProposals)).toEqual([]);
    });

    it("routes a completion to a direct assignee with a differently cased login", async () => {
        const task = await filedTask(assignment);
        await db()
            .update(users)
            .set({ email: "ASSIGNEE@example.test" })
            .where(eq(users.id, "assignee"));
        const source = await addSource("author", "mail");
        await db()
            .insert(taskUpdateProposals)
            .values({
                taskId: task.id,
                itemId: source.id,
                userId: "author",
                kind: "done",
                statementAt: source.occurredAt,
                state: "awaiting_target_review",
                version: task.version,
                routedTo: ["author"],
            });
        const other = await filedTask(assignment);
        await db().transaction((tx) =>
            movePendingTaskProposalsInTx(tx, {
                viewer: viewer("author"),
                sourceTaskId: task.id,
                targetTaskId: other.id,
            }),
        );
        const [proposal] = await db().select().from(taskUpdateProposals);
        expect(proposal?.routedTo).toContain("assignee");
    });

    it("counts source review decisions without a separate identity read", async () => {
        const source = await addSource("assignee", "mail");
        const task = await filedTask(assignment);
        await db().insert(taskUpdateProposals).values({
            taskId: task.id,
            itemId: source.id,
            userId: "assignee",
            kind: "done",
            statementAt: source.occurredAt,
            state: "awaiting_source_review",
            version: task.version,
        });
        const select = vi.spyOn(db(), "select");
        const result = await waitingTaskDecisions(
            db(),
            source.id,
            "assignee",
            "private",
            true,
        );
        const identityReads = select.mock.calls.filter(
            ([fields]) => fields && "email" in fields,
        );
        select.mockRestore();
        expect(result.followUps).toBe(1);
        expect(identityReads).toHaveLength(0);
    });

    it("uses the supplied meeting viewer identity without a separate users query", async () => {
        const { meeting } = await agendaWithPrivatePoint();
        const select = vi.spyOn(db(), "select");
        const identity = {
            isCurator: false,
            includePast: true,
            emailHash: viewer("member").emailHash,
        };
        const rows = await listMeetingRows("member", "org", identity, db());
        const selects = select.mock.calls.length;
        select.mockRestore();
        expect(rows).toHaveLength(1);
        expect(selects).toBe(1);
        expect(meeting.id).toBe("meeting-author");
    });

    it("archives for the author and restores with or without the Organization person", async () => {
        const task = await directTask();
        const personal = await personalTasksForArchive({
            kind: "personal",
            userId: "author",
        });
        expect(personal).toEqual([
            expect.objectContaining({
                id: task.id,
                source: "direct",
                assignee: expect.objectContaining({ personId: assignment }),
            }),
        ]);
        expect(
            await personalTasksForArchive({
                kind: "personal",
                userId: "assignee",
            }),
        ).toEqual([]);
        expect(
            await personalTasksForArchive({
                kind: "organization",
                orgUserId: "org",
            }),
        ).toEqual([]);
        let uploaded = Buffer.alloc(0);
        const storage = {
            uploadFile: async (key: string) => key,
            downloadFile: async () => {
                throw new Error("Missing file");
            },
            downloadStream: async () => {
                throw new Error("Missing file");
            },
            openRead: vi.fn(),
            getObjectSize: async () => {
                throw new Error("Missing file");
            },
            uploadStream: async (key: string, stream: Readable) => {
                const chunks: Buffer[] = [];
                for await (const chunk of stream)
                    chunks.push(
                        Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk),
                    );
                uploaded = Buffer.concat(chunks);
                return key;
            },
            exists: async () => false,
            getSignedUrl: async () => "",
            deleteFile: async () => {},
            testConnection: async () => true,
        };
        for (const userId of ["author", "assignee", "org"]) {
            await buildAndUploadExportArchive({
                scope:
                    userId === "org"
                        ? { kind: "organization", orgUserId: userId }
                        : { kind: "personal", userId },
                sourceStorage: storage,
                mailStorage: storage,
                destinationStorage: storage,
                storageKey: "test/archive.zip",
            });
            const zip = await Open.buffer(uploaded);
            const entry = zip.files.find(
                ({ path }) => path === "tasks/personal.json",
            );
            if (userId === "author") {
                if (!entry) throw new Error("Missing direct task archive");
                expect(JSON.parse((await entry.buffer()).toString())).toEqual(
                    personal,
                );
            } else {
                expect(entry).toBeUndefined();
                for (const file of zip.files.filter(
                    ({ type }) => type === "File",
                ))
                    expect((await file.buffer()).toString()).not.toContain(
                        task.text,
                    );
            }
        }
        await db().delete(recordingTasks).where(eq(recordingTasks.id, task.id));
        expect(
            await restoreTaskArchive(viewer("author"), { personal }),
        ).toMatchObject({ tasks: 1, skipped: 0 });
        expect(await getCallerTask(viewer("assignee"), task.id)).toMatchObject({
            source: "direct",
        });
        await db().delete(recordingTasks).where(eq(recordingTasks.id, task.id));
        await db().delete(people).where(eq(people.id, assignment));
        expect(
            await restoreTaskArchive(viewer("author"), { personal }),
        ).toMatchObject({ tasks: 1, skipped: 1 });
        expect(await getCallerTask(viewer("author"), task.id)).toMatchObject({
            source: "personal",
        });
    });

    it("accepts direct rows and rejects item attachments, proposals and manual folders", async () => {
        const row = {
            userId: "author",
            text: encryptText("Constraint test"),
            status: "open" as const,
        };
        await expect(
            db()
                .insert(recordingTasks)
                .values({
                    ...row,
                    source: "direct",
                    assigneePersonId: assignment,
                }),
        ).resolves.toBeDefined();
        for (const invalid of [
            { ...row, source: "direct" as const, itemId: "shared" },
            { ...row, source: "direct" as const, status: "proposed" as const },
            {
                ...row,
                source: "manual" as const,
                itemId: "shared",
                folderId: "team",
            },
        ]) {
            await expect(
                db().insert(recordingTasks).values(invalid),
            ).rejects.toMatchObject({ cause: { code: "23514" } });
        }
    });

    it("creates through MCP by ID, name or me and refuses private people and clients", async () => {
        await db()
            .insert(people)
            .values({
                id: "private-person",
                userId: "author",
                displayName: encryptText("Private contact"),
            });
        for (const assignee of [assignment, "Luma Veln", "me"]) {
            const result = await call("create_task", "author", {
                text: "MCP assignment",
                assignee,
            });
            expect(result.task).toMatchObject({
                kind: assignee === "me" ? "personal" : "direct",
            });
        }
        await expect(
            call("create_task", "author", {
                text: "Refuse",
                assignee: "private-person",
            }),
        ).rejects.toMatchObject({ outcome: "invalid" });
        for (const id of ["org", "organization-client"])
            await expect(
                call("create_task", id, {
                    text: "Refuse",
                    assignee: assignment,
                }),
            ).rejects.toMatchObject({ outcome: "denied" });
    });
});
