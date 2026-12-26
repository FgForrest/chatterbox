/**
 * `list_recording_care` against a real PostgreSQL: what of a person's own
 * recordings it finds, that nobody else's is ever counted or named, and what
 * it says of their folders.
 *
 * Skipped unless `TEST_DATABASE_URL` points at a PostgreSQL the harness may
 * create scratch databases on.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { and, eq, inArray, isNull } from "drizzle-orm";
import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import {
    asyncJobs,
    chatterItems,
    folderExportConfigurations,
    folderShares,
    learnRuns,
    recordingFolderAssignments,
    recordingFolders,
    recordings,
    transcriptions,
    users,
} from "@/db/schema";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const { allowScan, dbProxy, dbRef, mockEnv } = vi.hoisted(() => {
    const ref: { current: Record<PropertyKey, unknown> | null } = {
        current: null,
    };
    return {
        allowScan: vi.fn(async () => true),
        dbRef: ref,
        dbProxy: new Proxy(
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
        mockEnv: {
            SELF_HOST_MODE: "shared",
            APP_URL: "https://chatterbox.example.test",
            ORG_ACCOUNT_EMAIL: "org@example.test",
            ORG_ACCOUNT_PASSWORD: "organization-password",
            ENCRYPTION_KEY:
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
            DATABASE_URL: "postgres://unused",
        },
    };
});

vi.mock("@/db", () => ({ db: dbProxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/lib/mcp/audit", () => ({ recordMcpAccess: vi.fn() }));
vi.mock("@/lib/mcp/rate-limit", () => ({ allowMcpScan: allowScan }));
vi.mock("@/lib/folder-exports/jobs", () => ({
    enqueueExportPlansForUser: vi.fn().mockResolvedValue(undefined),
}));

import { encryptText } from "@/lib/encryption/fields";
import { addRecordingToFolder, ensureRootFolders } from "@/lib/folders/folders";
import type { McpCaller } from "@/lib/mcp/caller";
import { buildMcpServer } from "@/lib/mcp/registry";
import { ALL_TOOLS } from "@/lib/mcp/tools";
import { RECORDING_CARE_TOOLS } from "@/lib/mcp/tools/recording-care";
import { ensureOrgAccount } from "@/lib/org/account";
import type { RecordingCareKind } from "@/lib/recordings/care";
import {
    insertRecording,
    insertTask,
    insertTranscript,
    serviceCaller,
    shareRecording,
    userCaller,
} from "@/tests/mcp/fixtures";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

const ALICE = "user-alice";
const BOB = "user-bob";
const SPOKEN = "We agreed to send the pilot offer to the client by Friday.";

interface CareRecording {
    id: string;
    title: string;
    titled_by_person: boolean;
    kinds: RecordingCareKind[];
    folder_ids: string[];
    in_organization: boolean;
    review: string[];
    same_as: { id: string; title: string; because: string }[];
    url: string;
}
interface Care {
    counts: { kind: RecordingCareKind; recordings: number }[];
    recordings: CareRecording[];
    folders?: Record<string, unknown>[];
    next_cursor: string | null;
}

describeWithDatabase("list_recording_care (PostgreSQL integration)", () => {
    let testDatabase: TestPostgresDatabase;
    let orgUserId: string;
    let alice: McpCaller;
    let folder: string;
    const db = () => testDatabase.db;

    async function care(
        args: {
            kind?: RecordingCareKind;
            folder?: string;
            cursor?: string;
        } = {},
        caller = alice,
        touched: string[] = [],
    ): Promise<Care> {
        const [tool] = RECORDING_CARE_TOOLS;
        if (!tool) throw new Error("no tool");
        return (await tool.run({ caller, touched }, args)) as unknown as Care;
    }
    async function idsOf(kind: RecordingCareKind): Promise<string[]> {
        return (await care({ kind })).recordings.map(({ id }) => id);
    }
    async function addFolder(
        name: string,
        parentId: string,
        userId = ALICE,
    ): Promise<string> {
        const [row] = await db()
            .insert(recordingFolders)
            .values({
                userId,
                parentId,
                name: encryptText(name),
                nameHash: name,
            })
            .returning({ id: recordingFolders.id });
        if (!row) throw new Error("folder not inserted");
        return row.id;
    }
    async function rootOf(userId: string): Promise<string> {
        const [row] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(
                and(
                    eq(recordingFolders.userId, userId),
                    isNull(recordingFolders.parentId),
                ),
            );
        if (!row) throw new Error("no root");
        return row.id;
    }
    async function file(itemId: string, folderId: string, userId = ALICE) {
        await db()
            .insert(recordingFolderAssignments)
            .values({ userId, itemId, folderId });
    }
    /** A recording nothing is wrong with: filed, transcribed, alone in its hour. */
    async function tidy(id: string, hour: number, userId = ALICE) {
        await insertRecording(db(), {
            id,
            userId,
            startTime: new Date(Date.UTC(2026, 8, 1, hour)),
        });
        await insertTranscript(db(), id, userId, { text: SPOKEN });
        if (userId === ALICE) await file(id, folder);
    }

    beforeAll(async () => {
        testDatabase = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "recording_care",
        );
        dbRef.current = testDatabase.db as unknown as Record<
            PropertyKey,
            unknown
        >;
    }, 120_000);
    afterAll(async () => {
        dbRef.current = null;
        await testDatabase?.dispose();
    }, 30_000);
    beforeEach(async () => {
        await db().delete(users);
        await db()
            .insert(users)
            .values([
                { id: ALICE, email: "alice@example.test" },
                { id: BOB, email: "bob@example.test" },
            ]);
        const org = await ensureOrgAccount();
        if (!org) throw new Error("no organization account");
        orgUserId = org;
        await ensureRootFolders(ALICE);
        await ensureRootFolders(BOB);
        alice = userCaller(
            ALICE,
            "alice@example.test",
            ["recordings:organize"],
            orgUserId,
        );
        folder = await addFolder("Clients", await rootOf(ALICE));
    });

    it("finds nothing about a recording that is filed, transcribed and alone", async () => {
        await tidy("fine", 9);
        const { counts, recordings: listed, folders } = await care();
        expect(counts.map(({ recordings: count }) => count)).toEqual([
            0, 0, 0, 0, 0,
        ]);
        expect(listed).toEqual([]);
        expect(folders).toHaveLength(2);
    });

    it("finds a recording in no folder; a root is none", async () => {
        await tidy("filed", 9);
        await tidy("loose", 10);
        await db()
            .delete(recordingFolderAssignments)
            .where(eq(recordingFolderAssignments.itemId, "loose"));
        expect(await idsOf("unfiled")).toEqual(["loose"]);
        await file("loose", await rootOf(ALICE));
        expect(await idsOf("unfiled")).toEqual(["loose"]);
        await file("loose", folder);
        expect(await idsOf("unfiled")).toEqual([]);
    });

    it("finds a missing transcript, unless it is being made, or its audio or transcript was removed by age", async () => {
        for (const [index, id] of [
            "missing",
            "running",
            "curators",
            "no-audio",
            "reaped",
        ].entries()) {
            await tidy(id, 9 + index);
        }
        await db().delete(transcriptions);
        await db()
            .insert(asyncJobs)
            .values(
                [
                    { userId: ALICE, subjectId: "running" },
                    // Of a shared recording, started by somebody else.
                    { userId: BOB, subjectId: "org:curators" },
                ].map((job) => ({
                    ...job,
                    kind: "transcription",
                    payload: {},
                    status: "pending" as const,
                })),
            );
        await db()
            .update(recordings)
            .set({ audioReapedAt: new Date() })
            .where(eq(recordings.id, "no-audio"));
        await db()
            .update(chatterItems)
            .set({ contentReapedAt: new Date() })
            .where(eq(chatterItems.id, "reaped"));
        expect(await idsOf("no_transcript")).toEqual(["missing"]);
    });

    it("finds recordings in which next to nothing was said", async () => {
        await tidy("talk", 9);
        await tidy("short", 10);
        await db()
            .update(recordings)
            .set({ duration: 4_000 })
            .where(eq(recordings.id, "short"));
        for (const [id, hour, text] of [
            ["hello", 11, "Haló, haló, slyšíme se?"],
            ["silent", 12, ""],
            // The longest that still counts, in letters of two bytes.
            ["limit", 13, "ř".repeat(40)],
            ["over", 14, "ř".repeat(41)],
            [
                "greeting",
                15,
                "speaker_0: Ahoj.\nspeaker_1: Ahoj.\nspeaker_0: Haló?",
            ],
            ["dialog", 16, `speaker_0: ${SPOKEN}\nspeaker_1: Ano.`],
        ] as const) {
            await insertRecording(db(), {
                id,
                userId: ALICE,
                startTime: new Date(Date.UTC(2026, 8, 1, hour)),
            });
            await insertTranscript(db(), id, ALICE, { text });
        }
        expect(await idsOf("empty")).toEqual([
            "greeting",
            "limit",
            "silent",
            "hello",
            "short",
        ]);
    });

    it("pairs the same audio, and two recordings of the same time", async () => {
        await tidy("copy-1", 9);
        await tidy("copy-2", 15);
        await db()
            .update(recordings)
            .set({ fileMd5: "a".repeat(32) })
            .where(inArray(recordings.id, ["copy-1", "copy-2"]));
        await tidy("phone", 11);
        await tidy("browser", 11);
        await tidy("next", 12);
        const { recordings: pairs } = await care({
            kind: "possible_duplicate",
        });
        expect(
            Object.fromEntries(pairs.map(({ id, same_as }) => [id, same_as])),
        ).toEqual({
            "copy-1": [
                {
                    id: "copy-2",
                    title: "Recording copy-2",
                    because: "same_audio",
                },
            ],
            "copy-2": [
                {
                    id: "copy-1",
                    title: "Recording copy-1",
                    because: "same_audio",
                },
            ],
            phone: [
                {
                    id: "browser",
                    title: "Recording browser",
                    because: "same_time",
                },
            ],
            browser: [
                { id: "phone", title: "Recording phone", because: "same_time" },
            ],
        });
    });

    it("finds every copy of one audio, however many, and names ten others at most", async () => {
        for (let index = 0; index < 14; index++) {
            await insertRecording(db(), {
                id: `copy-${index}`,
                userId: ALICE,
                startTime: new Date(Date.UTC(2026, 8, 1, index)),
            });
        }
        await db()
            .update(recordings)
            .set({ fileMd5: "b".repeat(32) });
        const { recordings: copies } = await care({
            kind: "possible_duplicate",
        });
        expect(copies).toHaveLength(14);
        for (const { id, same_as } of copies) {
            expect(same_as).toHaveLength(10);
            expect(same_as.map((twin) => twin.id)).not.toContain(id);
        }
    });

    it("does not pair uploads that only carry the time of their upload", async () => {
        const now = new Date();
        for (const id of ["upload-1", "upload-2"]) {
            await insertRecording(db(), { id, userId: ALICE, startTime: now });
        }
        expect(await idsOf("possible_duplicate")).toEqual([]);

        // The same when storing the file took longer than it plays.
        const earlier = new Date(now.getTime() - 60 * 60_000);
        await db()
            .update(chatterItems)
            .set({ occurredAt: earlier })
            .where(eq(chatterItems.userId, ALICE));
        await db().update(recordings).set({ downloadedAt: earlier });
        expect(await idsOf("possible_duplicate")).toEqual([]);
    });

    it("lists one private folder whole, and no folder that is not the caller's", async () => {
        const below = await addFolder("Acme", folder);
        await tidy("fine", 9);
        await tidy("deeper", 10);
        await db()
            .update(recordingFolderAssignments)
            .set({ folderId: below })
            .where(eq(recordingFolderAssignments.itemId, "deeper"));
        const { recordings: listed, folders } = await care({ folder });
        expect(listed.map(({ id, kinds }) => [id, kinds])).toEqual([
            ["fine", []],
        ]);
        expect(folders).toBeUndefined();
        expect((await care({ folder, kind: "empty" })).recordings).toEqual([]);
        const empty = await addFolder("Empty", folder);
        expect((await care({ folder: empty })).recordings).toEqual([]);

        const bobs = await addFolder("Private", await rootOf(BOB), BOB);
        for (const refused of [bobs, await rootOf(ALICE), "nowhere"]) {
            await expect(care({ folder: refused })).rejects.toThrow(
                "No such private folder",
            );
        }
    });

    it("counts a recording filed only at the top of the Organization as unfiled, and says it is shared", async () => {
        await insertRecording(db(), { id: "top", userId: ALICE });
        await insertTranscript(db(), "top", ALICE, { text: SPOKEN });
        const [top] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(
                and(
                    eq(recordingFolders.userId, orgUserId),
                    isNull(recordingFolders.parentId),
                ),
            );
        await addRecordingToFolder({
            userId: ALICE,
            recordingId: "top",
            folderId: top?.id ?? "",
        });
        expect((await care({ kind: "unfiled" })).recordings).toEqual([
            expect.objectContaining({
                id: "top",
                folder_ids: [],
                in_organization: true,
            }),
        ]);
    });

    it("says what waits for the person's review", async () => {
        await tidy("learned", 9);
        await tidy("tasks", 10);
        await db().insert(learnRuns).values({
            userId: ALICE,
            scopeUserId: ALICE,
            itemId: "learned",
            view: "private",
            trigger: "auto",
            transcriptRevision: 0,
            vocabularyVersion: 1,
            status: "ready",
        });
        await insertTask(db(), {
            recordingId: "tasks",
            userId: ALICE,
            status: "proposed",
        });
        const { recordings: waiting } = await care({ kind: "awaiting_review" });
        expect(waiting.map(({ id, review }) => [id, review])).toEqual([
            ["tasks", ["tasks"]],
            ["learned", ["learn"]],
        ]);
    });

    it("never counts or names what is not the caller's own and live", async () => {
        // Bob's, shared with everyone, and at the time of Alice's.
        await insertRecording(db(), { id: "bobs", userId: BOB });
        await shareRecording(db(), "bobs", orgUserId);
        await insertRecording(db(), {
            id: "deleted",
            userId: ALICE,
            deletedAt: new Date(),
        });
        await tidy("mine", 10);
        const touched: string[] = [];
        const { counts, folders } = await care({}, alice, touched);
        expect(counts.every(({ recordings: count }) => count === 0)).toBe(true);
        expect(folders?.map(({ id }) => id).sort()).toEqual(
            [folder, await rootOf(ALICE)].sort(),
        );
        expect(touched).not.toContain("bobs");
    });

    it("tells a title a person wrote, the folders and the Organization apart", async () => {
        await insertRecording(db(), {
            id: "shared",
            userId: ALICE,
            title: "Offer for the pilot",
        });
        await file("shared", folder);
        await shareRecording(db(), "shared", orgUserId);
        await db()
            .update(chatterItems)
            .set({ titleEditedAt: new Date() })
            .where(eq(chatterItems.id, "shared"));
        const { recordings: listed } = await care({ kind: "no_transcript" });
        expect(listed).toEqual([
            expect.objectContaining({
                id: "shared",
                title: "Offer for the pilot",
                titled_by_person: true,
                folder_ids: [folder],
                in_organization: true,
                url: "https://chatterbox.example.test/dashboard?recording=shared",
            }),
        ]);
    });

    it("describes the private folders: what is in them, shared and exported, exports reaching below", async () => {
        const below = await addFolder("Acme", folder);
        const lent = await addFolder("Lent", await rootOf(ALICE));
        await tidy("one", 9);
        await tidy("two", 10);
        await insertRecording(db(), {
            id: "gone",
            userId: ALICE,
            deletedAt: new Date(),
        });
        await file("gone", folder);
        await db().insert(folderExportConfigurations).values({
            userId: ALICE,
            folderId: folder,
            provider: "filesystem",
        });
        await db().insert(folderShares).values({
            userId: ALICE,
            receiverUserId: BOB,
            folderId: lent,
            state: "accepted",
        });
        const { folders } = await care();
        const of = (id: string) => folders?.find((each) => each.id === id);
        expect(of(folder)).toMatchObject({
            name: "Clients",
            root: false,
            recordings: 2,
            exported: true,
            shared_with_people: false,
        });
        expect(of(below)).toMatchObject({
            parent_id: folder,
            recordings: 0,
            exported: true,
        });
        expect(of(lent)).toMatchObject({
            exported: false,
            shared_with_people: true,
        });
        expect(of(await rootOf(ALICE))).toMatchObject({ root: true });
    });

    it("pages through a long list without losing or repeating any", async () => {
        for (let index = 0; index < 53; index++) {
            await insertRecording(db(), {
                id: `r${index}`,
                userId: ALICE,
                startTime: new Date(Date.UTC(2026, 7, 1, index)),
            });
        }
        const first = await care({ kind: "unfiled" });
        expect(first.recordings).toHaveLength(50);
        const rest = await care({
            kind: "unfiled",
            cursor: first.next_cursor ?? "",
        });
        expect(rest.recordings).toHaveLength(3);
        expect(rest.next_cursor).toBeNull();
        expect(
            new Set(
                [...first.recordings, ...rest.recordings].map(({ id }) => id),
            ).size,
        ).toBe(53);
    });

    it("exists only for a caller with its permission, which opens nothing else", async () => {
        async function offered(caller: McpCaller) {
            const server = buildMcpServer(ALL_TOOLS, caller, null);
            const client = new Client({ name: "test", version: "1" });
            const [a, b] = InMemoryTransport.createLinkedPair();
            await Promise.all([server.connect(a), client.connect(b)]);
            const { tools } = await client.listTools();
            const answer = await client.callTool({
                name: "list_recording_care",
                arguments: {},
            });
            await client.close();
            return { names: tools.map(({ name }) => name), answer };
        }
        const holder = await offered(alice);
        expect(holder.names).toEqual([
            "list_recording_care",
            "propose_recording_changes",
            "list_recording_proposals",
            "decide_recording_changes",
        ]);
        expect(holder.answer.isError).toBeFalsy();
        const reader = await offered({
            ...alice,
            roles: new Set(["transcripts:read"]),
        });
        expect(reader.names).not.toContain("list_recording_care");
        expect(JSON.stringify(reader.answer.content)).toContain("Unknown tool");
    });

    it("counts against the budget of searches", async () => {
        allowScan.mockResolvedValueOnce(false);
        await expect(care()).rejects.toThrow("Too many searches");
    });

    it("is refused to a service account", async () => {
        await expect(
            care({}, serviceCaller(orgUserId, ["recordings:organize"])),
        ).rejects.toThrow("Service accounts have no recordings");
    });
});
