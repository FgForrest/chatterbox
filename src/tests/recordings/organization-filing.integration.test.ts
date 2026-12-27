/**
 * An agent proposes to file a person's own recording into a folder of the
 * Organization, against a real PostgreSQL: that the person is told who can
 * open it then, that it is never applied without consent to that, that it
 * waits for the review a share needs, and that it is not applied when the
 * folder was opened or restricted since.
 *
 * Skipped unless `TEST_DATABASE_URL` points at a PostgreSQL the harness may
 * create scratch databases on.
 */

import { and, eq, isNull } from "drizzle-orm";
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
    folderExportConfigurations,
    itemProcessing,
    mailAddresses,
    mailPendingShares,
    people,
    processingProfiles,
    recordingChangeProposals,
    recordingFolderAssignments,
    recordingFolders,
    recordings,
    restrictedFolderMembers,
    transcriptions,
    userAccessStates,
    userSettings,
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

import { lockOrgTree } from "@/db/queries/organization-tree";
import { encryptJsonField, encryptText } from "@/lib/encryption/fields";
import { AppError } from "@/lib/errors";
import {
    addRecordingToFolder,
    createFolder,
    ensureRootFolders,
} from "@/lib/folders/folders";
import { changeFolderRestriction } from "@/lib/folders/restricted-folders";
import * as identity from "@/lib/identity/factory";
import { deletePerson } from "@/lib/knowledge/people";
import type { McpRole } from "@/lib/mcp/roles";
import { ALL_TOOLS } from "@/lib/mcp/tools";
import { recordingChangeEffects } from "@/lib/mcp/tools/recording-proposals";
import { ensureOrgAccount } from "@/lib/org/account";
import { ensureProfiles } from "@/lib/profiles/seed";
import { defaultProfileSettings } from "@/lib/profiles/settings";
import { updateProfile } from "@/lib/profiles/store";
import { isHarmlessRecordingChange } from "@/lib/recordings/change-consent";
import {
    forgetRecordingInProposalsInTx,
    type RecordingChange,
} from "@/lib/recordings/change-proposal-store";
import {
    collectRecordingProposals,
    decideRecordingChanges,
    listRecordingProposals,
    type OrganizationFilingView,
    ownRecordingProposal,
    proposeRecordingChanges,
    restoreRecordingProposalsInTx,
} from "@/lib/recordings/change-proposals";
import { refusalMayBeTransient } from "@/lib/recordings/organization-filing";
import { isRecordingShared } from "@/lib/sharing/shared";
import {
    attributeSpeaker,
    insertPerson,
    insertRecording,
    insertTranscript,
    userCaller,
} from "@/tests/mcp/fixtures";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

/** The database behind the mocks. */
function testDb(): TestPostgresDatabase["db"] {
    return dbRef.current as unknown as TestPostgresDatabase["db"];
}

const ALICE = "user-alice";
const BOB = "user-bob";
const CARL = "user-carl";

