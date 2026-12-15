import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import * as items from "@/db/items";
import { claimDueJobs, enqueueJob } from "@/db/queries/async-jobs";
import {
    apiKeys,
    recordingSessionChunks,
    recordingSessions,
    recordings,
    users,
} from "@/db/schema";
import { RECORDING_SESSION_FINALIZE_JOB_KIND } from "@/lib/recording-sessions/finalize-job";
import { recordingSessionFinalizeJobHandler } from "@/lib/recording-sessions/finalize-job-handler";
import { createRecordingSession } from "@/lib/recording-sessions/store";
import { LocalStorage } from "@/lib/storage/local-storage";
import { saveUploadedAudioFile } from "@/lib/uploads/save-uploaded-audio-file";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestDatabase,
} from "@/tests/integration/postgres";

const state = vi.hoisted(() => ({
    db: null as TestDatabase | null,
    storage: null as LocalStorage | null,
}));
vi.mock("@/db", () => ({
    sqlClient: null,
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
}));
vi.mock("@/db/items", async (original) => {
    const actual = await original<typeof items>();
    return { ...actual, insertAudioItem: vi.fn(actual.insertAudioItem) };
});
vi.mock("@/lib/env", () => ({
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
vi.mock("@/lib/storage/factory", () => {
    const createStorage = () => state.storage;
    return {
        createMediaStorage: createStorage,
        createPlainStorage: createStorage,
    };
});
vi.mock("@/lib/audio/server-waveform", () => ({
    generateFileWaveform: async () => null,
}));
vi.mock("@/lib/uploads/audio-duration", () => ({
    readAudioFileDurationMs: async () => 100,
    readAudioDurationMs: async () => 100,
}));
vi.mock("@/lib/posthog-server", () => ({
    captureServerEvent: vi.fn(),
    captureServerException: vi.fn(),
}));

const url = getTestDatabaseUrl();
type Tx = Parameters<Parameters<TestDatabase["transaction"]>[0]>[0];

describe.skipIf(!url)("audio publication cleanup", () => {
    it("preserves audio when COMMIT is still in flight after a lost response", async () => {
        const database = await createMigratedTestDatabase(
            url ?? "",
            "audio_commit_cleanup",
        );
        state.db = database.db;
        const dir = await mkdtemp(join(tmpdir(), "audio-commit-cleanup-"));
        const prepared = Promise.withResolvers<number>();
        const releaseCommit = Promise.withResolvers<void>();
        const lost = new Error("Test connection lost during COMMIT");
        let commit: Promise<unknown> | undefined;
        let save: ReturnType<typeof saveUploadedAudioFile> | undefined;
        try {
            const userId = "example-owner";
            const apiKeyId = "example-key";
            await database.db
                .insert(users)
                .values({ id: userId, email: "owner@example.test" });
            await database.db.insert(apiKeys).values({
                userId,
                id: apiKeyId,
                name: "Test",
                keyHash: "example-hash",
                keyPrefix: "test",
                scopes: ["recordings:write"],
            });
            const { session } = await createRecordingSession({
                userId,
                apiKeyId,
                clientRecordingId: "example-capture",
                mimeType: "audio/webm",
                metadata: { channelLayout: ["mic"] },
                startedAt: new Date(),
                noticeAcknowledgedAt: null,
                folderId: null,
            });
            await database.db
                .update(recordingSessions)
                .set({ status: "completing" })
                .where(eq(recordingSessions.id, session.id));
            const storage = new LocalStorage(dir);
            state.storage = storage;
            const chunkKey = "example-owner/example-chunk.webm";
            await storage.uploadFile(
                chunkKey,
                Buffer.from("audio prefix"),
                "audio/webm",
            );
            await database.db.insert(recordingSessionChunks).values({
                sessionId: session.id,
                index: 0,
                size: 12,
                sha256: "0".repeat(64),
                storageKey: chunkKey,
            });
            const { job } = await enqueueJob({
                userId,
                kind: RECORDING_SESSION_FINALIZE_JOB_KIND,
                subjectId: session.id,
                payload: { sessionId: session.id },
            });
            await database.db
                .update(recordingSessions)
                .set({ jobId: job.id })
                .where(eq(recordingSessions.id, session.id));
            const [claim] = await claimDueJobs(
                RECORDING_SESSION_FINALIZE_JOB_KIND,
                1,
            );
            let audioDeleted = false;
            const remove = storage.deleteFile.bind(storage);
            const deleteFile = vi
                .spyOn(storage, "deleteFile")
                .mockImplementation(async (key) => {
                    await remove(key);
                    audioDeleted = true;
                });
            const insert = vi.mocked(items.insertAudioItem);
            const realInsert = insert.getMockImplementation();
            if (!realInsert) throw new Error("Missing real audio insertion");
            async function lockSession(tx: Tx) {
                await tx
                    .select({ id: recordingSessions.id })
                    .from(recordingSessions)
                    .where(
                        and(
                            eq(recordingSessions.id, session.id),
                            eq(recordingSessions.userId, userId),
                        ),
                    )
                    .for("update");
            }
            function holdCommit<T>(run: (tx: Tx) => Promise<T>) {
                return database.db.transaction(async (tx) => {
                    const result = await run(tx);
                    await lockSession(tx);
                    const [row] = await tx.execute<{ pid: number }>(
                        sql`select pg_backend_pid() as pid`,
                    );
                    prepared.resolve(row.pid);
                    await releaseCommit.promise;
                    return result;
                });
            }
            insert.mockImplementationOnce((executor, values, options) => {
                const delayed = new Proxy(executor, {
                    get(target, property, receiver) {
                        return property === "transaction"
                            ? holdCommit
                            : Reflect.get(target, property, receiver);
                    },
                });
                const inserting = realInsert(delayed, values, options);
                commit = inserting;
                return Promise.race([
                    inserting,
                    prepared.promise.then(() => {
                        throw lost;
                    }),
                ]);
            });

            const upload = {
                userId,
                sessionId: session.id,
                fileId: `meeting-${session.clientRecordingId}`,
                basename: "Example recording",
                extension: ".ogg",
                filePath: join(__dirname, "../fixtures/sample.mp3"),
                storage,
                recordedAt: session.startedAt,
                publishRecorderInTx: lockSession,
            };
            save = saveUploadedAudioFile(upload);
            const rejected = expect(save).rejects.toBe(lost);
            void rejected.catch(() => {});
            const blocker = await Promise.race([
                prepared.promise,
                save.then(() => {
                    throw new Error("Expected a lost response");
                }),
            ]);
            await vi.waitFor(
                async () => {
                    const [row] = await database.sql`
                    select exists (
                        select 1 from pg_stat_activity where datname = current_database()
                        and ${blocker}::integer = any(pg_blocking_pids(pid))
                        and query like '%recording_sessions%for update%'
                    ) as waiting
                `;
                    expect(row.waiting || audioDeleted).toBe(true);
                },
                { timeout: 5000 },
            );
            releaseCommit.resolve();
            await commit;
            await rejected;
            const [published] = await database.db
                .select()
                .from(recordings)
                .where(
                    and(
                        eq(recordings.userId, userId),
                        eq(recordings.plaudFileId, upload.fileId),
                    ),
                );
            expect(published).toBeDefined();
            expect(await storage.exists(published.storagePath)).toBe(true);
            expect(deleteFile).not.toHaveBeenCalled();
            const result = await recordingSessionFinalizeJobHandler.run({
                userId,
                jobId: job.id,
                claimToken: claim.claimToken,
                payload: { sessionId: session.id },
                attempt: 1,
                maxAttempts: 3,
                signal: new AbortController().signal,
                reportProgress: () => {},
            });
            expect(result).toMatchObject({
                recordingId: published.id,
                alreadyDone: true,
            });
            expect(await storage.exists(published.storagePath)).toBe(true);
            expect(await storage.exists(chunkKey)).toBe(false);
        } finally {
            releaseCommit.resolve();
            await Promise.allSettled([save, commit]);
            await database.dispose();
            await rm(dir, { recursive: true, force: true });
        }
    }, 20_000);
});
