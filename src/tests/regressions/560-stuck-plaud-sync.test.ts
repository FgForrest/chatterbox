import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { inspect } from "node:util";
import {
    CreateMultipartUploadCommand,
    S3Client,
    UploadPartCommand,
} from "@aws-sdk/client-s3";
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

vi.mock("@/lib/env", () => ({
    env: {
        DEFAULT_STORAGE_TYPE: "local",
        BACKGROUND_SYNC_ENABLED: true,
        BACKGROUND_SYNC_INTERVAL_MS: 5 * 60_000,
        ENCRYPTION_KEY:
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    },
}));
vi.mock("@/db", () => ({ db: { select: vi.fn(), update: vi.fn() } }));
vi.mock("@/lib/events/personal", () => ({
    notifyLibraryChanged: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/plaud/client-factory", () => ({ createPlaudClient: vi.fn() }));
vi.mock("@/lib/storage/factory", () => ({ createMediaStorage: vi.fn() }));

import { db } from "@/db";
import { AppError, describeErrorForLog, ErrorCode } from "@/lib/errors";
import { notifyLibraryChanged } from "@/lib/events/personal";
import { PlaudClient } from "@/lib/plaud/client";
import { createPlaudClient } from "@/lib/plaud/client-factory";
import { plaudFetch } from "@/lib/plaud/fetch";
import { S3Storage } from "@/lib/storage/s3-storage";
import {
    syncRecordingsForUser,
    usersWithStuckSync,
} from "@/lib/sync/sync-recordings";
import { startBackgroundSyncWorker } from "@/lib/sync/worker";

const MINUTE = 60_000;
const never = () => new Promise<never>(() => {});

const s3 = () =>
    new S3Storage({
        bucket: "bucket",
        region: "eu-central-1",
        accessKeyId: "id",
        secretAccessKey: "secret",
    });

/** Rows of one user, whichever table is asked, and the users due for a round. */
function stubDatabase(due: string[]) {
    (db.select as Mock).mockImplementation((fields?: { userId?: unknown }) => {
        const rows = fields?.userId
            ? due.map((userId) => ({ userId }))
            : [
                  {
                      id: "connection",
                      workspaceId: null,
                      listReadAt: new Date(),
                      lastSyncFailedRecordings: 0,
                  },
              ];
        const query = {
            from: () => query,
            innerJoin: () => query,
            where: () => query,
            orderBy: () => query,
            limit: () => Promise.resolve(rows),
        };
        return query;
    });
    (db.update as Mock).mockReturnValue({
        set: () => ({ where: () => Promise.resolve() }),
    });
}

const client = (getRecordings: () => Promise<unknown>) => ({ getRecordings });
const healthy = () => client(async () => ({ data_file_list: [] }));

let log: Mock;
let warn: Mock;
let error: Mock;

beforeEach(() => {
    vi.clearAllMocks();
    log = vi.spyOn(console, "log").mockImplementation(() => {}) as Mock;
    warn = vi.spyOn(console, "warn").mockImplementation(() => {}) as Mock;
    error = vi.spyOn(console, "error").mockImplementation(() => {}) as Mock;
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe("a Plaud sync that stops responding", () => {
    it("lets the other users of the round be synced and says who is stuck", async () => {
        vi.useFakeTimers();
        stubDatabase(["stuck-user", "other-user"]);
        (createPlaudClient as Mock)
            .mockResolvedValueOnce(client(never))
            .mockResolvedValue(healthy());

        const set = vi.fn(() => ({ where: () => Promise.resolve() }));
        (db.update as Mock).mockReturnValue({ set });

        startBackgroundSyncWorker();
        await vi.advanceTimersByTimeAsync(6 * MINUTE);
        expect(warn.mock.calls.flat().join("\n")).toMatch(
            /round skipped, the previous one is still running since=\S+ user=stuck-user/,
        );
        expect(createPlaudClient).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(16 * MINUTE);
        expect(error.mock.calls.flat().join("\n")).toMatch(
            /user=stuck-user stuck, no longer waiting for it since=\S+ idle=12\d\ds steps=list-recordings/,
        );
        expect(notifyLibraryChanged).toHaveBeenCalledWith("stuck-user");
        expect(set).toHaveBeenCalledWith({
            lastSyncErrorCode: "SYNC_STALLED",
            lastSyncErrorAt: expect.any(Date),
        });
        expect(usersWithStuckSync()).toEqual(["stuck-user"]);
        expect(log.mock.calls.flat().join("\n")).toMatch(
            /\[sync\] user=other-user duration=\d+ms new=0 updated=0 errors=0/,
        );
    });

    it("starts no second run beside the stuck one, and syncs again once it ends", async () => {
        vi.useFakeTimers();
        stubDatabase([]);
        let answer: (value: unknown) => void = () => {};
        (createPlaudClient as Mock)
            .mockResolvedValueOnce(
                client(
                    () =>
                        new Promise((resolve) => {
                            answer = resolve;
                        }),
                ),
            )
            .mockResolvedValue(healthy());

        const first = syncRecordingsForUser("late-user");
        const joined = syncRecordingsForUser("late-user");
        await vi.advanceTimersByTimeAsync(21 * MINUTE);
        expect((await first).errorCode).toBe(ErrorCode.INTERNAL_ERROR);
        expect((await joined).inProgress).toBe(true);

        const second = await syncRecordingsForUser("late-user");
        expect(second.errorCode).toBe(ErrorCode.INTERNAL_ERROR);
        expect(createPlaudClient).toHaveBeenCalledTimes(1);

        const set = vi.fn(() => ({ where: () => Promise.resolve() }));
        (db.update as Mock).mockReturnValue({ set });
        answer({ data_file_list: [] });
        await vi.advanceTimersByTimeAsync(0);
        expect(set).toHaveBeenLastCalledWith({
            lastSyncErrorCode: null,
            lastSyncErrorAt: null,
        });
        expect(usersWithStuckSync()).not.toContain("late-user");
        const third = await syncRecordingsForUser("late-user");
        expect(third.errors).toEqual([]);
        expect(createPlaudClient).toHaveBeenCalledTimes(2);
    });

    it("leaves a long sync that keeps moving alone", async () => {
        vi.useFakeTimers();
        stubDatabase([]);
        let pages = 0;
        const page = () =>
            Array.from({ length: 50 }, (_, i) => ({
                id: `r${pages}-${i}`,
                version_ms: 1,
            }));
        (createPlaudClient as Mock).mockResolvedValue(
            client(
                () =>
                    new Promise((resolve) => {
                        pages++;
                        setTimeout(
                            () => resolve({ data_file_list: page() }),
                            15 * MINUTE,
                        );
                    }),
            ),
        );

        const run = syncRecordingsForUser("busy-user");
        await vi.advanceTimersByTimeAsync(31 * MINUTE);
        const result = await run;
        expect(pages).toBe(2);
        expect(result.errorCode).toBeUndefined();
        expect(error.mock.calls.flat().join("\n")).not.toContain("stuck");
    });
});

it("logs a recording that failed without what Plaud answered", async () => {
    stubDatabase([]);
    (createPlaudClient as Mock).mockResolvedValue({
        getRecordings: async () => ({
            data_file_list: [{ id: "file-1", version_ms: 1 }],
        }),
        downloadRecording: () =>
            Promise.reject(
                new AppError(
                    ErrorCode.PLAUD_API_ERROR,
                    "A private title",
                    400,
                    { plaudStatus: 404, bodySnippet: "A private title" },
                ),
            ),
    });

    await syncRecordingsForUser("one-failure");

    const logged = inspect(error.mock.calls, { depth: null });
    expect(logged).toContain("file-1:");
    expect(logged).toContain("PLAUD_API_ERROR plaudStatus=404");
    expect(logged).not.toContain("private title");
});

describe("a request to Plaud", () => {
    let server: Server;
    let base: string;

    beforeAll(async () => {
        server = createServer((request, response) => {
            if (request.url === "/no-answer") return;
            response.writeHead(200, { "Content-Length": "1000" });
            response.write("{");
        });
        await new Promise<void>((resolve) =>
            server.listen(0, "127.0.0.1", resolve),
        );
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(() => {
        server.closeAllConnections();
        server.close();
    });

    it("gives up when no answer comes", async () => {
        await expect(
            plaudFetch(`${base}/no-answer`, {
                signal: AbortSignal.timeout(100),
            }),
        ).rejects.toMatchObject({ name: "TimeoutError" });
    });

    it("gives up when the body stops arriving", async () => {
        const response = await plaudFetch(`${base}/half-a-body`, {
            signal: AbortSignal.timeout(200),
        });
        await expect(response.arrayBuffer()).rejects.toMatchObject({
            name: "TimeoutError",
        });
    });

    it("reports a body that stopped arriving as a timeout", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async (url: string) =>
                url.endsWith("/device/list")
                    ? new Response(
                          new ReadableStream({
                              start: (body) =>
                                  body.error(
                                      new DOMException("late", "TimeoutError"),
                                  ),
                          }),
                      )
                    : new Response("{}", { status: 403 }),
            ),
        );
        const failure = await new PlaudClient("token")
            .listDevices()
            .catch((reason) => reason);
        expect(describeErrorForLog(failure)).toContain("reason=timeout");
    });

    it("downloads audio as long as it keeps arriving, and gives up once it stops", async () => {
        vi.useFakeTimers();
        const chunks = 20;
        let silent = false;
        vi.stubGlobal(
            "fetch",
            vi.fn(async (url: string, init?: RequestInit) => {
                if (url.includes("/file/temp-url/"))
                    return Response.json({
                        status: 0,
                        temp_url: "https://example.com/audio",
                    });
                if (url !== "https://example.com/audio")
                    return new Response("{}", { status: 403 });
                let sent = 0;
                return new Response(
                    new ReadableStream({
                        start: (body) =>
                            init?.signal?.addEventListener("abort", () =>
                                body.error(init.signal?.reason),
                            ),
                        pull: async (body) => {
                            await new Promise((resolve) =>
                                setTimeout(resolve, silent ? 1e9 : 50_000),
                            );
                            body.enqueue(new Uint8Array(10));
                            if (++sent === chunks) body.close();
                        },
                    }),
                );
            }),
        );
        const onActivity = vi.fn();
        const plaud = new PlaudClient("token", undefined, null, { onActivity });

        const slow = plaud.downloadRecording("slow", false);
        await vi.advanceTimersByTimeAsync(chunks * 50_000);
        expect((await slow).length).toBe(chunks * 10);
        expect(onActivity.mock.calls.length).toBeGreaterThanOrEqual(chunks);

        silent = true;
        const stopped = plaud
            .downloadRecording("silent", false)
            .catch((reason) => reason);
        await vi.advanceTimersByTimeAsync(70_000);
        expect(describeErrorForLog(await stopped)).toBe(
            "PLAUD_UPSTREAM_ERROR reason=timeout",
        );
    });

    it("says in the log that it timed out", async () => {
        const fetchMock = vi
            .fn()
            .mockRejectedValue(new DOMException("timed out", "TimeoutError"));
        vi.stubGlobal("fetch", fetchMock);
        const failure = await new PlaudClient("token")
            .listDevices()
            .catch((reason) => reason);
        expect(describeErrorForLog(failure)).toBe(
            "PLAUD_UPSTREAM_ERROR reason=timeout",
        );
        expect(warn).toHaveBeenCalledWith(
            expect.stringMatching(
                /workspace token mint failed, .*INTERNAL_ERROR error=TimeoutError/,
            ),
        );
    });

    it("does not wait out a rate limit longer than a minute", async () => {
        const fetchMock = vi.fn(async (url: string) =>
            url.endsWith("/device/list")
                ? new Response("{}", {
                      status: 429,
                      headers: { "Retry-After": "86400" },
                  })
                : new Response("{}", { status: 403 }),
        );
        vi.stubGlobal("fetch", fetchMock);
        await expect(
            new PlaudClient("token").listDevices(),
        ).rejects.toMatchObject({
            code: ErrorCode.PLAUD_RATE_LIMITED,
            details: { retryAfter: 86_400 },
        });
        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining("plaudStatus=403"),
        );
    });
});

it("gives up an upload that S3 storage never answers", async () => {
    vi.useFakeTimers();
    vi.spyOn(S3Client.prototype, "send").mockImplementation(never);
    const upload = s3()
        .uploadStream("key", Readable.from([Buffer.from("audio")]), "audio/ogg")
        .catch((reason) => reason);
    await vi.advanceTimersByTimeAsync(16 * MINUTE);
    expect(await upload).toBeInstanceOf(Error);
});

it("lets a large upload take long while its parts keep finishing", async () => {
    vi.useFakeTimers();
    let parts = 0;
    vi.spyOn(S3Client.prototype, "send").mockImplementation((async (
        command: object,
    ) => {
        if (command instanceof CreateMultipartUploadCommand)
            return { UploadId: "upload" };
        if (command instanceof UploadPartCommand) {
            const wait = 10 * MINUTE * (1 + Math.floor(parts++ / 4));
            await new Promise((resolve) =>
                setTimeout(resolve, wait - Date.now() + startedAt),
            );
            return { ETag: "part" };
        }
        return {};
    }) as never);
    const startedAt = Date.now();
    const audio = Array.from({ length: 12 }, () =>
        Buffer.alloc(5 * 1024 * 1024),
    );
    const upload = s3().uploadStream("key", Readable.from(audio), "audio/ogg");
    await vi.advanceTimersByTimeAsync(40 * MINUTE);
    expect(await upload).toBe("key");
    expect(parts).toBeGreaterThanOrEqual(12);
});

it("keeps messages and response text out of the log", () => {
    const failure = new AppError(
        ErrorCode.PLAUD_API_ERROR,
        "A private title",
        400,
        { plaudStatus: 409, bodySnippet: "https://example.com/?signature=x" },
    );
    expect(describeErrorForLog(failure)).toBe(
        "PLAUD_API_ERROR plaudStatus=409",
    );
});
