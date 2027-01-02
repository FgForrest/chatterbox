/**
 * Every path that writes recording media, against the real storage factory with audio
 * encryption on: the object on disk is encrypted, reads back as the original bytes, and the
 * recording keeps the fingerprint and size of the plaintext.
 */

import { spawnSync } from "node:child_process";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { asyncJobs, plaudConnections, recordings, users } from "@/db/schema";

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
            AUTHZ_MODE: "local",
            APP_URL: "https://app.example.test",
            BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
            ENCRYPTION_KEY:
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            DEFAULT_STORAGE_TYPE: "local",
            LOCAL_STORAGE_PATH: "",
            AUDIO_ENCRYPTION: "all",
            VIDEO_UPLOAD_MAX_BYTES: 10_000_000,
        },
        plaud: { getRecordings: vi.fn(), downloadRecording: vi.fn() },
        captureKey: Buffer.alloc(32, 5),
        insertChunk: vi.fn(),
    };
});

vi.mock("@/db", () => ({ db: mocks.proxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({ env: mocks.env }));
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: async () => ({ user: { id: "owner" } }),
}));
vi.mock("@/lib/authz/curator", () => ({
    userCuratesOrganizationNow: async () => false,
}));
vi.mock("@/lib/plaud/client-factory", () => ({
    createPlaudClient: async () => mocks.plaud,
}));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/webhooks/emit", () => ({
    emitEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/audio/ingest-waveform", () => ({
    generateIngestWaveform: async () => null,
}));
vi.mock("@/lib/uploads/audio-duration", () => ({
    readAudioDurationMs: async () => 60_000,
    readAudioFileDurationMs: async () => 60_000,
}));
vi.mock("@/lib/recording-sessions/route-gate", () => ({
    gateRecordingSessionRequest: async () => ({
        authn: { user: { id: "owner" }, apiKeyId: "key" },
    }),
}));
vi.mock("@/lib/recording-sessions/store", () => ({
    getRecordingSessionForUser: async () => ({
        id: "session",
        status: "open",
        apiKeyId: "key",
        clientRecordingId: "client-recording",
        mimeType: "audio/webm",
    }),
    getRecordingCaptureKey: async () => mocks.captureKey,
    getRecordingSessionChunk: async () => null,
    insertRecordingSessionChunk: mocks.insertChunk,
}));

import { POST as uploadRecording } from "@/app/api/recordings/upload/route";
import { PUT as putChunk } from "@/app/api/v1/recording-sessions/[id]/chunks/[index]/route";
import { encrypt } from "@/lib/encryption";
import { encryptText } from "@/lib/encryption/fields";
import { SEGMENTED_MAGIC } from "@/lib/encryption/segmented";
import { PLAUD_SERVERS } from "@/lib/plaud/servers";
import { requestRecordingCut } from "@/lib/recordings/cut";
import { recordingCutJobHandler } from "@/lib/recordings/cut-job-handler";
import { restoreAudioFromPlaud } from "@/lib/recordings/erase";
import { createMediaStorage } from "@/lib/storage/factory";
import { syncRecordingsForUser } from "@/lib/sync/sync-recordings";
import { saveUploadedAudio } from "@/lib/uploads/save-uploaded-audio";
import { saveUploadedAudioFile } from "@/lib/uploads/save-uploaded-audio-file";
import { insertRecordings } from "@/tests/integration/items";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";
import type { PlaudRecording } from "@/types/plaud";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;
const itIfFfmpeg =
    spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0
        ? it
        : it.skip;

const OWNER = "owner";
const PLAUD_FILE = "plaud-weekly";
const md5 = (data: Buffer) => createHash("md5").update(data).digest("hex");
/** An "MP3" longer than two encryption segments. */
const audio = (fill: number) =>
    Buffer.concat([Buffer.from("ID3"), Buffer.alloc(150_000, fill)]);

function listed(version: number, content: Buffer): PlaudRecording {
    return {
        id: PLAUD_FILE,
        filename: "Weekly review",
        keywords: [],
        filesize: content.length,
        filetype: "mp3",
        fullname: "Weekly review.mp3",
        file_md5: md5(content),
        ori_ready: true,
        version,
        version_ms: version,
        edit_time: version,
        edit_from: "web",
        is_trash: false,
        start_time: 0,
        end_time: 60_000,
        duration: 60_000,
        timezone: 0,
        zonemins: 0,
        scene: 0,
        filetag_id_list: [],
        serial_number: "SN-TEST",
        is_trans: false,
        is_summary: false,
    };
}

function plaudServes(version: number, content: Buffer) {
    mocks.plaud.getRecordings.mockResolvedValue({
        status: 0,
        msg: "success",
        data_file_total: 1,
        data_file_list: [listed(version, content)],
    });
    mocks.plaud.downloadRecording.mockResolvedValue(content);
}

const stored = (key: string) =>
    readFile(join(mocks.env.LOCAL_STORAGE_PATH, key));

