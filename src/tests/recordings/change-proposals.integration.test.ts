/**
 * Changes an agent proposes for a person's own recordings, against a real
 * PostgreSQL: that nothing moves before the person applies it, that a change
 * and its outcome come together or not at all, what is refused, and that a
 * deleted recording leaves nothing of itself in a proposal.
 *
 * Skipped unless `TEST_DATABASE_URL` points at a PostgreSQL the harness may
 * create scratch databases on.
 */

import { and, eq, isNotNull, isNull } from "drizzle-orm";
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
    chatterItems,
    folderDefaultProfiles,
    folderExportConfigurations,
    folderShares,
    itemProcessing,
    itemShares,
    mailAddresses,
    meetingAgendas,
    recordingChangeProposals,
    recordingFolderAssignments,
    recordingFolders,
    recordings,
    recordingTasks,
    users,
} from "@/db/schema";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const { dbProxy, dbRef, enqueueReconciliation, mockEnv, session } = vi.hoisted(
    () => {
        const ref: { current: Record<PropertyKey, unknown> | null } = {
            current: null,
        };
        return {
            session: { userId: "user-alice" },
            enqueueReconciliation: vi.fn(async () => {}),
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
    },
);

vi.mock("@/db", () => ({ db: dbProxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: vi.fn(async () => ({
        user: { id: session.userId, email: "alice@example.test" },
    })),
}));
vi.mock("@/lib/folder-exports/jobs", () => ({
    enqueueExportPlansForUser: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/storage/factory", () => ({
    createMediaStorage: () => ({ deleteFile: vi.fn(async () => {}) }),
}));
vi.mock("@/lib/recordings/reconcile-storage", () => ({
    // Stores the file's new name in the row, as the real one does.
    reconcileRecordingStorage: vi.fn(
        async (input: { id: string; title: string; storagePath: string }) => {
            await testDb()
                .update(recordings)
                .set({ storageFilename: input.title })
                .where(eq(recordings.id, input.id));
            return {
                storagePath: input.storagePath,
                storageFilename: input.title,
                changed: true,
            };
        },
    ),
}));
vi.mock("@/lib/recordings/storage-reconciliation-job", () => ({
    enqueueStorageReconciliationJob: enqueueReconciliation,
}));

import { GET as pendingReviews } from "@/app/api/learn/pending/route";
import { DELETE } from "@/app/api/recordings/[id]/route";
import { deleteTranscriptsForRecording } from "@/db/queries/retention";
import {
    decryptJsonField,
    decryptText,
    encryptText,
} from "@/lib/encryption/fields";
import { AppError } from "@/lib/errors";
import {
    addRecordingToFolder,
    createFolder,
    deleteFolder,
    ensureRootFolders,
    moveFolder,
    moveRecordingBetweenFolders,
    renameFolder,
} from "@/lib/folders/folders";
import {
    careArchiveSchema,
    collectCareArchive,
} from "@/lib/knowledge/care-archive";
import { restoreMemberProposals } from "@/lib/knowledge/restore-care";
import { RECORDING_CARE_TOOLS } from "@/lib/mcp/tools/recording-care";
import { RECORDING_PROPOSAL_TOOLS } from "@/lib/mcp/tools/recording-proposals";
import { ensureOrgAccount } from "@/lib/org/account";
import { isHarmlessRecordingChange } from "@/lib/recordings/change-consent";
import type { RecordingChange } from "@/lib/recordings/change-proposal-store";
import {
    collectRecordingProposals,
    decideRecordingChanges,
    listRecordingProposals,
    MAX_OPEN_RECORDING_PROPOSALS,
    openRecordingChangeCount,
    proposeRecordingChanges,
    type RecordingProposalView,
    restoreRecordingProposalsInTx,
} from "@/lib/recordings/change-proposals";
import { eraseLocalArtifact } from "@/lib/recordings/erase";
import { reconcileRecordingStorage } from "@/lib/recordings/reconcile-storage";
import { renameRecording } from "@/lib/recordings/rename";
import {
    insertRecording,
    insertTranscript,
    shareRecording,
    userCaller,
} from "@/tests/mcp/fixtures";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

/** The database behind the mocks. */
function testDb(): TestPostgresDatabase["db"] {
    return dbRef.current as unknown as TestPostgresDatabase["db"];
}

const itemsOf = (view: RecordingProposalView | undefined) =>
    (view?.changes ?? []).filter((change) => "recording" in change);

const ALICE = "user-alice";
const BOB = "user-bob";

describeWithDatabase("changes proposed for recordings (PostgreSQL)", () => {
    let testDatabase: TestPostgresDatabase;
    let orgUserId: string;
    let root: string;
    let clients: string;
    let archive: string;
    const db = () => testDatabase.db;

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
    async function folder(name: string, parentId = root, userId = ALICE) {
        return (await createFolder({ userId, parentId, name })).id;
    }
    async function record(id: string, title = `Recording ${id}`) {
        await insertRecording(db(), { id, userId: ALICE, title });
    }
    async function propose(...changes: RecordingChange[]): Promise<string> {
        const { id } = await proposeRecordingChanges({
            userId: ALICE,
            clientId: "test-client",
            title: "Tidy the week",
            changes,
        });
        return id;
    }
    const file = (recording: string, to = clients): RecordingChange => ({
        op: "file",
        recording,
        folder: { id: to },
        reason: "It is about a client",
    });
    const fileNew = (recording: string, name: string): RecordingChange => ({
        op: "file",
        recording,
        folder: { parent: root, name },
        reason: null,
    });
    const move = (
        recording: string,
        from = clients,
        to = archive,
    ): RecordingChange => ({
        op: "move",
        recording,
        from,
        folder: { id: to },
        reason: null,
    });
    const rename = (recording: string, title: string): RecordingChange => ({
        op: "rename",
        recording,
        title,
        reason: "What was said",
    });
    async function decide(
        id: string,
        decision: "apply" | "decline" = "apply",
        indexes = [0],
    ) {
        const decided = await decideRecordingChanges(
            ALICE,
            id,
            decision,
            indexes,
        );
        return decided.map(({ outcome }) =>
            outcome.reason
                ? `${outcome.state}:${outcome.reason}`
                : outcome.state,
        );
    }
    async function foldersOf(recording: string): Promise<string[]> {
        const rows = await db()
            .select({ id: recordingFolderAssignments.folderId })
            .from(recordingFolderAssignments)
            .where(eq(recordingFolderAssignments.itemId, recording));
        return rows.map((row) => row.id);
    }
    async function titleOf(recording: string): Promise<string> {
        const [row] = await db()
            .select({ title: chatterItems.title })
            .from(chatterItems)
            .where(eq(chatterItems.id, recording));
        return decryptText(row?.title ?? "");
    }
    async function issues(promise: Promise<unknown>): Promise<string[]> {
        const error = await promise.then(
            () => null,
            (thrown: unknown) => thrown,
        );
        if (!(error instanceof AppError)) throw new Error("not refused");
        const { issues } = error.details as { issues: { reason: string }[] };
        return issues.map((issue) => issue.reason);
    }
    async function shareFolder(folderId: string, state = "pending" as const) {
        await db()
            .insert(folderShares)
            .values({ folderId, userId: ALICE, receiverUserId: BOB, state });
    }
    async function storedText(): Promise<string> {
        const rows = await db().select().from(recordingChangeProposals);
        return JSON.stringify(
            rows.map((row) => [
                decryptText(row.title),
                decryptJsonField(row.changes),
                row.outcomes && decryptJsonField(row.outcomes),
            ]),
        );
    }

    beforeAll(async () => {
        testDatabase = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "recording_proposals",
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
        enqueueReconciliation.mockClear();
        await db().delete(mailAddresses);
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
        root = await rootOf(ALICE);
        clients = await folder("Clients");
        archive = await folder("Archive");
    });

    it("changes nothing until it is applied, then files, moves and renames", async () => {
        await record("a");
        await record("b");
        await addRecordingToFolder({
            userId: ALICE,
            recordingId: "b",
            folderId: clients,
        });
        const id = await propose(
            file("a"),
            move("b"),
            rename("b", "  Offer to the\u0007 client "),
        );
        expect(await foldersOf("a")).toEqual([]);
        expect(await titleOf("b")).toBe("Recording b");
        expect(await openRecordingChangeCount(ALICE)).toBe(3);

        expect(await decide(id, "apply", [0, 1, 2])).toEqual([
            "applied",
            "applied",
            "applied",
        ]);
        expect(await foldersOf("a")).toEqual([clients]);
        expect(await foldersOf("b")).toEqual([archive]);
        expect(await titleOf("b")).toBe("Offer to the client");
        expect(await openRecordingChangeCount(ALICE)).toBe(0);
        expect(enqueueReconciliation).not.toHaveBeenCalled();
    });

    it("tells what the app shows: old and new names, places, exports and processing", async () => {
        await record("a", "Meeting 1");
        await db()
            .insert(itemProcessing)
            .values({
                itemId: "a",
                userId: ALICE,
                view: "private",
                phases: {
                    categorize: { state: "waiting", reason: "needs_folder" },
                } as never,
            })
            .onConflictDoNothing();
        await db().insert(folderExportConfigurations).values({
            userId: ALICE,
            folderId: clients,
            provider: "filesystem",
            exportAudio: true,
            exportTranscript: false,
            exportSummary: false,
        });
        await propose(
            {
                op: "file",
                recording: "a",
                folder: { parent: clients, name: "Acme" },
                reason: null,
            },
            rename("a", "Acme kick-off"),
        );
        const [view] = await listRecordingProposals(ALICE);
        expect(view?.changes).toMatchObject([
            {
                op: "file",
                recording: { title: "Meeting 1" },
                folder: {
                    id: null,
                    path: ["Clients", "Acme"],
                    isNew: true,
                    exported: true,
                },
                startsProcessing: true,
                state: "open",
            },
            { op: "rename", newTitle: "Acme kick-off", folder: null },
        ]);
    });

    it("asks the pipeline to go on once a recording is filed", async () => {
        await record("a");
        await db()
            .insert(itemProcessing)
            .values({ itemId: "a", userId: ALICE, view: "private" })
            .onConflictDoNothing();
        await decide(await propose(file("a")));
        const [row] = await db()
            .select()
            .from(itemProcessing)
            .where(eq(itemProcessing.itemId, "a"));
        expect(row?.requestedGeneration).toBeGreaterThan(0);
    });

    it("makes one new folder for all that go there, and takes one that is there", async () => {
        for (const id of ["a", "b", "c"]) await record(id);
        const id = await propose(
            fileNew("a", "Acme"),
            fileNew("b", "acme"),
            fileNew("c", "CLIENTS"),
        );
        await decide(id, "apply", [0, 1, 2]);
        const own = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(
                and(
                    eq(recordingFolders.userId, ALICE),
                    isNotNull(recordingFolders.parentId),
                ),
            );
        expect(own).toHaveLength(3);
        expect(await foldersOf("a")).toEqual(await foldersOf("b"));
        expect(await foldersOf("c")).toEqual([clients]);
    });

    it("refuses what is not the person's own, or would change who sees it", async () => {
        await record("a");
        await record("filed");
        await addRecordingToFolder({
            userId: ALICE,
            recordingId: "filed",
            folderId: clients,
        });
        await insertRecording(db(), { id: "bobs", userId: BOB });
        const bobsFolder = await folder("His", await rootOf(BOB), BOB);
        const shared = await folder("Shared");
        await shareFolder(shared);
        expect(
            await issues(
                propose(
                    file("bobs"),
                    file("a", bobsFolder),
                    file("a", await rootOf(orgUserId)),
                    file("a", root),
                    file("a", shared),
                    fileNew("a", "shared"),
                    file("filed"),
                    move("a"),
                    move("filed", clients, clients),
                    rename("filed", "Recording filed"),
                    rename("filed", "\u0007"),
                ),
            ),
        ).toEqual([
            "recording_not_found",
            "folder_not_found",
            "folder_not_found",
            "claimed_twice",
            "root_folder",
            "claimed_twice",
            "shared_folder",
            "claimed_twice",
            "shared_folder",
            "claimed_twice",
            "already_filed",
            "not_in_folder",
            "claimed_twice",
            "already_there",
            "claimed_twice",
            "same_title",
            "invalid_name",
            "claimed_twice",
        ]);
        expect(await db().select().from(recordingChangeProposals)).toEqual([]);
        await expect(
            proposeRecordingChanges({
                userId: orgUserId,
                clientId: null,
                title: "x",
                changes: [file("a")],
            }),
        ).rejects.toMatchObject({ statusCode: 403 });
    });

    it("takes a proposal from a client over MCP, and tells it what became of it", async () => {
        await record("a");
        const [proposeTool, listTool] = RECORDING_PROPOSAL_TOOLS;
        const touched: string[] = [];
        const context = {
            caller: userCaller(
                ALICE,
                "alice@example.test",
                ["recordings:organize"],
                orgUserId,
            ),
            touched,
        };
        const proposed = await proposeTool?.run(context, {
            title: "Tidy the week",
            changes: [
                {
                    op: "file",
                    recording_id: "a",
                    folder: { parent_id: clients, new_folder: "Acme" },
                },
                { op: "rename", recording_id: "a", title: "Kick-off" },
            ],
        });
        const id = String(proposed?.id);
        expect(proposed).toEqual({
            id,
            url: `https://chatterbox.example.test/almanac/review?proposal=${id}`,
            changes: [
                {
                    index: 0,
                    effects: ["Makes the folder, which is new."],
                    needs_consent_to_effects: false,
                },
                { index: 1, effects: [], needs_consent_to_effects: false },
            ],
        });
        expect(touched).toContain("a");
        await decide(id, "decline", [1]);
        await decide(id);
        expect(
            await listTool?.run(context, { state: "decided" }),
        ).toMatchObject({
            proposals: [
                {
                    id,
                    changes: [
                        {
                            op: "file",
                            folder: ["Clients", "Acme"],
                            state: "applied",
                        },
                        { op: "rename", state: "declined" },
                    ],
                },
            ],
            next_cursor: null,
        });
        await expect(
            proposeTool?.run(context, {
                title: "Again",
                changes: [
                    {
                        op: "file",
                        recording_id: "a",
                        folder: { folder_id: archive },
                    },
                ],
            }),
        ).rejects.toMatchObject({
            outcome: "invalid",
            details: { issues: [{ change: 0, reason: "already_filed" }] },
        });
    });

    it("applies over MCP what the person agreed to, and asks again for what others see", async () => {
        await record("a");
        await record("b");
        const id = await propose(rename("a", "Offer"), rename("b", "Plan"));
        const tool = RECORDING_PROPOSAL_TOOLS.find(
            ({ name }) => name === "decide_recording_changes",
        );
        const context = (userId: string) => ({
            caller: userCaller(
                userId,
                `${userId}@example.test`,
                ["recordings:organize"],
                orgUserId,
            ),
            touched: [],
        });
        const agreed = {
            proposal_id: id,
            decision: "apply",
            explicit_user_consent: true,
        };
        await expect(
            tool?.run(context(BOB), { ...agreed, changes: [0] }),
        ).rejects.toMatchObject({ outcome: "invalid" });
        await expect(
            tool?.run(context(ALICE), { ...agreed, changes: [0, 5] }),
        ).rejects.toMatchObject({ outcome: "invalid" });
        expect(await titleOf("a")).toBe("Recording a");

        // Shared since the person agreed: they have not heard who sees it.
        await shareRecording(db(), "b", orgUserId);
        expect(
            await tool?.run(context(ALICE), { ...agreed, changes: [0, 1] }),
        ).toEqual({
            decided: [{ index: 0, state: "applied", stale_reason: null }],
            not_decided: [
                {
                    index: 1,
                    because: "needs_consent_to_effects",
                    effects: ["The Organization will see the new title."],
                },
            ],
        });
        expect([await titleOf("a"), await titleOf("b")]).toEqual([
            "Offer",
            "Recording b",
        ]);
        await tool?.run(context(ALICE), {
            ...agreed,
            changes: [1],
            explicit_consent_to_effects: true,
        });
        expect(await titleOf("b")).toBe("Plan");
        const [proposal] = await listRecordingProposals(ALICE);
        expect(proposal?.changes.map((change) => change.decidedVia)).toEqual([
            context(ALICE).caller.clientId,
            context(ALICE).caller.clientId,
        ]);
    });

    it("limits how many proposals wait", async () => {
        await record("a");
        for (let n = 0; n < MAX_OPEN_RECORDING_PROPOSALS; n++) {
            await propose(file("a"));
        }
        await expect(propose(file("a"))).rejects.toMatchObject({
            statusCode: 409,
        });
    });

    it("is nobody else's to read or decide", async () => {
        await record("a");
        const id = await propose(file("a"));
        expect(await listRecordingProposals(BOB)).toEqual([]);
        expect(await openRecordingChangeCount(BOB)).toBe(0);
        await expect(
            decideRecordingChanges(BOB, id, "apply", [0]),
        ).rejects.toMatchObject({ statusCode: 404 });
        expect(await foldersOf("a")).toEqual([]);
    });

    it("decides a change once, whoever comes first", async () => {
        for (const round of [1, 2, 3, 4]) {
            const recording = `race-${round}`;
            await record(recording);
            const id = await propose(file(recording));
            const [first, second, third] = await Promise.all([
                decide(id, "apply"),
                decide(id, "decline"),
                decide(id, "apply"),
            ]);
            expect(second).toEqual(first);
            expect(third).toEqual(first);
            expect(await foldersOf(recording)).toEqual(
                first?.[0] === "applied" ? [clients] : [],
            );
        }
    });

    it("decides nothing when asked about a change the proposal does not have", async () => {
        await record("a");
        const id = await propose(file("a"));
        for (const decision of ["apply", "decline"] as const) {
            await expect(decide(id, decision, [0, 1])).rejects.toMatchObject({
                statusCode: 400,
            });
        }
        expect(await foldersOf("a")).toEqual([]);
        expect(await openRecordingChangeCount(ALICE)).toBe(1);
    });

    it("does not apply what is out of date", async () => {
        for (const id of ["a", "b", "c"]) await record(id);
        await addRecordingToFolder({
            userId: ALICE,
            recordingId: "b",
            folderId: clients,
        });
        const id = await propose(
            file("a"),
            move("b"),
            rename("c", "Agent's title"),
        );
        await addRecordingToFolder({
            userId: ALICE,
            recordingId: "a",
            folderId: archive,
        });
        const third = await folder("Third");
        await moveRecordingBetweenFolders({
            userId: ALICE,
            recordingId: "b",
            fromFolderId: clients,
            toFolderId: third,
        });
        await renameRecording({
            recordingId: "c",
            ownerUserId: ALICE,
            actorUserId: ALICE,
            title: "Mine",
        });
        expect(await decide(id, "apply", [0, 1, 2])).toEqual([
            "stale:changed",
            "stale:changed",
            "stale:changed",
        ]);
        expect(await foldersOf("a")).toEqual([archive]);
        expect(await foldersOf("b")).toEqual([third]);
        expect(await titleOf("c")).toBe("Mine");
    });

    it("takes a corrected capital letter for another title", async () => {
        await record("a", "acme offer");
        const id = await propose(rename("a", "Offer"));
        await renameRecording({
            recordingId: "a",
            ownerUserId: ALICE,
            actorUserId: ALICE,
            title: "Acme offer",
        });
        expect(await decide(id)).toEqual(["stale:changed"]);
        expect(await titleOf("a")).toBe("Acme offer");
    });

    it("does not call a move applied when its folder took the new one's name", async () => {
        await record("a");
        await addRecordingToFolder({
            userId: ALICE,
            recordingId: "a",
            folderId: clients,
        });
        const id = await propose({
            op: "move",
            recording: "a",
            from: clients,
            folder: { parent: root, name: "Acme" },
            reason: null,
        });
        await renameFolder({
            userId: ALICE,
            folderId: clients,
            name: "Acme",
        });
        expect(await decide(id)).toEqual(["stale:changed"]);
        expect(await openRecordingChangeCount(ALICE)).toBe(0);
        expect(await foldersOf("a")).toEqual([clients]);
    });

    it("says when particular people would see a new title", async () => {
        const ids = ["direct", "filed", "restricted", "org", "own"];
        for (const id of ids) await record(id);
        await db().insert(itemShares).values({
            userId: ALICE,
            receiverUserId: BOB,
            itemId: "direct",
            state: "pending",
        });
        const proposal = await propose(
            ...ids.map((id) => rename(id, `New ${id}`)),
        );
        for (const [id, to] of [
            ["filed", clients],
            ["own", archive],
        ] as const) {
            await addRecordingToFolder({
                userId: ALICE,
                recordingId: id,
                folderId: to,
            });
        }
        await shareFolder(clients);
        await shareRecording(db(), "org", orgUserId);
        const [orgRoot] = await db()
            .select()
            .from(recordingFolders)
            .where(
                and(
                    eq(recordingFolders.userId, orgUserId),
                    isNull(recordingFolders.parentId),
                ),
            );
        await db()
            .insert(recordingFolders)
            .values({
                id: "secret",
                userId: orgUserId,
                parentId: orgRoot?.id,
                name: encryptText("Restricted"),
                nameHash: "restricted",
                kind: "custom",
                restrictedAt: new Date(),
            });
        await db().insert(recordingFolderAssignments).values({
            userId: ALICE,
            itemId: "restricted",
            folderId: "secret",
        });
        const [view] = await listRecordingProposals(ALICE);
        expect(view?.id).toBe(proposal);
        expect(
            itemsOf(view).map(({ recording }) => [
                recording.id,
                recording.inOrganization,
                recording.sharedWithPeople,
            ]),
        ).toEqual([
            ["direct", false, true],
            ["filed", false, true],
            ["restricted", false, true],
            ["org", true, false],
            ["own", false, false],
        ]);
    });

    it("keeps the limit when proposals come at once", async () => {
        await record("a");
        for (let at = 1; at < MAX_OPEN_RECORDING_PROPOSALS; at++) {
            await propose(rename("a", `Title ${at}`));
        }
        const results = await Promise.allSettled(
            [1, 2, 3, 4].map((at) => propose(rename("a", `Last ${at}`))),
        );
        expect(
            results.filter(({ status }) => status === "fulfilled"),
        ).toHaveLength(1);
        expect(await openRecordingChangeCount(ALICE)).toBe(
            MAX_OPEN_RECORDING_PROPOSALS,
        );
    });

    it("leaves a change open when the app fails, and applies it when asked again", async () => {
        for (const id of ["a", "b", "c"]) await record(id);
        const id = await propose(file("a"), rename("b", "New b"), file("c"));
        vi.mocked(reconcileRecordingStorage).mockRejectedValueOnce(
            new Error("disk"),
        );
        await expect(decide(id, "apply", [0, 1, 2])).rejects.toMatchObject({
            statusCode: 500,
        });
        expect(await openRecordingChangeCount(ALICE)).toBe(2);
        expect(await foldersOf("a")).toEqual([clients]);
        expect(await titleOf("b")).toBe("Recording b");
        expect(enqueueReconciliation).toHaveBeenCalledWith({
            userId: ALICE,
            recordingId: "b",
        });
        expect(await decide(id, "apply", [0, 1, 2])).toEqual([
            "applied",
            "applied",
            "applied",
        ]);
        expect(await titleOf("b")).toBe("New b");
    });

    it("does not file into a folder shared or deleted since", async () => {
        for (const id of ["a", "b", "c"]) await record(id);
        await addRecordingToFolder({
            userId: ALICE,
            recordingId: "c",
            folderId: archive,
        });
        const gone = await folder("Gone");
        const id = await propose(
            file("a"),
            file("b", gone),
            move("c", archive, clients),
        );
        await shareFolder(clients);
        await db()
            .delete(recordingFolders)
            .where(eq(recordingFolders.id, gone));
        expect(await decide(id, "apply", [0, 1, 2])).toEqual([
            "stale:conflict",
            "stale:conflict",
            "stale:conflict",
        ]);
        expect(await foldersOf("a")).toEqual([]);
        expect(await foldersOf("c")).toEqual([archive]);
    });

    it("rechecks under the lock: a folder shared while the change is applied stays without it", async () => {
        await record("a");
        const id = await propose(file("a"));
        let release = () => {};
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        let locked = () => {};
        const ready = new Promise<void>((resolve) => {
            locked = resolve;
        });
        const sharing = db().transaction(async (tx) => {
            await tx
                .select({ id: recordingFolders.id })
                .from(recordingFolders)
                .where(eq(recordingFolders.id, clients))
                .for("update");
            await tx.insert(folderShares).values({
                folderId: clients,
                userId: ALICE,
                receiverUserId: BOB,
                state: "pending",
            });
            locked();
            await held;
        });
        await ready;
        const applying = decide(id);
        await new Promise((resolve) => setTimeout(resolve, 300));
        release();
        await sharing;
        expect(await applying).toEqual(["stale:conflict"]);
        expect(await foldersOf("a")).toEqual([]);
    });

    it("renames a recording shared meanwhile for its owner, and puts files back when a rename is not applied", async () => {
        await record("a");
        const id = await propose(rename("a", "New"), file("a"));
        await shareRecording(db(), "a", orgUserId);
        const [view] = await listRecordingProposals(ALICE);
        expect(itemsOf(view)[0]?.recording.inOrganization).toBe(true);
        expect(await decide(id)).toEqual(["applied"]);

        await expect(
            renameRecording({
                recordingId: "a",
                ownerUserId: ALICE,
                actorUserId: ALICE,
                title: "Other",
                guard: async () => {
                    throw new Error("stop");
                },
            }),
        ).rejects.toThrow("stop");
        expect(await titleOf("a")).toBe("New");
        expect(enqueueReconciliation).toHaveBeenCalledWith({
            userId: ALICE,
            recordingId: "a",
        });
    });

    it("forgets a deleted recording, in decided changes too", async () => {
        for (const id of ["a", "b"]) await record(id);
        const id = await propose(
            rename("a", "Secret words"),
            { ...fileNew("a", "Secret folder"), reason: "Secret reason" },
            file("b"),
        );
        await decide(id, "decline", [0]);
        const request = new Request("https://x.test/api/recordings/a", {
            method: "DELETE",
        });
        const response = await DELETE(request, {
            params: Promise.resolve({ id: "a" }),
        });
        expect(response.status).toBe(200);
        const text = await storedText();
        expect(text).not.toContain("Secret");
        expect(text).not.toContain("Tidy the week");
        expect(text).not.toContain("titleHash");
        const [view] = await listRecordingProposals(ALICE);
        expect(
            view?.changes.map((change) => [change.state, change.staleReason]),
        ).toEqual([
            ["declined", null],
            ["stale", "gone"],
            ["open", null],
        ]);
        expect(view?.openChanges).toBe(1);
        expect(view?.changes[2]?.reason).toBe("It is about a client");
        await expect(propose(file("a"))).rejects.toThrow();
    });

    it("forgets the words of an erased transcript, and still files the recording", async () => {
        await record("a");
        await insertTranscript(db(), "a", ALICE, { text: "Secret" });
        const id = await propose(rename("a", "Secret words"), {
            ...file("a"),
            reason: "Secret reason",
        });
        await eraseLocalArtifact(ALICE, "a", "transcript");
        expect(await storedText()).not.toContain("Secret");
        expect(await decide(id, "apply", [0, 1])).toEqual([
            "stale:gone",
            "applied",
        ]);
    });

    it("forgets the words of a transcript removed by age", async () => {
        await record("a");
        await insertTranscript(db(), "a", ALICE, { text: "Secret" });
        await propose(rename("a", "Secret words"));
        await deleteTranscriptsForRecording(
            "a",
            ALICE,
            { isOrg: false, orgUserId },
            new Date(),
        );
        expect(await storedText()).not.toContain("Secret");
        expect(await openRecordingChangeCount(ALICE)).toBe(0);
    });

    it("counts waiting changes in the badge of the Almanac", async () => {
        await record("a");
        const id = await propose(rename("a", "New"), file("a"));
        const badge = async () =>
            (
                await pendingReviews(
                    new Request("https://x.test/api/learn/pending"),
                )
            ).json();
        expect(await badge()).toEqual({ count: 2 });
        await decide(id, "decline", [0]);
        expect(await badge()).toEqual({ count: 1 });
    });

    describe("private folders", () => {
        const renameTo = (subject: string, name: string): RecordingChange => ({
            op: "rename_folder",
            subject,
            name,
            reason: "Clearer",
        });
        const moveInto = (subject: string, to: string): RecordingChange => ({
            op: "move_folder",
            subject,
            folder: { id: to },
            reason: null,
        });
        const remove = (subject: string): RecordingChange => ({
            op: "delete_folder",
            subject,
            reason: null,
        });
        async function tree() {
            const rows = await db()
                .select()
                .from(recordingFolders)
                .where(
                    and(
                        eq(recordingFolders.userId, ALICE),
                        isNotNull(recordingFolders.parentId),
                    ),
                );
            const names = new Map(
                rows.map((row) => [row.id, decryptText(row.name)]),
            );
            return rows
                .map(
                    (row) =>
                        `${names.get(row.parentId ?? "") ?? ""}/${names.get(row.id)}`,
                )
                .sort();
        }
        async function exportOf(folderId: string) {
            await db().insert(folderExportConfigurations).values({
                userId: ALICE,
                folderId,
                provider: "filesystem",
                exportAudio: true,
                exportTranscript: false,
                exportSummary: false,
            });
        }

        async function addressOf(
            folderId: string,
            values: Partial<typeof mailAddresses.$inferInsert> = {},
        ): Promise<string> {
            const [row] = await db()
                .insert(mailAddresses)
                .values({
                    localPartHash: `hash-${folderId}`,
                    localPart: encryptText("archive"),
                    kind: "folder",
                    namespaceUserId: ALICE,
                    folderId,
                    ...values,
                })
                .returning({ id: mailAddresses.id });
            return row?.id ?? "";
        }

        it("deletes a folder with the address every folder is given", async () => {
            await addressOf(archive);
            expect(await decide(await propose(remove(archive)))).toEqual([
                "applied",
            ]);
            const [address] = await db().select().from(mailAddresses);
            expect(address?.status).toBe("blocked");
        });

        it("renames, moves and joins folders, deleting last whatever the order", async () => {
            const old = await folder("Old clients");
            const sub = await folder("Acme", old);
            await record("a");
            await addRecordingToFolder({
                userId: ALICE,
                recordingId: "a",
                folderId: old,
            });
            const id = await propose(
                remove(old),
                move("a", old, clients),
                moveInto(sub, clients),
                renameTo(archive, "  Done   work "),
            );
            expect(await tree()).toEqual([
                "/Archive",
                "/Clients",
                "/Old clients",
                "Old clients/Acme",
            ]);
            expect(await decide(id, "apply", [0, 1, 2, 3])).toEqual(
                Array(4).fill("applied"),
            );
            expect(await tree()).toEqual([
                "/Clients",
                "/Done work",
                "Clients/Acme",
            ]);
            expect(await foldersOf("a")).toEqual([clients]);
            const [view] = await listRecordingProposals(ALICE);
            expect(view?.changes[0]).toMatchObject({
                op: "delete_folder",
                subject: { name: "Old clients", path: null },
                state: "applied",
            });
        });

        it("deletes a subfolder before the folder it is in", async () => {
            const sub = await folder("Acme", archive);
            expect(await issues(propose(remove(archive), remove(sub)))).toEqual(
                ["folder_in_use"],
            );
            const id = await propose(remove(sub), remove(archive));
            await decide(id, "apply", [1, 0]);
            expect(await tree()).toEqual(["/Clients"]);
        });

        it("moves into a new folder and to the top", async () => {
            const sub = await folder("Acme", clients);
            const id = await propose(moveInto(sub, root), {
                op: "move_folder",
                subject: archive,
                folder: { parent: clients, name: "Past" },
                reason: null,
            });
            const [view] = await listRecordingProposals(ALICE);
            expect(view?.changes).toMatchObject([
                { folder: { path: [], isNew: false } },
                { folder: { path: ["Clients", "Past"], isNew: true } },
            ]);
            await decide(id, "apply", [0, 1]);
            expect(await tree()).toEqual([
                "/Acme",
                "/Clients",
                "Clients/Past",
                "Past/Archive",
            ]);
        });

        it("refuses what the tree does not allow", async () => {
            const sub = await folder("Acme", clients);
            const theirs = await folder("Theirs", await rootOf(BOB), BOB);
            const [orgFolder] = await db()
                .select({ id: recordingFolders.id })
                .from(recordingFolders)
                .where(eq(recordingFolders.userId, orgUserId));
            const cases: [RecordingChange, string][] = [
                [renameTo(root, "Mine"), "root_folder"],
                [remove(root), "root_folder"],
                [renameTo(theirs, "Mine"), "folder_not_found"],
                [remove(theirs), "folder_not_found"],
                [moveInto(theirs, root), "folder_not_found"],
                [moveInto(clients, theirs), "folder_not_found"],
                [moveInto(clients, orgFolder?.id ?? ""), "folder_not_found"],
                [renameTo(clients, " "), "invalid_name"],
                [renameTo(clients, "Clients"), "same_title"],
                [renameTo(clients, "ARCHIVE"), "name_taken"],
                [moveInto(clients, clients), "inside_itself"],
                [moveInto(clients, sub), "inside_itself"],
                [moveInto(sub, clients), "already_there"],
                [remove(clients), "folder_in_use"],
            ];
            for (const [change, reason] of cases) {
                expect(await issues(propose(change))).toEqual([reason]);
            }
            expect(
                await issues(
                    propose(renameTo(archive, "Past"), remove(archive)),
                ),
            ).toEqual(["claimed_twice"]);
            await record("a");
            expect(
                await issues(propose(file("a", archive), remove(archive))),
            ).toEqual(["folder_deleted"]);
            await shareFolder(archive);
            expect(await issues(propose(moveInto(sub, archive)))).toEqual([
                "shared_folder",
            ]);
        });

        it("corrects a capital letter of a name", async () => {
            const id = await propose(renameTo(clients, "CLIENTS"));
            expect(await decide(id)).toEqual(["applied"]);
            expect(await tree()).toEqual(["/Archive", "/CLIENTS"]);
        });

        it.each([
            [
                "a recording",
                async () => {
                    await record("z");
                    await addRecordingToFolder({
                        userId: ALICE,
                        recordingId: "z",
                        folderId: archive,
                    });
                },
            ],
            ["a subfolder", () => folder("New", archive)],
            ["an export", () => exportOf(archive)],
            ["an invitation", () => shareFolder(archive)],
            [
                "settings of its own",
                () =>
                    db().insert(folderDefaultProfiles).values({
                        folderId: archive,
                        channel: "audio",
                        manualOnly: true,
                    }),
            ],
            [
                "a task",
                () =>
                    db()
                        .insert(recordingTasks)
                        .values({
                            userId: ALICE,
                            source: "personal",
                            status: "open",
                            folderId: archive,
                            text: encryptText("Call"),
                        } as never),
            ],
            ["mail", () => addressOf(archive, { lastReceivedAt: new Date() })],
            [
                "a secret address",
                async () => {
                    const base = await addressOf(archive);
                    await db()
                        .insert(mailAddresses)
                        .values({
                            localPartHash: "secret-hash",
                            localPart: encryptText("archive-secret"),
                            kind: "secret",
                            namespaceUserId: ALICE,
                            baseAddressId: base,
                        });
                },
            ],
        ])("does not delete a folder that got %s since", async (_, use) => {
            const id = await propose(remove(archive));
            await use();
            const [view] = await listRecordingProposals(ALICE);
            expect(view?.changes[0]).toMatchObject({
                subject: { inUse: true },
            });
            expect(await decide(id)).toEqual(["stale:not_empty"]);
            expect(await tree()).toContain("/Archive");
            expect(await issues(propose(remove(archive)))).toEqual([
                "folder_in_use",
            ]);
        });

        it("keeps a deletion open while another change is yet to empty the folder", async () => {
            await record("a");
            await addRecordingToFolder({
                userId: ALICE,
                recordingId: "a",
                folderId: archive,
            });
            const id = await propose(
                remove(archive),
                move("a", archive, clients),
                renameTo(clients, "Firms"),
            );
            await expect(decide(id)).rejects.toMatchObject({
                statusCode: 409,
                details: { retryable: true, waitsFor: "other_changes" },
            });
            // The others are decided and the deletion is left out.
            expect(await decide(id, "apply", [0, 2])).toEqual(["applied"]);
            expect(await decide(id, "apply", [0, 1])).toEqual([
                "applied",
                "applied",
            ]);
            expect(await tree()).toEqual(["/Firms"]);
        });

        it("ends a deletion when what was to empty the folder was declined", async () => {
            await record("a");
            await addRecordingToFolder({
                userId: ALICE,
                recordingId: "a",
                folderId: archive,
            });
            const id = await propose(
                move("a", archive, clients),
                remove(archive),
            );
            await decide(id, "decline", [0]);
            expect(await decide(id, "apply", [1])).toEqual(["stale:not_empty"]);
        });

        it("keeps the place of a meeting joined to a recording that moved out", async () => {
            await record("a");
            await addRecordingToFolder({
                userId: ALICE,
                recordingId: "a",
                folderId: archive,
            });
            await db()
                .insert(chatterItems)
                .values({
                    id: "meeting",
                    userId: ALICE,
                    kind: "meeting",
                    title: encryptText("Planning"),
                    occurredAt: new Date(),
                    deletedAt: new Date(),
                } as never);
            await db().insert(recordingFolderAssignments).values({
                userId: ALICE,
                itemId: "meeting",
                folderId: archive,
            });
            await db()
                .insert(meetingAgendas)
                .values({
                    userId: ALICE,
                    meetingItemId: "meeting",
                    recordingItemId: "a",
                    state: "held",
                } as never);
            const id = await propose(
                move("a", archive, clients),
                remove(archive),
            );
            expect(await decide(id, "apply", [0, 1])).toEqual([
                "applied",
                "applied",
            ]);
            expect(await foldersOf("meeting")).toEqual([clients]);
        });

        it("applies a rename and a move of one folder at once", async () => {
            const id = await propose(
                renameTo(archive, "Past"),
                moveInto(archive, clients),
            );
            expect(
                await Promise.all([
                    decide(id, "apply", [0]),
                    decide(id, "apply", [1]),
                ]),
            ).toEqual([["applied"], ["applied"]]);
            expect(await tree()).toEqual(["/Clients", "Clients/Past"]);
        });

        it("takes a guard for private folders only", async () => {
            const orgRoot = await rootOf(orgUserId);
            const [team] = await db()
                .insert(recordingFolders)
                .values({
                    userId: orgUserId,
                    parentId: orgRoot,
                    name: encryptText("Team"),
                    nameHash: "team",
                    kind: "custom",
                })
                .returning({ id: recordingFolders.id });
            const folderId = team?.id ?? "";
            const guard = vi.fn(async () => {});
            const common = { userId: ALICE, folderId, canCurate: true, guard };
            await expect(
                renameFolder({ ...common, name: "Mine" }),
            ).rejects.toMatchObject({ statusCode: 400 });
            await expect(
                moveFolder({ ...common, parentId: orgRoot }),
            ).rejects.toMatchObject({ statusCode: 400 });
            await expect(
                deleteFolder(ALICE, folderId, { canCurate: true, guard }),
            ).rejects.toMatchObject({ statusCode: 400 });
            expect(guard).not.toHaveBeenCalled();
        });

        it("does not count a deleted recording as something in the folder", async () => {
            await record("z");
            await addRecordingToFolder({
                userId: ALICE,
                recordingId: "z",
                folderId: archive,
            });
            await DELETE(new Request("https://chatterbox.example.test"), {
                params: Promise.resolve({ id: "z" }),
            });
            expect(await decide(await propose(remove(archive)))).toEqual([
                "applied",
            ]);
        });

        it("does not apply what is out of date", async () => {
            const sub = await folder("Acme", clients);
            const id = await propose(
                renameTo(clients, "Customers"),
                moveInto(sub, archive),
                renameTo(archive, "Past"),
            );
            await renameFolder({
                userId: ALICE,
                folderId: clients,
                name: "Partners",
            });
            await moveFolder({ userId: ALICE, folderId: sub, parentId: root });
            await deleteFolder(ALICE, archive);
            expect(await decide(id, "apply", [0, 1, 2])).toEqual([
                "stale:changed",
                "stale:changed",
                "stale:gone",
            ]);
            expect(await tree()).toEqual(["/Acme", "/Partners"]);
        });

        it("does not take a name another folder got since, by renaming or moving", async () => {
            const sub = await folder("Acme", clients);
            const id = await propose(
                renameTo(archive, "Past"),
                moveInto(sub, root),
            );
            await folder("past");
            await folder("acme");
            expect(await decide(id, "apply", [0, 1])).toEqual([
                "stale:conflict",
                "stale:conflict",
            ]);
        });

        it("rechecks under the lock that nothing came into a folder being deleted", async () => {
            const id = await propose(remove(archive));
            await record("z");
            let release = () => {};
            const held = new Promise<void>((resolve) => {
                release = resolve;
            });
            let started = () => {};
            const inside = new Promise<void>((resolve) => {
                started = resolve;
            });
            const filing = addRecordingToFolder({
                userId: ALICE,
                recordingId: "z",
                folderId: archive,
                guard: async () => {
                    started();
                    await held;
                },
            });
            await inside;
            const deciding = decide(id);
            await new Promise((resolve) => setTimeout(resolve, 200));
            release();
            await filing;
            expect(await deciding).toEqual(["stale:not_empty"]);
            expect(await foldersOf("z")).toEqual([archive]);
        });

        it("says what an export or a share makes of a change", async () => {
            const sub = await folder("Acme", clients);
            await exportOf(clients);
            await shareFolder(archive);
            await propose(
                moveInto(sub, root),
                renameTo(clients, "Customers"),
                renameTo(archive, "Past"),
            );
            const other = await folder("Other");
            await propose(moveInto(other, clients));
            const views = await listRecordingProposals(ALICE);
            const changes = views.flatMap((view) => view.changes);
            expect(changes).toHaveLength(4);
            expect(changes.map(isHarmlessRecordingChange)).toEqual(
                Array(4).fill(false),
            );
            expect(
                changes.find(
                    (change) =>
                        "subject" in change && change.subject.id === sub,
                ),
            ).toMatchObject({ endsExport: true, startsExport: false });
            expect(
                changes.find(
                    (change) =>
                        "subject" in change && change.subject.id === other,
                ),
            ).toMatchObject({ startsExport: true, endsExport: false });
        });

        it("renames and moves a folder shared meanwhile, and says others see its name", async () => {
            const id = await propose(
                renameTo(archive, "Past"),
                moveInto(archive, clients),
            );
            await shareFolder(archive);
            const [view] = await listRecordingProposals(ALICE);
            expect(view?.changes.map(isHarmlessRecordingChange)).toEqual([
                false,
                true,
            ]);
            expect(await decide(id, "apply", [0, 1])).toEqual([
                "applied",
                "applied",
            ]);
            expect(await tree()).toEqual(["/Clients", "Clients/Past"]);
        });

        it("applies one of two proposals that change a folder at the same time", async () => {
            const first = await propose(renameTo(archive, "Past"));
            const second = await propose(renameTo(archive, "Older"));
            const outcomes = await Promise.all([decide(first), decide(second)]);
            expect(outcomes.flat().sort()).toEqual([
                "applied",
                "stale:changed",
            ]);
            expect(await tree()).toEqual(
                [
                    outcomes[0]?.[0] === "applied" ? "/Past" : "/Older",
                    "/Clients",
                ].sort(),
            );
        });

        it("is proposed and applied over MCP, a deletion only with consent to it", async () => {
            const caller = {
                ...userCaller(
                    ALICE,
                    "alice@example.test",
                    ["recordings:organize"],
                    orgUserId,
                ),
            };
            const tool = (name: string) => {
                const found = [
                    ...RECORDING_PROPOSAL_TOOLS,
                    ...RECORDING_CARE_TOOLS,
                ].find((each) => each.name === name);
                if (!found) throw new Error(name);
                return (args: unknown) =>
                    found.run(
                        { caller, touched: [], recordingIds: [] } as never,
                        args as never,
                    ) as Promise<never>;
            };
            const { folders } = (await tool("list_recording_care")({})) as {
                folders: { id: string; unused: boolean }[];
            };
            expect(
                folders.filter(({ unused }) => unused).map(({ id }) => id),
            ).toEqual(expect.arrayContaining([clients, archive]));
            expect(folders.find(({ id }) => id === root)?.unused).toBe(false);
            const proposed = (await tool("propose_recording_changes")({
                title: "Tidy the folders",
                changes: [
                    { op: "delete_folder", folder_id: archive },
                    { op: "rename_folder", folder_id: clients, name: "Firms" },
                ],
            })) as { id: string; changes: unknown[] };
            expect(proposed.changes).toMatchObject([
                { needs_consent_to_effects: true },
                { needs_consent_to_effects: false },
            ]);
            const answer = {
                proposal_id: proposed.id,
                decision: "apply",
                changes: [0, 1],
                explicit_user_consent: true,
            };
            expect(
                await tool("decide_recording_changes")(answer),
            ).toMatchObject({
                decided: [{ index: 1, state: "applied" }],
                not_decided: [
                    { index: 0, because: "needs_consent_to_effects" },
                ],
            });
            expect(await tree()).toEqual(["/Archive", "/Firms"]);
            await tool("decide_recording_changes")({
                ...answer,
                changes: [0],
                explicit_consent_to_effects: true,
            });
            expect(await tree()).toEqual(["/Firms"]);
            expect(
                await tool("list_recording_proposals")({ state: "all" }),
            ).toMatchObject({
                proposals: [
                    {
                        changes: [
                            {
                                op: "delete_folder",
                                recording_id: null,
                                folder_id: archive,
                                title: "Archive",
                                state: "applied",
                            },
                            { new_title: "Firms" },
                        ],
                    },
                ],
            });
        });

        it("drops the reasons beside a deleted recording, and comes back from a backup", async () => {
            await record("a");
            const id = await propose(
                file("a"),
                renameTo(archive, "Past"),
                moveInto(archive, clients),
            );
            await DELETE(new Request("https://chatterbox.example.test"), {
                params: Promise.resolve({ id: "a" }),
            });
            expect(await storedText()).not.toContain("Clearer");
            expect(await decide(id, "apply", [1])).toEqual(["applied"]);
            const archived = await collectRecordingProposals(ALICE);
            await db().delete(recordingChangeProposals);
            await db().transaction((tx) =>
                restoreRecordingProposalsInTx(
                    tx,
                    ALICE,
                    archived,
                    (old) => `new-${old}`,
                ),
            );
            const [back] = await collectRecordingProposals(ALICE);
            expect(back?.changes.slice(1)).toMatchObject([
                {
                    change: { op: "rename_folder", subject: `new-${archive}` },
                    was: { name: "Archive", parent: `new-${root}` },
                },
                {
                    change: {
                        subject: `new-${archive}`,
                        folder: { id: `new-${clients}` },
                    },
                },
            ]);
            expect(back?.outcomes.map((outcome) => outcome?.reason)).toEqual([
                "gone",
                undefined,
                "restored",
            ]);
        });
    });

    it("comes back from a backup as history, on the ids given there", async () => {
        await record("a");
        await record("b");
        const id = await propose(file("a"), rename("b", "New"));
        await decideRecordingChanges(ALICE, id, "decline", [1], {
            via: "claude",
        });
        const collected = await collectCareArchive({
            kind: "personal",
            userId: ALICE,
        } as never);
        const parsed = careArchiveSchema.parse(
            JSON.parse(JSON.stringify(collected)),
        );
        await db().delete(recordingChangeProposals);
        await db().delete(recordings).where(eq(recordings.id, "a"));
        await record("a2", "Restored");
        expect(
            await restoreMemberProposals(ALICE, parsed, { a: "a2" }),
        ).toEqual({ proposals: 0, recordingProposals: 1 });
        const [view] = await listRecordingProposals(ALICE);
        expect(view).toMatchObject({
            title: "Tidy the week",
            openChanges: 0,
            changes: [
                {
                    recording: { id: "a2", title: "Restored" },
                    state: "stale",
                    staleReason: "restored",
                },
                { state: "declined", decidedVia: "claude" },
            ],
        });
        expect(await restoreMemberProposals(ALICE, parsed)).toMatchObject({
            recordingProposals: 0,
        });
    });
});
