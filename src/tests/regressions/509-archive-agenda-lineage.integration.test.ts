import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/db";
import {
    agendaPoints,
    agendaTasks,
    chatterItems,
    meetingAgendas,
    recordingFolderAssignments,
    recordingFolders,
    recordingTasks,
    users,
} from "@/db/schema";
import { encryptText } from "@/lib/encryption/fields";
import { collectArchivedMeetings } from "@/lib/export/meetings";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const state = vi.hoisted(() => ({
    current: null as Record<PropertyKey, unknown> | null,
}));
vi.mock("@/db", () => ({
    db: new Proxy(
        {},
        {
            get(_target, key) {
                const value = state.current?.[key];
                return typeof value === "function"
                    ? value.bind(state.current)
                    : value;
            },
        },
    ),
    sqlClient: null,
}));
vi.mock("@/lib/env", () => ({
    env: {
        ENCRYPTION_KEY:
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        BETTER_AUTH_SECRET: "multiple-folders-test",
        AUTHZ_MODE: "local",
        IS_HOSTED: false,
        SELF_HOST_MODE: "shared",
    },
}));
const url = getTestDatabaseUrl();
describe.skipIf(!url)("public agenda carry-over", () => {
    let database: TestPostgresDatabase;
    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            url ?? "",
            "public_agenda_lineage",
        );
        state.current = database.db as unknown as Record<PropertyKey, unknown>;
    }, 120000);
    afterAll(async () => {
        state.current = null;
        await database?.dispose();
    }, 120_000);
    it("compares a carry-over link between two included agendas", async () => {
        await db
            .insert(users)
            .values({ id: "org", email: "org@example.com", role: "org" });
        await db.insert(recordingFolders).values({
            id: "open",
            userId: "org",
            kind: "public",
            name: encryptText("Open"),
            nameHash: "open",
        });
        for (const id of ["earlier", "later", "private"]) {
            await db.insert(chatterItems).values({
                id,
                userId: "org",
                kind: "meeting",
                title: encryptText(id),
                occurredAt: new Date(),
            });
            if (id !== "private")
                await db
                    .insert(recordingFolderAssignments)
                    .values({ itemId: id, userId: "org", folderId: "open" });
            await db
                .insert(meetingAgendas)
                .values({ id, meetingItemId: id, userId: "org" });
        }
        await db.insert(agendaPoints).values({
            id: "original",
            agendaId: "earlier",
            userId: "org",
            text: encryptText("Review schedule"),
        });
        await db.insert(agendaPoints).values({
            id: "copy",
            agendaId: "later",
            userId: "org",
            text: encryptText("Review schedule"),
            origin: "carry_over",
            originPointId: "original",
            sources: { itemIds: ["earlier"], taskIds: [] },
        });
        await db.insert(agendaPoints).values([
            {
                id: "private-origin",
                agendaId: "private",
                userId: "org",
                text: encryptText("Private original"),
            },
            {
                id: "withheld-block",
                agendaId: "later",
                userId: "org",
                text: encryptText("Withheld block"),
                sources: { itemIds: ["private"], taskIds: [] },
            },
        ]);
        await db.insert(agendaPoints).values({
            id: "copy-from-private",
            agendaId: "later",
            userId: "org",
            text: encryptText("Accepted carry-over"),
            origin: "carry_over",
            originPointId: "private-origin",
        });
        for (const [taskId, blockPointId] of [
            ["task-visible", "copy"],
            ["task-hidden-block", "withheld-block"],
        ]) {
            await db.insert(recordingTasks).values({
                id: taskId,
                itemId: "earlier",
                userId: "org",
                text: encryptText(taskId),
                source: "manual",
                status: "open",
            });
            await db.insert(agendaTasks).values({
                agendaId: "later",
                taskId,
                userId: "org",
                origin: "older",
                blockPointId,
                blockPosition: 2,
            });
        }
        await db.insert(chatterItems).values({
            id: "deleted-source",
            userId: "org",
            kind: "meeting",
            title: encryptText("Old source"),
            occurredAt: new Date(),
        });
        await db.insert(recordingFolderAssignments).values({
            itemId: "deleted-source",
            userId: "org",
            folderId: "open",
        });
        await db.insert(agendaPoints).values({
            id: "retained-point",
            agendaId: "later",
            userId: "org",
            text: encryptText("Review after source deletion"),
            sources: { itemIds: ["deleted-source"], taskIds: [] },
        });
        await db
            .delete(chatterItems)
            .where(eq(chatterItems.id, "deleted-source"));

        const meetings = await collectArchivedMeetings({
            kind: "organization",
            orgUserId: "org",
            publishedOnly: true,
        });
        const points = meetings.flatMap((meeting) => meeting.points);
        expect(points.map((point) => point.id).sort()).toEqual([
            "copy",
            "copy-from-private",
            "original",
            "retained-point",
        ]);
        expect
            .soft(points.find((point) => point.id === "copy")?.originPointId)
            .toBe("original");
        expect
            .soft(
                points.find((point) => point.id === "copy-from-private")
                    ?.originPointId,
            )
            .toBeNull();
        const retained = points.find((point) => point.id === "retained-point");
        expect(retained).toMatchObject({
            text: "Review after source deletion",
        });
        expect(retained).not.toHaveProperty("sources");
        const later = meetings.find((meeting) => meeting.id === "later");
        expect
            .soft(later?.tasks.find((task) => task.taskId === "task-visible"))
            .toMatchObject({ blockPointId: "copy", blockPosition: 2 });
        expect
            .soft(
                later?.tasks.find(
                    (task) => task.taskId === "task-hidden-block",
                ),
            )
            .toMatchObject({ blockPointId: null, blockPosition: 0 });
    });
});
