/** The administrator's command against a real PostgreSQL and real files. */

import {
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    rename,
    rm,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
            AUDIO_ENCRYPTION: "off",
        },
        sleep: vi.fn(async (_ms: number) => {}),
    };
});

vi.mock("@/db", () => ({ db: mocks.proxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({ env: mocks.env }));
vi.mock("node:timers/promises", () => ({ setTimeout: mocks.sleep }));

import { enqueueJob } from "@/db/queries/async-jobs";
import { SEGMENTED_MAGIC } from "@/lib/encryption/segmented";
import { STORAGE_RECONCILIATION_SCAN_JOB_KIND } from "@/lib/recordings/storage-reconciliation-job";
import { createMediaStorage, LocalStorage } from "@/lib/storage/factory";
import { MediaStorage } from "@/lib/storage/media-storage";
import { insertRecordings } from "@/tests/integration/items";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";
import { runAudioEncryption } from "../../../scripts/audio-encryption";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;
const audio = (fill: number) => Buffer.alloc(150_000, fill);

describeWithDatabase("audio-encryption command (PostgreSQL)", () => {
    let database: TestPostgresDatabase;
    let scratch: string;

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "audio_encryption_command",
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
        scratch = await mkdtemp(join(tmpdir(), "audio-command-"));
        mocks.env.LOCAL_STORAGE_PATH = scratch;
        mocks.env.AUDIO_ENCRYPTION = "off";
        mocks.sleep.mockReset();
        await database.db.delete(users);
        for (const id of ["one", "two"]) {
            await mkdir(join(scratch, id));
            await database.db
                .insert(users)
                .values({ id, email: `${id}@example.test` });
        }
        vi.spyOn(console, "log").mockImplementation(() => {});
        vi.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(async () => {
        vi.restoreAllMocks();
        await rm(scratch, { recursive: true, force: true });
    });

    async function recording(
        userId: string,
        id: string,
        audioEncryption: number | null = null,
    ) {
        const storagePath = `${userId}/${id}.mp3`;
        await insertRecordings(database.db, {
            id,
            userId,
            filename: id,
            plaudFileId: `file-${id}`,
            startTime: new Date(0),
            endTime: new Date(60_000),
            duration: 60_000,
            deviceSn: "local",
            fileMd5: "0",
            filesize: 1,
            storageType: "local",
            plaudVersion: "1",
            storagePath,
            audioEncryption,
        });
        return join(scratch, storagePath);
    }
    const encrypted = (key = "ab".repeat(32)) =>
        new MediaStorage(new LocalStorage(scratch), {
            encryptWrites: true,
            masterKey: () => Buffer.from(key, "hex"),
        });
    const isEncrypted = async (path: string) =>
        (await readFile(path))
            .subarray(0, SEGMENTED_MAGIC.length)
            .equals(SEGMENTED_MAGIC);

    /** One of each: encrypted, plaintext with a wrong mark, foreign key, no file. */
    async function library() {
        const a = await recording("one", "a", 1);
        await encrypted().uploadFile("one/a.mp3", audio(1), "audio/mpeg");
        const b = await recording("two", "b", 1);
        await writeFile(b, audio(2));
        await recording("two", "c");
        await encrypted("cd".repeat(32)).uploadFile(
            "two/c.mp3",
            audio(3),
            "audio/mpeg",
        );
        await recording("two", "d");
        return { a, b };
    }

    it("counts by the files, not by the marks, and changes nothing", async () => {
        const { a, b } = await library();
        const before = await Promise.all([readFile(a), readFile(b)]);
        expect(await runAudioEncryption(["status"])).toEqual({
            conversions: null,
            forms: { encrypted: 1, plaintext: 1, unreadable: 1, missing: 1 },
            complete: false,
        });
        expect(await runAudioEncryption(["status", "--user", "one"])).toEqual({
            conversions: null,
            forms: { encrypted: 1 },
            complete: true,
        });
        expect(await Promise.all([readFile(a), readFile(b)])).toEqual(before);
    });

    it("decrypts everything this key opens and forgets the marks", async () => {
        const { a, b } = await library();
        expect(await runAudioEncryption(["decrypt"])).toEqual({
            conversions: {
                converted: 1,
                unchanged: 1,
                unreadable: 1,
                missing: 1,
            },
            forms: { plaintext: 2, unreadable: 1, missing: 1 },
            complete: false,
        });
        expect((await readFile(a)).equals(audio(1))).toBe(true);
        expect((await readFile(b)).equals(audio(2))).toBe(true);
        const marks = await database.db
            .select({ mark: recordings.audioEncryption })
            .from(recordings);
        expect(marks.every(({ mark }) => mark === null)).toBe(true);
        expect(
            await readdir(join(scratch, "one", ".audio-encryption")),
        ).toEqual([]);
        expect(await runAudioEncryption(["decrypt", "--user", "one"])).toEqual({
            conversions: { unchanged: 1 },
            forms: { plaintext: 1 },
            complete: true,
        });
    });

    it.each([
        "new",
        "all",
    ])("encrypts under %s, also a file with a wrong mark", async (mode) => {
        const { a, b } = await library();
        mocks.env.AUDIO_ENCRYPTION = mode;
        expect(await runAudioEncryption(["encrypt"])).toMatchObject({
            conversions: { converted: 1, unchanged: 1 },
            forms: { encrypted: 2 },
        });
        expect(await isEncrypted(a)).toBe(true);
        expect(await isEncrypted(b)).toBe(true);
        expect(
            (await createMediaStorage().downloadFile("two/b.mp3")).equals(
                audio(2),
            ),
        ).toBe(true);
    });

    it("goes on after a recording that fails and reports it", async () => {
        const { a } = await library();
        await recording("two", "e");
        await encrypted().uploadFile("two/e.mp3", audio(5), "audio/mpeg");
        vi.spyOn(LocalStorage.prototype, "moveFile").mockRejectedValueOnce(
            new Error("disk trouble"),
        );
        expect(await runAudioEncryption(["decrypt"])).toMatchObject({
            conversions: { failed: 1, converted: 1 },
            forms: { encrypted: 1 },
            complete: false,
        });
        expect(await isEncrypted(a)).toBe(true);
    });

    it.each(["backup", "renaming"])("waits for a %s", async (what) => {
        const { a } = await library();
        if (what === "backup")
            await database.db
                .insert(exportJobs)
                .values({ userId: "one", status: "processing" });
        else
            await enqueueJob({
                userId: "one",
                kind: STORAGE_RECONCILIATION_SCAN_JOB_KIND,
                subjectId: "one",
                maxAttempts: 3,
                payload: {},
            });
        mocks.sleep.mockImplementationOnce(async () => {
            expect(await isEncrypted(a)).toBe(true);
            await database.db.delete(exportJobs);
            await database.db.delete(asyncJobs);
            if (what === "backup") return;
            await rename(a, join(scratch, "one", "new.mp3"));
            await database.db
                .update(recordings)
                .set({ storagePath: "one/new.mp3" })
                .where(eq(recordings.id, "a"));
        });
        expect(
            await runAudioEncryption(["decrypt", "--user", "one"]),
        ).toMatchObject({ conversions: { converted: 1 }, complete: true });
        expect(mocks.sleep).toHaveBeenCalledTimes(1);
    });

    it("tries again after a backup that started during a conversion", async () => {
        const { a } = await library();
        const flush = LocalStorage.prototype.flushFile;
        vi.spyOn(LocalStorage.prototype, "flushFile").mockImplementationOnce(
            async function (this: LocalStorage, key) {
                await flush.call(this, key);
                await database.db
                    .insert(exportJobs)
                    .values({ userId: "one", status: "processing" });
            },
        );
        mocks.sleep.mockImplementationOnce(async () => {
            await database.db.delete(exportJobs);
        });
        expect(
            await runAudioEncryption(["decrypt", "--user", "one"]),
        ).toMatchObject({ conversions: { converted: 1 }, complete: true });
        expect(mocks.sleep).toHaveBeenCalledTimes(1);
        expect(await isEncrypted(a)).toBe(false);
        expect(
            await readdir(join(scratch, "one", ".audio-encryption")),
        ).toEqual([]);
    });

    it("reports a recording that a rename put back in the old form", async () => {
        const { a } = await library();
        const before = await readFile(a);
        const move = LocalStorage.prototype.moveFile;
        vi.spyOn(LocalStorage.prototype, "moveFile").mockImplementationOnce(
            async function (this: LocalStorage, from, to) {
                await move.call(this, from, to);
                await writeFile(a, before);
            },
        );
        expect(
            await runAudioEncryption(["decrypt", "--user", "one"]),
        ).toMatchObject({
            conversions: { converted: 1 },
            forms: { encrypted: 1 },
            complete: false,
        });
    });

    it("finds a file renamed after its row was read", async () => {
        const { a } = await library();
        const inspect = MediaStorage.prototype.inspect;
        vi.spyOn(MediaStorage.prototype, "inspect").mockImplementationOnce(
            async function (this: MediaStorage, ...args) {
                await rename(a, join(scratch, "one", "new.mp3"));
                await database.db
                    .update(recordings)
                    .set({ storagePath: "one/new.mp3" })
                    .where(eq(recordings.id, "a"));
                return inspect.apply(this, args);
            },
        );
        expect(
            await runAudioEncryption(["status", "--user", "one"]),
        ).toMatchObject({ forms: { encrypted: 1 }, complete: true });
    });

    it("gives the replaced object the type of its audio", async () => {
        await library();
        const upload = vi.spyOn(LocalStorage.prototype, "uploadStream");
        await runAudioEncryption(["decrypt", "--user", "one"]);
        expect(upload.mock.calls.map((call) => call[2])).toEqual([
            "audio/mpeg",
        ]);
    });

    it("refuses a user without recordings", async () => {
        await expect(
            runAudioEncryption(["decrypt", "--user", "nobody"]),
        ).rejects.toThrow("no stored recordings");
    });

    it("stops when interrupted and leaves whole files", async () => {
        const { a } = await library();
        const interrupted = new AbortController();
        const upload = MediaStorage.prototype.uploadStream;
        vi.spyOn(MediaStorage.prototype, "uploadStream").mockImplementation(
            async function (this: MediaStorage, ...args) {
                const key = await upload.apply(this, args);
                interrupted.abort(new Error("Interrupted"));
                return key;
            },
        );
        await expect(
            runAudioEncryption(["decrypt"], interrupted.signal),
        ).rejects.toThrow("Interrupted");
        expect(await isEncrypted(a)).toBe(true);
        expect(
            await readdir(join(scratch, "one", ".audio-encryption")),
        ).toEqual([]);
    });

    it.each([
        ["off", ["encrypt"], "AUDIO_ENCRYPTION is off"],
        ["all", ["decrypt"], "Set AUDIO_ENCRYPTION=off"],
        ["new", ["decrypt"], "Set AUDIO_ENCRYPTION=off"],
        ["all", [], "Usage"],
        ["all", ["remove"], "Usage"],
        ["all", ["status", "more"], "Usage"],
        ["all", ["status", "--user", " "], "--user"],
    ])("under %s refuses %j", async (mode, args, message) => {
        const { a } = await library();
        mocks.env.AUDIO_ENCRYPTION = mode;
        await expect(runAudioEncryption(args)).rejects.toThrow(message);
        expect(await isEncrypted(a)).toBe(true);
    });
});
