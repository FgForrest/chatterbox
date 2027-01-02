/**
 * Regression tests for #433: a recording's files are renamed, replaced, erased and reaped at the
 * same time, against a real PostgreSQL and real files. Whatever wins, the row names the audio that
 * is stored, and audio that was removed exists nowhere.
 */

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { eq } from "drizzle-orm";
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
    asyncJobs,
    chatterItems,
    plaudConnections,
    recordings,
    storageDeletions,
    users,
} from "@/db/schema";

const mocks = vi.hoisted(() => {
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
        env: {
            SELF_HOST_MODE: "solo",
            ENCRYPTION_KEY: "ab".repeat(32),
            DEFAULT_STORAGE_TYPE: "local",
            LOCAL_STORAGE_PATH: "",
            AUDIO_ENCRYPTION: "off",
        },
        listed: [] as unknown[],
        download: async (): Promise<Buffer> => Buffer.alloc(0),
    };
});

vi.mock("@/db", () => ({ db: mocks.proxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({ env: mocks.env }));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/webhooks/emit", () => ({ emitEvent: vi.fn() }));
vi.mock("@/lib/audio/ingest-waveform", () => ({
    generateIngestWaveform: async () => null,
}));
vi.mock("@/lib/plaud/client-factory", () => ({
    createPlaudClient: async () => ({
        getRecordings: async () => ({ data_file_list: mocks.listed }),
        downloadRecording: () => mocks.download(),
        hydrateRecording: async (recording: unknown) => recording,
    }),
}));

import {
    listReapCandidates,
    type RetentionPolicy,
} from "@/db/queries/retention";
import { encrypt } from "@/lib/encryption";
import { decryptText, encryptText } from "@/lib/encryption/fields";
import { JobDeferredError } from "@/lib/jobs/retryable";
import { PLAUD_SERVERS } from "@/lib/plaud/servers";
import { eraseLocalArtifact } from "@/lib/recordings/erase";
import { reconcileRecordingStorage } from "@/lib/recordings/reconcile-storage";
import { renameRecording } from "@/lib/recordings/rename";
import { STORAGE_RECONCILIATION_JOB_KIND } from "@/lib/recordings/storage-reconciliation-job";
import { storageReconciliationJobHandler } from "@/lib/recordings/storage-reconciliation-job-handler";
import { reapRecording } from "@/lib/retention/reap";
import { createMediaStorage, LocalStorage } from "@/lib/storage/factory";
import { syncRecordingsForUser } from "@/lib/sync/sync-recordings";
import {
    insertRecordings,
    type TestRecordingInsert,
} from "@/tests/integration/items";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const testDatabaseUrl = getTestDatabaseUrl();

const OWNER = "owner";
const REC = "weekly";
const OLD_KEY = `${OWNER}/legacy.mp3`;
const NEW_KEY = `${OWNER}/Weekly_review.mp3`;
const audio = (fill: number) =>
    Buffer.concat([Buffer.from("ID3"), Buffer.alloc(57, fill)]);
const md5 = (data: Buffer) => createHash("md5").update(data).digest("hex");
const DAY = 24 * 60 * 60 * 1000;
const AUDIO_30: RetentionPolicy = {
    userId: OWNER,
    remoteOriginalDays: null,
    audioDays: 30,
    transcriptDays: null,
    summaryDays: null,
};

describe.skipIf(!testDatabaseUrl)("races over a recording's files", () => {
    let database: TestPostgresDatabase;
    let scratch: string;

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "recording_file_races",
        );
        mocks.ref.current = database.db as unknown as Record<
            PropertyKey,
            unknown
        >;
    }, 120_000);

    afterAll(async () => {
        mocks.ref.current = null;
        await database?.dispose();
    });

    beforeEach(async () => {
        scratch = await mkdtemp(join(tmpdir(), "file-races-"));
        mocks.env.LOCAL_STORAGE_PATH = scratch;
        await database.db.delete(storageDeletions);
        await database.db.delete(users);
        await database.db
            .insert(users)
            .values({ id: OWNER, email: "owner@example.test" });
        await seed(REC);
        await createMediaStorage().uploadFile(OLD_KEY, audio(1), "audio/mpeg");
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await rm(scratch, { recursive: true, force: true });
    });

    async function seed(
        id: string,
        overrides: Partial<TestRecordingInsert> = {},
    ) {
        await insertRecordings(database.db, {
            id,
            userId: OWNER,
            filename: encryptText("Weekly review"),
            plaudFileId: `plaud-${id}`,
            startTime: new Date(Date.now() - 60 * DAY),
            endTime: new Date(Date.now() - 60 * DAY),
            duration: 1000,
            deviceSn: "SN-TEST",
            filesize: 60,
            fileMd5: md5(audio(1)),
            storageType: "local",
            storagePath: OLD_KEY,
            downloadedAt: new Date(1000),
            plaudVersion: "1",
            ...overrides,
        });
    }

    const reconcile = () =>
        reconcileRecordingStorage({
            id: REC,
            userId: OWNER,
            title: "Weekly review",
            storagePath: OLD_KEY,
            storageFilename: null,
        });

    const row = async () =>
        (
            await database.db
                .select()
                .from(recordings)
                .where(eq(recordings.id, REC))
        )[0];

    const files = async () =>
        (await readdir(scratch, { recursive: true, withFileTypes: true }))
            .filter((entry) => entry.isFile())
            .map((entry) => entry.name)
            .sort();

    const stored = (key: string) => readFile(join(scratch, key));

    /** Runs `race` once the audio has been copied to its new name. */
    function afterCopy(race: () => Promise<unknown>) {
        const copy = LocalStorage.prototype.copyFile;
        return vi
            .spyOn(LocalStorage.prototype, "copyFile")
            .mockImplementationOnce(async function (
                this: LocalStorage,
                source,
                destination,
            ) {
                const done = await copy.call(this, source, destination);
                await race();
                return done;
            });
    }

    /** Holds the next copy of the audio until released, as slow storage would. */
    function holdCopy() {
        const reached = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const copy = LocalStorage.prototype.copyFile;
        vi.spyOn(LocalStorage.prototype, "copyFile").mockImplementationOnce(
            async function (this: LocalStorage, source, destination) {
                const old = await readFile(join(scratch, source));
                reached.resolve();
                await release.promise;
                await copy.call(this, source, destination).catch(() => {});
                return this.uploadFile(destination, old, "audio/mpeg");
            },
        );
        return { reached: reached.promise, release: release.resolve };
    }

    /** Runs `race` just before the next transaction starts. */
    function beforeTransaction(race: () => Promise<unknown>) {
        const transaction = database.db.transaction.bind(database.db);
        vi.spyOn(database.db, "transaction").mockImplementationOnce((async (
            ...args: Parameters<typeof transaction>
        ) => {
            await race();
            return transaction(...args);
        }) as typeof transaction);
    }

    async function reap() {
        const [candidate] = await listReapCandidates(AUDIO_30, new Date(), 1);
        return () => reapRecording(createMediaStorage(), AUDIO_30, candidate);
    }

    it("does not bring back audio that retention removed during a rename", async () => {
        afterCopy(await reap());
        expect(await reconcile()).toMatchObject({ deferred: true });
        expect(await files()).toEqual([]);
        expect(await row()).toMatchObject({
            storagePath: OLD_KEY,
            audioReapedAt: expect.any(Date),
        });
    });

    it.each([
        "audio",
        "transcript",
    ] as const)("does not bring back a file of the %s erased during a rename", async (scope) => {
        const sidecar = `${OWNER}/legacy.transcript.md`;
        await createMediaStorage().uploadFile(
            sidecar,
            Buffer.from("text"),
            "text/markdown",
        );
        // The sidecar is copied before the audio.
        const copy = LocalStorage.prototype.copyFile;
        vi.spyOn(LocalStorage.prototype, "copyFile").mockImplementation(
            async function (this: LocalStorage, source, destination) {
                const done = await copy.call(this, source, destination);
                if (source === OLD_KEY)
                    await eraseLocalArtifact(OWNER, REC, scope);
                return done;
            },
        );
        expect(await reconcile()).toMatchObject({ deferred: true });
        expect(await files()).toEqual([
            scope === "audio" ? "legacy.transcript.md" : "legacy.mp3",
        ]);
    });

    it("keeps audio replaced during a rename", async () => {
        afterCopy(async () => {
            await createMediaStorage().uploadFile(
                OLD_KEY,
                audio(2),
                "audio/mpeg",
            );
            await database.db
                .update(recordings)
                .set({ fileMd5: md5(audio(2)), downloadedAt: new Date(2000) })
                .where(eq(recordings.id, REC));
        });
        expect(await reconcile()).toMatchObject({ deferred: true });
        expect(await files()).toEqual(["legacy.mp3"]);
        expect((await stored(OLD_KEY)).equals(audio(2))).toBe(true);
        expect((await row()).storagePath).toBe(OLD_KEY);
    });

    it.each([
        "erased",
        "replaced",
    ] as const)("ignores a copy that finishes after another one moved the audio, which was then %s", async (change) => {
        const held = holdCopy();
        const late = reconcile();
        await held.reached;
        // The name the late move reserved is on the row by now.
        await reconcileRecordingStorage({
            id: REC,
            userId: OWNER,
            title: "Weekly review",
            storagePath: OLD_KEY,
            storageFilename: "Weekly_review.mp3",
        });
        if (change === "erased") await eraseLocalArtifact(OWNER, REC, "audio");
        else
            await createMediaStorage().uploadFile(
                NEW_KEY,
                audio(2),
                "audio/mpeg",
            );
        held.release();
        expect(await late).toMatchObject({ deferred: true });
        expect(await files()).toEqual(
            change === "erased" ? [] : ["Weekly_review.mp3"],
        );
        if (change === "replaced")
            expect((await stored(NEW_KEY)).equals(audio(2))).toBe(true);
    });

    it("leaves alone a name another recording took after this one was deleted", async () => {
        const held = holdCopy();
        const late = reconcile();
        await held.reached;
        await database.db
            .update(recordings)
            .set({ deletedAt: new Date() })
            .where(eq(recordings.id, REC));
        await seed("other", {
            storagePath: NEW_KEY,
            storageFilename: "Weekly_review.mp3",
        });
        await createMediaStorage().uploadFile(NEW_KEY, audio(3), "audio/mpeg");
        held.release();
        expect(await late).toMatchObject({ deferred: true });
        expect((await stored(NEW_KEY)).equals(audio(3))).toBe(true);
    });

    it("leaves the recording where it is when its audio cannot be found or read", async () => {
        const failing = vi
            .spyOn(LocalStorage.prototype, "exists")
            .mockImplementation(async (key) => {
                if (key === OLD_KEY) throw new Error("EIO (access)");
                return false;
            });
        await expect(reconcile()).rejects.toThrow("EIO");
        const sweep = await reap();
        await expect(sweep()).rejects.toThrow("EIO");
        failing.mockRestore();
        expect(await row()).toMatchObject({
            storagePath: OLD_KEY,
            audioReapedAt: null,
        });

        await rm(join(scratch, OLD_KEY));
        await reconcileRecordingStorage({
            id: REC,
            userId: OWNER,
            title: "Weekly review",
            storagePath: OLD_KEY,
            storageFilename: "Weekly_review.mp3",
        });
        expect((await row()).storagePath).toBe(OLD_KEY);
    });

    it.each([
        "erase",
        "retention",
        "another title",
    ] as const)("removes what an interrupted move left at the new name: %s", async (by) => {
        // The process ended between the move and the commit.
        await database.db
            .update(recordings)
            .set({ storageFilename: "Weekly_review.mp3" })
            .where(eq(recordings.id, REC));
        await createMediaStorage().uploadFile(NEW_KEY, audio(1), "audio/mpeg");
        if (by === "erase") await eraseLocalArtifact(OWNER, REC, "audio");
        else if (by === "retention") await (await reap())();
        else
            await reconcileRecordingStorage({
                id: REC,
                userId: OWNER,
                title: "Budget",
                storagePath: OLD_KEY,
                storageFilename: "Weekly_review.mp3",
            });
        expect(await files()).toEqual(
            by === "another title" ? ["Budget.mp3"] : [],
        );
    });

    it("renames and erases a recording whose sidecar names would be too long", async () => {
        const title = "会".repeat(100);
        await renameRecording({
            recordingId: REC,
            ownerUserId: OWNER,
            actorUserId: OWNER,
            title,
        });
        expect((await row()).storagePath).toContain("会".repeat(70));
        await renameRecording({
            recordingId: REC,
            ownerUserId: OWNER,
            actorUserId: OWNER,
            title: `${title.slice(0, 77)}議`,
        });
        await eraseLocalArtifact(OWNER, REC, "transcript");
        await eraseLocalArtifact(OWNER, REC, "audio");
        expect(await files()).toEqual([]);
    });

    it("queues its copies for deletion until they are moved or removed", async () => {
        const queued = async () =>
            (await database.db.select().from(storageDeletions)).filter(
                ({ ownerId }) => ownerId === OWNER,
            );
        const seen: Awaited<ReturnType<typeof queued>> = [];
        afterCopy(async () => seen.push(...(await queued())));
        await reconcile();
        expect(seen).toHaveLength(7);
        for (const { storageKey, nextAttemptAt } of seen) {
            expect(storageKey).toMatch(/^owner\/\.renaming\/weekly-/);
            expect(nextAttemptAt.getTime()).toBeGreaterThan(
                Date.now() + 60 * 60 * 1000,
            );
        }
        expect(await queued()).toEqual([]);
    });

    it("moves the files again when the recording was renamed beside the job", async () => {
        afterCopy(() =>
            database.db
                .update(chatterItems)
                .set({ title: encryptText("Budget") })
                .where(eq(chatterItems.id, REC)),
        );
        const run = () =>
            storageReconciliationJobHandler.run({
                jobId: "job",
                claimToken: "claim",
                userId: OWNER,
                attempt: 1,
                maxAttempts: 3,
                payload: { recordingId: REC },
                signal: new AbortController().signal,
                reportProgress: () => {},
            });
        await expect(run()).rejects.toBeInstanceOf(JobDeferredError);
        await run();
        expect(await files()).toEqual(["Budget.mp3"]);
    });

    it("removes the copy when the move is rolled back", async () => {
        const transaction = database.db.transaction.bind(database.db);
        // After the one that queues the copies.
        const spy = vi.spyOn(database.db, "transaction");
        spy.mockImplementationOnce(transaction);
        spy.mockImplementationOnce(((run: Parameters<typeof transaction>[0]) =>
            transaction(async (tx) => {
                await run(tx);
                throw new Error("rolled back");
            })) as typeof transaction);
        await expect(reconcile()).rejects.toThrow("rolled back");
        expect(await files()).toEqual(["legacy.mp3"]);
        expect((await row()).storagePath).toBe(OLD_KEY);
    });

    it("removes a copy that failed halfway", async () => {
        await createMediaStorage().uploadFile(
            `${OWNER}/legacy.transcript.md`,
            Buffer.from("text"),
            "text/markdown",
        );
        const copy = LocalStorage.prototype.copyFile;
        vi.spyOn(LocalStorage.prototype, "copyFile").mockImplementation(
            async function (this: LocalStorage, source, destination) {
                if (source === OLD_KEY) throw new Error("disk full");
                return copy.call(this, source, destination);
            },
        );
        await expect(reconcile()).rejects.toThrow("disk full");
        expect(await files()).toEqual(["legacy.mp3", "legacy.transcript.md"]);
    });

    it("keeps the copy when only the answer to the commit was lost", async () => {
        const transaction = database.db.transaction.bind(database.db);
        // After the one that queues the copies.
        const spy = vi.spyOn(database.db, "transaction");
        spy.mockImplementationOnce(transaction);
        spy.mockImplementationOnce((async (
            ...args: Parameters<typeof transaction>
        ) => {
            await transaction(...args);
            throw new Error("connection lost");
        }) as typeof transaction);
        await expect(reconcile()).rejects.toThrow("connection lost");
        expect((await row()).storagePath).toBe(NEW_KEY);
        expect((await stored(NEW_KEY)).equals(audio(1))).toBe(true);
    });

    it("reaps audio renamed after the sweep chose it", async () => {
        const sweep = await reap();
        await reconcile();
        expect((await sweep()).reaped).toEqual(["audio"]);
        expect(await files()).toEqual([]);
    });

    it("erases audio renamed after the erase began", async () => {
        beforeTransaction(reconcile);
        await eraseLocalArtifact(OWNER, REC, "audio");
        expect((await row()).storagePath).toBe(NEW_KEY);
        expect(await files()).toEqual([]);
    });

    it("erases nothing when the files cannot be removed", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(LocalStorage.prototype, "deleteFile").mockRejectedValueOnce(
            new Error("disk is read-only"),
        );
        await expect(
            eraseLocalArtifact(OWNER, REC, "audio"),
        ).rejects.toMatchObject({ code: "STORAGE_ERROR" });
        expect((await row()).audioReapedAt).toBeNull();
        await eraseLocalArtifact(OWNER, REC, "audio");
        expect((await row()).audioReapedAt).not.toBeNull();
        expect(await files()).toEqual([]);
    });

    it("stores a new version from Plaud under the name the audio got during the download", async () => {
        await database.db.insert(plaudConnections).values({
            userId: OWNER,
            bearerToken: encrypt("ut-test"),
            apiBase: PLAUD_SERVERS.eu.apiBase,
            workspaceId: "ws_test",
        });
        mocks.listed = [
            {
                id: `plaud-${REC}`,
                filename: "Weekly review",
                filesize: 60,
                file_md5: md5(audio(2)),
                version_ms: 2,
                edit_time: 2,
                is_trash: false,
                start_time: 0,
                end_time: 1000,
                duration: 1000,
                timezone: 0,
                zonemins: 0,
                scene: 0,
                serial_number: "SN-TEST",
                is_trans: false,
                is_summary: false,
            },
        ];
        mocks.download = async () => {
            await reconcile();
            return audio(2);
        };
        expect(await syncRecordingsForUser(OWNER)).toMatchObject({
            updatedRecordings: 1,
            errors: [],
        });
        expect((await row()).storagePath).toBe(NEW_KEY);
        expect(await files()).toEqual(["Weekly_review.mp3"]);
        expect((await stored(NEW_KEY)).equals(audio(2))).toBe(true);
    });

    it("queues the files of a recording renamed while they were changing", async () => {
        afterCopy(() =>
            database.db
                .update(recordings)
                .set({ downloadedAt: new Date(2000) })
                .where(eq(recordings.id, REC)),
        );
        await renameRecording({
            recordingId: REC,
            ownerUserId: OWNER,
            actorUserId: OWNER,
            title: "Budget",
        });
        const [item] = await database.db.select().from(chatterItems);
        expect(decryptText(item.title)).toBe("Budget");
        expect(
            await database.db
                .select({ subject: asyncJobs.subjectId })
                .from(asyncJobs)
                .where(eq(asyncJobs.kind, STORAGE_RECONCILIATION_JOB_KIND)),
        ).toEqual([{ subject: REC }]);
    });

    it("does not let Plaud originals take the place of audio stored here", async () => {
        for (const id of ["refused-1", "refused-2"])
            await seed(id, {
                startTime: new Date(Date.now() - 90 * DAY),
                audioReapedAt: new Date(),
            });
        const policy = { ...AUDIO_30, remoteOriginalDays: 30 };
        const chosen = await listReapCandidates(policy, new Date(), 2);
        expect(chosen.map(({ id }) => id)).toEqual([REC, "refused-1"]);
    });

    it("names no file in a storage error", async () => {
        const storage = new LocalStorage(scratch);
        // A directory in the way makes every operation on the key fail.
        await mkdir(join(scratch, NEW_KEY, "x"), { recursive: true });
        const failures = await Promise.allSettled([
            storage.deleteFile(NEW_KEY),
            storage.copyFile(NEW_KEY, OLD_KEY),
            storage.copyFile(OLD_KEY, NEW_KEY),
            storage.moveFile(OLD_KEY, NEW_KEY),
            storage.uploadFile(NEW_KEY, audio(1), "audio/mpeg"),
            storage.downloadFile(NEW_KEY),
            storage.downloadStream(`${OWNER}/Weekly_review_2.mp3`),
            storage.openRead(`${NEW_KEY}/x/y`, null),
            storage.getObjectSize(`${OWNER}/Weekly_review_2.mp3`),
            storage.flushFile(`${OWNER}/Weekly_review_2.mp3`),
        ]);
        for (const failure of failures) {
            expect(failure.status).toBe("rejected");
            expect(inspect(failure)).not.toMatch(/Weekly_review|legacy/);
        }
    });
});
