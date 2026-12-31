import { eq } from "drizzle-orm";
import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    type Mock,
    vi,
} from "vitest";
import { GET as getConnection } from "@/app/api/plaud/connection/route";
import { chatterItems, plaudConnections, recordings, users } from "@/db/schema";
import { AppError, ErrorCode } from "@/lib/errors";
import { PlaudTokenRejection } from "@/lib/plaud/client";
import { createPlaudClient } from "@/lib/plaud/client-factory";
import { persistPlaudConnection } from "@/lib/plaud/persist-connection";
import { createMediaStorage } from "@/lib/storage/factory";
import { syncRecordingsForUser } from "@/lib/sync/sync-recordings";
import { insertRecordings } from "@/tests/integration/items";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const mocks = vi.hoisted(() => {
    const ref: { current: Record<PropertyKey, unknown> | null } = {
        current: null,
    };
    const proxy = new Proxy(
        {},
        {
            get: (_target, key) => {
                const value = ref.current?.[key];
                return typeof value === "function"
                    ? value.bind(ref.current)
                    : value;
            },
        },
    );
    return { ref, proxy };
});

vi.mock("@/db", () => ({ db: mocks.proxy }));
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: async () => ({ user: { id: "owner" } }),
}));
vi.mock("@/lib/env", () => ({
    env: {
        DEFAULT_STORAGE_TYPE: "local",
        ENCRYPTION_KEY:
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    },
}));
vi.mock("@/lib/events/personal", () => ({
    notifyLibraryChanged: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/plaud/client-factory", () => ({ createPlaudClient: vi.fn() }));
vi.mock("@/lib/audio/ingest-waveform", () => ({
    generateIngestWaveform: async () => null,
}));
vi.mock("@/lib/webhooks/emit", () => ({ emitEvent: vi.fn() }));
vi.mock("@/lib/storage/factory", () => ({ createMediaStorage: vi.fn() }));

const API = "https://api-euc1.plaud.ai";
const FAILED_AT = new Date("2026-12-31T08:00:00Z");
const NOW = Date.now();
const EDITED = NOW - 3600_000;
const AUDIO = Buffer.from("ID3 audio");
const testDatabaseUrl = getTestDatabaseUrl();

describe.skipIf(!testDatabaseUrl)("the state of the last Plaud sync", () => {
    let database: TestPostgresDatabase;

    beforeAll(async () => {
        if (!testDatabaseUrl) return;
        database = await createMigratedTestDatabase(
            testDatabaseUrl,
            "plaud_sync_status",
        );
        mocks.ref.current = database.db as never;
        await database.db.insert(users).values(
            ["owner", "other"].map((id) => ({
                id,
                email: `${id}@example.com`,
            })),
        );
    }, 120_000);

    afterAll(() => database?.dispose());

    beforeEach(async () => {
        (createMediaStorage as Mock).mockReturnValue({
            uploadFile: vi.fn(),
            deleteFile: vi.fn(),
        });
        vi.spyOn(console, "log").mockImplementation(() => {});
        vi.spyOn(console, "error").mockImplementation(() => {});
        await database.db.delete(chatterItems);
        await database.db.delete(plaudConnections);
        await database.db.insert(plaudConnections).values(
            ["owner", "other"].map((userId) => ({
                id: `connection-${userId}`,
                userId,
                bearerToken: "ciphertext",
                apiBase: API,
            })),
        );
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    const status = async () => {
        const response = await getConnection(
            new Request("https://example.com/api/plaud/connection"),
        );
        const { lastSync, lastSyncFailedRecordings, lastSyncError } =
            await response.json();
        return { lastSync, lastSyncFailedRecordings, lastSyncError };
    };

    const sync = (client: Record<string, unknown>) => {
        (createPlaudClient as Mock).mockResolvedValue(client);
        return syncRecordingsForUser("owner");
    };

    const failing = (code: ErrorCode) => ({
        getRecordings: () =>
            Promise.reject(new AppError(code, "A private title", 502)),
    });

    const library = (length: number) =>
        Array.from({ length }, (_, i) => ({
            id: `file-${i}`,
            filename: `Recording ${i}`,
            serial_number: "SN",
            version_ms: EDITED,
            is_trash: false,
            duration: 1000,
            filesize: 9,
            file_md5: "md5",
            start_time: EDITED,
            end_time: EDITED,
        }));

    const pagesOf =
        (files: unknown[]) => async (skip: number, limit: number) => ({
            data_file_list: files.slice(skip, skip + limit),
        });

    const stored = ({ id }: { id: string }) => ({
        id,
        userId: "owner",
        plaudFileId: id,
        plaudVersion: String(EDITED),
        filename: "ciphertext",
        deviceSn: "SN",
        duration: 1000,
        startTime: FAILED_AT,
        endTime: FAILED_AT,
        filesize: 1,
        fileMd5: "md5",
        storageType: "local" as const,
        storagePath: `owner/${id}`,
    });

    /** Four pages, of which only a recording on the last one is not stored. */
    const libraryMissingOne = async () => {
        const files = library(170);
        await insertRecordings(
            database.db,
            files.filter(({ id }) => id !== "file-160").map(stored),
        );
        const downloadRecording = vi.fn(() =>
            Promise.reject(new Error("no answer")),
        );
        const plaud = {
            getRecordings: pagesOf(files),
            downloadRecording,
        };
        return { plaud, downloadRecording };
    };

    it("keeps the time of the last sync when a later one fails, and clears the failure after the next", async () => {
        expect(await status()).toEqual({
            lastSync: null,
            lastSyncFailedRecordings: 0,
            lastSyncError: null,
        });
        const empty = { getRecordings: async () => ({ data_file_list: [] }) };
        await sync(empty);
        const { lastSync } = await status();
        expect(lastSync).not.toBeNull();

        await sync(failing(ErrorCode.PLAUD_RATE_LIMITED));
        expect(await status()).toEqual({
            lastSync,
            lastSyncFailedRecordings: 0,
            lastSyncError: { kind: "rate-limited", at: expect.any(String) },
        });
        const [other] = await database.db
            .select()
            .from(plaudConnections)
            .where(eq(plaudConnections.userId, "other"));
        expect(other).toMatchObject({
            lastSync: null,
            lastSyncErrorCode: null,
        });

        await sync(empty);
        expect((await status()).lastSyncError).toBeNull();
    });

    it("stores the code of a failure, never its message", async () => {
        await sync(failing(ErrorCode.PLAUD_UPSTREAM_ERROR));
        const [row] = await database.db
            .select()
            .from(plaudConnections)
            .where(eq(plaudConnections.userId, "owner"));
        expect(row.lastSyncErrorCode).toBe("PLAUD_UPSTREAM_ERROR");
        expect(JSON.stringify(row)).not.toContain("private title");
        expect((await status()).lastSyncError.kind).toBe("plaud");
    });

    it("counts the recordings a finished sync could not store", async () => {
        const files = ["a", "b"].map((id) => ({ id, version_ms: 1 }));
        await sync({
            getRecordings: async () => ({ data_file_list: files }),
            downloadRecording: () => Promise.reject(new Error("no answer")),
        });
        expect(await status()).toEqual({
            lastSync: expect.any(String),
            lastSyncFailedRecordings: 2,
            lastSyncError: null,
        });
    });

    const connection = async () => {
        const [row] = await database.db
            .select()
            .from(plaudConnections)
            .where(eq(plaudConnections.userId, "owner"));
        return row;
    };
    const setConnection = (
        values: Partial<typeof plaudConnections.$inferInsert>,
    ) => database.db.update(plaudConnections).set(values);

    it("goes back to a recording that failed deep in the list", async () => {
        const { plaud, downloadRecording } = await libraryMissingOne();
        await setConnection({ listReadAt: new Date() });
        await sync(plaud);
        expect(downloadRecording).not.toHaveBeenCalled();

        await setConnection({ lastSyncFailedRecordings: 1 });
        await sync(plaud);
        expect(downloadRecording).toHaveBeenCalledExactlyOnceWith(
            "file-160",
            false,
        );
        expect((await status()).lastSyncFailedRecordings).toBe(1);
    });

    it.each([
        ["the whole list was never read", null],
        ["it was edited since the whole list was read", new Date(EDITED - 1)],
        ["the whole list was read long ago", new Date(NOW - 25 * 3600_000)],
    ])("fetches a recording missing deep in the list when %s", async (_, listReadAt) => {
        const { plaud, downloadRecording } = await libraryMissingOne();
        await setConnection({ lastSync: new Date(), listReadAt });
        await sync(plaud);
        expect(downloadRecording).toHaveBeenCalledExactlyOnceWith(
            "file-160",
            false,
        );
        expect((await connection()).listReadAt?.getTime()).toBeGreaterThan(
            NOW - 60_000,
        );
    });

    it("does not read the whole list for one new recording", async () => {
        const files = library(400);
        await insertRecordings(database.db, files.slice(1).map(stored));
        await setConnection({ listReadAt: new Date() });
        const getRecordings = vi.fn(pagesOf(files));
        const result = await sync({
            getRecordings,
            downloadRecording: async () => AUDIO,
        });
        expect(result.newRecordings).toBe(1);
        expect(getRecordings).toHaveBeenCalledTimes(3);
    });

    it("stores a large library in several runs", async () => {
        const files = library(1_100);
        const plaud = {
            getRecordings: pagesOf(files),
            downloadRecording: vi.fn(async () => AUDIO),
        };
        expect((await sync(plaud)).newRecordings).toBe(1_000);
        expect((await connection()).listReadAt).toBeNull();

        expect((await sync(plaud)).newRecordings).toBe(100);
        expect(plaud.downloadRecording).toHaveBeenCalledTimes(1_100);
        expect((await connection()).listReadAt).not.toBeNull();
    }, 60_000);

    it("gets past many recordings that keep failing", async () => {
        const plaud = {
            getRecordings: pagesOf(library(450)),
            downloadRecording: vi.fn(() =>
                Promise.reject(new Error("no answer")),
            ),
        };
        for (const tried of [200, 400, 450]) {
            expect((await connection()).listReadAt).toBeNull();
            await sync(plaud);
            expect(plaud.downloadRecording).toHaveBeenCalledTimes(tried);
        }
        expect(await connection()).toMatchObject({
            listReadAt: expect.any(Date),
            lastSyncFailedRecordings: 450,
        });
    });

    it("retries all failures of the last run between readings of the whole list", async () => {
        const plaud = {
            getRecordings: pagesOf(library(450)),
            downloadRecording: vi.fn(() =>
                Promise.reject(new Error("no answer")),
            ),
        };
        await setConnection({
            listReadAt: new Date(),
            lastSyncFailedRecordings: 450,
        });
        for (const tried of [200, 400, 450]) {
            await sync(plaud);
            expect(plaud.downloadRecording).toHaveBeenCalledTimes(tried);
            expect((await connection()).lastSyncFailedRecordings).toBe(450);
        }
    });

    it("goes on after one repeated page", async () => {
        const files = library(120);
        await insertRecordings(database.db, files.slice(0, 100).map(stored));
        const pages = [files.slice(0, 50), files.slice(0, 50)];
        const getRecordings = vi.fn(async (skip: number, limit: number) => ({
            data_file_list:
                pages[skip / limit] ?? files.slice(skip - limit, skip),
        }));
        const result = await sync({
            getRecordings,
            downloadRecording: async () => AUDIO,
        });
        expect(result.newRecordings).toBe(20);
        expect((await connection()).listReadAt).not.toBeNull();
    });

    it("ends when Plaud keeps sending the same page, without calling the list read", async () => {
        const files = library(50);
        await insertRecordings(database.db, files.map(stored));
        const getRecordings = vi.fn(async () => ({ data_file_list: files }));
        await sync({ getRecordings });
        expect(getRecordings).toHaveBeenCalledTimes(3);
        expect((await connection()).listReadAt).toBeNull();
    });

    it.each([
        "CONNECTION_CLOSED",
        "EPIPE",
        "57P01",
    ])("keeps the audio when nobody knows whether the insert was committed (%s)", async (code) => {
        const storage = { uploadFile: vi.fn(), deleteFile: vi.fn() };
        (createMediaStorage as Mock).mockReturnValue(storage);
        vi.spyOn(database.db, "transaction").mockRejectedValue(
            Object.assign(new Error("closed"), { code }),
        );
        const result = await sync({
            getRecordings: pagesOf(library(1)),
            downloadRecording: async () => AUDIO,
        });
        expect(result.errors).toHaveLength(1);
        expect(storage.uploadFile).toHaveBeenCalledOnce();
        expect(storage.deleteFile).not.toHaveBeenCalled();
    });

    it("deletes the audio of a recording that another process stored first", async () => {
        const [file] = library(1);
        const uploaded: string[] = [];
        const storage = {
            uploadFile: vi.fn(async (key: string) => {
                uploaded.push(key);
                await insertRecordings(database.db, stored(file));
            }),
            deleteFile: vi.fn(),
        };
        (createMediaStorage as Mock).mockReturnValue(storage);
        await sync({
            getRecordings: async () => ({ data_file_list: [file] }),
            downloadRecording: async () => AUDIO,
        });
        expect(uploaded).toHaveLength(1);
        expect(storage.deleteFile).toHaveBeenCalledExactlyOnceWith(uploaded[0]);
        const rows = await database.db.select().from(recordings);
        expect(rows.map(({ storagePath }) => storagePath)).toEqual([
            "owner/file-0",
        ]);
    });

    it("leaves a sign-in that ended during the sync to the reconnect notice", async () => {
        const rejected = (bearerToken: string) =>
            sync({
                getRecordings: () =>
                    Promise.reject(new PlaudTokenRejection(bearerToken)),
            });
        expect((await rejected("replaced")).needsReconnect).toBe(false);
        expect((await status()).lastSyncError).toBeNull();
        expect((await rejected("ciphertext")).needsReconnect).toBe(true);
        expect((await status()).lastSyncError).toBeNull();
    });

    it("clears the failure on reconnect", async () => {
        await database.db.update(plaudConnections).set({
            lastSyncErrorCode: "SYNC_STALLED",
            lastSyncErrorAt: FAILED_AT,
            lastSyncFailedRecordings: 2,
            listReadAt: FAILED_AT,
        });
        expect((await status()).lastSyncError).toEqual({
            kind: "stalled",
            at: FAILED_AT.toISOString(),
        });
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => Response.json({ status: 0, data_devices: [] })),
        );
        vi.spyOn(console, "warn").mockImplementation(() => {});
        await persistPlaudConnection({
            userId: "owner",
            tokens: {
                accessToken: "token",
                refreshToken: null,
                accessExpiresAt: null,
                sessionExpiresAt: null,
            },
            apiBase: API,
            plaudEmail: null,
            connectMethod: "token",
        });
        expect(await connection()).toMatchObject({
            lastSyncErrorCode: null,
            lastSyncFailedRecordings: 0,
            listReadAt: null,
        });
    });
});
