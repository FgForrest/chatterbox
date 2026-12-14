/**
 * Regression test for issue #551: a recording's files are deleted under its
 * row lock.
 *
 * Plaud sync and restoring audio from Plaud write the audio object under the
 * recording row lock and skip the write once the row is tombstoned. A delete
 * that removed the files before taking that lock left a gap: a write landing
 * in it recreated the object, the tombstone then committed, and the deleted
 * recording kept an untracked audio file. Each race below pauses one side at
 * a deterministic point (the fake storage, or the sync transaction), starts
 * the other on its own connection, and checks what storage holds once both
 * have finished.
 *
 * Skipped unless `TEST_DATABASE_URL` points at a PostgreSQL the harness may
 * create scratch databases on.
 */

import { createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";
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
    plaudConnections,
    recordings,
    transcriptions,
    users,
} from "@/db/schema";
import type * as TranscriptRewrite from "@/lib/knowledge/transcript-rewrite";
import type { PlaudRecording } from "@/types/plaud";

const mocks = vi.hoisted(() => {
    const ref: { current: Record<PropertyKey, unknown> | null } = {
        current: null,
    };
    type Pause = {
        key: string;
        reach: () => void;
        released: Promise<void>;
    };
    const objects = new Map<string, Buffer>();
    const pauses: {
        afterDelete: Pause | null;
        beforeUpload: Pause | null;
        inSyncTransaction: Omit<Pause, "key"> | null;
    } = { afterDelete: null, beforeUpload: null, inSyncTransaction: null };
    const failures = new Set<string>();
    const hangs: { key: string | null; reached: (() => void) | null } = {
        key: null,
        reached: null,
    };
    async function wait(pause: Pick<Pause, "reach" | "released">) {
        pause.reach();
        await pause.released;
    }
    const storage = {
        async uploadFile(key: string, buffer: Buffer): Promise<string> {
            const pause = pauses.beforeUpload;
            if (pause?.key === key) {
                pauses.beforeUpload = null;
                await wait(pause);
            }
            objects.set(key, buffer);
            return key;
        },
        async deleteFile(key: string): Promise<void> {
            if (failures.has(key)) throw new Error("S3 internal error 503");
            if (hangs.key === key) {
                hangs.reached?.();
                return new Promise<void>(() => {});
            }
            if (!objects.delete(key)) {
                throw Object.assign(
                    new Error(`ENOENT: no such file or directory '${key}'`),
                    { code: "ENOENT" },
                );
            }
            const pause = pauses.afterDelete;
            if (pause?.key === key) {
                pauses.afterDelete = null;
                await wait(pause);
            }
        },
        async exists(key: string): Promise<boolean> {
            return objects.has(key);
        },
    };
    const plaud: {
        listed: unknown[];
        audio: Buffer;
    } = { listed: [], audio: Buffer.alloc(0) };
    const plaudClient = {
        workspaceId: undefined,
        lastSuccessfulBearerCiphertext: undefined,
        getRecordings: async () => ({ data_file_list: plaud.listed }),
        downloadRecording: async () => plaud.audio,
        hydrateRecording: async (recording: unknown) => recording,
    };
    return {
        ref,
        proxy: new Proxy(
            {},
            {
                get: (_target, key) => {
                    const current = ref.current;
                    if (!current) {
                        throw new Error("test database was not initialized");
                    }
                    const value = current[key];
                    return typeof value === "function"
                        ? value.bind(current)
                        : value;
                },
            },
        ),
        objects,
        pauses,
        failures,
        hangs,
        wait,
        storage,
        plaud,
        plaudClient,
    };
});

