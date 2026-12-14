import { execFileSync } from "node:child_process";
import { createCipheriv, createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, sql } from "drizzle-orm";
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
import { GET as readImage } from "@/app/api/recordings/[id]/screenshots/[screenshotId]/route";
import { POST as rebindRoute } from "@/app/api/settings/recorder/rebind/route";
import { PUT as putChunk } from "@/app/api/v1/recording-sessions/[id]/chunks/[index]/route";
import { POST as completeRoute } from "@/app/api/v1/recording-sessions/[id]/complete/route";
import {
    DELETE as abortRoute,
    GET as getStatus,
} from "@/app/api/v1/recording-sessions/[id]/route";
import { PUT as putScreenshot } from "@/app/api/v1/recording-sessions/[id]/screenshots/[shotId]/route";
import { claimDueJobs } from "@/db/queries/async-jobs";
import { deleteUser } from "@/db/queries/billing";
import {
    authorizeScreenshotDispatch,
    getReadableScreenshot,
    reapExpiredScreenshotUploads,
    reserveScreenshot,
    settleScreenshotUpload,
} from "@/db/queries/recording-screenshots";
import {
    claimStorageDeletions,
    queueStorageDeletionInTx,
    settleStorageDeletion,
} from "@/db/queries/storage-deletions";
import {
    apiKeys,
    asyncJobs,
    chatterItems,
    itemProcessing,
    itemShares,
    meetingAgendas,
    recordingCaptureKeys,
    recordingFolderAssignments,
    recordingFolders,
    recordingScreenshots,
    recordingSessionChunks,
    recordingSessions,
    recordings,
    storageDeletions,
    users,
} from "@/db/schema";
import { hashApiKey } from "@/lib/auth-request";
import { decryptBuffer, encryptBuffer } from "@/lib/encryption";
import { encryptText } from "@/lib/encryption/fields";
import { runStorageDeletionSweep } from "@/lib/jobs/storage-deletion-sweep";
import * as finalizeJob from "@/lib/recording-sessions/finalize-job";
import { recordingSessionFinalizeJobHandler } from "@/lib/recording-sessions/finalize-job-handler";
import {
    markRecordingSessionCompleted,
    markRecordingSessionFailed,
    publishRecordingSessionInTx,
} from "@/lib/recording-sessions/finalize-publication";
import {
    MAX_SCREENSHOT_BYTES,
    MAX_SESSION_SCREENSHOT_BYTES,
    SCREENSHOT_RESERVATION_MS,
} from "@/lib/recording-sessions/screenshot-config";
import {
    screenshotContentDigest,
    screenshotManifestDigest,
    screenshotStorageAad,
} from "@/lib/recording-sessions/screenshot-crypto";
import {
    createRecordingSession,
    replaceRecordingSession,
} from "@/lib/recording-sessions/store";
import { requireRecordingAccess } from "@/lib/sharing/access";
import { StorageObjectMissingError } from "@/lib/storage/errors";
import { LocalStorage } from "@/lib/storage/local-storage";
import * as saveAudio from "@/lib/uploads/save-uploaded-audio-file";
import {
    FIRST_SHOT,
    jpegHeader,
    SECOND_SHOT,
    screenshotRequest,
    shotMetadata,
    THIRD_SHOT,
} from "@/tests/fixtures/recorder-screenshot";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestDatabase,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const state = vi.hoisted(() => ({
    db: null as TestDatabase | null,
    local: null as LocalStorage | null,
    viewer: "",
    enabled: true,
    org: null as string | null,
    env: {
        AUTHZ_MODE: "local",
        IDENTITY_PROVIDER: "local",
        IS_HOSTED: false,
        BETTER_AUTH_SECRET: "example-lookup-secret",
        ENCRYPTION_KEY: "01".repeat(32),
        DEFAULT_STORAGE_TYPE: "local",
        APP_URL: "https://example.test",
    },
}));
vi.mock("@/db", () => ({
    db: new Proxy(
        {},
        {
            get(_, name: keyof TestDatabase) {
                if (!state.db) throw new Error("Missing scratch database");
                const value = state.db[name];
                return typeof value === "function"
                    ? value.bind(state.db)
                    : value;
            },
        },
    ),
    sqlClient: null,
}));
vi.mock("@/lib/env", () => ({ env: state.env }));
vi.mock("@/lib/recording-sessions/screenshot-config", async (original) => {
    const actual = await original<Record<string, unknown>>();
    return {
        ...actual,
        get RECORDING_SCREENSHOTS_ENABLED() {
            return state.enabled;
        },
    };
});
vi.mock("@/lib/auth", () => ({ auth: {} }));
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: async () => ({ user: { id: state.viewer } }),
}));
vi.mock("@/lib/org/config", () => ({
    getOrgUserId: async () => state.org,
    isOrgScopeEnabled: () => Boolean(state.org),
    isOrgScopeVisible: () => Boolean(state.org),
    isOrgAccount: async (id: string) => id === state.org,
    assertNotOrgAccount: async () => {},
    assertOrgScopeWritable: () => {},
}));
vi.mock("@/lib/v1/rate-limit", () => ({
    enforceV1AuthenticatedRateLimit: async () => null,
    enforceV1IpRateLimit: async () => null,
}));
vi.mock("@/lib/storage/factory", () => ({
    createStorageProvider: () => state.local,
    createUserStorageProvider: async () => state.local,
}));
vi.mock("@/lib/posthog-server", () => ({
    captureServerException: vi.fn(),
    captureServerEvent: vi.fn(),
}));
vi.mock("@/lib/recordings/storage-reconciliation-job", () => ({
    enqueueStorageReconciliationJob: vi.fn(async () => ({ created: true })),
}));
vi.mock("@/lib/recording-sessions/finalize-job", async (original) => {
    const actual = await original<typeof finalizeJob>();
    return {
        ...actual,
        enqueueRecordingSessionFinalize: vi.fn(
            actual.enqueueRecordingSessionFinalize,
        ),
    };
});
vi.mock("@/lib/uploads/save-uploaded-audio-file", async (original) => {
    const actual = await original<typeof saveAudio>();
    return {
        ...actual,
        saveUploadedAudioFile: vi.fn(actual.saveUploadedAudioFile),
    };
});

const databaseUrl = getTestDatabaseUrl();
const hasFfmpeg = ["ffmpeg", "ffprobe"].every((program) => {
    try {
        execFileSync(program, ["-version"], { stdio: "ignore" });
        return true;
    } catch {
        return false;
    }
});
const finalizeKind = finalizeJob.RECORDING_SESSION_FINALIZE_JOB_KIND;
type Capture = {
    userId: string;
    apiKeyId: string;
    token: string;
    session: typeof recordingSessions.$inferSelect;
    key: Buffer;
};

