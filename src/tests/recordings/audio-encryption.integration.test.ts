/**
 * Converting audio stored in plaintext: the job against a real PostgreSQL and real files,
 * including a crash after each step and everything that may change the audio meanwhile.
 */

import { createHash } from "node:crypto";
import {
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    rm,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
import { asyncJobs, exportJobs, recordings, users } from "@/db/schema";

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
            ENCRYPTION_KEY: "ab".repeat(32),
            DEFAULT_STORAGE_TYPE: "local",
            LOCAL_STORAGE_PATH: "",
            AUDIO_ENCRYPTION: "all",
        },
    };
});

vi.mock("@/db", () => ({ db: mocks.proxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({ env: mocks.env }));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));

import { claimDueJobs, deferJob } from "@/db/queries/async-jobs";
import { SEGMENTED_MAGIC } from "@/lib/encryption/segmented";
import { JobDeferredError } from "@/lib/jobs/retryable";
import {
    convertRecordingAudio as convertWithKey,
    newConversionKey,
    nextAudioToConvert,
    type StoredAudio,
} from "@/lib/recordings/audio-encryption";
import {
    AUDIO_ENCRYPTION_JOB_KIND,
    seedAudioEncryptionJobs,
} from "@/lib/recordings/audio-encryption-job";
import { audioEncryptionJobHandler } from "@/lib/recordings/audio-encryption-job-handler";
import { reconcileRecordingStorage } from "@/lib/recordings/reconcile-storage";
import { STORAGE_RECONCILIATION_JOB_KIND } from "@/lib/recordings/storage-reconciliation-job";
import { createMediaStorage, LocalStorage } from "@/lib/storage/factory";
import { MediaStorage } from "@/lib/storage/media-storage";
import { insertRecordings } from "@/tests/integration/items";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

const OWNER = "owner";
const UPDATED = new Date("2026-01-02T03:04:05Z");
const md5 = (data: Buffer) => createHash("md5").update(data).digest("hex");
/** Longer than two encryption segments. */
const audio = (fill: number) =>
    Buffer.concat([Buffer.from("ID3"), Buffer.alloc(150_000, fill)]);
const COPY = `${OWNER}/.audio-encryption/copy`;
const convertRecordingAudio = (
    storage: MediaStorage,
    found: StoredAudio,
    signal: AbortSignal,
) => convertWithKey(storage, found, COPY, signal);
const never = () => new AbortController().signal;

