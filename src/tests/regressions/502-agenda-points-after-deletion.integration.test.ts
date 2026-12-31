/**
 * An agenda point drafted from a task others could not see must not appear to
 * them once that task is deleted (#502). Its owner keeps the point.
 *
 * Skipped unless `TEST_DATABASE_URL` points at a PostgreSQL the harness may
 * create scratch databases on.
 */

import { eq } from "drizzle-orm";
import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import { DELETE as deleteRecordingRoute } from "@/app/api/recordings/[id]/route";
import { deleteUser } from "@/db/queries/account-deletion";
import { deleteMailSummaries } from "@/db/queries/mail-retention";
import { deleteSummaryForRecording } from "@/db/queries/retention";
import {
    agendaPoints,
    agendaSuggestions,
    agendaTasks,
    aiEnhancements,
    chatterItems,
    mailMessages,
    meetingAgendas,
    recordingFolderAssignments,
    recordingFolders,
    recordingTasks,
    taskMentions,
    users,
} from "@/db/schema";
import { encryptJsonField, encryptText } from "@/lib/encryption/fields";
import {
    archivedMeetingSchema,
    collectArchivedMeetings,
} from "@/lib/export/meetings";
import { lookupHash } from "@/lib/knowledge/lookup-hash";
import { deleteMail } from "@/lib/mail/manage";
import { restoreMeetings } from "@/lib/meetings/restore";
import { changePoint, getMeeting, listMeetings } from "@/lib/meetings/service";
import { eraseLocalArtifact, eraseMailSummary } from "@/lib/recordings/erase";
import type { TaskViewer } from "@/lib/tasks/access";
import { addTask, mergeTaskIntoTask } from "@/lib/tasks/tasks";
import { insertRecordings } from "@/tests/integration/items";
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
        SELF_HOST_MODE: "shared",
        AUTHZ_MODE: "local",
        ENCRYPTION_KEY:
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        BETTER_AUTH_SECRET: "agenda-deletion-tests",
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
    userCuratesOrganizationNow: async (id: string) => id === "org",
    actsForOrganization: async (actor: { actorId: string }) =>
        actor.actorId === "org",
}));
vi.mock("@/lib/export/document-sidecars", () => ({
    exportRecordingSidecarsIfEnabled: vi.fn(),
    refreshExistingRecordingSidecars: vi.fn(),
    removeRecordingSidecar: vi.fn(),
}));
vi.mock("@/lib/sharing/notify", () => ({
    notifyItemChanged: vi.fn(),
    notifyLibraryChanged: vi.fn(),
}));
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: async () => ({
        user: { id: "author", email: "author@example.test" },
    }),
}));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/folder-exports/jobs", () => ({
    enqueueExportPlansForUser: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/storage/factory", () => {
    const createStorage = vi.fn().mockReturnValue({
        deleteFile: vi.fn().mockResolvedValue(undefined),
    });
    return {
        createMediaStorage: createStorage,
        createPlainStorage: createStorage,
    };
});
vi.mock("@/lib/org/events", () => ({ notifyOrgChange: vi.fn() }));

const url = getTestDatabaseUrl();
const AGENDA = "agenda";
const POINT = "derived-point";
const author: TaskViewer = {
    userId: "author",
    emailHash: lookupHash("author@example.test"),
    isOrg: false,
    isCurator: false,
    orgUserId: "org",
};

