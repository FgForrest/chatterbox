import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordingSessions } from "../../db/schema";

const db = vi.hoisted(() => ({ transaction: vi.fn() }));
vi.mock("@/db", () => ({ db }));
vi.mock("@/lib/encryption", () => ({ decrypt: vi.fn(), encrypt: vi.fn() }));
vi.mock("@/lib/env", () => ({ env: {} }));

const mocks = vi.hoisted(() => ({ enqueue: vi.fn(), nudge: vi.fn() }));
vi.mock("@/db/queries/recorder-credentials", () => ({
    lockRecorderCredential: vi.fn(),
}));
vi.mock("@/db/queries/recording-screenshots", () => ({
    freezeSessionScreenshotsInTx: async () => ({}),
}));
vi.mock("@/lib/recording-sessions/finalize-job", () => ({
    enqueueRecordingSessionFinalize: mocks.enqueue,
}));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: mocks.nudge }));

import { markRecordingSessionCompleting } from "../../lib/recording-sessions/store";

beforeEach(() => vi.clearAllMocks());

describe("atomic completion folder persistence", () => {
    it.each([
        undefined,
        null,
        "changed",
    ])("persists override %j in the scoped status transition", async (folderId) => {
        let folder = "start";
        let status = "open";
        const dialect = new PgDialect();
        const update = vi.fn((table) => ({
            set: (patch) => ({
                where: (condition) => ({
                    returning: async () => {
                        expect(table).toBe(recordingSessions);
                        const query = dialect.sqlToQuery(condition);
                        expect(query.params).toEqual(
                            expect.arrayContaining([
                                "session",
                                "owner",
                                "open",
                            ]),
                        );
                        expect(patch.jobId).toBe("job");
                        status = patch.status;
                        if ("folderId" in patch) folder = patch.folderId;
                        return [{ id: "session", status, folderId: folder }];
                    },
                }),
            }),
        }));
        const transaction = {
            select: () => ({
                from: (table) => ({
                    innerJoin: () => ({
                        where: () => ({ orderBy: async () => [{ index: 0 }] }),
                    }),
                    where: (condition) => {
                        if (table === recordingSessions) {
                            const query = dialect.sqlToQuery(condition);
                            expect(query.params).toEqual(
                                expect.arrayContaining(["session", "owner"]),
                            );
                            return {
                                for: (lock) => {
                                    expect(lock).toBe("update");
                                    return {
                                        limit: async () => [
                                            {
                                                status,
                                                apiKeyId: "key",
                                                id: "session",
                                            },
                                        ],
                                    };
                                },
                            };
                        }
                        return { orderBy: async () => [{ index: 0 }] };
                    },
                }),
            }),
            update,
        };
        let committed = false;
        db.transaction.mockImplementation(async (callback) => {
            const result = await callback(transaction);
            committed = true;
            return result;
        });
        mocks.enqueue.mockImplementation(async (_input, tx) => {
            expect(tx).toBe(transaction);
            expect(committed).toBe(false);
            return { job: { id: "job" } };
        });
        mocks.nudge.mockImplementation(() => expect(committed).toBe(true));
        const input = {
            sessionId: "session",
            userId: "owner",
            apiKeyId: "key",
            endedAt: new Date(),
            stopReason: "user",
            expectedChunkCount: 1,
            truncatedAtChunk: null,
            folderId,
        };
        expect(await markRecordingSessionCompleting(input)).toMatchObject({
            kind: "fresh",
            session: {
                status: "completing",
                folderId: folderId === undefined ? "start" : folderId,
            },
        });
        expect(
            await markRecordingSessionCompleting({
                ...input,
                folderId: "late",
            }),
        ).toMatchObject({ kind: "replay" });
        expect(mocks.enqueue).toHaveBeenCalledOnce();
        expect(mocks.nudge).toHaveBeenCalledOnce();
        expect(update).toHaveBeenCalledOnce();
        expect(folder).toBe(folderId === undefined ? "start" : folderId);
    });
});
