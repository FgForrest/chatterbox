/**
 * Live updates of items outside the Organization, from the change to the frame in the browser: real
 * notifications, real access checks and the real stream.
 *
 * Skipped unless `TEST_DATABASE_URL` points at a PostgreSQL the harness may create databases on.
 */

import { and, eq } from "drizzle-orm";
import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import {
    chatterItems,
    folderShares,
    itemProcessing,
    itemShares,
    learnRuns,
    recordingFolderAssignments,
    recordingFolders,
    restrictedFolderMembers,
    transcriptCorrections,
    transcriptions,
    users,
} from "@/db/schema";
import { encryptText } from "@/lib/encryption/fields";
import { lookupHash } from "@/lib/knowledge/lookup-hash";
import { insertRecordings } from "@/tests/integration/items";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const { refs, org } = vi.hoisted(() => ({
    refs: {
        db: null as Record<PropertyKey, unknown> | null,
        sql: null as Record<PropertyKey, unknown> | null,
    },
    org: { id: "organization" as string | null },
}));

function forward(key: "db" | "sql") {
    return new Proxy(
        {},
        {
            get: (_target, property: string | symbol) => {
                const current = refs[key];
                if (!current) throw new Error("test database missing");
                const value = current[property];
                return typeof value === "function"
                    ? value.bind(current)
                    : value;
            },
        },
    );
}

vi.mock("@/db", () => ({ db: forward("db"), sqlClient: forward("sql") }));
vi.mock("@/lib/env", () => ({
    env: {
        SELF_HOST_MODE: "shared",
        AUTHZ_MODE: "local",
        APP_URL: "http://localhost:3000",
        BETTER_AUTH_SECRET: "demo-secret-demo-secret-demo-secret",
        ENCRYPTION_KEY: "0123456789abcdef".repeat(4),
    },
}));
vi.mock("@/lib/events/build-fingerprint", () => ({
    buildFingerprint: () => null,
}));
vi.mock("@/lib/auth-server", () => {
    const session = async (request: Request) => ({
        user: { id: request.headers.get("test-user") },
    });
    return {
        requireApiSession: session,
        requireApiSessionActor: async (request: Request) => ({
            session: await session(request),
            actor: { kind: "session" },
        }),
    };
});
vi.mock("@/lib/authz/curator", () => ({
    userCuratesOrganizationNow: async () => false,
    actsForOrganization: async () => false,
}));
vi.mock("@/lib/org/config", async (original) => ({
    ...(await original<typeof import("@/lib/org/config")>()),
    getOrgUserId: async () => org.id,
    isOrgScopeVisible: () => org.id !== null,
    assertOrgScopeWritable: () => {},
}));
vi.mock("@/lib/mail/config", async (original) => ({
    ...(await original<typeof import("@/lib/mail/config")>()),
    isMailEnabled: () => false,
}));
vi.mock("@/lib/storage/factory", () => {
    const create = () => ({
        exists: async () => false,
        deleteFile: async () => {},
    });
    return { createMediaStorage: create, createPlainStorage: create };
});
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/webhooks/emit", () => ({ emitEvent: vi.fn() }));
vi.mock("@/lib/folder-exports/jobs", () => ({
    enqueueExportPlansForUser: vi.fn().mockResolvedValue(undefined),
}));

import { GET as eventStream } from "@/app/api/events/route";
import { DELETE as undoCorrection } from "@/app/api/recordings/[id]/corrections/[correctionId]/route";
import { POST as finishReview } from "@/app/api/recordings/[id]/review/finish/route";
import { DELETE as deleteRecording } from "@/app/api/recordings/[id]/route";
import {
    PERSONAL_CHANNEL,
    publishEvent,
    publishProcessingInTx,
} from "@/db/queries/events";
import { completeProcessingGenerationInTx } from "@/db/queries/pipeline";
import { publishScreenshotChangeInTx } from "@/db/queries/screenshot-events";
import { EVENT_ORIGIN_HEADER } from "@/lib/events/origin";
import { notifyLibraryChanged } from "@/lib/events/personal";
import {
    addRecordingToFolder,
    createFolder,
    deleteFolder,
    ensureRootFolders,
    moveRecordingBetweenFolders,
    removeRecordingFromFolder,
    renameFolder,
} from "@/lib/folders/folders";
import { attachAgenda, detachAgenda } from "@/lib/meetings/attachment";
import {
    deleteMeeting,
    patchMeeting,
    prepareMeeting,
} from "@/lib/meetings/service";
import { requestRecordingCut } from "@/lib/recordings/cut";
import { notifyItemChanged } from "@/lib/sharing/notify";