describe.skipIf(!databaseUrl)(
    "meeting screenshots on migrated PostgreSQL",
    () => {
        let database: TestPostgresDatabase;
        let directory: string;
        let storage: LocalStorage;

        beforeAll(async () => {
            database = await createMigratedTestDatabase(
                databaseUrl ?? "",
                "meeting_screenshots",
            );
            state.db = database.db;
            directory = await mkdtemp(
                join(tmpdir(), "meeting-screenshot-tests-"),
            );
        }, 120_000);

        beforeEach(async () => {
            await database.db.delete(storageDeletions);
            await database.db.delete(users);
            storage = new LocalStorage(directory);
            state.local = storage;
            state.enabled = true;
            state.org = null;
            state.env.IS_HOSTED = false;
        });

        afterEach(() => {
            vi.restoreAllMocks();
            vi.useRealTimers();
        });

        afterAll(async () => {
            await database?.dispose();
            if (directory)
                await rm(directory, { recursive: true, force: true });
        }, 30_000);

        async function addOwner(userId: string, role: "user" | "org" = "user") {
            await database.db.insert(users).values({
                id: userId,
                email: `${userId}@example.test`,
                role,
                plan: "hosted_pro",
            });
        }

        async function addCredential(userId: string, apiKeyId: string) {
            const token = `op_example-${apiKeyId}`;
            await database.db.insert(apiKeys).values({
                id: apiKeyId,
                userId,
                name: "Test recorder",
                keyHash: hashApiKey(token),
                keyPrefix: "op_",
                source: "recorder",
                scopes: ["recordings:write"],
            });
            return token;
        }

        async function start(
            userId = "owner",
            reuse?: Capture,
        ): Promise<Capture> {
            if (!reuse) await addOwner(userId);
            const apiKeyId = reuse?.apiKeyId ?? `${userId}-key`;
            const token =
                reuse?.token ?? (await addCredential(userId, apiKeyId));
            const { session, key } = await createRecordingSession({
                userId,
                apiKeyId,
                clientRecordingId: randomUUID(),
                mimeType: "audio/webm",
                metadata: { channelLayout: ["mic"] },
                startedAt: new Date(),
                noticeAcknowledgedAt: null,
                folderId: null,
            });
            return {
                session,
                key: Buffer.from(key, "base64"),
                userId,
                apiKeyId,
                token,
            };
        }

        function binding(capture: Capture) {
            return {
                userId: capture.userId,
                apiKeyId: capture.apiKeyId,
                sessionId: capture.session.id,
                clientRecordingId: capture.session.clientRecordingId,
                captureKeyId: capture.session.captureKeyId,
                captureKey: capture.key,
            };
        }

        function request(capture: Capture, path: string, init?: RequestInit) {
            const headers = new Headers(init?.headers);
            headers.set("Authorization", `Bearer ${capture.token}`);
            return new Request(
                `https://example.test/api/v1/recording-sessions/${capture.session.id}${path}`,
                { ...init, headers },
            );
        }

        function put(
            capture: Capture,
            shotId = FIRST_SHOT,
            offset = 7,
            image = jpegHeader(),
            token = capture.token,
        ) {
            const http = screenshotRequest(
                capture.key,
                capture.session.clientRecordingId,
                shotMetadata(shotId, offset),
                image,
            );
            http.headers.set("Authorization", `Bearer ${token}`);
            return putScreenshot(http, {
                params: Promise.resolve({ id: capture.session.id, shotId }),
            });
        }

        function complete(
            capture: Capture,
            screenshots?: string[],
            extra: Record<string, unknown> = {},
        ) {
            return completeRoute(
                request(capture, "/complete", {
                    method: "POST",
                    body: JSON.stringify({
                        chunkCount: 1,
                        screenshots,
                        ...extra,
                    }),
                }),
                { params: Promise.resolve({ id: capture.session.id }) },
            );
        }

        function status(capture: Capture) {
            return getStatus(request(capture, ""), {
                params: Promise.resolve({ id: capture.session.id }),
            });
        }

        async function addChunk(
            capture: Capture,
            index = 0,
            bytes = Buffer.from("audio"),
        ) {
            const storageKey = `${capture.userId}/test-chunks/${capture.session.id}/${index}`;
            await storage.uploadFile(storageKey, bytes, "audio/webm");
            await database.db.insert(recordingSessionChunks).values({
                sessionId: capture.session.id,
                index,
                size: bytes.length,
                sha256: createHash("sha256").update(bytes).digest("hex"),
                storageKey,
            });
        }

        async function seed(
            capture: Capture,
            count: number,
            byteSize: number,
            shotState: "staged" | "accepted" = "staged",
        ) {
            const metadata = shotMetadata();
            await database.db.insert(recordingScreenshots).values(
                Array.from({ length: count }, () => ({
                    ...metadata,
                    id: randomUUID(),
                    clientShotId: randomUUID(),
                    userId: capture.userId,
                    sessionId: capture.session.id,
                    state: shotState,
                    byteSize,
                    width: 4,
                    height: 3,
                    storageKey: `${capture.userId}/.screenshots/${randomUUID()}.enc`,
                    contentDigest: "seed",
                })),
            );
        }

        async function sessionOf(capture: Capture) {
            const [session] = await database.db
                .select()
                .from(recordingSessions)
                .where(
                    and(
                        eq(recordingSessions.id, capture.session.id),
                        eq(recordingSessions.userId, capture.userId),
                    ),
                );
            return session;
        }

        async function shots(capture: Capture) {
            return database.db
                .select()
                .from(recordingScreenshots)
                .where(
                    and(
                        eq(recordingScreenshots.userId, capture.userId),
                        eq(recordingScreenshots.sessionId, capture.session.id),
                    ),
                );
        }

        async function jobContext(capture: Capture) {
            const session = await sessionOf(capture);
            const job = (await claimDueJobs(finalizeKind, 10)).find(
                ({ id }) => id === session.jobId,
            );
            if (!job) throw new Error("Missing recorder job claim");
            return {
                session,
                userId: capture.userId,
                jobId: job.id,
                claimToken: job.claimToken,
                signal: new AbortController().signal,
                payload: { sessionId: session.id },
                attempt: 1,
                maxAttempts: 3,
                reportProgress: () => {},
            };
        }

        async function addRecording(
            capture: Capture,
            duration = 100,
            id = randomUUID(),
            fileId = `meeting-${capture.session.clientRecordingId}`,
            filesize = 1,
        ) {
            await database.db.insert(chatterItems).values({
                id,
                userId: capture.userId,
                kind: "audio",
                title: encryptText("Example recording"),
                occurredAt: new Date(),
            });
            await database.db.insert(recordings).values({
                id,
                userId: capture.userId,
                deviceSn: "test",
                plaudFileId: fileId,
                duration,
                endTime: new Date(),
                filesize,
                fileMd5: "0".repeat(32),
                storageType: "local",
                storagePath: `test/${id}.ogg`,
                plaudVersion: "1",
            });
            return id;
        }

        async function addAttachedScreenshot(
            owner: Capture,
            recordingId: string,
        ) {
            const image = jpegHeader();
            const [shot] = await database.db
                .insert(recordingScreenshots)
                .values({
                    ...shotMetadata(),
                    userId: owner.userId,
                    recordingId,
                    ordinal: 1,
                    state: "attached",
                    width: 4,
                    height: 3,
                    byteSize: image.length,
                    contentDigest: "test",
                    storageKey: `${owner.userId}/.screenshots/${randomUUID()}.enc`,
                })
                .returning();
            const ciphertext = encryptBuffer(
                image,
                screenshotStorageAad(owner.userId, shot.id),
            );
            await storage.uploadFile(
                shot.storageKey,
                ciphertext,
                "application/octet-stream",
            );
            return { shot, image, ciphertext };
        }

        function stallNextWrite() {
            const started = Promise.withResolvers<string>();
            const release = Promise.withResolvers<void>();
            const original = storage.uploadFile.bind(storage);
            const write = vi
                .spyOn(storage, "uploadFile")
                .mockImplementationOnce(async (...args) => {
                    started.resolve(args[0]);
                    await release.promise;
                    return original(...args);
                });
            return {
                started: started.promise,
                release: release.resolve,
                write,
            };
        }

        async function waitForLock(blocker: number, query?: string) {
            await vi.waitFor(
                async () => {
                    const [row] = await database.sql`
                    select exists (
                        select 1 from pg_stat_activity
                        where datname = current_database()
                        and ${blocker}::integer = any(pg_blocking_pids(pid))
                        and (${query ?? ""} = '' or query like ${`%${query ?? ""}%`})
                    ) as waiting
                `;
                    expect(row.waiting).toBe(true);
                },
                { timeout: 5000 },
            );
        }

        function audioFixture() {
            return execFileSync("ffmpeg", [
                "-nostdin",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=0.1",
                "-c:a",
                "libopus",
                "-f",
                "webm",
                "pipe:1",
            ]);
        }

        it.skipIf(!hasFfmpeg)(
            "refuses rebind after audio-only Complete while the original worker is publishing",
            async () => {
                state.enabled = false;
                const capture = await start();
                await addCredential(capture.userId, "replacement-key");
                await addChunk(capture, 0, audioFixture());
                state.viewer = capture.userId;
                const keyLocked = Promise.withResolvers<number>();
                const releaseKey = Promise.withResolvers<void>();
                const keyLock = database.db.transaction(async (tx) => {
                    await tx
                        .select({ id: apiKeys.id })
                        .from(apiKeys)
                        .where(eq(apiKeys.id, "replacement-key"))
                        .for("update");
                    const [row] = await tx.execute<{ pid: number }>(
                        sql`select pg_backend_pid() as pid`,
                    );
                    keyLocked.resolve(row.pid);
                    await releaseKey.promise;
                });
                const blocker = await keyLocked.promise;
                const rebind = rebindRoute(
                    new Request(
                        "https://example.test/api/settings/recorder/rebind",
                        {
                            method: "POST",
                            body: JSON.stringify({
                                clientRecordingId:
                                    capture.session.clientRecordingId,
                                apiKeyId: "replacement-key",
                            }),
                        },
                    ),
                );
                const reachedSave = Promise.withResolvers<void>();
                const releaseSave = Promise.withResolvers<void>();
                const save = vi.mocked(saveAudio.saveUploadedAudioFile);
                const original = save.getMockImplementation();
                if (!original) throw new Error("Missing audio save");
                save.mockImplementationOnce(async (input) => {
                    reachedSave.resolve();
                    await releaseSave.promise;
                    return original(input);
                });
                let work:
                    | ReturnType<typeof recordingSessionFinalizeJobHandler.run>
                    | undefined;
                try {
                    await waitForLock(blocker);
                    expect((await complete(capture)).status).toBe(202);
                    const context = await jobContext(capture);
                    work = recordingSessionFinalizeJobHandler.run(context);
                    void work.catch(() => {});
                    await reachedSave.promise;
                    releaseKey.resolve();
                    await keyLock;
                    const rebound = await rebind;
                    releaseSave.resolve();
                    const result = await work;
                    expect(rebound.status).toBe(409);
                    expect(result).toHaveProperty("recordingId");
                    expect(await sessionOf(capture)).toMatchObject({
                        status: "completed",
                        apiKeyId: capture.apiKeyId,
                        screenshotManifestDigest: null,
                    });
                } finally {
                    releaseKey.resolve();
                    releaseSave.resolve();
                    await Promise.allSettled([keyLock, rebind, work]);
                }
            },
            20_000,
        );

        it.skipIf(!hasFfmpeg)(
            "finishes replacement audio after a delayed DELETE of the original session",
            async () => {
                state.enabled = false;
                const original = await start();
                await database.db
                    .update(recordingSessions)
                    .set({ status: "failed" })
                    .where(eq(recordingSessions.id, original.session.id));
                const { session } = await replaceRecordingSession(
                    binding(original),
                );
                const replacement = { ...original, session };
                await addChunk(replacement, 0, audioFixture());
                expect((await complete(replacement)).status).toBe(202);
                const deleted = await abortRoute(
                    request(original, "", { method: "DELETE" }),
                    {
                        params: Promise.resolve({ id: original.session.id }),
                    },
                );
                expect(deleted.status).toBe(200);
                const context = await jobContext(replacement);
                const result =
                    await recordingSessionFinalizeJobHandler.run(context);
                expect(result).toHaveProperty("recordingId");
                expect(await sessionOf(replacement)).toMatchObject({
                    status: "completed",
                    screenshotManifestDigest: null,
                });
            },
            20_000,
        );

        it("enforces state, parent, ordinal and receipt checks in SQL", async () => {
            const capture = await start();
            const recordingId = await addRecording(capture);
            const base = {
                ...shotMetadata(),
                userId: capture.userId,
                width: 4,
                height: 3,
                byteSize: 1,
                contentDigest: "test",
                storageKey: "test/shot",
            };
            for (const patch of [
                { state: "staged" },
                { state: "uploading", recordingId },
                {
                    state: "accepted",
                    sessionId: capture.session.id,
                    recordingId,
                },
                { state: "staged", sessionId: capture.session.id, ordinal: 1 },
                { state: "attached", recordingId },
                { state: "attached", recordingId, ordinal: 0 },
                { state: "attached", recordingId, ordinal: -1 },
                {
                    state: "attached",
                    sessionId: capture.session.id,
                    ordinal: 1,
                },
                {
                    state: "attached",
                    recordingId,
                    sessionId: capture.session.id,
                    ordinal: 1,
                },
            ] satisfies Partial<typeof recordingScreenshots.$inferInsert>[]) {
                await expect(
                    database.db
                        .insert(recordingScreenshots)
                        .values({ ...base, ...patch }),
                ).rejects.toMatchObject({ cause: { code: "23514" } });
            }
            await expect(
                database.db
                    .update(recordingSessions)
                    .set({
                        screenshotManifestDigest: "digest",
                        screenshotsAccepted: 1,
                        screenshotsAttached: 1,
                    })
                    .where(eq(recordingSessions.id, capture.session.id)),
            ).rejects.toMatchObject({ cause: { code: "23514" } });
        });

        it("rejects a screenshot MIME type outside JPEG and WebP in PostgreSQL", async () => {
            const capture = await start();
            const { shot } = await addAttachedScreenshot(
                capture,
                await addRecording(capture),
            );
            const owned = and(
                eq(recordingScreenshots.userId, capture.userId),
                eq(recordingScreenshots.id, shot.id),
            );
            await expect(
                database.db
                    .update(recordingScreenshots)
                    .set({ mimeType: sql`${"image/png"}` })
                    .where(owned),
            ).rejects.toMatchObject({
                cause: {
                    code: "23514",
                    constraint_name: "recording_screenshots_mime_type_check",
                },
            });
            await expect(
                database.db
                    .update(recordingScreenshots)
                    .set({ mimeType: "image/webp" })
                    .where(owned),
            ).resolves.toBeDefined();
        });

        it("rejects foreign owners and keys, elects one writer, and returns idempotent retries at the count limit", async () => {
            const owner = await start();
            const other = await start("other");
            const differentKey = await addCredential(
                owner.userId,
                "different-key",
            );
            expect(
                (await put(owner, FIRST_SHOT, 7, jpegHeader(), other.token))
                    .status,
            ).toBe(404);
            expect(
                (await put(owner, FIRST_SHOT, 7, jpegHeader(), differentKey))
                    .status,
            ).toBe(403);
            await seed(owner, 99, 1);
            const stall = stallNextWrite();
            const first = put(owner);
            try {
                const storageKey = await stall.started;
                expect(await shots(owner)).toContainEqual(
                    expect.objectContaining({ state: "uploading", storageKey }),
                );
                expect(
                    await database.db.select().from(storageDeletions),
                ).toContainEqual(
                    expect.objectContaining({
                        state: "writing",
                        storageKey,
                        dispatchDeadline: expect.any(Date),
                    }),
                );
                const waiting = await put(owner);
                expect(waiting.status).toBe(503);
                expect(waiting.headers.has("retry-after")).toBe(true);
                expect((await put(owner, SECOND_SHOT)).status).toBe(413);
                expect(
                    (await (await status(owner)).json()).received_screenshots,
                ).not.toContain(FIRST_SHOT);
            } finally {
                stall.release();
            }
            expect((await first).status).toBe(201);
            expect((await put(owner)).status).toBe(200);
            expect((await put(owner, FIRST_SHOT, 8)).status).toBe(409);
            expect(
                (await put(owner, FIRST_SHOT, 7, jpegHeader(5))).status,
            ).toBe(409);
            expect(stall.write).toHaveBeenCalledOnce();
            expect(await database.db.select().from(storageDeletions)).toEqual(
                [],
            );
        });

        it("renews an active capture key at promotion and accepts the next shot past its old expiry", async () => {
            const capture = await start();
            vi.useFakeTimers({ toFake: ["Date"] });
            const now = new Date();
            const oldExpiry = new Date(now.getTime() + 1000);
            await database.db
                .update(recordingCaptureKeys)
                .set({ expiresAt: oldExpiry })
                .where(
                    eq(recordingCaptureKeys.id, capture.session.captureKeyId),
                );
            expect((await put(capture)).status).toBe(201);
            const [key] = await database.db
                .select()
                .from(recordingCaptureKeys)
                .where(
                    eq(recordingCaptureKeys.id, capture.session.captureKeyId),
                );
            expect(key.expiresAt.getTime()).toBe(
                now.getTime() + 30 * 24 * 60 * 60 * 1000,
            );
            vi.setSystemTime(new Date(oldExpiry.getTime() + 1));
            expect((await put(capture, SECOND_SHOT)).status).toBe(201);
        });

        it.each([
            "revocation",
            "retirement",
            "account cascade",
        ])("refuses promotion after %s and preserves deletion", async (change) => {
            const capture = await start();
            const stall = stallNextWrite();
            const upload = put(capture);
            let key = "";
            try {
                key = await stall.started;
                if (change === "revocation")
                    await database.db
                        .update(apiKeys)
                        .set({ revokedAt: new Date() })
                        .where(eq(apiKeys.id, capture.apiKeyId));
                if (change === "retirement")
                    await database.db
                        .update(recordingCaptureKeys)
                        .set({ status: "expired", encryptedKey: null })
                        .where(
                            eq(
                                recordingCaptureKeys.id,
                                capture.session.captureKeyId,
                            ),
                        );
                if (change === "account cascade") {
                    expect(await deleteUser(capture.userId)).toBe(true);
                    expect(
                        await database.db.select().from(storageDeletions),
                    ).toMatchObject([
                        {
                            storageKey: key,
                            state: "uncertain",
                            dispatchDeadline: expect.any(Date),
                        },
                    ]);
                    expect(await storage.exists(key)).toBe(false);
                }
            } finally {
                stall.release();
            }
            expect((await upload).status).toBe(
                change === "retirement" ? 410 : 401,
            );
            expect(await shots(capture)).toEqual([]);
            expect(
                await database.db.select().from(storageDeletions),
            ).toMatchObject([{ storageKey: key, state: "delete" }]);
            expect(await storage.exists(key)).toBe(true);
            expect((await runStorageDeletionSweep()).deleted).toBe(1);
            expect(await storage.exists(key)).toBe(false);
        });

        it("queues every screenshot state before hosted account deletion and drains the surviving ledger", async () => {
            state.env.IS_HOSTED = true;
            const owner = await start();
            const acceptedCapture = await start(owner.userId, owner);
            const other = await start("other");

            expect((await put(owner)).status).toBe(201);
            const [staged] = await shots(owner);
            expect((await put(acceptedCapture)).status).toBe(201);
            await addChunk(acceptedCapture);
            expect((await complete(acceptedCapture, [FIRST_SHOT])).status).toBe(
                202,
            );
            const [accepted] = await shots(acceptedCapture);
            const { shot: attached } = await addAttachedScreenshot(
                owner,
                await addRecording(owner),
            );

            const image = jpegHeader();
            const reserve = (id: string) =>
                reserveScreenshot(binding(owner), {
                    ...shotMetadata(id),
                    byteSize: image.length,
                    width: 4,
                    height: 3,
                    contentDigest: screenshotContentDigest(
                        owner.userId,
                        id,
                        image,
                    ),
                });
            const reserved = await reserve(SECOND_SHOT);
            const writing = await reserve(THIRD_SHOT);
            if (reserved.duplicate || writing.duplicate)
                throw new Error("Missing test reservations");
            const dispatchDeadline = await authorizeScreenshotDispatch(
                binding(owner),
                writing.shot,
            );
            await storage.uploadFile(
                writing.shot.storageKey,
                encryptBuffer(
                    image,
                    screenshotStorageAad(owner.userId, writing.shot.id),
                ),
                "application/octet-stream",
            );
            await database.db
                .update(storageDeletions)
                .set({
                    attempts: 2,
                    nextAttemptAt: dispatchDeadline,
                    claimToken: "example-stale-claim",
                    leaseExpiresAt: dispatchDeadline,
                })
                .where(
                    and(
                        eq(storageDeletions.ownerId, owner.userId),
                        eq(
                            storageDeletions.storageKey,
                            writing.shot.storageKey,
                        ),
                    ),
                );

            expect((await put(other)).status).toBe(201);
            const [otherShot] = await shots(other);
            expect(
                await deleteUser(owner.userId, { onlyIfDeletionDue: true }),
            ).toBe(false);
            expect(
                await database.db
                    .select()
                    .from(recordingScreenshots)
                    .where(eq(recordingScreenshots.userId, owner.userId)),
            ).toHaveLength(5);
            await database.db
                .update(users)
                .set({
                    accountDeletionScheduledAt: new Date(Date.now() - 1000),
                })
                .where(eq(users.id, owner.userId));
            expect(
                await deleteUser(owner.userId, { onlyIfDeletionDue: true }),
            ).toBe(true);
            expect(
                await database.db
                    .select()
                    .from(users)
                    .where(eq(users.id, owner.userId)),
            ).toEqual([]);
            expect(
                await database.db
                    .select()
                    .from(recordingScreenshots)
                    .where(eq(recordingScreenshots.userId, owner.userId)),
            ).toEqual([]);
            const deletions = await database.db.select().from(storageDeletions);
            expect(deletions).toHaveLength(5);
            for (const ownedShot of [
                staged,
                accepted,
                attached,
                reserved.shot,
            ]) {
                expect(deletions).toContainEqual(
                    expect.objectContaining({
                        storageKey: ownedShot.storageKey,
                        state: "delete",
                        ownerId: owner.userId,
                        reason: "account-deleted",
                    }),
                );
            }
            expect(deletions).toContainEqual(
                expect.objectContaining({
                    storageKey: writing.shot.storageKey,
                    state: "uncertain",
                    dispatchDeadline,
                    attempts: 0,
                    claimToken: null,
                    leaseExpiresAt: null,
                    ownerId: owner.userId,
                }),
            );
            vi.useFakeTimers({ toFake: ["Date"] });
            vi.setSystemTime(
                new Date(dispatchDeadline.getTime() + 60 * 60 * 1000 + 1),
            );
            expect((await runStorageDeletionSweep()).deleted).toBe(4);
            expect((await runStorageDeletionSweep()).deleted).toBe(1);
            expect(await database.db.select().from(storageDeletions)).toEqual(
                [],
            );
            for (const deletion of deletions)
                expect(await storage.exists(deletion.storageKey)).toBe(false);
            expect(await storage.exists(otherShot.storageKey)).toBe(true);
            expect(await shots(other)).toMatchObject([
                { id: otherShot.id, state: "staged" },
            ]);
        });

        it("reserves bytes across sessions atomically and leaves the hosted audio budget available", async () => {
            state.env.IS_HOSTED = true;
            const first = await start();
            const second = await start(first.userId, first);
            const third = await start(first.userId, first);
            const fourth = await start(first.userId, first);
            const other = await start("other");
            await seed(first, 21, MAX_SCREENSHOT_BYTES, "accepted");
            await seed(second, 20, MAX_SCREENSHOT_BYTES);
            await seed(second, 1, 2 * 1024 ** 2);
            const maxImage = jpegHeader(2560, 2560, MAX_SCREENSHOT_BYTES);
            const quota = await Promise.all([
                put(third, FIRST_SHOT, 7, maxImage),
                put(fourth, FIRST_SHOT, 7, maxImage),
            ]);
            expect(quota.map((response) => response.status).sort()).toEqual([
                201, 413,
            ]);
            expect((await put(second, SECOND_SHOT, 7, maxImage)).status).toBe(
                413,
            );
            expect((await put(other, FIRST_SHOT, 7, maxImage)).status).toBe(
                201,
            );

            const audio = Buffer.from("small audio prefix");
            let remaining = 50 * 1024 ** 3 - audio.length;
            while (remaining > 0) {
                const size = Math.min(remaining, 2147483647);
                await addRecording(
                    first,
                    100,
                    randomUUID(),
                    randomUUID(),
                    size,
                );
                remaining -= size;
            }
            const nonce = Buffer.alloc(12);
            const cipher = createCipheriv("aes-256-gcm", first.key, nonce);
            cipher.setAAD(
                Buffer.from(
                    `chatterbox-recorder-v1:${first.session.clientRecordingId}:0`,
                ),
            );
            const encrypted = Buffer.concat([
                cipher.update(audio),
                cipher.final(),
            ]);
            const envelope = Buffer.concat([
                Buffer.from([1]),
                nonce,
                encrypted,
                cipher.getAuthTag(),
            ]);
            const chunk = await putChunk(
                request(first, "/chunks/0", {
                    method: "PUT",
                    body: new Uint8Array(envelope),
                    headers: {
                        "X-Chunk-SHA256": createHash("sha256")
                            .update(envelope)
                            .digest("hex"),
                    },
                }),
                {
                    params: Promise.resolve({
                        id: first.session.id,
                        index: "0",
                    }),
                },
            );
            expect(chunk.status).toBe(201);
        });

        it("reports missing staged IDs, then freezes once and replays the durable receipt and job ID", async () => {
            const capture = await start();
            await addChunk(capture);
            expect((await put(capture, SECOND_SHOT)).status).toBe(201);
            const stall = stallNextWrite();
            const inFlight = put(capture);
            try {
                await stall.started;
                const missing = await complete(capture, [
                    SECOND_SHOT,
                    FIRST_SHOT,
                    THIRD_SHOT,
                ]);
                expect(missing.status).toBe(422);
                expect(await missing.json()).toMatchObject({
                    code: "SCREENSHOTS_MISSING",
                    details: { missing: [FIRST_SHOT, THIRD_SHOT] },
                });
                expect(await sessionOf(capture)).toMatchObject({
                    status: "open",
                    screenshotManifestDigest: null,
                    jobId: null,
                });
                expect(await database.db.select().from(asyncJobs)).toEqual([]);
                expect(
                    await database.db.select().from(storageDeletions),
                ).toMatchObject([{ state: "writing" }]);
            } finally {
                stall.release();
            }
            expect((await inFlight).status).toBe(201);
            const results = await Promise.all([
                complete(capture, [SECOND_SHOT, FIRST_SHOT]),
                complete(capture, [FIRST_SHOT, SECOND_SHOT]),
            ]);
            expect(results.map(({ status }) => status).sort()).toEqual([
                200, 202,
            ]);
            const payloads = await Promise.all(
                results.map((result) => result.json()),
            );
            const digest = screenshotManifestDigest([FIRST_SHOT, SECOND_SHOT]);
            const [job] = await database.db.select().from(asyncJobs);
            expect(job).toMatchObject({
                priority: 5,
                maxAttempts: 3,
                payload: { sessionId: capture.session.id },
            });
            for (const payload of payloads)
                expect(payload).toMatchObject({
                    job_id: job.id,
                    screenshots: { digest, accepted: 2 },
                });
            expect(
                (await complete(capture, [FIRST_SHOT, THIRD_SHOT])).status,
            ).toBe(409);
            expect((await complete(capture)).status).toBe(200);
            const response = await status(capture);
            expect(response.headers.get("cache-control")).toBe(
                "private, no-store",
            );
            expect(await response.json()).toMatchObject({
                received_screenshots: [FIRST_SHOT, SECOND_SHOT],
                screenshots: { digest, accepted: 2 },
            });
        });

        it.each([
            { manifest: undefined },
            { manifest: [] as string[] },
        ])("omits unselected shots and refuses a late write for manifest $manifest", async ({
            manifest,
        }) => {
            const capture = await start();
            await addChunk(capture);
            await put(capture, SECOND_SHOT);
            const stall = stallNextWrite();
            const pending = put(capture);
            try {
                await stall.started;
                const response = await complete(capture, manifest);
                expect(response.status).toBe(202);
                const body = await response.json();
                if (manifest === undefined)
                    expect(body).not.toHaveProperty("screenshots");
                else
                    expect(body.screenshots).toEqual({
                        digest: screenshotManifestDigest([]),
                        accepted: 0,
                    });
                expect(await shots(capture)).toEqual([]);
                expect(
                    await database.db.select().from(storageDeletions),
                ).toEqual(
                    expect.arrayContaining([
                        expect.objectContaining({ state: "uncertain" }),
                        expect.objectContaining({ state: "delete" }),
                    ]),
                );
            } finally {
                stall.release();
            }
            expect((await pending).status).toBe(409);
            expect((await complete(capture, [])).status).toBe(
                manifest === undefined ? 409 : 200,
            );
            expect(
                await database.db.select().from(storageDeletions),
            ).toMatchObject([{ state: "delete" }, { state: "delete" }]);
        });

        it("commits exactly one job and receipt when concurrent Completes propose conflicting manifests", async () => {
            const capture = await start();
            await addChunk(capture);
            await put(capture, FIRST_SHOT);
            await put(capture, SECOND_SHOT);
            const staged = Promise.withResolvers<number>();
            const release = Promise.withResolvers<void>();
            const enqueue = vi.mocked(
                finalizeJob.enqueueRecordingSessionFinalize,
            );
            const original = enqueue.getMockImplementation();
            if (!original) throw new Error("Missing real enqueue");
            enqueue.mockImplementationOnce(async (input, tx) => {
                const result = await original(input, tx);
                const [row] = await tx.execute<{ pid: number }>(
                    sql`select pg_backend_pid() as pid`,
                );
                staged.resolve(row.pid);
                await release.promise;
                return result;
            });
            const winner = complete(capture, [FIRST_SHOT]);
            let loser: Promise<Response> | undefined;
            try {
                const blocker = await Promise.race([
                    staged.promise,
                    winner.then(() => {
                        throw new Error(
                            "Complete left its transaction before the barrier",
                        );
                    }),
                ]);
                loser = complete(capture, [SECOND_SHOT]);
                await waitForLock(blocker, "recording_sessions");
            } finally {
                release.resolve();
            }
            const accepted = await winner;
            const refused = await loser;
            expect(accepted.status).toBe(202);
            expect(refused?.status).toBe(409);
            const [job] = await database.db.select().from(asyncJobs);
            expect(await database.db.select().from(asyncJobs)).toHaveLength(1);
            const receipt = {
                digest: screenshotManifestDigest([FIRST_SHOT]),
                accepted: 1,
            };
            expect(await accepted.json()).toMatchObject({
                job_id: job.id,
                screenshots: receipt,
            });
            expect(await (await status(capture)).json()).toMatchObject({
                job_id: job.id,
                screenshots: receipt,
            });
            expect(await shots(capture)).toMatchObject([
                { clientShotId: FIRST_SHOT, state: "accepted" },
            ]);
        });

        it("waits for the agenda lock before taking the session lock during Complete", async () => {
            const capture = await start();
            await addChunk(capture);
            const agendaId = "example-agenda";
            const itemId = "example-meeting";
            await database.db.insert(chatterItems).values({
                id: itemId,
                userId: capture.userId,
                kind: "meeting",
                title: encryptText("Example agenda"),
                occurredAt: new Date(),
            });
            await database.db.insert(meetingAgendas).values({
                id: agendaId,
                userId: capture.userId,
                meetingItemId: itemId,
            });
            const locked = Promise.withResolvers<number>();
            const checkSession = Promise.withResolvers<void>();
            const edit = database.db.transaction(async (tx) => {
                await tx
                    .select({ id: meetingAgendas.id })
                    .from(meetingAgendas)
                    .where(eq(meetingAgendas.id, agendaId))
                    .for("update");
                const [row] = await tx.execute<{ pid: number }>(
                    sql`select pg_backend_pid() as pid`,
                );
                locked.resolve(row.pid);
                await checkSession.promise;
                await tx
                    .select({ id: recordingSessions.id })
                    .from(recordingSessions)
                    .where(
                        and(
                            eq(recordingSessions.id, capture.session.id),
                            eq(recordingSessions.userId, capture.userId),
                        ),
                    )
                    .for("update", { noWait: true });
                await tx
                    .update(meetingAgendas)
                    .set({ version: 1 })
                    .where(eq(meetingAgendas.id, agendaId));
            });
            const blocker = await locked.promise;
            const finishing = complete(capture, [], { agendaId });
            try {
                await waitForLock(blocker, "meeting_agendas");
            } finally {
                checkSession.resolve();
            }
            await edit;
            const response = await finishing;
            expect(response.status).toBe(202);
            const jobs = await database.db.select().from(asyncJobs);
            expect(jobs).toHaveLength(1);
            expect(await response.json()).toMatchObject({
                agenda: { attached: true },
                job_id: jobs[0].id,
                screenshots: {
                    digest: screenshotManifestDigest([]),
                    accepted: 0,
                },
            });
        });

        it("rolls back freeze, removals and enqueue together and rechecks the audio prefix", async () => {
            const capture = await start();
            await addChunk(capture);
            await addChunk(capture, 2);
            await put(capture);
            expect(
                (await complete(capture, [], { chunkCount: 2 })).status,
            ).toBe(422);
            const enqueue = finalizeJob.enqueueRecordingSessionFinalize;
            const original = vi.mocked(enqueue).getMockImplementation();
            for (const afterInsert of [false, true]) {
                vi.mocked(enqueue).mockImplementationOnce(async (...args) => {
                    if (afterInsert) await original?.(...args);
                    throw new Error("test enqueue failure");
                });
                expect(
                    (
                        await complete(capture, [], {
                            chunkCount: 3,
                            truncatedAtChunk: 1,
                        })
                    ).status,
                ).toBe(500);
                expect(await sessionOf(capture)).toMatchObject({
                    status: "open",
                    screenshotManifestDigest: null,
                    jobId: null,
                });
                expect(await shots(capture)).toMatchObject([
                    { state: "staged" },
                ]);
                expect(
                    await database.db.select().from(storageDeletions),
                ).toEqual([]);
                expect(await database.db.select().from(asyncJobs)).toEqual([]);
            }
            expect(
                (
                    await complete(capture, [], {
                        chunkCount: 3,
                        truncatedAtChunk: 1,
                    })
                ).status,
            ).toBe(202);
        });

        it("releases reservations only on actual replacement and starts it with a null receipt", async () => {
            const capture = await start();
            await addChunk(capture);
            await put(capture);
            await complete(capture, [FIRST_SHOT]);
            await database.db
                .update(recordingSessions)
                .set({ status: "failed" })
                .where(eq(recordingSessions.id, capture.session.id));
            const result = await replaceRecordingSession(binding(capture));
            expect(result.session).toMatchObject({
                status: "open",
                screenshotManifestDigest: null,
                screenshotsAccepted: null,
            });
            expect(await sessionOf(capture)).toMatchObject({
                screenshotManifestDigest: screenshotManifestDigest([
                    FIRST_SHOT,
                ]),
                screenshotsAccepted: 1,
            });
            expect(await shots(capture)).toEqual([]);
            expect(
                await database.db.select().from(storageDeletions),
            ).toMatchObject([{ reason: "session-replaced", state: "delete" }]);
            expect(
                (await put({ ...capture, session: result.session })).status,
            ).toBe(201);
        });

        it("survives a writer crash, an early missing delete, a later write and account removal", async () => {
            const capture = await start();
            const metadata = shotMetadata();
            const input = {
                ...metadata,
                byteSize: 5,
                width: 1,
                height: 1,
                contentDigest: screenshotContentDigest(
                    capture.userId,
                    metadata.clientShotId,
                    Buffer.from("bytes"),
                ),
            };
            const beforeDispatch = await reserveScreenshot(
                binding(capture),
                input,
            );
            if (beforeDispatch.duplicate)
                throw new Error("Unexpected duplicate");
            const expired = new Date(
                Date.now() - SCREENSHOT_RESERVATION_MS - 1000,
            );
            await database.db
                .update(recordingScreenshots)
                .set({ createdAt: expired })
                .where(eq(recordingScreenshots.id, beforeDispatch.shot.id));
            await reapExpiredScreenshotUploads(new Date(), 4);
            expect((await runStorageDeletionSweep()).deleted).toBe(1);
            const duringWrite = await reserveScreenshot(
                binding(capture),
                input,
            );
            if (duringWrite.duplicate) throw new Error("Unexpected duplicate");
            const deadline = await authorizeScreenshotDispatch(
                binding(capture),
                duringWrite.shot,
            );
            await database.db.delete(users).where(eq(users.id, capture.userId));
            state.enabled = false;
            expect((await runStorageDeletionSweep()).deleted).toBe(0);
            expect(
                await database.db.select().from(storageDeletions),
            ).toMatchObject([{ state: "uncertain", ownerId: capture.userId }]);
            await storage.uploadFile(
                duringWrite.shot.storageKey,
                Buffer.from("late"),
                "application/octet-stream",
            );
            vi.useFakeTimers({ toFake: ["Date"] });
            vi.setSystemTime(new Date(deadline.getTime() + 60 * 60 * 1000 + 1));
            expect((await runStorageDeletionSweep()).deleted).toBe(1);
            expect(await storage.exists(duringWrite.shot.storageKey)).toBe(
                false,
            );
            expect(await database.db.select().from(storageDeletions)).toEqual(
                [],
            );
        });

        it("keeps a promoted object after a lost commit response and reclaims an abandoned dispatched write", async () => {
            const capture = await start();
            expect((await put(capture)).status).toBe(201);
            const [promoted] = await shots(capture);
            expect(
                await settleScreenshotUpload(
                    binding(capture),
                    promoted,
                    "settled",
                ),
            ).toBe(true);
            expect(await storage.exists(promoted.storageKey)).toBe(true);

            const abandoned = await reserveScreenshot(binding(capture), {
                ...shotMetadata(SECOND_SHOT),
                byteSize: 1,
                width: 1,
                height: 1,
                contentDigest: "test",
            });
            if (abandoned.duplicate) throw new Error("Unexpected duplicate");
            const deadline = await authorizeScreenshotDispatch(
                binding(capture),
                abandoned.shot,
            );
            await storage.uploadFile(
                abandoned.shot.storageKey,
                Buffer.from("orphan"),
                "application/octet-stream",
            );
            await database.db
                .update(recordingScreenshots)
                .set({
                    createdAt: new Date(
                        Date.now() - SCREENSHOT_RESERVATION_MS - 1000,
                    ),
                })
                .where(eq(recordingScreenshots.id, abandoned.shot.id));
            await reapExpiredScreenshotUploads(new Date(), 4);
            expect((await runStorageDeletionSweep()).deleted).toBe(0);
            expect(await storage.exists(abandoned.shot.storageKey)).toBe(false);
            expect(await storage.exists(promoted.storageKey)).toBe(true);
            vi.useFakeTimers({ toFake: ["Date"] });
            vi.setSystemTime(
                new Date(deadline.getTime() + SCREENSHOT_RESERVATION_MS + 1),
            );
            expect((await runStorageDeletionSweep()).deleted).toBe(1);
        });

        it("fences an early delete claim if a detached writer later acknowledges success", async () => {
            const capture = await start();
            await addChunk(capture);
            const stalled = stallNextWrite();
            const upload = put(capture);
            let earlier:
                | Awaited<ReturnType<typeof claimStorageDeletions>>[number]
                | undefined;
            try {
                await stalled.started;
                expect((await complete(capture, [])).status).toBe(202);
                [earlier] = await claimStorageDeletions(new Date(), 1, []);
                expect(earlier).toMatchObject({ state: "uncertain" });
            } finally {
                stalled.release();
            }
            expect((await upload).status).toBe(409);
            if (!earlier) throw new Error("Missing early claim");
            expect(
                await settleStorageDeletion(
                    earlier,
                    true,
                    new Date(),
                    new Date(),
                ),
            ).toBe(false);
            expect((await runStorageDeletionSweep()).deleted).toBe(1);
            expect(await storage.exists(earlier.storageKey)).toBe(false);
        });

        it("backs off indefinitely and fences stale deletion claims after the lease expires", async () => {
            for (const ownerId of ["one", "two"]) {
                await database.db.transaction((tx) =>
                    queueStorageDeletionInTx(tx, {
                        ownerId,
                        storageKey: `${ownerId}/dead`,
                        reason: "test",
                    }),
                );
            }
            const now = new Date();
            const claims = await Promise.all([
                claimStorageDeletions(now, 1, []),
                claimStorageDeletions(now, 1, []),
            ]);
            expect(new Set(claims.flat().map(({ id }) => id)).size).toBe(2);
            const [first, second] = claims.flat();
            let clock = new Date(now.getTime() + 60_001);
            const [reclaimed] = await claimStorageDeletions(clock, 1, [
                second.ownerId,
            ]);
            expect(reclaimed).toMatchObject({ id: first.id });
            expect(reclaimed.claimToken).not.toBe(first.claimToken);
            expect(await settleStorageDeletion(first, true, clock, clock)).toBe(
                false,
            );
            for (let attempt = 0; attempt < 8; attempt++) {
                const [claim] =
                    attempt === 0
                        ? [reclaimed]
                        : await claimStorageDeletions(clock, 1, [
                              second.ownerId,
                          ]);
                expect(claim.attempts).toBe(attempt);
                expect(
                    await settleStorageDeletion(claim, false, clock, clock),
                ).toBe(false);
                expect(
                    await claimStorageDeletions(clock, 1, [second.ownerId]),
                ).toEqual([]);
                clock = new Date(clock.getTime() + 24 * 3600_000);
            }
            expect((await runStorageDeletionSweep()).deleted).toBe(0);
            const cleanup = await claimStorageDeletions(clock, 2, []);
            expect(cleanup).toHaveLength(2);
            for (const row of cleanup)
                expect(
                    await settleStorageDeletion(row, true, clock, clock),
                ).toBe(true);
        });

        it("reclaims expired attempts across all waiting owners before repeating owners", async () => {
            for (let index = 0; index < 8; index++) {
                const capture = await start(`owner-${index}`);
                for (const id of [
                    FIRST_SHOT,
                    SECOND_SHOT,
                    THIRD_SHOT,
                    randomUUID(),
                ]) {
                    await reserveScreenshot(binding(capture), {
                        ...shotMetadata(id),
                        byteSize: 1,
                        width: 1,
                        height: 1,
                        contentDigest: "test",
                    });
                }
                await database.db
                    .update(recordingScreenshots)
                    .set({
                        createdAt: new Date(
                            Date.now() -
                                SCREENSHOT_RESERVATION_MS -
                                (8 - index) * 1000,
                        ),
                    })
                    .where(eq(recordingScreenshots.userId, capture.userId));
            }
            expect(await runStorageDeletionSweep()).toEqual({
                deleted: 24,
                more: true,
            });
            const remaining = await database.db
                .select()
                .from(recordingScreenshots);
            expect(remaining).toHaveLength(8);
            expect(new Set(remaining.map(({ userId }) => userId)).size).toBe(8);
            expect(await runStorageDeletionSweep()).toMatchObject({
                deleted: 8,
            });
            expect(
                await database.db.select().from(recordingScreenshots),
            ).toEqual([]);
        });

        it("drains 100 omitted objects in bounded passes with continuation", async () => {
            await database.db.insert(storageDeletions).values(
                Array.from({ length: 100 }, (_, index) => ({
                    ownerId: "example-owner",
                    storageKey: `example-owner/omitted-${index}`,
                    reason: "omitted",
                    state: "delete" as const,
                })),
            );
            const first = await runStorageDeletionSweep();
            expect(first).toEqual({ deleted: 4, more: true });
            let passes = 1;
            let more = first.more;
            while (more && passes < 30) {
                ({ more } = await runStorageDeletionSweep());
                passes++;
            }
            expect(more).toBe(false);
            expect(passes).toBe(26);
            expect(await database.db.select().from(storageDeletions)).toEqual(
                [],
            );
        });

        it("keeps ordinary deletion failures retryable without delaying another owner", async () => {
            for (const ownerId of ["broken", "missing"]) {
                await database.db.transaction((tx) =>
                    queueStorageDeletionInTx(tx, {
                        ownerId,
                        storageKey: `${ownerId}/gone`,
                        reason: "test",
                    }),
                );
            }
            vi.spyOn(storage, "deleteFile").mockImplementation(async (key) => {
                if (key.startsWith("broken/"))
                    throw new Error("permission denied");
                throw new StorageObjectMissingError();
            });
            expect((await runStorageDeletionSweep()).deleted).toBe(1);
            expect(
                await database.db.select().from(storageDeletions),
            ).toMatchObject([{ ownerId: "broken", attempts: 1 }]);
        });

        it("fences stale finalizers and rejects unrelated or missing publication witnesses", async () => {
            const capture = await start();
            await addChunk(capture);
            await put(capture);
            await complete(capture, [FIRST_SHOT]);
            const context = await jobContext(capture);
            const recordingId = await addRecording(capture);
            await expect(
                recordingSessionFinalizeJobHandler.run(context),
            ).rejects.toMatchObject({ statusCode: 409 });
            await expect(
                markRecordingSessionCompleted(context, "wrong-id"),
            ).rejects.toMatchObject({ statusCode: 409 });
            await database.db
                .update(asyncJobs)
                .set({ claimToken: "new-claim" })
                .where(eq(asyncJobs.id, context.jobId));
            await expect(
                database.db.transaction((tx) =>
                    publishRecordingSessionInTx(tx, context, {
                        recordingId,
                        userId: capture.userId,
                        durationMs: 100,
                    }),
                ),
            ).rejects.toMatchObject({ name: "JobAbortedError" });
            await expect(
                markRecordingSessionCompleted(context, recordingId),
            ).rejects.toMatchObject({ name: "JobAbortedError" });
            await expect(
                markRecordingSessionFailed(context, "old failure"),
            ).rejects.toMatchObject({ name: "JobAbortedError" });
            expect(await sessionOf(capture)).toMatchObject({
                status: "completing",
                recordingId: null,
                screenshotsAttached: null,
            });
            expect(await shots(capture)).toMatchObject([{ state: "accepted" }]);
            expect(
                await database.db.select().from(recordingSessionChunks),
            ).toHaveLength(1);
        });

        it.skipIf(!hasFfmpeg)(
            "publishes screenshots and the arrival transaction with real remux, then recovers both existing-recording paths",
            async () => {
                const capture = await start();
                const audio = execFileSync("ffmpeg", [
                    "-nostdin",
                    "-loglevel",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=440:duration=0.1",
                    "-c:a",
                    "libopus",
                    "-f",
                    "webm",
                    "pipe:1",
                ]);
                await addChunk(capture, 0, audio);
                await put(capture, SECOND_SHOT, 0);
                await put(capture, FIRST_SHOT, 0);
                await put(capture, THIRD_SHOT, 200);
                await complete(capture, [SECOND_SHOT, FIRST_SHOT, THIRD_SHOT]);
                const context = await jobContext(capture);
                const save = vi.mocked(saveAudio.saveUploadedAudioFile);
                const original = save.getMockImplementation();
                if (!original) throw new Error("Missing real audio save");
                save.mockImplementationOnce(async (input) => {
                    await original(input);
                    throw new Error("test response lost after audio insert");
                });
                const result =
                    await recordingSessionFinalizeJobHandler.run(context);
                const receipt = await sessionOf(capture);
                expect(result).toMatchObject({
                    recordingId: receipt.recordingId,
                });
                expect(receipt).toMatchObject({
                    status: "completed",
                    screenshotsAccepted: 3,
                    screenshotsAttached: 2,
                    screenshotsDropped: 1,
                });
                const attached = await database.db
                    .select()
                    .from(recordingScreenshots)
                    .orderBy(recordingScreenshots.ordinal);
                expect(attached).toMatchObject([
                    {
                        clientShotId: FIRST_SHOT,
                        recordingId: receipt.recordingId,
                        ordinal: 1,
                        state: "attached",
                        sessionId: null,
                    },
                    {
                        clientShotId: SECOND_SHOT,
                        recordingId: receipt.recordingId,
                        ordinal: 2,
                        state: "attached",
                        sessionId: null,
                    },
                ]);
                expect(
                    await database.db.select().from(itemProcessing),
                ).toContainEqual(
                    expect.objectContaining({ itemId: receipt.recordingId }),
                );
                expect(
                    await database.db.select().from(storageDeletions),
                ).toMatchObject([{ reason: "outside-recording-duration" }]);
                expect(
                    await database.db.select().from(recordingSessionChunks),
                ).toEqual([]);

                const recordingId = receipt.recordingId;
                if (!recordingId)
                    throw new Error("Missing publication witness");
                await database.db
                    .update(recordings)
                    .set({ deletedAt: new Date() })
                    .where(eq(recordings.id, recordingId));
                await database.db
                    .update(recordingSessions)
                    .set({ status: "completing" })
                    .where(eq(recordingSessions.id, receipt.id));
                await database.db
                    .delete(recordingScreenshots)
                    .where(eq(recordingScreenshots.id, attached[0].id));
                expect(
                    await recordingSessionFinalizeJobHandler.run(context),
                ).toMatchObject({ alreadyDone: true, recordingId });
                expect(
                    await recordingSessionFinalizeJobHandler.run(context),
                ).toMatchObject({ alreadyDone: true, recordingId });
                state.enabled = false;
                const response = await status(capture);
                expect(await response.json()).toMatchObject({
                    received_screenshots: [],
                    screenshots: {
                        digest: screenshotManifestDigest([
                            FIRST_SHOT,
                            SECOND_SHOT,
                            THIRD_SHOT,
                        ]),
                        accepted: 3,
                        attached: 2,
                        dropped: 1,
                    },
                });
                await database.db
                    .update(recordingSessions)
                    .set({ recordingId: null })
                    .where(eq(recordingSessions.id, receipt.id));
                await expect(
                    markRecordingSessionCompleted(context, recordingId),
                ).rejects.toMatchObject({ statusCode: 409 });
            },
            20_000,
        );

        it.skipIf(!hasFfmpeg)(
            "rolls back arrival, the recording and screenshot transitions when initialization fails",
            async () => {
                const capture = await start();
                const audio = execFileSync("ffmpeg", [
                    "-nostdin",
                    "-loglevel",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=440:duration=0.1",
                    "-c:a",
                    "libopus",
                    "-f",
                    "webm",
                    "pipe:1",
                ]);
                await addChunk(capture, 0, audio);
                await put(capture);
                await complete(capture, [FIRST_SHOT]);
                const context = await jobContext(capture);
                const save = vi.mocked(saveAudio.saveUploadedAudioFile);
                const original = save.getMockImplementation();
                if (!original) throw new Error("Missing real audio save");
                save.mockImplementationOnce((input) =>
                    original({
                        ...input,
                        publishRecorderInTx: async (...args) => {
                            await input.publishRecorderInTx?.(...args);
                            throw Object.assign(new Error("test failure"), {
                                code: "ECONNRESET",
                            });
                        },
                    }),
                );
                await expect(
                    recordingSessionFinalizeJobHandler.run(context),
                ).rejects.toThrow("test failure");
                expect(await database.db.select().from(recordings)).toEqual([]);
                expect(await database.db.select().from(itemProcessing)).toEqual(
                    [],
                );
                expect(await shots(capture)).toMatchObject([
                    { state: "accepted" },
                ]);
                expect(await sessionOf(capture)).toMatchObject({
                    recordingId: null,
                    screenshotsAttached: null,
                    screenshotsDropped: null,
                });
            },
            20_000,
        );

        it.each([
            { manifest: [] as string[] },
            { manifest: [FIRST_SHOT] },
        ])("publishes zero attached images when the accepted set is $manifest", async ({
            manifest,
        }) => {
            const capture = await start();
            await addChunk(capture);
            if (manifest.length) await put(capture, FIRST_SHOT, 100);
            await complete(capture, manifest);
            const context = await jobContext(capture);
            const id = await addRecording(capture, 100);
            await database.db.transaction((tx) =>
                publishRecordingSessionInTx(tx, context, {
                    recordingId: id,
                    userId: capture.userId,
                    durationMs: 100,
                }),
            );
            await markRecordingSessionCompleted(context, id);
            const response = await complete(capture, manifest);
            expect(await response.json()).toMatchObject({
                screenshots: {
                    digest: screenshotManifestDigest(manifest),
                    accepted: manifest.length,
                    attached: 0,
                    dropped: manifest.length,
                },
            });
        });

        it("uploads, finalizes and serves a full 64 MiB session with bounded parallel uploads", async () => {
            const capture = await start();
            await addChunk(capture);
            const fullImage = jpegHeader(2560, 2560, MAX_SCREENSHOT_BYTES);
            const lastImage = jpegHeader(
                2560,
                2560,
                MAX_SESSION_SCREENSHOT_BYTES % MAX_SCREENSHOT_BYTES,
            );
            const ids = Array.from({ length: 22 }, () => randomUUID());
            for (let first = 0; first < ids.length; first += 4) {
                const results = await Promise.all(
                    ids
                        .slice(first, first + 4)
                        .map((id) =>
                            put(
                                capture,
                                id,
                                0,
                                id === ids.at(-1) ? lastImage : fullImage,
                            ),
                        ),
                );
                expect(results.map(({ status }) => status)).toEqual(
                    results.map(() => 201),
                );
            }
            const overflow = await put(capture);
            expect(overflow.status).toBe(413);
            expect((await complete(capture, ids)).status).toBe(202);
            const context = await jobContext(capture);
            const recordingId = await addRecording(capture);
            await database.db.transaction((tx) =>
                publishRecordingSessionInTx(tx, context, {
                    recordingId,
                    userId: capture.userId,
                    durationMs: 100,
                }),
            );
            await markRecordingSessionCompleted(context, recordingId);
            const rows = await database.db.select().from(recordingScreenshots);
            expect(rows).toHaveLength(22);
            state.viewer = capture.userId;
            let bytes = 0;
            for (const { id, clientShotId } of rows) {
                const response = await readImage(
                    new Request("https://example.test/recording"),
                    {
                        params: Promise.resolve({
                            id: recordingId,
                            screenshotId: id,
                        }),
                    },
                );
                expect(response.status).toBe(200);
                const delivered = Buffer.from(await response.arrayBuffer());
                expect(
                    delivered.equals(
                        clientShotId === ids.at(-1) ? lastImage : fullImage,
                    ),
                ).toBe(true);
                bytes += delivered.length;
            }
            expect(bytes).toBe(MAX_SESSION_SCREENSHOT_BYTES);
        }, 30_000);

        it("serves an attached screenshot to its owner with acceptance closed", async () => {
            const owner = await start();
            const recordingId = await addRecording(owner);
            const { shot, image } = await addAttachedScreenshot(
                owner,
                recordingId,
            );
            state.enabled = false;
            state.viewer = owner.userId;
            const response = await readImage(
                new Request("https://example.test/recording"),
                {
                    params: Promise.resolve({
                        id: recordingId,
                        screenshotId: shot.id,
                    }),
                },
            );
            expect(response.status).toBe(200);
            expect(response.headers.get("content-type")).toBe("image/jpeg");
            expect(response.headers.get("cache-control")).toBe(
                "private, no-store",
            );
            expect(Buffer.from(await response.arrayBuffer())).toEqual(image);
        });

        it("serves live attached bytes with Owner, Organization and recipient visibility and rechecks withdrawal", async () => {
            const owner = await start();
            await addOwner("member");
            await addOwner("recipient");
            await addOwner("org", "org");
            state.org = "org";
            const recordingId = await addRecording(owner);
            const otherRecordingId = await addRecording(
                owner,
                100,
                randomUUID(),
                "other-file",
            );
            const { shot, image, ciphertext } = await addAttachedScreenshot(
                owner,
                recordingId,
            );
            expect(
                decryptBuffer(
                    await storage.downloadFile(shot.storageKey),
                    screenshotStorageAad(owner.userId, shot.id),
                ),
            ).toEqual(image);
            await put(owner, SECOND_SHOT);
            const [staged] = await shots(owner);
            const context = (id: string, screenshotId: string) => ({
                params: Promise.resolve({ id, screenshotId }),
            });
            const get = (
                id = recordingId,
                screenshotId = shot.id,
                query = "",
            ) =>
                readImage(
                    new Request(`https://example.test/recording${query}`),
                    context(id, screenshotId),
                );
            state.viewer = "member";
            expect((await get()).status).toBe(404);
            state.viewer = owner.userId;
            expect((await get(otherRecordingId)).status).toBe(404);
            expect((await get(recordingId, staged.id)).status).toBe(404);
            expect((await get(recordingId, FIRST_SHOT)).status).toBe(404);
            const download = await get(recordingId, shot.id, "?download=1");
            expect(download.status).toBe(200);
            expect(Object.fromEntries(download.headers)).toMatchObject({
                "content-type": "image/jpeg",
                "content-disposition": "attachment",
                "x-content-type-options": "nosniff",
                "content-security-policy": "default-src 'none'",
                "cache-control": "private, no-store",
            });
            expect(Buffer.from(await download.arrayBuffer())).toEqual(image);
            await database.db.insert(recordingFolders).values({
                id: "org-folder",
                userId: "org",
                name: encryptText("Example folder"),
                nameHash: "folder",
            });
            await database.db.insert(recordingFolderAssignments).values({
                userId: owner.userId,
                itemId: recordingId,
                folderId: "org-folder",
            });
            state.viewer = "member";
            const access = await requireRecordingAccess(
                state.viewer,
                recordingId,
            );
            expect((await get()).status).toBe(200);
            await database.db
                .delete(recordingFolderAssignments)
                .where(eq(recordingFolderAssignments.itemId, recordingId));
            expect(
                await getReadableScreenshot(state.viewer, access, shot.id),
            ).toBeNull();
            await database.db.insert(itemShares).values({
                userId: owner.userId,
                receiverUserId: "recipient",
                itemId: recordingId,
                state: "accepted",
            });
            state.viewer = "recipient";
            await database.db
                .update(recordings)
                .set({ audioReapedAt: new Date() })
                .where(eq(recordings.id, recordingId));
            expect((await get()).status).toBe(200);
            await storage.uploadFile(
                shot.storageKey,
                encryptBuffer(
                    image,
                    screenshotStorageAad(owner.userId, "other-shot"),
                ),
                "application/octet-stream",
            );
            const corrupt = await get();
            expect(corrupt.status).toBe(500);
            expect(await corrupt.json()).toMatchObject({
                code: "STORAGE_ERROR",
            });
            await storage.deleteFile(shot.storageKey);
            const missing = await get();
            expect(missing.status).toBe(404);
            expect(missing.headers.get("cache-control")).toBe(
                "private, no-store",
            );
            expect(await missing.json()).toMatchObject({
                code: "RECORDING_NOT_FOUND",
            });
            await storage.uploadFile(
                shot.storageKey,
                ciphertext,
                "application/octet-stream",
            );
            const openRead = vi.spyOn(storage, "openRead");
            await database.db
                .update(recordings)
                .set({ deletedAt: new Date() })
                .where(eq(recordings.id, recordingId));
            expect((await get()).status).toBe(404);
            expect(await storage.exists(shot.storageKey)).toBe(true);
            expect(openRead).not.toHaveBeenCalled();
        });
    },
);