async function expectEncrypted(key: string, content: Buffer) {
    const raw = await stored(key);
    expect(raw.subarray(0, SEGMENTED_MAGIC.length)).toEqual(SEGMENTED_MAGIC);
    expect(raw.length).toBeGreaterThan(content.length);
    expect(raw.includes(content.subarray(0, 64))).toBe(false);
    const read = await createMediaStorage().downloadFile(key);
    expect(read.equals(content)).toBe(true);
}

describeWithDatabase("recording media written encrypted (PostgreSQL)", () => {
    let database: TestPostgresDatabase;
    let scratch: string;

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "encrypted_writes",
        );
        mocks.ref.current = database.db as unknown as Record<
            PropertyKey,
            unknown
        >;
        scratch = await mkdtemp(join(tmpdir(), "encrypted-writes-"));
        mocks.env.LOCAL_STORAGE_PATH = join(scratch, "storage");
    }, 120_000);

    afterAll(async () => {
        mocks.ref.current = null;
        await database?.dispose();
        if (scratch) await rm(scratch, { recursive: true, force: true });
    }, 30_000);

    beforeEach(async () => {
        vi.clearAllMocks();
        mocks.env.AUDIO_ENCRYPTION = "all";
        await database.db.delete(users);
        await database.db
            .insert(users)
            .values({ id: OWNER, email: "owner@example.test" });
        await database.db.insert(plaudConnections).values({
            userId: OWNER,
            bearerToken: encrypt("ut-test"),
            apiBase: PLAUD_SERVERS.eu.apiBase,
            workspaceId: "ws_test",
        });
    });

    async function onlyRecording() {
        const rows = await database.db.select().from(recordings);
        expect(rows).toHaveLength(1);
        return rows[0];
    }

    it("encrypts a synced recording and the newer version written over it", async () => {
        plaudServes(1, audio(1));
        expect(await syncRecordingsForUser(OWNER)).toMatchObject({
            newRecordings: 1,
            errors: [],
        });
        const first = await onlyRecording();
        expect(first).toMatchObject({
            fileMd5: md5(audio(1)),
            filesize: audio(1).length,
        });
        await expectEncrypted(first.storagePath, audio(1));

        await database.db.update(recordings).set({ audioEncryption: 1 });
        plaudServes(2, audio(2));
        expect(await syncRecordingsForUser(OWNER)).toMatchObject({
            updatedRecordings: 1,
            errors: [],
        });
        const second = await onlyRecording();
        expect(second.storagePath).toBe(first.storagePath);
        expect(second.fileMd5).toBe(md5(audio(2)));
        // Written anew, maybe under another setting: to be looked at again.
        expect(second.audioEncryption).toBeNull();
        await expectEncrypted(second.storagePath, audio(2));
    });

    it("encrypts audio restored from Plaud", async () => {
        const content = audio(3);
        await insertRecordings(database.db, {
            id: "restored",
            userId: OWNER,
            filename: encryptText("Weekly review"),
            plaudFileId: PLAUD_FILE,
            startTime: new Date(0),
            endTime: new Date(60_000),
            duration: 60_000,
            deviceSn: "SN-TEST",
            filesize: content.length,
            fileMd5: md5(content),
            storageType: "local",
            storagePath: `${OWNER}/Weekly-review.mp3`,
            downloadedAt: new Date(0),
            audioReapedAt: new Date(),
            audioEncryption: 1,
            plaudVersion: "5",
        });
        plaudServes(5, content);
        await restoreAudioFromPlaud(OWNER, "restored");
        expect(await onlyRecording()).toMatchObject({
            audioReapedAt: null,
            audioEncryption: null,
            filesize: content.length,
        });
        await expectEncrypted(`${OWNER}/Weekly-review.mp3`, content);
    });

    it("encrypts an upload held in memory", async () => {
        const content = audio(4);
        await saveUploadedAudio({
            userId: OWNER,
            fileId: "uploaded-1",
            basename: "Team call",
            extension: "mp3",
            buffer: content,
            storage: createMediaStorage(),
        });
        const row = await onlyRecording();
        expect(row).toMatchObject({
            fileMd5: md5(content),
            filesize: content.length,
        });
        await expectEncrypted(row.storagePath, content);
    });

    it("encrypts a recorder or video result streamed from a file", async () => {
        const content = audio(5);
        const filePath = join(scratch, "assembled.mp3");
        await writeFile(filePath, content);
        await saveUploadedAudioFile({
            userId: OWNER,
            fileId: "uploaded-2",
            basename: "Team call",
            extension: "mp3",
            filePath,
            storage: createMediaStorage(),
            recordedAt: new Date(0),
        });
        const row = await onlyRecording();
        expect(row).toMatchObject({
            fileMd5: md5(content),
            filesize: content.length,
        });
        await expectEncrypted(row.storagePath, content);
    });

    it("encrypts a recorder chunk", async () => {
        const content = audio(6);
        const nonce = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", mocks.captureKey, nonce);
        cipher.setAAD(Buffer.from("chatterbox-recorder-v1:client-recording:0"));
        const body = Buffer.concat([
            Buffer.from([1]),
            nonce,
            cipher.update(content),
            cipher.final(),
            cipher.getAuthTag(),
        ]);
        mocks.insertChunk.mockImplementation(async (row: object) => ({
            inserted: true,
            row,
        }));
        const response = await putChunk(
            new Request(
                "https://app.example.test/api/v1/recording-sessions/session/chunks/0",
                {
                    method: "PUT",
                    headers: {
                        "x-chunk-sha256": createHash("sha256")
                            .update(body)
                            .digest("hex"),
                    },
                    body: new Uint8Array(body),
                },
            ),
            { params: Promise.resolve({ id: "session", index: "0" }) },
        );
        expect(response.status).toBe(201);
        expect(mocks.insertChunk).toHaveBeenCalledOnce();
        const [chunk] = mocks.insertChunk.mock.calls[0];
        expect(chunk.size).toBe(content.length);
        await expectEncrypted(chunk.storageKey, content);
    });

    it("encrypts an uploaded video source", async () => {
        const content = audio(7);
        const response = await uploadRecording(
            new Request("https://app.example.test/api/recordings/upload", {
                method: "POST",
                headers: {
                    host: "app.example.test",
                    "content-type": "video/mp4",
                    "x-upload-filename": "call.mp4",
                    "x-upload-size": String(content.length),
                },
                body: new Uint8Array(content),
            }),
        );
        expect(response.status).toBe(202);
        const [job] = await database.db.select().from(asyncJobs);
        const payload = job.payload as { sourceStorageKey: string };
        await expectEncrypted(payload.sourceStorageKey, content);
    });

    itIfFfmpeg("encrypts the result of a cut", async () => {
        const generated = spawnSync("ffmpeg", [
            ..."-nostdin -loglevel error -f lavfi -i sine=frequency=440:sample_rate=48000:duration=10".split(
                " ",
            ),
            ..."-c:a libopus -f ogg pipe:1".split(" "),
        ]);
        const original = generated.stdout;
        const originalPath = `${OWNER}/Recording.ogg`;
        await createMediaStorage().uploadFile(
            originalPath,
            original,
            "audio/ogg",
        );
        await insertRecordings(database.db, {
            id: "recording",
            userId: OWNER,
            filename: encryptText("Weekly review"),
            duration: 10_000,
            startTime: new Date("2026-10-01T10:00:00Z"),
            endTime: new Date("2026-10-01T10:00:10Z"),
            filesize: original.length,
            deviceSn: "SN-TEST",
            plaudFileId: PLAUD_FILE,
            fileMd5: md5(original),
            storageType: "local",
            storagePath: originalPath,
            storageFilename: "Recording.ogg",
            plaudVersion: "1",
        });
        const requested = await requestRecordingCut(OWNER, "recording", {
            startMs: 3_000,
            endMs: 8_000,
            audioMd5: md5(original),
            cutAt: null,
        });
        await database.db
            .update(asyncJobs)
            .set({ status: "processing", attempts: 1 })
            .where(eq(asyncJobs.id, requested.id));
        const [job] = await database.db
            .select()
            .from(asyncJobs)
            .where(eq(asyncJobs.id, requested.id));
        await recordingCutJobHandler.run({
            userId: OWNER,
            jobId: job.id,
            payload: job.payload as never,
            attempt: 1,
            maxAttempts: 3,
            signal: new AbortController().signal,
            reportProgress: vi.fn(),
        });
        const row = await onlyRecording();
        expect(row.cutAt).toBeInstanceOf(Date);
        expect(row.storagePath).not.toBe(originalPath);
        const cut = await createMediaStorage().downloadFile(row.storagePath);
        expect(cut.subarray(0, 4).toString()).toBe("OggS");
        expect(md5(cut)).toBe(row.fileMd5);
        expect(cut.length).toBe(row.filesize);
        await expectEncrypted(row.storagePath, cut);
    });

    it("writes plaintext when switched off and still reads what is encrypted", async () => {
        const encrypted = audio(8);
        const plain = audio(9);
        await createMediaStorage().uploadFile("owner/a.mp3", encrypted, "");
        mocks.env.AUDIO_ENCRYPTION = "off";
        await createMediaStorage().uploadFile("owner/b.mp3", plain, "");
        expect((await stored("owner/b.mp3")).equals(plain)).toBe(true);
        await expectEncrypted("owner/a.mp3", encrypted);

        mocks.env.AUDIO_ENCRYPTION = "new";
        await createMediaStorage().uploadFile("owner/c.mp3", plain, "");
        await expectEncrypted("owner/c.mp3", plain);
        const older = await createMediaStorage().downloadFile("owner/b.mp3");
        expect(older.equals(plain)).toBe(true);
    });
});
