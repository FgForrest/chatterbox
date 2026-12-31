/**
 * Retention and the Organization, against a real PostgreSQL.
 *
 * A shared recording is one recording: while shared the Organization's
 * policy governs it (audio, transcripts, summaries) and its owner's none of
 * it but the Plaud original; after a withdrawal the owner's applies at once.
 *
 * Skipped unless `TEST_DATABASE_URL` points at a PostgreSQL the harness may
 * create scratch databases on.
 */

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
import {
    aiEnhancements,
    asyncJobs,
    chatterItems,
    itemProcessing,
    knowledgeFactEvidence,
    knowledgeFacts,
    knowledgeScopeGenerations,
    people,
    recordingFolders,
    recordingScreenshots,
    recordings,
    storageDeletions,
    taskContentVectors,
    transcriptions,
    userSettings,
    users,
} from "@/db/schema";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const { dbProxy, dbRef, mockEnv, deleteSidecar } = vi.hoisted(() => {
    const ref: { current: Record<PropertyKey, unknown> | null } = {
        current: null,
    };
    const proxy = new Proxy(
        {},
        {
            get: (_target, property: string | symbol) => {
                const current = ref.current;
                if (!current) {
                    throw new Error("test database was not initialized");
                }
                const value = current[property];
                return typeof value === "function"
                    ? value.bind(current)
                    : value;
            },
        },
    );
    return {
        dbProxy: proxy,
        dbRef: ref,
        deleteSidecar: vi.fn(),
        mockEnv: {
            SELF_HOST_MODE: "shared",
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
vi.mock("@/lib/storage/factory", () => ({
    createMediaStorage: () => ({ deleteFile: deleteSidecar }),
}));
vi.mock("@/lib/folder-exports/jobs", () => ({
    enqueueExportPlansForUser: vi.fn().mockResolvedValue(undefined),
}));

import {
    countReapCandidates,
    dueOnWithdrawal,
    listArmedRetentionPolicies,
    listReapCandidates,
    type RetentionPolicy,
} from "@/db/queries/retention";
import { loadStatistics } from "@/db/queries/statistics";
import { encryptJsonField, encryptText } from "@/lib/encryption/fields";
import { addRecordingToFolder, unshareRecording } from "@/lib/folders/folders";
import { ensureOrgAccount } from "@/lib/org/account";
import { eraseLocalArtifact } from "@/lib/recordings/erase";
import { reapRecording } from "@/lib/retention/reap";
import { recordingJobSubject } from "@/lib/sharing/view";
import { metricIndex } from "@/lib/statistics/data";
import type { StorageProvider } from "@/lib/storage/types";
import { insertRecordings } from "@/tests/integration/items";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

const OWNER = "user-owner";
const REC = "rec-old";
const DAY = 24 * 60 * 60 * 1000;

function fakeStorage(): StorageProvider & { deleted: string[] } {
    const deleted: string[] = [];
    return {
        deleted,
        uploadFile: vi.fn(),
        downloadFile: vi.fn(),
        downloadStream: vi.fn(),
        uploadStream: vi.fn(),
        exists: vi.fn().mockResolvedValue(true),
        getSignedUrl: vi.fn(),
        deleteFile: vi.fn(async (key: string) => {
            deleted.push(key);
        }),
        testConnection: vi.fn(),
    } as unknown as StorageProvider & { deleted: string[] };
}

describeWithDatabase("retention and the Organization (PostgreSQL)", () => {
    let database: TestPostgresDatabase | null = null;
    let orgUserId = "";
    let orgRootId = "";

    function db() {
        if (!database) throw new Error("test database was not initialized");
        return database.db;
    }

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "org_retention",
        );
        dbRef.current = database.db as unknown as Record<PropertyKey, unknown>;
    }, 120_000);

    afterAll(async () => {
        dbRef.current = null;
        await database?.dispose();
    }, 30_000);

    beforeEach(async () => {
        deleteSidecar.mockReset().mockResolvedValue(undefined);
        await db().delete(storageDeletions);
        await db().delete(users);
        await db()
            .insert(users)
            .values({ id: OWNER, email: "owner@example.test" });
        orgUserId = (await ensureOrgAccount()) ?? "";
        const [root] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, orgUserId));
        orgRootId = root?.id ?? "";
        await insertRecordings(db(), {
            id: REC,
            userId: OWNER,
            deviceSn: "local",
            plaudFileId: "plaud-1",
            filename: encryptText("Old"),
            duration: 60_000,
            startTime: new Date(Date.now() - 60 * DAY),
            endTime: new Date(Date.now() - 60 * DAY),
            filesize: 11,
            fileMd5: "0".repeat(32),
            storageType: "local",
            storagePath: `${OWNER}/old.mp3`,
            plaudVersion: "1",
        });
        await db()
            .insert(transcriptions)
            .values({
                recordingId: REC,
                userId: OWNER,
                text: encryptText("text"),
                provider: "openai",
                model: "whisper-1",
                source: "riffado",
            });
        await db()
            .insert(taskContentVectors)
            .values({
                id: "retention-content-vector",
                userId: OWNER,
                itemId: REC,
                contentSourceId: "retention-transcript",
                contentRevision: 1,
                vectorGeneration: "retention-model",
                chunkIndex: 0,
                dim: 2,
                vector: "encrypted-vector",
                inputHmac: "0".repeat(64),
            });
        await addRecordingToFolder({
            userId: OWNER,
            recordingId: REC,
            folderId: orgRootId,
        });
    });

    const ownerAudio30: RetentionPolicy = {
        userId: OWNER,
        remoteOriginalDays: null,
        audioDays: 30,
        transcriptDays: null,
        summaryDays: null,
    };

    const ownerAll30: RetentionPolicy = {
        ...ownerAudio30,
        transcriptDays: 30,
        summaryDays: 30,
    };

    async function orgPolicy(days: {
        audio?: number;
        transcript?: number;
        summary?: number;
    }): Promise<RetentionPolicy> {
        await db()
            .update(userSettings)
            .set({
                retentionLocalAudioDays: days.audio ?? null,
                retentionLocalTranscriptDays: days.transcript ?? null,
                retentionLocalSummaryDays: days.summary ?? null,
                retentionRemoteOriginalDays: 1,
            })
            .where(eq(userSettings.userId, orgUserId));
        const [policy] = (await listArmedRetentionPolicies(10)).filter(
            (candidate) => candidate.isOrg,
        );
        return policy as RetentionPolicy;
    }

    async function markers() {
        const [recording] = await db()
            .select({
                audio: recordings.audioReapedAt,
                transcript: chatterItems.contentReapedAt,
            })
            .from(recordings)
            .innerJoin(chatterItems, eq(chatterItems.id, recordings.id))
            .where(eq(recordings.id, REC));
        return {
            audio: recording?.audio !== null,
            transcript: recording?.transcript !== null,
        };
    }

    async function addShot() {
        const [shot] = await db()
            .insert(recordingScreenshots)
            .values({
                recordingId: REC,
                userId: OWNER,
                clientShotId: "shot",
                ordinal: 1,
                state: "attached",
                offsetMs: 2000,
                capturedAt: new Date(),
                width: 4,
                height: 3,
                mimeType: "image/jpeg",
                byteSize: 24,
                contentDigest: "seed",
                storageKey: `retention/${crypto.randomUUID()}`,
            })
            .returning();
        return shot;
    }

    it("previews and reaps screenshots independently under the current governor", async () => {
        const now = new Date();
        const shot = await addShot();
        await db()
            .delete(transcriptions)
            .where(eq(transcriptions.recordingId, REC));
        await db()
            .insert(userSettings)
            .values({ userId: OWNER, retentionLocalTranscriptDays: 30 })
            .onConflictDoUpdate({
                target: userSettings.userId,
                set: { retentionLocalTranscriptDays: 30 },
            });
        const policy = await orgPolicy({ transcript: 30 });
        expect(
            await countReapCandidates(policy, now.getTime(), orgUserId),
        ).toBe(1);
        expect(await dueOnWithdrawal(REC, OWNER)).toEqual([
            { kind: "screenshots", days: 30 },
        ]);
        const [candidate] = await listReapCandidates(
            policy,
            now,
            10,
            orgUserId,
        );
        await unshareRecording(OWNER, REC, { withdraw: true });
        const storage = fakeStorage();
        expect(
            (await reapRecording(storage, policy, candidate, now, orgUserId))
                .reaped,
        ).toEqual([]);
        expect(
            (
                await reapRecording(
                    storage,
                    { ...ownerAll30, audioDays: null, summaryDays: null },
                    candidate,
                    now,
                    orgUserId,
                )
            ).reaped,
        ).toEqual(["screenshots"]);
        expect(await markers()).toMatchObject({
            transcript: false,
            audio: false,
        });
        expect(
            await db()
                .select()
                .from(storageDeletions)
                .where(eq(storageDeletions.storageKey, shot.storageKey)),
        ).toMatchObject([{ reason: "screenshot-retention", state: "delete" }]);
        expect(storage.deleted).toEqual([]);
        expect(
            await countReapCandidates(
                { ...ownerAll30, audioDays: null, summaryDays: null },
                now.getTime(),
                orgUserId,
            ),
        ).toBe(0);
    });

    it("reaps screenshots under the Organization policy without changing trim, processing or retained knowledge", async () => {
        const shot = await addShot();
        const now = new Date();
        await db()
            .delete(transcriptions)
            .where(eq(transcriptions.recordingId, REC));
        const proposal = encryptJsonField({ id: "fixture-trim" });
        await db()
            .update(recordings)
            .set({ trimProposal: proposal })
            .where(eq(recordings.id, REC));
        const processingScope = and(
            eq(itemProcessing.itemId, REC),
            eq(itemProcessing.userId, OWNER),
        );
        const phases = {
            trim: {
                state: "waiting" as const,
                generation: 1,
                proposalId: "fixture-trim",
                at: now.toISOString(),
            },
        };
        await db()
            .insert(itemProcessing)
            .values({ itemId: REC, userId: OWNER, view: "private", phases })
            .onConflictDoUpdate({
                target: [itemProcessing.itemId, itemProcessing.view],
                set: { phases },
            });
        const readProcessing = () =>
            db().select().from(itemProcessing).where(processingScope);
        const beforeProcessing = await readProcessing();

        await db()
            .insert(people)
            .values({
                id: "fixture-person",
                userId: OWNER,
                displayName: encryptText("Taylor Example"),
            });
        await db()
            .insert(knowledgeFacts)
            .values({
                id: "fixture-fact",
                userId: OWNER,
                subjectPersonId: "fixture-person",
                subjectKey: "p:fixture-person",
                relationKey: "role",
                objectLiteral: encryptText("Coordinator"),
                objectKey: "l:coordinator",
                origin: "recording",
            });
        await db()
            .insert(knowledgeFactEvidence)
            .values({
                id: "fixture-evidence",
                userId: OWNER,
                factId: "fixture-fact",
                itemId: REC,
                transcriptRevision: 0,
                segmentIndex: 0,
                charStart: 0,
                charEnd: 10,
                quote: encryptText("Coordinator"),
            });
        const readKnowledge = () =>
            db()
                .select()
                .from(knowledgeScopeGenerations)
                .where(eq(knowledgeScopeGenerations.userId, OWNER));
        const beforeKnowledge = await readKnowledge();
        const policy = await orgPolicy({ transcript: 30 });
        const [candidate] = await listReapCandidates(
            policy,
            now,
            10,
            orgUserId,
        );
        expect(
            (
                await reapRecording(
                    fakeStorage(),
                    policy,
                    candidate,
                    now,
                    orgUserId,
                )
            ).reaped,
        ).toEqual(["screenshots"]);
        expect(
            await db().select().from(recordings).where(eq(recordings.id, REC)),
        ).toMatchObject([{ trimProposal: proposal }]);
        expect(await readProcessing()).toEqual(beforeProcessing);
        expect(await readKnowledge()).toEqual(beforeKnowledge);
        expect(
            await db()
                .select()
                .from(knowledgeFacts)
                .where(eq(knowledgeFacts.id, "fixture-fact")),
        ).toHaveLength(1);
        expect(
            await db()
                .select()
                .from(knowledgeFactEvidence)
                .where(eq(knowledgeFactEvidence.id, "fixture-evidence")),
        ).toHaveLength(1);
        expect(await db().select().from(storageDeletions)).toMatchObject([
            { storageKey: shot.storageKey },
        ]);
        expect(await markers()).toMatchObject({ transcript: false });
    });

    it.each([
        "none",
        "private",
        "org",
    ] as const)("erases nothing until a transcript sidecar can be removed, with %s transcript intent", async (intent) => {
        const shot = await addShot();
        await db()
            .delete(transcriptions)
            .where(eq(transcriptions.recordingId, REC));
        if (intent !== "none") {
            await db()
                .insert(asyncJobs)
                .values({
                    userId: intent === "private" ? OWNER : orgUserId,
                    kind: "transcription",
                    subjectId: recordingJobSubject(REC, intent),
                    status: "pending",
                    payload: {
                        recordingId: REC,
                        trigger: "manual",
                        view: intent,
                    },
                });
        }
        deleteSidecar.mockRejectedValueOnce(new Error("fixture write failure"));
        await expect(
            eraseLocalArtifact(OWNER, REC, "transcript", { withdraw: true }),
        ).rejects.toMatchObject({ code: "STORAGE_ERROR" });
        const readMarker = async () =>
            (
                await db()
                    .select({ marker: chatterItems.contentReapedAt })
                    .from(chatterItems)
                    .where(eq(chatterItems.id, REC))
            )[0].marker;
        expect(await readMarker()).toBeNull();
        expect(await db().select().from(storageDeletions)).toEqual([]);
        if (intent !== "none")
            expect(
                await db()
                    .select()
                    .from(asyncJobs)
                    .where(eq(asyncJobs.kind, "transcription")),
            ).toMatchObject([{ status: "pending" }]);
        await eraseLocalArtifact(OWNER, REC, "transcript", { withdraw: true });
        if (intent === "none") expect(await readMarker()).toBeNull();
        else {
            expect(await readMarker()).toBeInstanceOf(Date);
            expect(
                await db()
                    .select()
                    .from(asyncJobs)
                    .where(eq(asyncJobs.kind, "transcription")),
            ).toMatchObject([{ status: "failed" }]);
        }
        expect(await db().select().from(storageDeletions)).toMatchObject([
            { storageKey: shot.storageKey, reason: "transcript-erased" },
        ]);
        expect(deleteSidecar).toHaveBeenCalledTimes(4);
    });

    it("counts a transcript and its screenshots once and rechecks policy before deleting an already-marked recording's screenshots", async () => {
        const now = new Date();
        const shot = await addShot();
        const orgBefore = await orgPolicy({ transcript: 30 });
        expect(
            await countReapCandidates(orgBefore, now.getTime(), orgUserId),
        ).toBe(1);
        await db()
            .delete(transcriptions)
            .where(eq(transcriptions.recordingId, REC));
        const marked = new Date(now.getTime() - DAY);
        await db()
            .update(chatterItems)
            .set({ contentReapedAt: marked })
            .where(eq(chatterItems.id, REC));
        const [candidate] = await listReapCandidates(
            orgBefore,
            now,
            10,
            orgUserId,
        );
        await orgPolicy({ transcript: 100, summary: 30 });
        expect(
            (
                await reapRecording(
                    fakeStorage(),
                    orgBefore,
                    candidate,
                    now,
                    orgUserId,
                )
            ).reaped,
        ).toEqual([]);
        expect(await db().select().from(recordingScreenshots)).toMatchObject([
            { id: shot.id },
        ]);
        const orgAfter = await orgPolicy({ transcript: 30 });
        expect(
            (
                await reapRecording(
                    fakeStorage(),
                    orgAfter,
                    candidate,
                    now,
                    orgUserId,
                )
            ).reaped,
        ).toEqual(["screenshots"]);
        const [item] = await db()
            .select()
            .from(chatterItems)
            .where(eq(chatterItems.id, REC));
        expect(item.contentReapedAt).toEqual(marked);
    });

    it("keeps screenshots during summary retention and manual audio or summary erasure", async () => {
        const shot = await addShot();
        const addSummary = () =>
            db()
                .insert(aiEnhancements)
                .values({
                    userId: OWNER,
                    itemId: REC,
                    provider: "test",
                    model: "test",
                    summary: encryptText("Example summary"),
                    source: "riffado",
                });
        await addSummary();
        const policy = await orgPolicy({ transcript: 30, summary: 30 });
        const now = new Date();
        const [candidate] = await listReapCandidates(
            policy,
            now,
            10,
            orgUserId,
        );
        const summaryOnly = await orgPolicy({ summary: 30 });
        expect(
            (
                await reapRecording(
                    fakeStorage(),
                    summaryOnly,
                    candidate,
                    now,
                    orgUserId,
                )
            ).reaped,
        ).toEqual(["summary"]);
        expect(await db().select().from(aiEnhancements)).toEqual([]);
        await addSummary();
        await eraseLocalArtifact(OWNER, REC, "audio", { withdraw: true });
        await eraseLocalArtifact(OWNER, REC, "summary");
        expect(await db().select().from(aiEnhancements)).toEqual([]);
        expect(await db().select().from(recordingScreenshots)).toMatchObject([
            { id: shot.id },
        ]);
        expect(await db().select().from(storageDeletions)).toEqual([]);
    });
    it("keeps screenshots during audio retention and removes them in explicit transcript erasure", async () => {
        const shot = await addShot();
        const now = new Date();
        const policy = await orgPolicy({ audio: 30 });
        const [candidate] = await listReapCandidates(
            policy,
            now,
            10,
            orgUserId,
        );
        expect(
            (
                await reapRecording(
                    fakeStorage(),
                    policy,
                    candidate,
                    now,
                    orgUserId,
                )
            ).reaped,
        ).toEqual(["audio"]);
        expect(await db().select().from(recordingScreenshots)).toMatchObject([
            { id: shot.id },
        ]);
        await db()
            .delete(transcriptions)
            .where(eq(transcriptions.recordingId, REC));
        await eraseLocalArtifact(OWNER, REC, "transcript", { withdraw: true });
        expect(await markers()).toMatchObject({
            transcript: false,
            audio: true,
        });
        expect(await db().select().from(recordingScreenshots)).toEqual([]);
        expect(
            await db()
                .select()
                .from(storageDeletions)
                .where(eq(storageDeletions.storageKey, shot.storageKey)),
        ).toMatchObject([{ reason: "transcript-erased", state: "delete" }]);
    });

    it.each([
        "transcript",
        "pending transcription",
    ] as const)("erases only the screenshots of a recording with a %s", async (state) => {
        const shot = await addShot();
        if (state === "pending transcription") {
            await db()
                .delete(transcriptions)
                .where(eq(transcriptions.recordingId, REC));
            await db()
                .insert(asyncJobs)
                .values({
                    userId: OWNER,
                    kind: "transcription",
                    subjectId: recordingJobSubject(REC, "private"),
                    status: "pending",
                    payload: {
                        recordingId: REC,
                        trigger: "manual",
                        view: "private",
                    },
                });
        }
        await unshareRecording(OWNER, REC, { withdraw: true });
        const vectors = () =>
            db()
                .select()
                .from(taskContentVectors)
                .where(eq(taskContentVectors.itemId, REC));
        const vectorsBefore = await vectors();
        await eraseLocalArtifact(OWNER, REC, "screenshots");
        expect(await db().select().from(recordingScreenshots)).toEqual([]);
        expect(await db().select().from(storageDeletions)).toMatchObject([
            {
                storageKey: shot.storageKey,
                reason: "screenshots-erased",
                state: "delete",
            },
        ]);
        expect(await markers()).toEqual({ audio: false, transcript: false });
        expect(await db().select().from(transcriptions)).toHaveLength(
            state === "transcript" ? 1 : 0,
        );
        expect(
            await db()
                .select({ status: asyncJobs.status })
                .from(asyncJobs)
                .where(eq(asyncJobs.kind, "transcription")),
        ).toEqual(
            state === "pending transcription" ? [{ status: "pending" }] : [],
        );
        expect(await vectors()).toEqual(vectorsBefore);
        expect(deleteSidecar).not.toHaveBeenCalled();
    });

    it("estimates stored bytes with attached screenshots before the first storage snapshot", async () => {
        await addShot();
        const today = async (scope: "mine" | "organization") =>
            (await loadStatistics(OWNER, scope, "UTC")).daily[
                metricIndex.audioBytes
            ].at(-1);
        expect(await today("mine")).toBe(11 + 24);
        expect(await today("organization")).toBe(11 + 24);
        await eraseLocalArtifact(OWNER, REC, "screenshots", { withdraw: true });
        expect(await today("mine")).toBe(11);
        expect(await today("organization")).toBe(0);
    });

    it("leaves a shared recording to the Organization's policy, whatever the owner's says", async () => {
        expect(
            await listReapCandidates(ownerAll30, new Date(), 10, orgUserId),
        ).toEqual([]);
        // The owner's Plaud original is theirs, shared or not.
        expect(
            await listReapCandidates(
                { ...ownerAll30, remoteOriginalDays: 30 },
                new Date(),
                10,
                orgUserId,
            ),
        ).toEqual([]);
    });

    it("lets the Organization's policy reap a shared recording's audio and rows, and mark them", async () => {
        const policy = await orgPolicy({ audio: 45, transcript: 30 });
        // Plaud originals are their owners' Plaud accounts.
        expect(policy).toMatchObject({
            remoteOriginalDays: null,
            audioDays: 45,
            transcriptDays: 30,
        });
        const [candidate] = await listReapCandidates(
            policy,
            new Date(),
            10,
            orgUserId,
        );
        const storage = fakeStorage();
        const outcome = await reapRecording(
            storage,
            policy,
            candidate as NonNullable<typeof candidate>,
            new Date(),
            orgUserId,
        );

        expect(outcome.reaped.sort()).toEqual(["audio", "transcript"]);
        expect(storage.deleted).toEqual([`${OWNER}/old.mp3`]);
        expect(await db().select().from(transcriptions)).toEqual([]);
        expect(
            await db()
                .select()
                .from(taskContentVectors)
                .where(eq(taskContentVectors.itemId, REC)),
        ).toEqual([]);
        // The markers describe the one recording, so its owner's sync and
        // auto-transcription leave it alone after a withdrawal too.
        expect(await markers()).toEqual({ audio: true, transcript: true });
    });

    it("reaps nothing of a recording the Organization no longer has", async () => {
        const policy = await orgPolicy({ transcript: 30 });
        await unshareRecording(OWNER, REC, { withdraw: true });

        expect(
            await listReapCandidates(policy, new Date(), 10, orgUserId),
        ).toEqual([]);
    });

    it("applies the owner's policy at once after a withdrawal", async () => {
        await unshareRecording(OWNER, REC, { withdraw: true });

        const [candidate] = await listReapCandidates(
            ownerAll30,
            new Date(),
            10,
            orgUserId,
        );
        const storage = fakeStorage();
        const outcome = await reapRecording(
            storage,
            ownerAll30,
            candidate as NonNullable<typeof candidate>,
            new Date(),
            orgUserId,
        );
        expect(outcome.reaped.sort()).toEqual(["audio", "transcript"]);
    });

    it("selects an unshared recording past its shortest period only", async () => {
        await unshareRecording(OWNER, REC, { withdraw: true });
        const transcriptDue: RetentionPolicy = {
            ...ownerAudio30,
            audioDays: 90,
            transcriptDays: 45,
        };
        const nothingDue: RetentionPolicy = {
            ...transcriptDue,
            transcriptDays: 90,
        };

        expect(
            (
                await listReapCandidates(
                    transcriptDue,
                    new Date(),
                    10,
                    orgUserId,
                )
            ).map((candidate) => candidate.id),
        ).toEqual([REC]);
        expect(
            await countReapCandidates(transcriptDue, Date.now(), orgUserId),
        ).toBe(1);
        expect(
            await listReapCandidates(nothingDue, new Date(), 10, orgUserId),
        ).toEqual([]);
        expect(
            await countReapCandidates(nothingDue, Date.now(), orgUserId),
        ).toBe(0);
    });

    it("leaves a recording shared after the sweep chose it", async () => {
        await unshareRecording(OWNER, REC, { withdraw: true });
        const [candidate] = await listReapCandidates(
            ownerAll30,
            new Date(),
            10,
            orgUserId,
        );
        // Shared again between the sweep's choice and its deletes.
        await addRecordingToFolder({
            userId: OWNER,
            recordingId: REC,
            folderId: orgRootId,
        });

        const storage = fakeStorage();
        const outcome = await reapRecording(
            storage,
            ownerAll30,
            candidate as NonNullable<typeof candidate>,
            new Date(),
            orgUserId,
        );

        expect(outcome.reaped).toEqual([]);
        expect(storage.deleted).toEqual([]);
        expect(await db().select().from(transcriptions)).toHaveLength(1);
        expect(await markers()).toEqual({ audio: false, transcript: false });
    });
    it("tells the owner what their policy will delete once the recording is withdrawn", async () => {
        await db()
            .insert(userSettings)
            .values({
                userId: OWNER,
                retentionLocalAudioDays: 30,
                retentionLocalTranscriptDays: 90,
                retentionLocalSummaryDays: 30,
            })
            .onConflictDoUpdate({
                target: userSettings.userId,
                set: {
                    retentionLocalAudioDays: 30,
                    retentionLocalTranscriptDays: 90,
                    retentionLocalSummaryDays: 30,
                },
            });

        // 60 days old: past the audio period, not the transcript's; there
        // is no summary to delete.
        expect(await dueOnWithdrawal(REC, OWNER)).toEqual([
            { kind: "audio", days: 30 },
        ]);
    });
});
