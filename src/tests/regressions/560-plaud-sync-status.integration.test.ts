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
import { plaudConnections, users } from "@/db/schema";
import { AppError, ErrorCode } from "@/lib/errors";
import { PlaudTokenRejection } from "@/lib/plaud/client";
import { createPlaudClient } from "@/lib/plaud/client-factory";
import { persistPlaudConnection } from "@/lib/plaud/persist-connection";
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
vi.mock("@/lib/storage/factory", () => ({ createMediaStorage: vi.fn() }));

const API = "https://api-euc1.plaud.ai";
const FAILED_AT = new Date("2026-12-31T08:00:00Z");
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
        vi.spyOn(console, "log").mockImplementation(() => {});
        vi.spyOn(console, "error").mockImplementation(() => {});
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

    it("goes back to a recording that failed deep in the list", async () => {
        const files = Array.from({ length: 170 }, (_, i) => ({
            id: `file-${i}`,
            filename: `Recording ${i}`,
            version_ms: 1,
            is_trash: false,
            duration: 1000,
            start_time: 0,
            end_time: 1000,
        }));
        await insertRecordings(
            database.db,
            files
                .filter(({ id }) => id !== "file-160")
                .map(({ id }) => ({
                    id,
                    userId: "owner",
                    plaudFileId: id,
                    plaudVersion: "1",
                    filename: "ciphertext",
                    deviceSn: "SN",
                    duration: 1000,
                    startTime: FAILED_AT,
                    endTime: FAILED_AT,
                    filesize: 1,
                    fileMd5: "md5",
                    storageType: "local" as const,
                    storagePath: `owner/${id}`,
                })),
        );
        const downloadRecording = vi.fn(() =>
            Promise.reject(new Error("no answer")),
        );
        const plaud = {
            getRecordings: async (skip: number, limit: number) => ({
                data_file_list: files.slice(skip, skip + limit),
            }),
            downloadRecording,
        };
        await sync(plaud);
        expect(downloadRecording).not.toHaveBeenCalled();

        await database.db
            .update(plaudConnections)
            .set({ lastSyncFailedRecordings: 1 });
        await sync(plaud);
        expect(downloadRecording).toHaveBeenCalledExactlyOnceWith(
            "file-160",
            false,
        );
        expect((await status()).lastSyncFailedRecordings).toBe(1);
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
        expect((await status()).lastSyncError).toBeNull();
    });
});