const url = getTestDatabaseUrl();
const PEOPLE = ["owner", "receiver", "folder-receiver", "member", "outsider"];

describe.skipIf(!url)("events of items outside the Organization", () => {
    let database: TestPostgresDatabase;
    const streams: AbortController[] = [];

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            url ?? "",
            "personal_events",
        );
        refs.db = database.db as unknown as Record<PropertyKey, unknown>;
        refs.sql = database.sql as unknown as Record<PropertyKey, unknown>;
    }, 120_000);
    afterAll(async () => {
        refs.db = null;
        refs.sql = null;
        await database?.dispose();
    }, 30_000);
    beforeEach(async () => {
        org.id = "organization";
        await database.db.delete(users);
        await database.db.insert(users).values([
            ...PEOPLE.map((id) => ({ id, email: `${id}@example.com` })),
            {
                id: "organization",
                email: "organization@example.com",
                role: "org",
            },
        ]);
        await insertRecordings(database.db, {
            id: "item",
            userId: "owner",
            filename: encryptText("Interview"),
            startTime: new Date(),
            endTime: new Date(),
            duration: 1000,
            filesize: 10,
            deviceSn: "demo",
            plaudFileId: "demo-file",
            fileMd5: "demo-md5",
            storageType: "local",
            storagePath: "demo/audio.opus",
            storageFilename: "audio.opus",
            plaudVersion: "1",
        });
    });
    afterEach(() => {
        for (const stream of streams.splice(0)) stream.abort();
    });

    /** Opens a stream per person and keeps what arrives on it. */
    async function watch(...ids: string[]) {
        const seen: Record<string, unknown[]> = {};
        for (const id of ids) {
            const abort = new AbortController();
            streams.push(abort);
            const response = await eventStream(
                new Request("http://app/api/events", {
                    signal: abort.signal,
                    headers: { "test-user": id },
                }),
            );
            const reader = response.body?.getReader();
            if (!reader) throw new Error("missing stream");
            await reader.read();
            await reader.read();
            const frames: unknown[] = [];
            seen[id] = frames;
            void (async () => {
                for (;;) {
                    const { value, done } = await reader.read();
                    if (done) return;
                    const text = new TextDecoder().decode(value);
                    if (text.startsWith("data: "))
                        frames.push(JSON.parse(text.slice(6)));
                }
            })().catch(() => {});
        }
        /** What each person got, once a later event of theirs came through. */
        return async () => {
            for (const id of ids) await notifyLibraryChanged(id, "last");
            const isLast = (frame: unknown) =>
                JSON.stringify(frame) === '{"type":"library","origin":"last"}';
            await vi.waitFor(
                () => {
                    for (const id of ids)
                        expect(seen[id].some(isLast)).toBe(true);
                },
                { timeout: 5_000 },
            );
            // Frames that name an item pass a query first, so they may come after it.
            await new Promise((resolve) => setTimeout(resolve, 200));
            const result: Record<string, unknown[]> = {};
            for (const id of ids)
                result[id] = seen[id].filter((frame) => !isLast(frame));
            return result;
        };
    }

    const shareItem = (
        state: "accepted" | "pending" | "declined" = "accepted",
    ) =>
        database.db.insert(itemShares).values({
            userId: "owner",
            receiverUserId: "receiver",
            itemId: "item",
            state,
        });

    /** Files the item in a private folder that `receiverUserId` reads. */
    async function shareFolder(receiverUserId: string) {
        const folderId = await privateFolder("Interviews");
        await database.db.insert(folderShares).values({
            userId: "owner",
            receiverUserId,
            folderId,
            state: "accepted",
        });
        await database.db
            .insert(recordingFolderAssignments)
            .values({ userId: "owner", itemId: "item", folderId });
    }

    const changeScreenshots = () =>
        database.db.transaction((tx) =>
            publishScreenshotChangeInTx(tx, "owner", "item"),
        );

    /** Creates a folder under the owner's Private root. */
    async function privateFolder(name: string, origin?: string) {
        await ensureRootFolders("owner");
        const [root] = await database.db
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(
                and(
                    eq(recordingFolders.userId, "owner"),
                    eq(recordingFolders.kind, "private"),
                ),
            );
        const folder = await createFolder({
            userId: "owner",
            parentId: root.id,
            name,
            origin,
        });
        return folder.id;
    }

    /** An Organization folder, restricted to its members or open to everybody. */
    async function fileInOrganization(restricted: boolean) {
        const folderId = `org-${restricted}`;
        await ensureRootFolders("organization");
        const [root] = await database.db
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, "organization"));
        await database.db.insert(recordingFolders).values({
            id: folderId,
            userId: "organization",
            parentId: root.id,
            name: encryptText("Project"),
            nameHash: lookupHash("Project"),
            kind: "custom",
            restrictedAt: restricted ? new Date() : null,
        });
        if (restricted)
            await database.db
                .insert(restrictedFolderMembers)
                .values({ folderId, userId: "member" });
        await database.db.insert(recordingFolderAssignments).values({
            userId: "owner",
            itemId: "item",
            folderId,
            withheld: restricted,
        });
    }

    it("tells the owner and every reader of a private item, and nobody else", async () => {
        await shareItem();
        await shareFolder("folder-receiver");
        await fileInOrganization(true);
        const settle = await watch(...PEOPLE);
        await notifyItemChanged("item", "tab-a");
        const event = { type: "item", recordingId: "item", origin: "tab-a" };
        expect(await settle()).toEqual({
            owner: [event],
            receiver: [event],
            "folder-receiver": [event],
            member: [event],
            outsider: [],
        });
    });

    it("sends one Organization event, and no personal one, for a published item", async () => {
        await shareItem();
        await fileInOrganization(false);
        const settle = await watch("owner", "receiver", "outsider");
        await notifyItemChanged("item");
        const event = { type: "recording", recordingId: "item" };
        expect(await settle()).toEqual({
            owner: [event],
            receiver: [event],
            outsider: [event],
        });
    });

    it("drops an event whose receiver lost access before it was delivered", async () => {
        await shareItem();
        const settle = await watch("receiver", "outsider");
        await notifyItemChanged("item");
        const before = await settle();
        expect(before.receiver).toHaveLength(1);
        await database.db.delete(itemShares);
        // Sent while the person could still read the item, delivered after the share ended.
        await publishEvent(PERSONAL_CHANNEL, {
            type: "item",
            userId: "receiver",
            recordingId: "item",
        });
        expect(await settle()).toEqual(before);
    });

    it.each([
        ["item", "deleted"],
        ["processing", "deleted"],
        ["processing", "received"],
        ["screenshots", "received"],
    ] as const)("drops a %s event of a %s item", async (type, reason) => {
        await shareItem();
        const person = reason === "received" ? "receiver" : "owner";
        if (reason === "deleted")
            await database.db
                .update(chatterItems)
                .set({ deletedAt: new Date() })
                .where(eq(chatterItems.id, "item"));
        const settle = await watch(person);
        await publishEvent(PERSONAL_CHANNEL, {
            type,
            userId: person,
            recordingId: "item",
        });
        expect(await settle()).toEqual({ [person]: [] });
    });

    it.each([
        "pending",
        "declined",
    ] as const)("tells nothing to somebody whose share is %s", async (state) => {
        await shareItem(state);
        const settle = await watch("receiver");
        await notifyItemChanged("item");
        await changeScreenshots();
        await publishEvent(PERSONAL_CHANNEL, {
            type: "item",
            userId: "receiver",
            recordingId: "item",
        });
        expect(await settle()).toEqual({ receiver: [] });
    });

    it("tells a reader with two grants once, and stops only when the last one ends", async () => {
        await shareItem();
        await shareFolder("receiver");
        const settle = await watch("receiver", "outsider");
        const named = { type: "recording", recordingId: "item" };
        const seen = async () => {
            const { receiver, outsider } = await settle();
            expect(outsider).toEqual([]);
            return {
                refreshes: receiver.filter(
                    (frame) =>
                        JSON.stringify(frame) ===
                        JSON.stringify({ type: "share" }),
                ).length,
                named: receiver.filter(
                    (frame) =>
                        JSON.stringify(frame) ===
                        JSON.stringify({ ...named, screenshots: true }),
                ).length,
                all: receiver.length,
            };
        };
        await changeScreenshots();
        expect(await seen()).toEqual({ refreshes: 1, named: 1, all: 2 });
        await database.db.delete(itemShares);
        await changeScreenshots();
        expect(await seen()).toEqual({ refreshes: 2, named: 2, all: 4 });
        await database.db.delete(folderShares);
        await changeScreenshots();
        expect(await seen()).toEqual({ refreshes: 2, named: 2, all: 4 });
    });

    it("stops naming a recording to readers its folder no longer lets in", async () => {
        await fileInOrganization(false);
        const settle = await watch("member", "outsider");
        await changeScreenshots();
        const event = {
            type: "recording",
            recordingId: "item",
            screenshots: true,
        };
        expect(await settle()).toEqual({ member: [event], outsider: [event] });
        await database.db
            .update(recordingFolders)
            .set({ restrictedAt: new Date() })
            .where(eq(recordingFolders.id, "org-false"));
        await database.db
            .insert(restrictedFolderMembers)
            .values({ folderId: "org-false", userId: "member" });
        await database.db
            .update(recordingFolderAssignments)
            .set({ withheld: true });
        await changeScreenshots();
        const after = await settle();
        expect(after.member).toContainEqual(event);
        expect(after.member.length).toBeGreaterThan(1);
        expect(after.outsider).toEqual([event]);
    });

    it("tells nobody about a change that was rolled back", async () => {
        await shareItem();
        const settle = await watch("owner", "receiver");
        await expect(
            database.db.transaction(async (tx) => {
                await publishScreenshotChangeInTx(tx, "owner", "item");
                await publishProcessingInTx(tx, "owner", "item");
                throw new Error("the change failed");
            }),
        ).rejects.toThrow("the change failed");
        expect(await settle()).toEqual({ owner: [], receiver: [] });
        await changeScreenshots();
        const { owner, receiver } = await settle();
        expect(owner).toEqual([{ type: "screenshots", recordingId: "item" }]);
        expect(receiver).toHaveLength(2);
    });

    it("keeps an owner up to date on an instance without an Organization and mail", async () => {
        org.id = null;
        const settle = await watch("owner", "receiver");
        await notifyItemChanged("item");
        await publishProcessingInTx(database.db, "owner", "item");
        await notifyLibraryChanged("owner", "tab-a");
        const { owner, receiver } = await settle();
        expect(owner).toHaveLength(3);
        expect(owner).toEqual(
            expect.arrayContaining([
                { type: "item", recordingId: "item" },
                { type: "processing", recordingId: "item" },
                { type: "library", origin: "tab-a" },
            ]),
        );
        expect(receiver).toEqual([]);
    });

    it("tells the owner, and no receiver, that processing moved on", async () => {
        await shareItem();
        await database.db.insert(itemProcessing).values({
            itemId: "item",
            userId: "owner",
            view: "private",
            requestedGeneration: 2,
        });
        const finish = (generation: number) =>
            database.db.transaction((tx) =>
                completeProcessingGenerationInTx(
                    tx,
                    "item",
                    "private",
                    "owner",
                    generation,
                ),
            );
        const settle = await watch("owner", "receiver");
        // A newer request came in meanwhile, so this one settled nothing.
        expect(await finish(1)).not.toBe("stable");
        expect(await settle()).toEqual({ owner: [], receiver: [] });
        expect(await finish(2)).toBe("stable");
        const event = { type: "processing", recordingId: "item" };
        expect(await settle()).toEqual({ owner: [event], receiver: [] });
        await requestRecordingCut("owner", "item", {
            startMs: 100,
            endMs: 900,
            cutAt: null,
            audioMd5: "demo-md5",
        });
        expect(await settle()).toEqual({ owner: [event, event], receiver: [] });
    });

    it("tells the owner's other tabs about every change of private folders", async () => {
        const settle = await watch("owner", "outsider");
        const origin = "tab-a";
        const first = await privateFolder("First", origin);
        const second = await privateFolder("Second", origin);
        const placement = { userId: "owner", recordingId: "item", origin };
        await renameFolder({
            userId: "owner",
            folderId: second,
            name: "Third",
            origin,
        });
        await addRecordingToFolder({ ...placement, folderId: first });
        await moveRecordingBetweenFolders({
            ...placement,
            fromFolderId: first,
            toFolderId: second,
        });
        await removeRecordingFromFolder({ ...placement, folderId: second });
        // Nothing left to take out.
        await removeRecordingFromFolder({ ...placement, folderId: second });
        await deleteFolder("owner", first, { origin });
        const { owner, outsider } = await settle();
        expect(owner).toEqual(
            Array.from({ length: 7 }, () => ({ type: "library", origin })),
        );
        expect(outsider).toEqual([]);
    });

    it.each([
        "private",
        "Organization",
    ])("tells open pages about every change of a meeting in a %s folder", async (place) => {
        let folderId = "org-false";
        if (place === "private") folderId = await privateFolder("Meetings");
        else await fileInOrganization(false);
        const settle = await watch("owner", "outsider");
        const origin = "tab-a";
        const start = new Date("2026-11-02T09:00:00.000Z");
        const meeting = await prepareMeeting(
            "owner",
            {
                folderId,
                title: "Planning",
                start: start.toISOString(),
                end: new Date(start.getTime() + 3_600_000).toISOString(),
            },
            origin,
        );
        const changes: (() => Promise<unknown>)[] = [
            async () => undefined,
            () =>
                patchMeeting("owner", meeting.id, { title: "Review" }, origin),
            () => attachAgenda("owner", meeting.id, "item", false, origin),
            () => detachAgenda("owner", "item", origin),
            () => deleteMeeting("owner", meeting.id, origin),
        ];
        const event =
            place === "private"
                ? { type: "library", origin }
                : { type: "tree" };
        for (const [index, change] of changes.entries()) {
            await change();
            const { owner, outsider } = await settle();
            const listed = owner.filter(
                (frame) => JSON.stringify(frame) === JSON.stringify(event),
            );
            expect(listed, `change ${index}`).toHaveLength(index + 1);
            expect(outsider).toHaveLength(place === "private" ? 0 : index + 1);
        }
        // What lists do not show tells nobody.
        const other = await prepareMeeting("owner", {
            folderId,
            title: "Next",
        });
        const before = await settle();
        await patchMeeting("owner", other.id, { noTaskSource: true });
        expect(await settle()).toEqual(before);
    });

    it("tells every reader about an undone correction and a finished review", async () => {
        await shareItem();
        const [transcript] = await database.db
            .insert(transcriptions)
            .values({
                recordingId: "item",
                userId: "owner",
                text: encryptText("Path finder is ready."),
                provider: "demo",
                model: "demo",
            })
            .returning();
        const [correction] = await database.db
            .insert(transcriptCorrections)
            .values({
                userId: "owner",
                transcriptionId: transcript.id,
                transcriptRevision: 0,
                turnIndex: 0,
                charStart: 0,
                charEnd: 11,
                heard: encryptText("Path finder"),
                heardHmac: "demo",
                replacement: encryptText("Pathfinder"),
                kind: "fix",
            })
            .returning();
        const [run] = await database.db
            .insert(learnRuns)
            .values({
                userId: "owner",
                scopeUserId: "owner",
                actorUserId: "owner",
                itemId: "item",
                transcriptionId: transcript.id,
                view: "private",
                trigger: "auto",
                transcriptRevision: 0,
                vocabularyVersion: 0,
                status: "ready",
            })
            .returning();
        const settle = await watch("owner", "receiver", "outsider");
        const headers = {
            "test-user": "owner",
            [EVENT_ORIGIN_HEADER]: "tab-a",
        };
        const event = { type: "item", recordingId: "item" };
        const finished = await finishReview(
            new Request("http://app/api/recordings/item/review/finish", {
                method: "POST",
                headers,
                body: JSON.stringify({ runId: run.id, versions: {} }),
            }),
            { params: Promise.resolve({ id: "item" }) },
        );
        expect(await finished.json()).toMatchObject({ status: "finished" });
        expect((await settle()).receiver).toEqual([event]);
        const undone = await undoCorrection(
            new Request(
                `http://app/api/recordings/item/corrections/${correction.id}`,
                { method: "DELETE", headers },
            ),
            {
                params: Promise.resolve({
                    id: "item",
                    correctionId: correction.id,
                }),
            },
        );
        expect(undone.status).toBe(200);
        // Only the tab that undid the correction shows the result by itself.
        const events = [event, { ...event, origin: "tab-a" }];
        expect(await settle()).toEqual({
            owner: events,
            receiver: events,
            outsider: [],
        });
    });

    it("tells the owner and the receivers about a deleted recording without its id", async () => {
        await shareItem();
        const settle = await watch("owner", "receiver", "outsider");
        const response = await deleteRecording(
            new Request("http://app/api/recordings/item", {
                method: "DELETE",
                headers: {
                    "test-user": "owner",
                    [EVENT_ORIGIN_HEADER]: "tab-a",
                },
            }),
            { params: Promise.resolve({ id: "item" }) },
        );
        expect(response.status).toBe(200);
        const seen = await settle();
        expect(seen.owner).toEqual([{ type: "library", origin: "tab-a" }]);
        expect(seen.receiver).toEqual([{ type: "share" }]);
        expect(seen.outsider).toEqual([]);
    });
});