describeWithDatabase("converting stored audio (PostgreSQL)", () => {
    let database: TestPostgresDatabase;
    let scratch: string;

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "audio_encryption",
        );
        mocks.ref.current = database.db as unknown as Record<
            PropertyKey,
            unknown
        >;
    }, 120_000);

    afterAll(async () => {
        mocks.ref.current = null;
        await database?.dispose();
    }, 30_000);

    beforeEach(async () => {
        scratch = await mkdtemp(join(tmpdir(), "audio-encryption-"));
        mocks.env.LOCAL_STORAGE_PATH = scratch;
        mocks.env.AUDIO_ENCRYPTION = "all";
        await database.db.delete(users);
        await database.db
            .insert(users)
            .values({ id: OWNER, email: "owner@example.test" });
        vi.spyOn(console, "log").mockImplementation(() => {});
        vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await rm(scratch, { recursive: true, force: true });
    });

    const onDisk = (key: string) => readFile(join(scratch, key));
    const isEncrypted = async (key: string) =>
        (await onDisk(key))
            .subarray(0, SEGMENTED_MAGIC.length)
            .equals(SEGMENTED_MAGIC);

    async function store(key: string, content: Buffer) {
        await mkdir(dirname(join(scratch, key)), { recursive: true });
        await writeFile(join(scratch, key), content);
    }

    async function recording(
        id: string,
        content: Buffer | null,
        values: {
            userId?: string;
            deletedAt?: Date;
            audioReapedAt?: Date;
            storagePath?: string;
        } = {},
    ) {
        const userId = values.userId ?? OWNER;
        const storagePath = values.storagePath ?? `${userId}/${id}.mp3`;
        await insertRecordings(database.db, {
            id,
            userId,
            filename: id,
            plaudFileId: `file-${id}`,
            startTime: new Date(0),
            endTime: new Date(60_000),
            duration: 60_000,
            deviceSn: "local",
            // Not the stored bytes' own: Plaud's fingerprint may differ.
            fileMd5: md5(Buffer.from(id)),
            filesize: 7,
            storageType: "local",
            downloadedAt: new Date(0),
            plaudVersion: "1",
            updatedAt: UPDATED,
            deletedAt: values.deletedAt,
            audioReapedAt: values.audioReapedAt,
            storagePath,
        });
        if (content) await store(storagePath, content);
        return storagePath;
    }

    async function row(id: string) {
        const [found] = await database.db
            .select()
            .from(recordings)
            .where(eq(recordings.id, id));
        return found;
    }

    /** One attempt the way the worker makes it. */
    async function attempt(signal = never()) {
        const [job] = await claimDueJobs(AUDIO_ENCRYPTION_JOB_KIND, 1);
        if (!job) throw new Error("No job is due");
        return audioEncryptionJobHandler.run({
            jobId: job.id,
            claimToken: job.claimToken,
            userId: job.userId,
            attempt: job.attempts,
            maxAttempts: job.maxAttempts,
            payload: audioEncryptionJobHandler.parsePayload(job.payload),
            signal,
            reportProgress: () => {},
        });
    }

    async function reclaim() {
        await database.db
            .update(asyncJobs)
            .set({ status: "pending", claimToken: null });
    }

    const candidate = async () => {
        const found = await nextAudioToConvert(OWNER, "");
        if (!found) throw new Error("Nothing to convert");
        return found;
    };

    const leftovers = async () =>
        (
            await readdir(join(scratch, OWNER, ".audio-encryption")).catch(
                () => [],
            )
        ).length;

    it("encrypts every stored recording and changes nothing else about it", async () => {
        const first = await recording("a", audio(1));
        const second = await recording("b", audio(2));
        const before = await row("a");
        expect(await seedAudioEncryptionJobs()).toBe(1);

        expect(await attempt()).toEqual({ converted: 2, unusable: 0 });

        for (const [key, content] of [
            [first, audio(1)],
            [second, audio(2)],
        ] as const) {
            expect(await isEncrypted(key)).toBe(true);
            expect(
                (await createMediaStorage().downloadFile(key)).equals(content),
            ).toBe(true);
        }
        expect(await row("a")).toEqual({ ...before, audioEncryption: 1 });
        expect(await leftovers()).toBe(0);
    });

    it("converts an empty file", async () => {
        const key = await recording("empty", Buffer.alloc(0));
        await seedAudioEncryptionJobs();
        expect(await attempt()).toEqual({ converted: 1, unusable: 0 });
        expect(await isEncrypted(key)).toBe(true);
        expect(await createMediaStorage().downloadFile(key)).toHaveLength(0);
    });

    it("only marks audio that is encrypted already", async () => {
        const key = await recording("done", null);
        await createMediaStorage().uploadFile(key, audio(1), "audio/mpeg");
        const before = await onDisk(key);
        await seedAudioEncryptionJobs();
        expect(await attempt()).toEqual({ converted: 0, unusable: 0 });
        expect((await onDisk(key)).equals(before)).toBe(true);
        expect((await row("done")).audioEncryption).toBe(1);
    });

    it("leaves missing audio and audio under another key, and goes on", async () => {
        await recording("a-missing", null);
        const foreign = await recording("b-foreign", null);
        await new MediaStorage(new LocalStorage(scratch), {
            encryptWrites: true,
            masterKey: () => Buffer.alloc(32, 9),
        }).uploadFile(foreign, audio(1), "audio/mpeg");
        const before = await onDisk(foreign);
        const fine = await recording("c-fine", audio(2));
        await seedAudioEncryptionJobs();

        expect(await attempt()).toEqual({ converted: 1, unusable: 2 });
        expect((await onDisk(foreign)).equals(before)).toBe(true);
        expect(await isEncrypted(fine)).toBe(true);
        expect((await row("a-missing")).audioEncryption).toBeNull();
        expect((await row("b-foreign")).audioEncryption).toBeNull();
    });

    it("goes on after a failed recording and asks for another pass", async () => {
        const broken = await recording("a", audio(1));
        const fine = await recording("b", audio(2));
        await seedAudioEncryptionJobs();
        const move = vi
            .spyOn(LocalStorage.prototype, "moveFile")
            .mockRejectedValueOnce(new Error("disk trouble"));
        await expect(attempt()).rejects.toThrow("could not be encrypted");
        expect((await onDisk(broken)).equals(audio(1))).toBe(true);
        expect(await isEncrypted(fine)).toBe(true);
        expect(await leftovers()).toBe(0);
        move.mockRestore();

        await reclaim();
        expect(await attempt()).toEqual({ converted: 1, unusable: 0 });
        expect(await isEncrypted(broken)).toBe(true);
    });

    it("never replaces audio with a copy that reads back differently", async () => {
        const key = await recording("a", audio(1));
        const storage = createMediaStorage();
        const upload = storage.uploadStream.bind(storage);
        vi.spyOn(storage, "uploadStream").mockImplementation(
            async (target, stream, type) => {
                await upload(target, stream, type);
                return storage.uploadFile(target, audio(2), type);
            },
        );
        await expect(
            convertRecordingAudio(storage, await candidate(), never()),
        ).rejects.toThrow("does not match");
        expect((await onDisk(key)).equals(audio(1))).toBe(true);
    });

    describe("after a crash", () => {
        it.each([
            "before the copy is complete",
            "before the copy replaces the audio",
        ])("%s, the next attempt finishes and leaves no copy", async (when) => {
            const key = await recording("a", audio(1));
            await seedAudioEncryptionJobs();
            await store(
                COPY,
                when.includes("complete") ? Buffer.from("half") : audio(9),
            );
            await database.db.update(asyncJobs).set({
                payload: { after: "", converting: COPY },
            });
            expect(await attempt()).toEqual({ converted: 1, unusable: 0 });
            expect(
                (await createMediaStorage().downloadFile(key)).equals(audio(1)),
            ).toBe(true);
            expect(await leftovers()).toBe(0);
        });

        it("between the move and the commit, the next pass marks the audio", async () => {
            const key = await recording("a", audio(1));
            const storage = createMediaStorage();
            const found = await candidate();
            const move = storage.moveFile;
            Object.assign(storage, {
                moveFile: async (from: string, to: string) => {
                    await move?.(from, to);
                    throw new Error("killed");
                },
            });
            await expect(
                convertRecordingAudio(storage, found, never()),
            ).rejects.toThrow("killed");
            expect((await row("a")).audioEncryption).toBeNull();
            expect(
                (await createMediaStorage().downloadFile(key)).equals(audio(1)),
            ).toBe(true);
            expect(
                await convertRecordingAudio(
                    createMediaStorage(),
                    await candidate(),
                    never(),
                ),
            ).toBe("already-encrypted");
        });

        it("removes the copy of a recording deleted since", async () => {
            await recording("a", null, { deletedAt: new Date() });
            await recording("b", audio(2));
            await seedAudioEncryptionJobs();
            await store(COPY, audio(1));
            await database.db.update(asyncJobs).set({
                payload: { after: "", converting: COPY },
            });
            await attempt();
            expect(await leftovers()).toBe(0);
        });
    });

    describe("when the audio changes during the conversion", () => {
        /** Runs `change` once the copy is verified, right before the lock. */
        async function convertWhile(change: () => Promise<unknown>) {
            const storage = createMediaStorage();
            const found = await candidate();
            const read = storage.downloadStream.bind(storage);
            vi.spyOn(storage, "downloadStream").mockImplementation(
                async (key) => {
                    const stream = await read(key);
                    if (key === COPY) await change();
                    return stream;
                },
            );
            const outcome = await convertRecordingAudio(
                storage,
                found,
                never(),
            );
            return outcome;
        }
        const set = (values: Partial<typeof recordings.$inferInsert>) =>
            database.db.update(recordings).set(values);

        it("does not bring back a deleted recording's audio", async () => {
            const key = await recording("a", audio(1));
            expect(
                await convertWhile(async () => {
                    await set({ deletedAt: new Date() });
                    await rm(join(scratch, key));
                }),
            ).toBe("skipped");
            await expect(onDisk(key)).rejects.toThrow("ENOENT");
        });

        it("does not bring back audio removed by retention", async () => {
            const key = await recording("a", audio(1));
            expect(
                await convertWhile(async () => {
                    await set({ audioReapedAt: new Date() });
                    await rm(join(scratch, key));
                }),
            ).toBe("skipped");
            await expect(onDisk(key)).rejects.toThrow("ENOENT");
        });

        it.each([
            ["a newer version from Plaud", { downloadedAt: new Date() }],
            ["a cut", { cutAt: new Date() }],
            ["other content", { fileMd5: md5(Buffer.from("other")) }],
        ])("keeps %s", async (_name, values) => {
            const key = await recording("a", audio(1));
            expect(
                await convertWhile(async () => {
                    await set(values);
                    await store(key, audio(2));
                }),
            ).toBe("skipped");
            expect((await onDisk(key)).equals(audio(2))).toBe(true);
        });

        it("keeps a file replaced without a trace in the row", async () => {
            const key = await recording("a", audio(1));
            expect(await convertWhile(() => store(key, audio(2)))).toBe(
                "skipped",
            );
            expect((await onDisk(key)).equals(audio(2))).toBe(true);
        });

        it("skips a recording renamed meanwhile", async () => {
            await recording("a", audio(1));
            expect(
                await convertWhile(() =>
                    set({ storagePath: `${OWNER}/renamed.mp3` }),
                ),
            ).toBe("skipped");
            expect((await row("a")).audioEncryption).toBeNull();
        });
    });

    it("looks again at audio moved to a new name, which may be the older copy", async () => {
        const key = await recording("Weekly", audio(1), {
            storagePath: `${OWNER}/.pending/weekly.mp3`,
        });
        await database.db.update(recordings).set({ audioEncryption: 1 });
        await reconcileRecordingStorage({
            id: "Weekly",
            userId: OWNER,
            title: "Weekly",
            storagePath: key,
            storageFilename: null,
        });
        const moved = await row("Weekly");
        expect(moved.storagePath).not.toBe(key);
        expect(moved.audioEncryption).toBeNull();
    });

    it("stops at an abort and leaves the audio as it was", async () => {
        const key = await recording("a", audio(1));
        const controller = new AbortController();
        const storage = createMediaStorage();
        const upload = storage.uploadStream.bind(storage);
        vi.spyOn(storage, "uploadStream").mockImplementation(
            async (...args) => {
                const done = await upload(...args);
                controller.abort(new Error("timed out"));
                return done;
            },
        );
        await expect(
            convertRecordingAudio(
                storage,
                await candidate(),
                controller.signal,
            ),
        ).rejects.toThrow("timed out");
        expect((await onDisk(key)).equals(audio(1))).toBe(true);
    });

    it("goes on behind recordings that always fail", async () => {
        for (let i = 0; i < 11; i++)
            await recording(`a${String(i).padStart(2, "0")}`, audio(i));
        const fine = await recording("b", audio(20));
        const inspect = MediaStorage.prototype.inspect;
        vi.spyOn(MediaStorage.prototype, "inspect").mockImplementation(
            function (this: MediaStorage, key, signal) {
                if (key !== fine) throw new Error("access denied");
                return inspect.call(this, key, signal);
            },
        );
        await seedAudioEncryptionJobs();
        await expect(attempt()).rejects.toBeInstanceOf(JobDeferredError);
        expect(await isEncrypted(fine)).toBe(false);
        await reclaim();
        await expect(attempt()).rejects.toThrow("could not be encrypted");
        expect(await isEncrypted(fine)).toBe(true);
    });

    /** Leaves the pass as a process killed while converting `id` would. */
    const killedAt = (id: string, more: Record<string, unknown> = {}) =>
        database.db.update(asyncJobs).set({
            status: "pending",
            claimToken: null,
            payload: { after: "", converting: COPY, convertingId: id, ...more },
        });

    it("tries an interrupted recording once more, then goes on behind it", async () => {
        const heavy = await recording("a", audio(1));
        const fine = await recording("b", audio(2));
        await seedAudioEncryptionJobs();
        await killedAt("a", { interruptedId: "a" });
        await expect(attempt()).rejects.toThrow("could not be encrypted");
        expect(await isEncrypted(heavy)).toBe(false);
        expect(await isEncrypted(fine)).toBe(true);

        await killedAt("a");
        expect(await attempt()).toEqual({ converted: 1, unusable: 0 });
        expect(await isEncrypted(heavy)).toBe(true);
    });

    it("gives up a recording whose storage never answers, and cleans up after a late answer", async () => {
        const hung = await recording("a", audio(1));
        const fine = await recording("b", audio(2));
        await seedAudioEncryptionJobs();
        const limit = new AbortController();
        vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(limit.signal);
        const upload = MediaStorage.prototype.uploadStream;
        let answer = () => {};
        let late: Promise<unknown> = Promise.resolve();
        vi.spyOn(MediaStorage.prototype, "uploadStream").mockImplementationOnce(
            function (this: MediaStorage, ...args) {
                late = upload.apply(this, args).then(async (key) => {
                    limit.abort(new Error("took too long"));
                    await new Promise<void>((resolve) => {
                        answer = resolve;
                    });
                    await store(args[0], audio(1));
                    return key;
                });
                return late as ReturnType<typeof upload>;
            },
        );
        await expect(attempt()).rejects.toThrow("could not be encrypted");
        expect((await onDisk(hung)).equals(audio(1))).toBe(true);
        expect(await isEncrypted(fine)).toBe(true);
        expect(await leftovers()).toBe(0);
        answer();
        await late;
        await vi.waitFor(async () => expect(await leftovers()).toBe(0));
    });

    it.each([
        "new",
        "off",
    ])("removes a copy left behind also after a change to %s", async (mode) => {
        await recording("a", audio(1));
        await seedAudioEncryptionJobs();
        await store(COPY, audio(1));
        await killedAt("a");
        await database.db.update(asyncJobs).set({ status: "failed" });
        mocks.env.AUDIO_ENCRYPTION = mode;
        expect(await seedAudioEncryptionJobs()).toBe(1);
        expect(await attempt()).toEqual({ stopped: true });
        expect(await leftovers()).toBe(0);
    });

    it("survives storage that opens the audio after the conversion was given up", async () => {
        const key = await recording("a", audio(1));
        const controller = new AbortController();
        const storage = createMediaStorage();
        const open = storage.downloadStream.bind(storage);
        vi.spyOn(storage, "downloadStream").mockImplementation(async (from) => {
            const stream = await open(from);
            controller.abort(new Error("took too long"));
            return stream;
        });
        const unhandled = vi.fn();
        process.on("uncaughtException", unhandled);
        try {
            await expect(
                convertRecordingAudio(
                    storage,
                    await candidate(),
                    controller.signal,
                ),
            ).rejects.toThrow();
            await new Promise((resolve) => setTimeout(resolve, 50));
        } finally {
            process.off("uncaughtException", unhandled);
        }
        expect(unhandled).not.toHaveBeenCalled();
        expect((await onDisk(key)).equals(audio(1))).toBe(true);
    });

    it("logs a wait once, not on every try, and ignores a queued backup", async () => {
        await recording("a", audio(1));
        const [backup] = await database.db
            .insert(exportJobs)
            .values({ userId: OWNER, status: "processing" })
            .returning();
        await seedAudioEncryptionJobs();
        for (let i = 0; i < 3; i++) {
            await expect(attempt()).rejects.toBeInstanceOf(JobDeferredError);
            await reclaim();
        }
        const lines = vi
            .mocked(console.log)
            .mock.calls.filter(([line]) => String(line).includes("backup"));
        expect(lines).toHaveLength(1);
        await database.db
            .update(exportJobs)
            .set({ status: "pending" })
            .where(eq(exportJobs.id, backup.id));
        expect(await attempt()).toEqual({ converted: 1, unusable: 0 });
    });

    it("waits until the user's files have their names", async () => {
        const key = await recording("a", audio(1));
        await database.db.insert(asyncJobs).values({
            userId: OWNER,
            kind: STORAGE_RECONCILIATION_JOB_KIND,
            subjectId: "a",
            payload: { recordingId: "a" },
        });
        await seedAudioEncryptionJobs();
        await expect(attempt()).rejects.toBeInstanceOf(JobDeferredError);
        expect(await isEncrypted(key)).toBe(false);
        await database.db
            .delete(asyncJobs)
            .where(eq(asyncJobs.kind, STORAGE_RECONCILIATION_JOB_KIND));
        await reclaim();
        expect(await attempt()).toEqual({ converted: 1, unusable: 0 });
    });

    it("waits when a backup starts while a recording is converted", async () => {
        const key = await recording("a", audio(1));
        await seedAudioEncryptionJobs();
        const upload = MediaStorage.prototype.uploadStream;
        vi.spyOn(MediaStorage.prototype, "uploadStream").mockImplementation(
            async function (this: MediaStorage, ...args) {
                await database.db
                    .insert(exportJobs)
                    .values({ userId: OWNER, status: "processing" });
                return upload.apply(this, args);
            },
        );
        await expect(attempt()).rejects.toBeInstanceOf(JobDeferredError);
        expect((await onDisk(key)).equals(audio(1))).toBe(true);
        expect(await leftovers()).toBe(0);
        const [job] = await database.db.select().from(asyncJobs);
        expect(job.payload).toMatchObject({ after: "", converting: null });
    });

    it("keeps the key of a copy it could not remove", async () => {
        await recording("a", audio(1));
        await seedAudioEncryptionJobs();
        vi.spyOn(LocalStorage.prototype, "moveFile").mockRejectedValue(
            new Error("disk trouble"),
        );
        const remove = vi
            .spyOn(LocalStorage.prototype, "deleteFile")
            .mockRejectedValue(new Error("no permission"));
        await expect(attempt()).rejects.toThrow("no permission");
        remove.mockRestore();
        expect(await leftovers()).toBe(1);
        // Given up, and the recording is gone: the next pass still removes the copy.
        await database.db.update(asyncJobs).set({ status: "failed" });
        await database.db.update(recordings).set({ deletedAt: new Date() });
        expect(await seedAudioEncryptionJobs()).toBe(1);
        expect(await attempt()).toEqual({ converted: 0, unusable: 0 });
        expect(await leftovers()).toBe(0);
        await database.db.update(asyncJobs).set({ status: "completed" });
        expect(await seedAudioEncryptionJobs()).toBe(0);
    });

    it("gives every conversion its own copy", async () => {
        await recording("a", audio(1));
        const found = await candidate();
        expect(newConversionKey(found)).not.toBe(newConversionKey(found));
    });

    it("stops when another worker took the job over", async () => {
        const key = await recording("a", audio(1));
        await seedAudioEncryptionJobs();
        const [job] = await claimDueJobs(AUDIO_ENCRYPTION_JOB_KIND, 1);
        await expect(
            audioEncryptionJobHandler.run({
                jobId: job.id,
                claimToken: "stale",
                userId: OWNER,
                attempt: 1,
                maxAttempts: 3,
                payload: audioEncryptionJobHandler.parsePayload(job.payload),
                signal: never(),
                reportProgress: () => {},
            }),
        ).rejects.toThrow("no longer running");
        expect(await isEncrypted(key)).toBe(false);
    });

    it("waits while a backup is being made", async () => {
        const key = await recording("a", audio(1));
        await database.db
            .insert(exportJobs)
            .values({ userId: OWNER, status: "processing" });
        await seedAudioEncryptionJobs();
        await expect(attempt()).rejects.toBeInstanceOf(JobDeferredError);
        expect(await isEncrypted(key)).toBe(false);
    });

    it("lets the next user's audio in after its turn and goes on where it stopped", async () => {
        await recording("a", audio(1));
        const later = await recording("b", audio(2));
        await seedAudioEncryptionJobs();
        const start = Date.now();
        let reads = 0;
        const clock = vi
            .spyOn(Date, "now")
            .mockImplementation(() => start + (reads++ < 2 ? 0 : 3 * 60_000));
        await expect(attempt()).rejects.toBeInstanceOf(JobDeferredError);
        clock.mockRestore();
        const [job] = await database.db.select().from(asyncJobs);
        expect(job.payload).toMatchObject({ after: "a", converted: 1 });
        expect(await isEncrypted(later)).toBe(false);

        await deferJob({
            jobId: job.id,
            claimToken: job.claimToken ?? "",
            delayMs: 0,
        });
        expect(await attempt()).toEqual({ converted: 2, unusable: 0 });
        expect(await isEncrypted(later)).toBe(true);
    });

    it("queues only users with audio that may be in plaintext, once", async () => {
        await database.db.insert(users).values([
            { id: "none", email: "none@example.test" },
            { id: "gone", email: "gone@example.test" },
        ]);
        await recording("x", null, { userId: "gone", deletedAt: new Date() });
        await recording("y", null, {
            userId: "gone",
            audioReapedAt: new Date(),
        });
        await recording("a", audio(1));
        expect(await seedAudioEncryptionJobs()).toBe(1);
        expect(await seedAudioEncryptionJobs()).toBe(0);
        await attempt();
        await database.db.update(asyncJobs).set({ status: "completed" });
        expect(await seedAudioEncryptionJobs()).toBe(0);
    });

    it.each(["new", "off"])("converts nothing under %s", async (mode) => {
        const key = await recording("a", audio(1));
        await seedAudioEncryptionJobs();
        mocks.env.AUDIO_ENCRYPTION = mode;
        expect(await attempt()).toEqual({ stopped: true });
        await database.db.delete(asyncJobs);
        expect(await seedAudioEncryptionJobs()).toBe(0);
        expect(await isEncrypted(key)).toBe(false);
    });
});
