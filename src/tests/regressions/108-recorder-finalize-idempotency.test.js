import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import {
    recordingCaptureKeys,
    recordingSessions,
    recordings,
} from "../../db/schema";

const mockDb = vi.hoisted(() => ({ transaction: vi.fn() }));
vi.mock("@/db", () => ({ db: mockDb }));
vi.mock("@/db/queries/recorder-credentials", () => ({
    lockRecorderCredential: vi.fn(),
}));
vi.mock("@/db/queries/async-jobs", () => ({
    lockClaimedRecordingFinalizeInTx: vi.fn(async () => true),
}));
vi.mock("@/lib/env", () => ({ env: {} }));

import {
    markRecordingSessionCompleted,
    markRecordingSessionFailed,
} from "../../lib/recording-sessions/finalize-publication";

describe("recorder finalization", () => {
    it("commits completion once and rejects a late failure", async () => {
        const dialect = new PgDialect();
        const original = {
            id: "session-1",
            userId: "user-1",
            apiKeyId: "key",
            captureKeyId: "capture-1",
            clientRecordingId: "capture",
            jobId: "job",
            status: "completing",
            recordingId: null,
            screenshotManifestDigest: null,
            screenshotsAccepted: null,
            screenshotsAttached: null,
            screenshotsDropped: null,
            metadata: {},
        };
        let row = original;
        let sessionWrites = 0;
        const tx = {
            select: () => ({
                from: (table) => ({
                    where: (condition) => ({
                        for: async (lock) => {
                            expect(lock).toBe("update");
                            const query = dialect.sqlToQuery(condition);
                            expect(query.params).toContain("user-1");
                            if (table === recordings) {
                                return query.params.includes("recording-1")
                                    ? [{ id: "recording-1" }]
                                    : [];
                            }
                            if (table === recordingCaptureKeys)
                                return [{ activeSessionId: row.id }];
                            expect(table).toBe(recordingSessions);
                            return [row];
                        },
                    }),
                }),
            }),
            update: (table) => ({
                set: (patch) => ({
                    where: async (condition) => {
                        expect(dialect.sqlToQuery(condition).params).toContain(
                            "user-1",
                        );
                        if (table === recordingSessions) {
                            row = { ...row, ...patch };
                            sessionWrites++;
                        }
                    },
                }),
            }),
        };
        mockDb.transaction.mockImplementation((callback) => callback(tx));
        const attempt = {
            session: original,
            jobId: "job",
            claimToken: "claim",
            signal: new AbortController().signal,
        };
        await markRecordingSessionCompleted(attempt, "recording-1");
        await markRecordingSessionCompleted(attempt, "recording-1");
        await expect(
            markRecordingSessionCompleted(attempt, "recording-2"),
        ).rejects.toMatchObject({ statusCode: 409 });
        await markRecordingSessionFailed(attempt, "late timeout");
        expect(row.status).toBe("completed");
        expect(sessionWrites).toBe(1);
    });
});