describeWithDatabase("filing into the Organization by an agent", () => {
    let testDatabase: TestPostgresDatabase;
    let orgUserId: string;
    let clients: string;
    let team: string;
    /** Alice and Bob read it. */
    let board: string;
    /** Only Bob reads it. */
    let closed: string;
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
    /** A recording ready to be shared: its transcript has no speaker to name. */
    async function record(id: string): Promise<void> {
        await insertRecording(db(), { id, userId: ALICE });
        await insertTranscript(db(), id, ALICE);
    }
    const into = (
        recording: string,
        folder = team,
        from: string | null = null,
    ): RecordingChange => ({
        op: "file_in_organization",
        recording,
        folder,
        from,
        reason: "It is about the team",
    });
    async function propose(...changes: RecordingChange[]): Promise<string> {
        const { id } = await proposeRecordingChanges({
            userId: ALICE,
            clientId: "test-client",
            title: "Share the week",
            changes,
        });
        return id;
    }
    async function apply(id: string, ...indexes: number[]) {
        const decided = await decideRecordingChanges(
            ALICE,
            id,
            "apply",
            indexes.length > 0 ? indexes : [0],
        );
        return decided.map(({ outcome }) =>
            outcome.reason
                ? `${outcome.state}:${outcome.reason}`
                : outcome.state,
        );
    }
    async function issues(...changes: RecordingChange[]): Promise<string[]> {
        const error = await propose(...changes).then(
            () => null,
            (thrown: unknown) => thrown,
        );
        if (!(error instanceof AppError)) throw new Error("not refused");
        const { issues } = error.details as { issues: { reason: string }[] };
        return issues.map((issue) => issue.reason);
    }
    async function views(): Promise<OrganizationFilingView[]> {
        const proposals = await listRecordingProposals(ALICE);
        return proposals.flatMap(({ changes }) =>
            changes.filter((change) => change.op === "file_in_organization"),
        );
    }
    async function placesOf(recording: string) {
        const rows = await db()
            .select({
                id: recordingFolderAssignments.folderId,
                withheld: recordingFolderAssignments.withheld,
            })
            .from(recordingFolderAssignments)
            .where(eq(recordingFolderAssignments.itemId, recording));
        return new Map(rows.map((row) => [row.id, row.withheld]));
    }
    async function openFolder(name: string, parentId?: string) {
        const folder = await createFolder({
            userId: orgUserId,
            parentId: parentId ?? (await rootOf(orgUserId)),
            name,
            canCurate: true,
        });
        return folder.id;
    }
    const shared = (recording: string) =>
        isRecordingShared(recording, orgUserId);
    function client(...roles: McpRole[]) {
        const caller = userCaller(ALICE, "a@example.test", roles, orgUserId);
        return (name: string, args: unknown) => {
            const tool = ALL_TOOLS.find((each) => each.name === name);
            if (!tool) throw new Error(name);
            return tool.run(
                { caller, touched: [], recordingIds: [] } as never,
                args as never,
            ) as Promise<never>;
        };
    }

    beforeAll(async () => {
        testDatabase = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "organization_filing",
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
        await db().delete(mailAddresses);
        await db().delete(users);
        await db()
            .insert(users)
            .values([
                { id: ALICE, email: "a@example.test", name: "Alice Malá" },
                { id: BOB, email: "b@example.test", name: "Bob Novák" },
                { id: CARL, email: "c@example.test", name: "Carl Veselý" },
            ]);
        const org = await ensureOrgAccount();
        if (!org) throw new Error("no organization account");
        orgUserId = org;
        await ensureRootFolders(ALICE);
        await ensureRootFolders(BOB);
        const create = async (
            userId: string,
            parentId: string,
            name: string,
            audienceUserIds?: string[],
        ) =>
            (
                await createFolder({
                    userId,
                    parentId,
                    name,
                    canCurate: userId === orgUserId,
                    ...(audienceUserIds
                        ? { restricted: true, audienceUserIds }
                        : {}),
                })
            ).id;
        const orgRoot = await rootOf(orgUserId);
        clients = await create(ALICE, await rootOf(ALICE), "Clients");
        team = await create(orgUserId, orgRoot, "Team");
        board = await create(orgUserId, orgRoot, "Board", [ALICE, BOB]);
        closed = await create(orgUserId, orgRoot, "Closed", [BOB]);
    });

    it("tells that everyone will open it, shares it once applied and leaves it in its private folder", async () => {
        await record("a");
        await addRecordingToFolder({
            userId: ALICE,
            recordingId: "a",
            folderId: clients,
        });
        const id = await propose(into("a"));
        expect(await shared("a")).toBe(false);
        const [view] = await views();
        expect(view).toMatchObject({
            gains: "everyone",
            members: [],
            problems: [],
            deletedInTime: false,
            folder: { path: ["Team"], exported: false },
        });
        expect(view && isHarmlessRecordingChange(view)).toBe(false);
        expect(await apply(id)).toEqual(["applied"]);
        expect(await shared("a")).toBe(true);
        expect([...(await placesOf("a")).keys()].sort()).toEqual(
            [clients, team].sort(),
        );
        expect((await views())[0]).toMatchObject({
            state: "applied",
            gains: null,
        });
        // Asked again, it does nothing twice.
        expect(await apply(id)).toEqual(["applied"]);
    });

    it("names who reads a restricted folder, and shares with nobody else", async () => {
        await db().insert(restrictedFolderMembers).values({
            folderId: board,
            userId: CARL,
            addedByUserId: BOB,
        });
        await db()
            .update(users)
            .set({ suspendedAt: new Date() })
            .where(eq(users.id, CARL));
        await record("a");
        const id = await propose(into("a", board));
        expect((await views())[0]).toMatchObject({
            gains: "members",
            members: ["Bob Novák"],
        });
        expect(await apply(id)).toEqual(["applied"]);
        expect(await placesOf("a")).toEqual(new Map([[board, true]]));
        expect(await shared("a")).toBe(false);
    });

    it("refuses what the person may not do, and what would take access away", async () => {
        await record("a");
        await record("b");
        await record("c");
        await addRecordingToFolder({
            userId: ALICE,
            recordingId: "b",
            folderId: team,
        });
        await addRecordingToFolder({
            userId: ALICE,
            recordingId: "c",
            folderId: board,
        });
        await insertRecording(db(), { id: "bobs", userId: BOB });
        const other = await openFolder("Other");
        const cases: [RecordingChange, string][] = [
            [into("bobs"), "recording_not_found"],
            [into("a", await rootOf(orgUserId)), "root_folder"],
            [into("a", clients), "folder_not_found"],
            [into("a", closed), "folder_not_open"],
            [into("a", other, team), "not_in_folder"],
            [into("b", other), "already_shared"],
            [into("c", team), "already_shared"],
            [into("b", team, team), "already_there"],
            [into("b", board, team), "restricted_folder"],
            [into("c", team, board), "restricted_folder"],
        ];
        for (const [change, reason] of cases) {
            expect(await issues(change)).toEqual([reason]);
        }
        expect(await issues(into("a"), into("a", other))).toEqual([
            "claimed_twice",
        ]);
        // The private folder ops still take no folder of the Organization.
        expect(
            await issues({
                op: "file",
                recording: "a",
                folder: { id: team },
                reason: null,
            }),
        ).toEqual(["folder_not_found"]);
        await db()
            .insert(mailPendingShares)
            .values({ itemId: "a", userId: ALICE, folderId: other });
        expect(await issues(into("a"))).toEqual(["already_shared"]);
    });

    it("lets a restricted folder's people open it at once, and says so with what processing it starts", async () => {
        await insertRecording(db(), { id: "a", userId: ALICE });
        await db()
            .insert(itemProcessing)
            .values({
                itemId: "a",
                userId: ALICE,
                view: "private",
                phases: {
                    categorize: { state: "waiting", reason: "needs_folder" },
                } as never,
            });
        const id = await propose(into("a", board));
        const [view] = await views();
        expect(view).toMatchObject({
            gains: "members",
            restricted: true,
            startsProcessing: true,
            problems: [],
        });
        expect(view && recordingChangeEffects(view)).toEqual([
            expect.stringContaining("Bob Novák"),
            expect.stringContaining("open it at once"),
            "Filing it may start its processing.",
        ]);
        // A member added since reads it too, as after the filing.
        await db().insert(restrictedFolderMembers).values({
            folderId: board,
            userId: CARL,
            addedByUserId: orgUserId,
        });
        expect((await views())[0]?.members).toEqual([
            "Bob Novák",
            "Carl Veselý",
        ]);
        expect(await apply(id)).toEqual(["applied"]);
        expect(await placesOf("a")).toEqual(new Map([[board, true]]));
    });

    it("looks up what is needed only for the changes asked about", async () => {
        await insertRecording(db(), { id: "a", userId: ALICE });
        await insertRecording(db(), { id: "b", userId: ALICE });
        const id = await propose(into("a"), into("b"));
        const { changes } = await ownRecordingProposal(ALICE, id, [1]);
        expect(
            changes.map((change) => "problems" in change && change.problems),
        ).toEqual([null, [{ kind: "no_transcript" }]]);
    });

    it("says it cannot be filed once the recording was shared elsewhere or withdrawn", async () => {
        const other = await openFolder("Other");
        await record("a");
        await record("b");
        const file = (recordingId: string, folderId: string) =>
            addRecordingToFolder({ userId: ALICE, recordingId, folderId });
        await file("b", team);
        const id = await propose(into("a"), into("b", other, team));
        await file("a", other);
        await db()
            .delete(recordingFolderAssignments)
            .where(eq(recordingFolderAssignments.itemId, "b"));
        expect((await views()).map(({ gains }) => gains)).toEqual([null, null]);
        expect(await apply(id, 0, 1)).toEqual([
            "stale:changed",
            "stale:changed",
        ]);
    });

    it("refuses a move above a folder the recording is in as well", async () => {
        const child = await openFolder("Child", team);
        const other = await openFolder("Other");
        await record("a");
        for (const folderId of [child, other]) {
            await addRecordingToFolder({
                userId: ALICE,
                recordingId: "a",
                folderId,
            });
        }
        expect(await issues(into("a", team, other))).toEqual(["already_there"]);
        // Out of the deeper folder itself it may go up.
        const id = await propose(into("a", team, child));
        expect(await apply(id)).toEqual(["applied"]);
        expect([...(await placesOf("a")).keys()].sort()).toEqual(
            [other, team].sort(),
        );
        // Filed below the target since: it would end up only there.
        await record("b");
        await addRecordingToFolder({
            userId: ALICE,
            recordingId: "b",
            folderId: other,
        });
        const moving = await propose(into("b", team, other));
        await addRecordingToFolder({
            userId: ALICE,
            recordingId: "b",
            folderId: child,
        });
        expect((await views())[0]?.gains).toBeNull();
        expect(await apply(moving)).toEqual(["stale:changed"]);
        expect([...(await placesOf("b")).keys()].sort()).toEqual(
            [child, other].sort(),
        );
    });

    it("does not end a change while nobody can say what the person may do", async () => {
        await record("a");
        const id = await propose(into("a", board));
        await db()
            .delete(restrictedFolderMembers)
            .where(eq(restrictedFolderMembers.userId, ALICE));
        const authority = vi
            .spyOn(identity, "isIdpAuthorization")
            .mockReturnValue(true);
        try {
            await expect(apply(id)).rejects.toMatchObject({
                statusCode: 503,
                details: { retryable: true },
            });
            // Known again by the second look, as a curator nobody refuses.
            await db()
                .insert(userAccessStates)
                .values({
                    userId: ALICE,
                    issuer: "https://sso.example.com",
                    subject: "alice",
                    capabilities: ["use", "org.curate"],
                    status: "active",
                    verifiedAt: new Date(),
                    source: "verifier",
                });
            expect(await refusalMayBeTransient(ALICE)).toBe(true);
            await db()
                .update(userAccessStates)
                .set({ capabilities: ["use"] });
            expect(await refusalMayBeTransient(ALICE)).toBe(false);
        } finally {
            authority.mockRestore();
        }
        expect((await views())[0]?.state).toBe("open");
        expect(await apply(id)).toEqual(["stale:conflict"]);
    });

    it("rechecks a move under the lock as well", async () => {
        const other = await openFolder("Other");
        await record("a");
        await addRecordingToFolder({
            userId: ALICE,
            recordingId: "a",
            folderId: team,
        });
        const id = await propose(into("a", other, team));
        const [outcome] = await Promise.all([
            apply(id),
            changeFolderRestriction(orgUserId, other, "restrict", [ALICE]),
        ]);
        const places = await placesOf("a");
        if (outcome[0] === "applied") {
            expect([...places.keys()]).toEqual([other]);
        } else {
            expect(["stale:changed", "stale:conflict"]).toContain(outcome[0]);
            expect(places).toEqual(new Map([[team, false]]));
        }
    });

    it("moves between open folders without anybody new reading it", async () => {
        await record("a");
        await addRecordingToFolder({
            userId: ALICE,
            recordingId: "a",
            folderId: team,
        });
        const other = await openFolder("Other");
        const id = await propose(into("a", other, team));
        const [view] = await views();
        expect(view).toMatchObject({
            gains: "nobody_new",
            from: ["Team"],
            folder: { path: ["Other"] },
        });
        expect(view && isHarmlessRecordingChange(view)).toBe(false);
        expect(await apply(id)).toEqual(["applied"]);
        expect(await placesOf("a")).toEqual(new Map([[other, false]]));
        expect(await shared("a")).toBe(true);
    });

    it("is not applied once other people read the folder, or the recording is elsewhere", async () => {
        for (const id of ["a", "b", "c", "d"]) await record(id);
        const opened = await propose(into("a", board));
        await changeFolderRestriction(orgUserId, board, "lift");
        expect((await views())[0]).toMatchObject({ gains: null });
        expect(await apply(opened)).toEqual(["stale:changed"]);

        const restricted = await propose(into("b", team));
        await changeFolderRestriction(orgUserId, team, "restrict", [ALICE]);
        expect(await apply(restricted)).toEqual(["stale:changed"]);

        const moved = await propose(into("c", board));
        await addRecordingToFolder({
            userId: ALICE,
            recordingId: "c",
            folderId: board,
        });
        expect(await apply(moved)).toEqual(["stale:changed"]);

        const lost = await propose(into("d", team));
        await db()
            .delete(restrictedFolderMembers)
            .where(
                and(
                    eq(restrictedFolderMembers.folderId, team),
                    eq(restrictedFolderMembers.userId, ALICE),
                ),
            );
        expect((await views())[0]).toMatchObject({ gains: null, members: [] });
        expect(await apply(lost)).toEqual(["stale:conflict"]);
        for (const id of ["a", "b", "d"]) {
            expect(await placesOf(id)).toEqual(new Map());
        }
    });

    it("rechecks who reads the folder under the lock", async () => {
        await record("a");
        const id = await propose(into("a", board));
        let release = () => {};
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        let locked = () => {};
        const ready = new Promise<void>((resolve) => {
            locked = resolve;
        });
        const opening = db().transaction(async (tx) => {
            await lockOrgTree(tx as never);
            await tx
                .update(recordingFolders)
                .set({ restrictedAt: null })
                .where(eq(recordingFolders.id, board));
            locked();
            await held;
        });
        await ready;
        const applying = apply(id);
        await new Promise((resolve) => setTimeout(resolve, 300));
        release();
        await opening;
        expect(await applying).toEqual(["stale:changed"]);
        expect(await placesOf("a")).toEqual(new Map());
    });

    it("waits for the speakers, and goes after what names them in one proposal", async () => {
        await insertRecording(db(), { id: "a", userId: ALICE });
        const said = "Dobrý den, tady Jitka Dvořáková";
        const [transcript] = await db()
            .insert(transcriptions)
            .values({
                recordingId: "a",
                userId: ALICE,
                text: encryptText(said),
                turns: encryptJsonField([
                    {
                        speaker: "speaker_0",
                        startMs: 1_000,
                        endMs: 4_000,
                        text: said,
                    },
                ]),
                provider: "speechmatics",
                model: "enhanced",
                source: "riffado",
            })
            .returning({ id: transcriptions.id });
        const alone = await propose(into("a"));
        expect((await views())[0]?.problems).toEqual([
            {
                kind: "unresolved_speakers",
                source: "riffado",
                labels: ["speaker_0"],
            },
        ]);
        await expect(apply(alone)).rejects.toMatchObject({
            details: { retryable: true, waitsFor: "share_requirements" },
        });
        expect((await views())[0]?.state).toBe("open");
        expect(await shared("a")).toBe(false);

        const both = await propose(into("a"), {
            op: "name_speaker",
            recording: "a",
            transcript: transcript?.id ?? "",
            revision: 0,
            label: "speaker_0",
            person: { name: "Jitka Dvořáková" },
            quote: said,
            reason: null,
        });
        expect(await apply(both, 0, 1)).toEqual(["applied", "applied"]);
        expect(await shared("a")).toBe(true);
        const [jitka] = await db().select().from(people);
        expect(jitka?.userId).toBe(orgUserId);
        // The first proposal finds it shared already.
        expect(await apply(alone)).toEqual(["stale:changed"]);
    });

    it("says that it waits when the folder has work to do on it first", async () => {
        const settings = defaultProfileSettings("audio");
        settings.steps.learn.automatic = true;
        await ensureProfiles(orgUserId);
        const [profile] = await db()
            .select()
            .from(processingProfiles)
            .where(
                and(
                    eq(processingProfiles.ownerUserId, orgUserId),
                    eq(processingProfiles.channel, "audio"),
                    eq(processingProfiles.isDefault, true),
                ),
            );
        if (!profile) throw new Error("no profile");
        await updateProfile({
            ownerUserId: orgUserId,
            profileId: profile.id,
            expectedVersion: profile.version,
            settings,
            actor: {
                kind: "local-org",
                actorId: orgUserId,
                issuer: null,
                subject: null,
                capabilities: new Set(["use"]),
                clientId: null,
                clientPermissions: new Set(),
                verifiedAt: null,
            },
        });
        await record("a");
        await db()
            .insert(itemProcessing)
            .values({ itemId: "a", userId: ALICE, view: "private" });
        const id = await propose(into("a"));
        expect(await apply(id)).toEqual(["applied"]);
        expect(await shared("a")).toBe(false);
        expect((await views())[0]).toMatchObject({
            state: "applied",
            waitsToBeShared: true,
        });
    });

    it("says what an export and the Organization's retention make of it", async () => {
        await record("a");
        await db()
            .insert(folderExportConfigurations)
            .values({
                userId: orgUserId,
                folderId: team,
                provider: "filesystem",
                targetId: "x",
            } as never);
        await db()
            .insert(userSettings)
            .values({ userId: orgUserId, retentionLocalAudioDays: 90 })
            .onConflictDoUpdate({
                target: userSettings.userId,
                set: { retentionLocalAudioDays: 90 },
            });
        await propose(into("a"));
        expect((await views())[0]).toMatchObject({
            deletedInTime: true,
            folder: { exported: true },
        });
    });

    it("is found, proposed and applied over MCP only with consent to who will see it", async () => {
        await record("a");
        const call = client("recordings:organize");
        const listed = (await call("list_recording_care", {})) as {
            organization_folders: {
                id: string;
                can_file: boolean;
                restricted: boolean;
            }[];
        };
        expect(
            new Map(
                listed.organization_folders.map((each) => [
                    each.id,
                    [each.restricted, each.can_file],
                ]),
            ),
        ).toEqual(
            new Map([
                [await rootOf(orgUserId), [false, false]],
                [team, [false, true]],
                [board, [true, true]],
                [closed, [true, false]],
            ]),
        );
        const proposed = (await call("propose_recording_changes", {
            title: "Share",
            changes: [
                {
                    op: "file_in_organization",
                    recording_id: "a",
                    organization_folder_id: board,
                },
            ],
        })) as {
            id: string;
            changes: { effects: string[]; needs_consent_to_effects: boolean }[];
        };
        expect(proposed.changes[0]?.needs_consent_to_effects).toBe(true);
        expect(proposed.changes[0]?.effects[0]).toContain(
            "Bob Novák, the Organization's curators",
        );
        const agreed = {
            proposal_id: proposed.id,
            decision: "apply",
            changes: [0],
            explicit_user_consent: true,
        };
        expect(await call("decide_recording_changes", agreed)).toMatchObject({
            decided: [],
            not_decided: [{ because: "needs_consent_to_effects" }],
        });
        expect(await placesOf("a")).toEqual(new Map());
        expect(
            await call("decide_recording_changes", {
                ...agreed,
                explicit_consent_to_effects: true,
            }),
        ).toMatchObject({ decided: [{ state: "applied" }], not_decided: [] });
        expect(
            await call("list_recording_care", { folder: board }),
        ).toMatchObject({
            recordings: [
                {
                    id: "a",
                    organization_folder_ids: [board],
                    in_organization: false,
                },
            ],
        });
        // Somebody else's recordings there are not listed.
        await insertRecording(db(), { id: "bobs", userId: BOB });
        await addRecordingToFolder({
            userId: BOB,
            recordingId: "bobs",
            folderId: board,
        });
        const { recordings: own } = (await call("list_recording_care", {
            folder: board,
        })) as { recordings: { id: string }[] };
        expect(own.map((each) => each.id)).toEqual(["a"]);
    });

    it("tells over MCP that a recording waits for its review", async () => {
        await insertRecording(db(), { id: "a", userId: ALICE });
        const id = await propose(into("a"));
        expect(
            await client("recordings:organize")("decide_recording_changes", {
                proposal_id: id,
                decision: "apply",
                changes: [0],
                explicit_user_consent: true,
                explicit_consent_to_effects: true,
            }),
        ).toMatchObject({
            decided: [],
            not_decided: [
                {
                    because: "waits_for_review",
                    effects: expect.arrayContaining([
                        "It is shared only once it has a transcript.",
                    ]),
                },
            ],
        });
    });

    it("shares recordings while a person they name is deleted", async () => {
        const ids = Array.from({ length: 6 }, (_, index) => `r${index}`);
        const petr = await insertPerson(db(), ALICE, "Petr Malý");
        for (const id of ids) {
            await insertRecording(db(), { id, userId: ALICE });
            const transcript = await insertTranscript(db(), id, ALICE, {
                text: "speaker_0: Ahoj.",
            });
            await attributeSpeaker(db(), {
                userId: ALICE,
                transcriptionId: transcript,
                label: "speaker_0",
                personId: petr,
            });
        }
        const id = await propose(...ids.map((each) => into(each)));
        const [, outcomes] = await Promise.all([
            deletePerson(ALICE, petr).catch((error: unknown) => {
                // Shared first, the person is the Organization's by then.
                if (!(error instanceof AppError)) throw error;
            }),
            Promise.all(
                ids.map((_, index) =>
                    apply(id, index).catch((error: unknown) => {
                        if (!(error instanceof AppError)) throw error;
                        return [String(error.details?.waitsFor)];
                    }),
                ),
            ),
        ]);
        for (const [index, [outcome]] of outcomes.entries()) {
            expect(["applied", "share_requirements"]).toContain(outcome);
            expect(await shared(`r${index}`)).toBe(outcome === "applied");
        }
    });

    it("keeps nothing of a deleted recording, and comes back from a backup as history", async () => {
        await record("a");
        const id = await propose(into("a", board));
        const [archived] = await collectRecordingProposals(ALICE);
        if (!archived) throw new Error("no proposal");
        await db().transaction((tx) =>
            forgetRecordingInProposalsInTx(tx as never, ALICE, "a", {
                deleted: true,
            }),
        );
        const [forgotten] = await views();
        expect(forgotten).toMatchObject({
            state: "stale",
            staleReason: "gone",
            reason: null,
        });
        await db().delete(recordingChangeProposals);
        await record("b");
        await db().transaction((tx) =>
            restoreRecordingProposalsInTx(
                tx as never,
                ALICE,
                [archived],
                (old) => (old === "a" ? "b" : old === board ? team : old),
            ),
        );
        const [back] = await views();
        expect(back).toMatchObject({
            state: "stale",
            staleReason: "restored",
            recording: { id: "b" },
            folder: { path: ["Team"] },
        });
        expect(await apply(id)).toEqual(["stale:restored"]);
        const [kept] = await db()
            .select()
            .from(recordings)
            .where(eq(recordings.id, "b"));
        expect(kept?.deletedAt).toBeNull();
    });
});