describe.skipIf(!url)("Agenda points after their task is deleted", () => {
    let database: TestPostgresDatabase;
    const db = () => database.db;
    beforeAll(async () => {
        database = await createMigratedTestDatabase(url ?? "", "agenda_502");
        ref.current = database.db as unknown as Record<PropertyKey, unknown>;
    }, 120_000);
    afterAll(async () => {
        ref.current = null;
        await database?.dispose();
    });

    beforeEach(async () => {
        await db().delete(users);
        await db()
            .insert(users)
            .values(
                ["author", "host", "member", "org"].map((id) => ({
                    id,
                    email: `${id}@example.test`,
                    name: id,
                    role: id === "org" ? ("org" as const) : ("user" as const),
                })),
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
        for (const id of ["mail", "other-mail"]) {
            await db()
                .insert(chatterItems)
                .values({
                    id,
                    userId: "author",
                    kind: "mail",
                    title: encryptText(id),
                    occurredAt: new Date("2026-10-01T10:00:00Z"),
                });
            await db()
                .insert(mailMessages)
                .values({
                    id,
                    userId: "author",
                    rawHash: id,
                    messageIdHash: id,
                    threadKeyHash: id,
                    receivedAt: new Date("2026-10-01T10:00:00Z"),
                    sizeBytes: 1,
                    auth: encryptJsonField({}),
                    senderVerified: true,
                });
        }
        await insertRecordings(db(), {
            id: "recording",
            userId: "author",
            deviceSn: "test",
            plaudFileId: "recording",
            filename: encryptText("Recording"),
            duration: 1_000,
            startTime: new Date("2026-10-01T10:00:00Z"),
            endTime: new Date("2026-10-01T10:01:00Z"),
            filesize: 1,
            fileMd5: "md5",
            storageType: "local",
            storagePath: "author/recording.mp3",
            plaudVersion: "1",
        });
    });

    const share = (itemId: string, userId = "author") =>
        db()
            .insert(recordingFolderAssignments)
            .values({ itemId, userId, folderId: "team" });

    /** A published agenda of `owner` with one point drafted from a task. */
    async function agendaCiting(itemId: string, owner = "author") {
        const task = await addTask(author, itemId, {
            text: "Approve the budget",
            assigneePersonId: null,
            status: "open",
        });
        await db()
            .insert(chatterItems)
            .values({
                id: AGENDA,
                userId: owner,
                kind: "meeting",
                title: encryptText("Planning"),
                occurredAt: new Date(Date.now() + 60_000),
            });
        await db().insert(meetingAgendas).values({
            id: AGENDA,
            meetingItemId: AGENDA,
            userId: owner,
        });
        await share(AGENDA, owner);
        const sources = { itemIds: [], taskIds: [task.id] };
        await db()
            .insert(agendaPoints)
            .values({
                id: POINT,
                agendaId: AGENDA,
                userId: owner,
                authorUserId: owner,
                text: encryptText("Budget is over the limit"),
                note: encryptText("Handwritten note"),
                sources,
            });
        await db()
            .insert(agendaSuggestions)
            .values({
                agendaId: AGENDA,
                userId: owner,
                kind: "ai",
                text: encryptText("Budget suggestion"),
                sources,
            });
        return task;
    }

    async function shownTo(userId: string) {
        const detail = await getMeeting(userId, AGENDA);
        if (detail.unchanged) throw new Error("Missing agenda");
        const listed = await listMeetings(userId, { includePast: true });
        return {
            points: detail.points.map(({ id }) => id),
            suggestions: detail.suggestions.length,
            count: listed.find(({ id }) => id === AGENDA)?.counts.points,
        };
    }
    async function archived(scope: "author" | "org") {
        const meetings = await collectArchivedMeetings(
            scope === "org"
                ? { kind: "organization", orgUserId: "org" }
                : { kind: "personal", userId: scope },
        );
        return meetings.find(({ id }) => id === AGENDA);
    }
    const hidden = { points: [], suggestions: 0, count: 0 };
    const kept = { points: [POINT], suggestions: 0, count: 1 };

    async function deleteRecording() {
        const response = await deleteRecordingRoute(
            new Request("https://example.test/api/recordings/recording", {
                method: "DELETE",
            }),
            { params: Promise.resolve({ id: "recording" }) },
        );
        expect(response.status).toBe(200);
    }

    const deletions: [string, string, () => Promise<unknown>][] = [
        ["a deleted mail", "mail", () => deleteMail("author", "mail")],
        ["a deleted recording", "recording", deleteRecording],
        [
            "a recording summary past its retention",
            "recording",
            () =>
                deleteSummaryForRecording(
                    "recording",
                    "author",
                    { orgUserId: "org", isOrg: false },
                    new Date(),
                ),
        ],
        [
            "an erased mail summary",
            "mail",
            () => eraseMailSummary("author", "mail"),
        ],
        [
            "a mail summary past its retention",
            "mail",
            () =>
                deleteMailSummaries(
                    "mail",
                    "author",
                    { orgUserId: "org", isOrg: false },
                    new Date(),
                ),
        ],
        [
            "an erased recording summary",
            "recording",
            () => eraseLocalArtifact("author", "recording", "summary"),
        ],
    ];

    it.each(
        deletions,
    )("keeps the point to its owner after %s", async (_name, itemId, remove) => {
        const task = await agendaCiting(itemId);
        await db()
            .insert(aiEnhancements)
            .values({
                itemId,
                userId: "author",
                summary: encryptText("Summary"),
                provider: "test",
                model: "test",
            });
        expect(await shownTo("member")).toEqual(hidden);
        const before = await getMeeting("author", AGENDA);

        await remove();

        expect(
            await db()
                .select()
                .from(recordingTasks)
                .where(eq(recordingTasks.id, task.id)),
        ).toEqual([]);
        expect(await shownTo("member")).toEqual(hidden);
        expect(await shownTo("author")).toEqual(kept);
        expect((await archived("org"))?.points).toEqual([]);
        expect((await archived("author"))?.points).toMatchObject([
            { id: POINT, note: "Handwritten note" },
        ]);
        expect(
            await getMeeting("author", AGENDA, before.cursor),
        ).not.toMatchObject({ unchanged: true });
        await expect(
            changePoint("member", AGENDA, POINT, {
                version: 0,
                note: "Seen",
            }),
        ).rejects.toThrow();
    });

    it.each([
        ["mail", () => deleteMail("author", "mail")],
        ["recording", deleteRecording],
    ] as const)("keeps the point visible to everyone after a published %s is deleted", async (itemId, remove) => {
        await share(itemId);
        await agendaCiting(itemId);
        expect((await shownTo("member")).points).toEqual([POINT]);

        await remove();

        expect(await shownTo("member")).toEqual(kept);
        expect((await archived("org"))?.points).toHaveLength(1);
    });

    it("leaves the point alone when the task moves to another mention", async () => {
        const task = await agendaCiting("mail");
        await db().insert(taskMentions).values({
            taskId: task.id,
            itemId: "other-mail",
            userId: "author",
            view: "private",
            matchDecision: "accepted",
            statementAt: new Date(),
        });

        await deleteMail("author", "mail");

        expect(
            await db()
                .select({ itemId: recordingTasks.itemId })
                .from(recordingTasks),
        ).toEqual([{ itemId: "other-mail" }]);
        const [point] = await db().select().from(agendaPoints);
        expect(point?.sources).toEqual({ itemIds: [], taskIds: [task.id] });
        expect(await shownTo("member")).toEqual(hidden);
    });

    it("follows the surviving task of a merge", async () => {
        const task = await agendaCiting("mail");
        const survivor = await addTask(author, "other-mail", {
            text: "Approve the whole budget",
            assigneePersonId: null,
            status: "open",
        });

        await mergeTaskIntoTask(author, task.id, survivor.id);
        const [point] = await db().select().from(agendaPoints);
        expect(point?.sources?.taskIds).toEqual([survivor.id]);
        expect((await shownTo("author")).points).toEqual([POINT]);
        expect(await shownTo("member")).toEqual(hidden);

        // The merged task still has its mention in the first mail.
        await deleteMail("author", "other-mail");
        expect((await shownTo("author")).points).toEqual([POINT]);
        expect(await shownTo("member")).toEqual(hidden);
        await deleteMail("author", "mail");
        expect(await shownTo("author")).toEqual(kept);
        expect(await shownTo("member")).toEqual(hidden);
    });

    it.each([
        "before",
        "after",
    ])("removes the point with the owner's account when the mail went %s it", async (order) => {
        await agendaCiting("mail", "host");
        if (order === "before") {
            await deleteMail("author", "mail");
            expect(await shownTo("host")).toEqual(hidden);
        }

        expect(await deleteUser("author")).toBe(true);

        expect(await db().select().from(agendaPoints)).toEqual([]);
        expect(await shownTo("host")).toEqual(hidden);
        expect(await shownTo("member")).toEqual(hidden);
        expect((await archived("org"))?.points).toEqual([]);
    });

    it("keeps points from published tasks when the owner's account is deleted", async () => {
        await share("mail");
        await agendaCiting("mail", "host");

        expect(await deleteUser("author")).toBe(true);

        expect(await shownTo("host")).toEqual(kept);
        expect(await shownTo("member")).toEqual(kept);
    });

    it("restores a kept point as the restoring person's own", async () => {
        await agendaCiting("mail");
        await deleteMail("author", "mail");
        const archive = archivedMeetingSchema.parse(await archived("author"));

        const result = await restoreMeetings("member", {
            meetings: [{ ...archive, id: "restored", folderIds: [] }],
        });

        expect(result.restored).toHaveLength(1);
        const points = await db()
            .select({ sources: agendaPoints.sources })
            .from(agendaPoints)
            .where(eq(agendaPoints.userId, "member"));
        expect(points).toMatchObject([
            { sources: { deletedTaskOwnerIds: ["member"] } },
        ]);
    });

    it.each(
        deletions,
    )("locks the citing agenda before the task for %s", async (_name, itemId, remove) => {
        const task = await agendaCiting(itemId);
        await db().delete(agendaTasks);
        const locker = await database.sql.reserve();
        const [{ pid }] = await locker<
            { pid: number }[]
        >`select pg_backend_pid() as pid`;
        await locker`begin`;
        await locker`select id from meeting_agendas where id = ${AGENDA} for update`;
        const running = remove();
        void running.catch(() => {});
        try {
            await expect
                .poll(
                    async () => {
                        const rows =
                            await database.sql`select 1 from pg_stat_activity
                                where datname = current_database() and ${pid} = any(pg_blocking_pids(pid))`;
                        return rows.length;
                    },
                    { timeout: 3_000 },
                )
                .toBe(1);
            expect(
                await locker`select id from recording_tasks where id = ${task.id} for update nowait`,
            ).toHaveLength(1);
        } finally {
            await locker`rollback`;
            locker.release();
        }
        await running;
        expect(await shownTo("member")).toEqual(hidden);
    });
});