vi.mock("@/db", () => ({ db: mocks.proxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({
    env: {
        IS_HOSTED: false,
        SELF_HOST_MODE: "shared",
        ORG_ACCOUNT_EMAIL: "org@example.test",
        ORG_ACCOUNT_PASSWORD: "organization-password",
        DEFAULT_STORAGE_TYPE: "local",
        ENCRYPTION_KEY:
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
        DATABASE_URL: "postgres://unused",
    },
}));
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: async () => ({
        user: { id: "owner", email: "owner@example.test" },
    }),
}));
vi.mock("@/lib/storage/factory", () => ({
    createUserStorageProvider: async () => mocks.storage,
    createStorageProvider: () => mocks.storage,
}));
vi.mock("@/lib/plaud/client-factory", () => ({
    createPlaudClient: async () => mocks.plaudClient,
}));
vi.mock("@/lib/audio/ingest-waveform", () => ({
    generateIngestWaveform: async () => null,
}));
vi.mock("@/lib/knowledge/transcript-rewrite", async (importOriginal) => {
    const actual = await importOriginal<typeof TranscriptRewrite>();
    return {
        ...actual,
        audioReplacedInTx: async (
            ...args: Parameters<typeof actual.audioReplacedInTx>
        ) => {
            const pause = mocks.pauses.inSyncTransaction;
            if (pause) {
                mocks.pauses.inSyncTransaction = null;
                await mocks.wait(pause);
            }
            return actual.audioReplacedInTx(...args);
        },
    };
});
vi.mock("@/lib/posthog-server", () => ({
    captureServerEvent: vi.fn().mockResolvedValue(undefined),
    captureServerException: vi.fn(),
}));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/webhooks/emit", () => ({
    emitEvent: vi.fn().mockResolvedValue(undefined),
}));

import { DELETE as deleteRecordingRoute } from "@/app/api/recordings/[id]/route";
import { encrypt } from "@/lib/encryption";
import { encryptText } from "@/lib/encryption/fields";
import { ErrorCode } from "@/lib/errors";
import { PLAUD_SERVERS } from "@/lib/plaud/servers";
import { restoreAudioFromPlaud } from "@/lib/recordings/erase";
import { syncRecordingsForUser } from "@/lib/sync/sync-recordings";
import { emitEvent } from "@/lib/webhooks/emit";
import { insertRecordings } from "@/tests/integration/items";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

const OWNER = "owner";
const ORG = "org-account";
const REC = "rec-weekly";
const TWIN = "rec-twin";
const PLAUD_FILE = "plaud-weekly";
const AUDIO_KEY = `${OWNER}/Weekly-review.mp3`;
const SIDECAR_KEY = `${OWNER}/Weekly-review.transcript.md`;
const STAGED_KEY = `${OWNER}/.pending/${REC}.mp3`;
const OLD_AUDIO = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(57, 1)]);
const NEW_AUDIO = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(57, 2)]);
const md5 = (buffer: Buffer) => createHash("md5").update(buffer).digest("hex");

function listedRecording(): PlaudRecording {
    return {
        id: PLAUD_FILE,
        filename: "Weekly review",
        keywords: [],
        filesize: NEW_AUDIO.length,
        filetype: "mp3",
        fullname: "Weekly review.mp3",
        file_md5: md5(NEW_AUDIO),
        ori_ready: true,
        version: 2,
        version_ms: 2,
        edit_time: 2,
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

/** A point one side stops at until the test releases it. */
function pauseAt(
    kind: "afterDelete" | "beforeUpload" | "inSyncTransaction",
    key = "",
) {
    let reach: () => void = () => {};
    let release: () => void = () => {};
    const reached = new Promise<void>((resolve) => {
        reach = resolve;
    });
    const released = new Promise<void>((resolve) => {
        release = resolve;
    });
    if (kind === "inSyncTransaction") {
        mocks.pauses.inSyncTransaction = { reach, released };
    } else {
        mocks.pauses[kind] = { key, reach, released };
    }
    return { reached, release };
}

/** Resolves with the outcome instead of rejecting, so a refusal is a result. */
async function settle<T>(work: Promise<T>): Promise<T | Error> {
    try {
        return await work;
    } catch (error) {
        return error instanceof Error ? error : new Error(String(error));
    }
}

describeWithDatabase(
    "#551 delete a recording's files under its row lock (PostgreSQL)",
    () => {
        let database: TestPostgresDatabase | null = null;

        function db() {
            if (!database) throw new Error("test database was not initialized");
            return database.db;
        }

        beforeAll(async () => {
            database = await createMigratedTestDatabase(
                testDatabaseUrl ?? "",
                "delete_under_row_lock",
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
            vi.mocked(emitEvent).mockClear();
            mocks.objects.clear();
            mocks.failures.clear();
            mocks.hangs.key = null;
            mocks.hangs.reached = null;
            mocks.pauses.afterDelete = null;
            mocks.pauses.beforeUpload = null;
            mocks.pauses.inSyncTransaction = null;
            mocks.plaud.listed = [listedRecording()];
            mocks.plaud.audio = NEW_AUDIO;

            await db().delete(users);
            await db()
                .insert(users)
                .values([
                    { id: OWNER, email: "owner@example.test" },
                    { id: ORG, email: "org@example.test", role: "org" },
                ]);
            await db()
                .insert(plaudConnections)
                .values({
                    userId: OWNER,
                    bearerToken: encrypt("ut-test"),
                    apiBase: PLAUD_SERVERS.eu.apiBase,
                    workspaceId: "ws_test",
                });
            await seedRecording(REC, PLAUD_FILE);
            mocks.objects.set(AUDIO_KEY, OLD_AUDIO);
        });

        async function seedRecording(id: string, plaudFileId: string) {
            await insertRecordings(db(), {
                id,
                userId: OWNER,
                filename: encryptText("Weekly review"),
                plaudFileId,
                startTime: new Date(0),
                endTime: new Date(60_000),
                duration: 60_000,
                deviceSn: "SN-TEST",
                filesize: OLD_AUDIO.length,
                fileMd5: md5(OLD_AUDIO),
                storageType: "local",
                storagePath: AUDIO_KEY,
                downloadedAt: new Date(0),
                plaudVersion: "1",
            });
        }

        async function deleteRecording(): Promise<Response> {
            return deleteRecordingRoute(
                new Request(`http://localhost/api/recordings/${REC}`, {
                    method: "DELETE",
                }),
                { params: Promise.resolve({ id: REC }) },
            );
        }

        async function lockWaiters(): Promise<number> {
            const rows = await db().execute<{ count: number }>(
                sql`select count(*)::int as count from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
            );
            return Number(rows[0]?.count ?? 0);
        }

        /** Whether `work` stopped on a lock before it finished. */
        async function waitedOnLock(work: Promise<unknown>): Promise<boolean> {
            let settled = false;
            void work.finally(() => {
                settled = true;
            });
            for (;;) {
                if (settled) return false;
                if ((await lockWaiters()) > 0) return true;
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
        }

        /**
         * Start `first` and let it run to `pause`; start `second` then, give it
         * the chance to finish or block, and let `first` go on.
         */
        async function race<A, B>(
            pause: { reached: Promise<void>; release: () => void },
            first: () => Promise<A>,
            second: () => Promise<B>,
        ): Promise<{ first: A | Error; second: B | Error; waited: boolean }> {
            const running = settle(first());
            await pause.reached;
            const racing = settle(second());
            const waited = await waitedOnLock(racing);
            pause.release();
            return { first: await running, second: await racing, waited };
        }

        async function recordingState() {
            const [row] = await db()
                .select({
                    deletedAt: recordings.deletedAt,
                    itemDeletedAt: chatterItems.deletedAt,
                })
                .from(recordings)
                .innerJoin(chatterItems, eq(chatterItems.id, recordings.id))
                .where(eq(recordings.id, REC));
            return {
                deleted: row?.deletedAt != null,
                itemDeleted: row?.itemDeletedAt != null,
            };
        }

        function storedKeys(): string[] {
            return [...mocks.objects.keys()].sort();
        }

        describe("a writer that starts while the delete removes the files", () => {
            it("restore from Plaud finds the tombstone and writes nothing", async () => {
                const result = await race(
                    pauseAt("afterDelete", AUDIO_KEY),
                    deleteRecording,
                    () => restoreAudioFromPlaud(OWNER, REC),
                );

                expect(await recordingState()).toEqual({
                    deleted: true,
                    itemDeleted: true,
                });
                expect(storedKeys()).toEqual([]);
                expect(result.waited).toBe(true);
                expect(result.first).toHaveProperty("status", 200);
                expect(result.second).toMatchObject({
                    code: ErrorCode.RECORDING_NOT_FOUND,
                });
            }, 30_000);

            it("sync rewriting the audio in place finds the tombstone and writes nothing", async () => {
                const result = await race(
                    pauseAt("afterDelete", AUDIO_KEY),
                    deleteRecording,
                    () => syncRecordingsForUser(OWNER),
                );

                expect(await recordingState()).toEqual({
                    deleted: true,
                    itemDeleted: true,
                });
                expect(storedKeys()).toEqual([]);
                expect(result.waited).toBe(true);
                expect(result.second).toMatchObject({
                    updatedRecordings: 0,
                    errors: [],
                });
            }, 30_000);

            it("sync downloading to a fresh key discards the audio it staged", async () => {
                await seedRecording(TWIN, "plaud-twin");

                const result = await race(
                    pauseAt("afterDelete", AUDIO_KEY),
                    deleteRecording,
                    () => syncRecordingsForUser(OWNER),
                );

                expect(await recordingState()).toEqual({
                    deleted: true,
                    itemDeleted: true,
                });
                expect(storedKeys()).not.toContain(STAGED_KEY);
                expect(result.waited).toBe(true);
                expect(result.second).toMatchObject({
                    updatedRecordings: 0,
                    errors: [],
                });
            }, 30_000);
        });

        describe("a writer that holds the lock when the delete starts", () => {
            it("restore from Plaud writes first and the delete removes its audio", async () => {
                const result = await race(
                    pauseAt("beforeUpload", AUDIO_KEY),
                    () => restoreAudioFromPlaud(OWNER, REC),
                    deleteRecording,
                );

                expect(await recordingState()).toEqual({
                    deleted: true,
                    itemDeleted: true,
                });
                expect(storedKeys()).toEqual([]);
                expect(result.first).toBeUndefined();
                expect(result.second).toHaveProperty("status", 200);
            }, 30_000);

            it("sync rewrites the audio in place first and the delete removes it", async () => {
                const result = await race(
                    pauseAt("beforeUpload", AUDIO_KEY),
                    () => syncRecordingsForUser(OWNER),
                    deleteRecording,
                );

                expect(await recordingState()).toEqual({
                    deleted: true,
                    itemDeleted: true,
                });
                expect(storedKeys()).toEqual([]);
                expect(result.first).toMatchObject({
                    updatedRecordings: 1,
                    errors: [],
                });
                expect(result.second).toHaveProperty("status", 200);
            }, 30_000);

            it("sync moves the recording to a fresh key first and the delete removes that key", async () => {
                await seedRecording(TWIN, "plaud-twin");

                const result = await race(
                    pauseAt("inSyncTransaction"),
                    () => syncRecordingsForUser(OWNER),
                    deleteRecording,
                );

                expect(await recordingState()).toEqual({
                    deleted: true,
                    itemDeleted: true,
                });
                // The audio the other recording still points at stays.
                expect(storedKeys()).toEqual([AUDIO_KEY]);
                expect(result.first).toMatchObject({
                    updatedRecordings: 1,
                    errors: [],
                });
                expect(result.second).toHaveProperty("status", 200);
            }, 30_000);
        });

        describe("results that stay as they were", () => {
            it("deletes the audio, its documents and its transcript, and tombstones the recording", async () => {
                mocks.objects.set(SIDECAR_KEY, Buffer.from("# Weekly review"));
                await db()
                    .insert(transcriptions)
                    .values({
                        userId: OWNER,
                        recordingId: REC,
                        text: encryptText("Let us start."),
                        provider: "test",
                        model: "test",
                    });

                const response = await deleteRecording();

                expect(response.status).toBe(200);
                expect(await recordingState()).toEqual({
                    deleted: true,
                    itemDeleted: true,
                });
                expect(storedKeys()).toEqual([]);
                expect(
                    await db()
                        .select({ id: transcriptions.id })
                        .from(transcriptions)
                        .where(eq(transcriptions.recordingId, REC)),
                ).toEqual([]);
                expect(emitEvent).toHaveBeenCalledExactlyOnceWith(
                    "recording.deleted",
                    OWNER,
                    REC,
                );
            }, 30_000);

            it("tombstones a recording whose files are already gone", async () => {
                mocks.objects.clear();

                const response = await deleteRecording();

                expect(response.status).toBe(200);
                expect(await recordingState()).toEqual({
                    deleted: true,
                    itemDeleted: true,
                });
            }, 30_000);

            it("leaves the recording intact and visible when storage fails, so a retry deletes it", async () => {
                await db()
                    .insert(transcriptions)
                    .values({
                        userId: OWNER,
                        recordingId: REC,
                        text: encryptText("Let us start."),
                        provider: "test",
                        model: "test",
                    });
                mocks.failures.add(AUDIO_KEY);

                const failed = await deleteRecording();

                expect(failed.status).toBe(500);
                expect(await failed.json()).toMatchObject({
                    code: ErrorCode.STORAGE_ERROR,
                });
                expect(await recordingState()).toEqual({
                    deleted: false,
                    itemDeleted: false,
                });
                expect(storedKeys()).toEqual([AUDIO_KEY]);
                expect(
                    await db()
                        .select({ id: transcriptions.id })
                        .from(transcriptions)
                        .where(eq(transcriptions.recordingId, REC)),
                ).toHaveLength(1);
                expect(emitEvent).not.toHaveBeenCalled();

                mocks.failures.clear();
                const retried = await deleteRecording();

                expect(retried.status).toBe(200);
                expect(await recordingState()).toEqual({
                    deleted: true,
                    itemDeleted: true,
                });
                expect(storedKeys()).toEqual([]);
            }, 30_000);

            it("gives up on storage that does not answer, keeps the recording and frees its locks", async () => {
                const timeout = new AbortController();
                const timer = vi
                    .spyOn(AbortSignal, "timeout")
                    .mockReturnValueOnce(timeout.signal);
                mocks.hangs.key = AUDIO_KEY;
                mocks.hangs.reached = () =>
                    timeout.abort(
                        new DOMException(
                            "The operation timed out.",
                            "TimeoutError",
                        ),
                    );
                try {
                    const failed = await deleteRecording();

                    expect(failed.status).toBe(500);
                    expect(await failed.json()).toMatchObject({
                        code: ErrorCode.STORAGE_ERROR,
                    });
                } finally {
                    timer.mockRestore();
                }
                expect(await recordingState()).toEqual({
                    deleted: false,
                    itemDeleted: false,
                });
                expect(emitEvent).not.toHaveBeenCalled();

                mocks.hangs.key = null;
                const retried = await deleteRecording();

                expect(retried.status).toBe(200);
                expect(await recordingState()).toEqual({
                    deleted: true,
                    itemDeleted: true,
                });
                expect(storedKeys()).toEqual([]);
            }, 30_000);

            it("answers a second concurrent delete without a second event", async () => {
                const result = await race(
                    pauseAt("afterDelete", AUDIO_KEY),
                    deleteRecording,
                    deleteRecording,
                );

                expect(result.first).toHaveProperty("status", 200);
                expect(result.second).toHaveProperty("status", 200);
                expect(await recordingState()).toEqual({
                    deleted: true,
                    itemDeleted: true,
                });
                expect(storedKeys()).toEqual([]);
                expect(emitEvent).toHaveBeenCalledExactlyOnceWith(
                    "recording.deleted",
                    OWNER,
                    REC,
                );
            }, 30_000);
        });
    },
);
