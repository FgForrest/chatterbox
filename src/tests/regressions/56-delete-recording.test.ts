/**
 * Regression test for issue #56:
 *   "Request for a delete recording option in the UI"
 *
 * Sync is keyed on `recordings.plaudFileId` (Plaud's file id). Hard-deleting
 * a row would cause the next sync to treat the recording as new and
 * re-download it. To make UI delete persistent across syncs, the row is
 * retained as a tombstone via `recordings.deletedAt`, the audio file is
 * removed from storage, and the transcription / AI rows are deleted.
 *
 * These tests cover:
 *   1. The sync worker skips tombstoned rows (no download, no DB write).
 *   2. The sync worker still updates a non-tombstoned row when versions differ.
 *   3. DELETE /api/recordings/[id] enforces userId scope (404 for other users).
 *   4. DELETE deletes the storage object under the recording lock, then the
 *      child rows, and tombstones the recording row — in that order — inside
 *      a single DB transaction (#551).
 *   5. DELETE refuses to tombstone when the storage provider fails for any
 *      reason other than "already gone", so retries don't leak orphan blobs.
 */

import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";

const { deleteRecordingAgendaInTx } = vi.hoisted(() => ({
    deleteRecordingAgendaInTx: vi.fn(),
}));
vi.mock("@/db/queries/meeting-lifecycle", () => ({
    deleteRecordingAgendaInTx,
}));

// A sync that replaces the audio demotes names on the transcripts it keeps
// (audio provenance); not what these tests are about.
vi.mock("@/lib/knowledge/transcript-rewrite", async (importOriginal) => ({
    ...(await importOriginal<
        typeof import("@/lib/knowledge/transcript-rewrite")
    >()),
    audioReplacedInTx: vi.fn(),
}));

vi.mock("@/lib/env", () => ({
    env: {
        DEFAULT_STORAGE_TYPE: "local",
        ENCRYPTION_KEY:
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    },
}));

vi.mock("@/db", () => ({
    db: {
        select: vi.fn(),
        insert: vi.fn(),
        update: vi.fn(),
        delete: vi.fn(),
        transaction: vi.fn(),
    },
}));

vi.mock("@/lib/auth", () => ({
    auth: {
        api: {
            getSession: vi.fn(),
        },
    },
}));

// Routes go through requireApiSession (auth + suspension check) which
// throws AppError on failure. The tests reuse the same
// `auth.api.getSession` mock and forward through here. Suspension is
// treated as never-set in these regression tests; its check is covered by
// src/tests/auth/api-suspension.test.ts.
vi.mock("@/lib/auth-server", async () => {
    const { auth } = await import("@/lib/auth");
    const { AppError, ErrorCode } = await import("@/lib/errors");
    return {
        requireApiSession: async (request: Request) => {
            const session = await auth.api.getSession({
                headers: request.headers,
            });
            if (!session?.user) {
                throw new AppError(
                    ErrorCode.AUTH_SESSION_MISSING,
                    "Unauthorized",
                    401,
                );
            }
            return session;
        },
    };
});

vi.mock("@/lib/plaud/client-factory", () => ({
    createPlaudClient: vi.fn(),
}));

vi.mock("@/lib/profiles/resolve", () => ({
    resolveDefaultProfile: vi.fn().mockResolvedValue({
        settings: {
            steps: {
                transcribe: {
                    enabled: true,
                    automatic: false,
                    plaudTranscript: "use",
                },
            },
        },
    }),
}));

vi.mock("@/lib/storage/factory", () => {
    const createStorage = vi.fn().mockReturnValue({
        uploadFile: vi.fn().mockResolvedValue(undefined),
        downloadFile: vi.fn().mockResolvedValue(Buffer.from("audio-data")),
        deleteFile: vi.fn().mockResolvedValue(undefined),
    });
    return {
        createMediaStorage: createStorage,
        createPlainStorage: createStorage,
    };
});

vi.mock("@/lib/notifications/bark", () => ({
    sendNewRecordingBarkNotification: vi.fn().mockResolvedValue(true),
}));

vi.mock("@/lib/notifications/email", () => ({
    sendNewRecordingEmail: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/transcription/transcribe-recording", () => ({
    transcribeRecording: vi.fn().mockResolvedValue({ success: true }),
}));

// Pruning facts with their transcripts is tested against a real database
// (`facts.integration.test.ts`).
vi.mock("@/lib/knowledge/fact-evidence", () => ({
    knowledgeOnRecordingInTx: vi
        .fn()
        .mockResolvedValue({ factIds: [], scopes: new Set() }),
    pruneUnsupportedFactsInTx: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/knowledge/scope-generation", () => ({
    bumpScopeInTx: vi.fn().mockResolvedValue(undefined),
}));
// Tested against a real database (`change-proposals.integration.test.ts`).
vi.mock("@/lib/recordings/change-proposal-store", () => ({
    forgetRecordingInProposalsInTx: vi.fn().mockResolvedValue(undefined),
}));
// Tested against a real database (`502-agenda-points-after-deletion.integration.test.ts`).
vi.mock("@/db/queries/agenda-task-sources", () => ({
    withholdDeletedTaskPointsInTx: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/webhooks/emit", () => ({
    emitEvent: vi.fn().mockResolvedValue(undefined),
}));

import { db } from "@/db";
import { createPlaudClient } from "@/lib/plaud/client-factory";
import { createMediaStorage } from "@/lib/storage/factory";
import { syncRecordingsForUser } from "@/lib/sync/sync-recordings";

describe("Issue #56 — delete recording tombstone", () => {
    const mockUserId = "user-123";

    const mockPlaudRecording = {
        id: "plaud-1",
        filename: "Recording 1.mp3",
        duration: 60000,
        start_time: "2024-01-01T10:00:00Z",
        end_time: "2024-01-01T10:01:00Z",
        filesize: 1024000,
        file_md5: "abc123",
        serial_number: "SN123",
        // Bumped version forces sync to re-evaluate the existing row.
        version_ms: 9999,
        timezone: 0,
        zonemins: 0,
        scene: 0,
        is_trash: false,
    };

    const mockConnection = {
        id: "conn-1",
        userId: mockUserId,
        bearerToken: "encrypted-token",
    };

    const buildSelectChain = (results: unknown[][]) => {
        const chain = (db.select as Mock).mockReset();
        for (const result of results) {
            // The recording lookup joins its item; the other reads don't.
            const joined = {
                innerJoin: vi.fn(),
                where: vi.fn().mockReturnValue({
                    limit: vi.fn().mockResolvedValue(result),
                }),
            };
            joined.innerJoin.mockReturnValue(joined);
            chain.mockReturnValueOnce({
                from: vi.fn().mockReturnValue(joined),
            });
        }
    };

    /** The existing-recording lookup's row: the recording beside its item's markers. */
    const existingRow = (recording: Record<string, unknown>) => ({
        recording,
        contentReapedAt: null,
        summaryReapedAt: null,
    });

    let storageMock: {
        uploadFile: Mock;
        downloadFile: Mock;
        deleteFile: Mock;
    };
    let plaudClientMock: {
        getRecordings: Mock;
        downloadRecording: Mock;
    };

    beforeEach(async () => {
        vi.clearAllMocks();
        storageMock = (createMediaStorage as Mock)() as typeof storageMock;
        storageMock.uploadFile.mockClear();
        storageMock.downloadFile.mockClear();
        storageMock.deleteFile.mockClear();

        plaudClientMock = {
            getRecordings: vi.fn().mockResolvedValue({
                data_file_list: [mockPlaudRecording],
            }),
            downloadRecording: vi.fn().mockResolvedValue(Buffer.from("audio")),
        };
        (createPlaudClient as Mock).mockResolvedValue(plaudClientMock);

        (db.update as Mock).mockReturnValue({
            set: vi.fn().mockReturnValue({
                where: vi.fn().mockResolvedValue(undefined),
            }),
        });
        (db.insert as Mock).mockReturnValue({
            values: vi.fn().mockReturnValue({
                returning: vi.fn().mockResolvedValue([{ id: "new-rec" }]),
            }),
        });
    });

    it("skips tombstoned recordings without re-downloading", async () => {
        const tombstoned = {
            id: "local-rec-1",
            plaudFileId: "plaud-1",
            // Older version than the incoming Plaud record — without the
            // tombstone check, sync would treat this as an update.
            plaudVersion: "1000",
            deletedAt: new Date("2024-02-01T00:00:00Z"),
        };

        buildSelectChain([
            [mockConnection], // load Plaud connection
            [{ id: "settings-1" }], // user settings
            [{ email: "test@example.com" }], // user email lookup
            [existingRow(tombstoned)], // existingRecording lookup in processRecording
        ]);

        const result = await syncRecordingsForUser(mockUserId);

        expect(result.newRecordings).toBe(0);
        expect(result.updatedRecordings).toBe(0);
        expect(result.errors).toEqual([]);
        // No audio download, no upload, no recording row insert for the
        // tombstoned row. (db.update is still invoked once at the end of
        // sync to bump plaudConnections.lastSync — we only care that the
        // recordings table is untouched, which is reflected by the
        // updatedRecordings counter staying at 0.)
        expect(storageMock.uploadFile).not.toHaveBeenCalled();
        expect(plaudClientMock.downloadRecording).not.toHaveBeenCalled();
        expect(db.insert).not.toHaveBeenCalled();
    });

    it("still updates a non-tombstoned recording when versions differ", async () => {
        const existing = {
            id: "local-rec-1",
            plaudFileId: "plaud-1",
            plaudVersion: "1000",
            deletedAt: null,
        };

        buildSelectChain([
            [mockConnection],
            [{ id: "settings-1" }],
            [{ email: "test@example.com" }],
            [existingRow(existing)],
        ]);

        // Sync now performs the update inside a tombstone-rechecking
        // transaction. Stub the tx so the inner select returns a
        // non-tombstoned row and the inner update resolves; cb returns
        // true so emitEvent and the updated counter both fire.
        (db.transaction as Mock).mockImplementation(
            async (cb: (tx: unknown) => Promise<boolean>) => {
                const locked = {
                    where: vi.fn().mockReturnValue({
                        for: vi.fn().mockReturnValue({
                            limit: vi
                                .fn()
                                .mockResolvedValue([{ deletedAt: null }]),
                        }),
                    }),
                };
                const tx = {
                    select: vi.fn().mockReturnValue({
                        from: vi.fn().mockReturnValue({
                            innerJoin: vi.fn().mockReturnValue(locked),
                        }),
                    }),
                    delete: vi.fn(() => ({
                        where: vi.fn().mockResolvedValue(undefined),
                    })),
                    update: vi.fn().mockReturnValue({
                        set: vi.fn().mockReturnValue({
                            where: vi.fn().mockResolvedValue(undefined),
                        }),
                    }),
                };
                return cb(tx);
            },
        );

        const result = await syncRecordingsForUser(mockUserId);

        expect(result.updatedRecordings).toBe(1);
        expect(result.newRecordings).toBe(0);
        expect(storageMock.uploadFile).toHaveBeenCalledTimes(1);
        expect(db.transaction).toHaveBeenCalled();
    });
});

// -----------------------------------------------------------------------
// DELETE /api/recordings/[id]
// -----------------------------------------------------------------------

import { getTableName, isTable } from "drizzle-orm";
import { DELETE as deleteRecording } from "@/app/api/recordings/[id]/route";
import {
    agendaPoints,
    agendaSuggestions,
    agendaTasks,
    chatterItems,
    learnSeenNames,
    meetingAgendas,
    recordingScreenshots,
    recordings as recordingsTable,
    recordingTasks,
    taskMentions,
    taskUpdateProposals,
    transcriptCorrectionPasses,
    users,
} from "@/db/schema";
import { auth } from "@/lib/auth";
import { createMediaStorage as createStorage } from "@/lib/storage/factory";
import { emitEvent } from "@/lib/webhooks/emit";

describe("DELETE /api/recordings/[id]", () => {
    const userId = "user-123";
    const recordingId = "rec-1";
    const storagePath = "user-123/Recording-1.mp3";

    const params = Promise.resolve({ id: recordingId });
    const makeRequest = () =>
        new Request(`http://localhost/api/recordings/${recordingId}`, {
            method: "DELETE",
        });

    let txCalls: Array<{ table: string; op: "delete" | "update" }>;
    let txSets: Array<{ table: string; values: Record<string, unknown> }>;
    let lockedDeletedAt: Date | null;
    const correctionJobs = vi.fn(async (_where: unknown) => []);

    beforeEach(() => {
        vi.clearAllMocks();
        txCalls = [];
        txSets = [];
        lockedDeletedAt = null;

        (auth.api.getSession as unknown as Mock).mockResolvedValue({
            user: { id: userId },
        });

        const tableName = (table: unknown) =>
            isTable(table) ? getTableName(table) : "unknown";

        (db.transaction as Mock).mockImplementation(
            async (cb: (tx: unknown) => Promise<unknown>) => {
                const tx = {
                    // FOR UPDATE lock on the parent recording at the top
                    // of the tombstone transaction. The default stub
                    // returns a non-tombstoned row so the handler
                    // proceeds; individual tests can override.
                    select: vi.fn().mockImplementation((selection) => ({
                        from: vi.fn().mockImplementation((table: unknown) => {
                            if (table === recordingsTable) {
                                const keys = Object.keys(
                                    selection as Record<string, unknown>,
                                );
                                if (!keys.includes("deletedAt")) {
                                    return {
                                        where: vi.fn().mockReturnValue({
                                            for: vi
                                                .fn()
                                                .mockResolvedValue([
                                                    { id: recordingId },
                                                ]),
                                        }),
                                    };
                                }
                                return {
                                    where: vi.fn().mockReturnValue({
                                        for: vi.fn().mockReturnValue({
                                            limit: vi.fn().mockResolvedValue([
                                                {
                                                    deletedAt: lockedDeletedAt,
                                                    storagePath,
                                                },
                                            ]),
                                        }),
                                    }),
                                };
                            }
                            if (table === recordingTasks) {
                                const rows = [
                                    {
                                        id: "task-1",
                                        itemId: recordingId,
                                        userId,
                                    },
                                ];
                                const direct = Object.assign(
                                    Promise.resolve(rows),
                                    {
                                        orderBy: vi.fn().mockReturnValue({
                                            for: vi
                                                .fn()
                                                .mockResolvedValue(rows),
                                        }),
                                    },
                                );
                                return {
                                    where: vi.fn().mockReturnValue(direct),
                                };
                            }
                            if (table === taskMentions) {
                                const remaining = {
                                    innerJoin: vi.fn(),
                                    where: vi.fn(),
                                };
                                remaining.innerJoin.mockReturnValue(remaining);
                                const direct = Object.assign(
                                    Promise.resolve([]),
                                    {
                                        orderBy: vi.fn().mockResolvedValue([]),
                                    },
                                );
                                remaining.where.mockReturnValue(direct);
                                return remaining;
                            }
                            if (table === transcriptCorrectionPasses)
                                return {
                                    innerJoin: vi.fn().mockReturnValue({
                                        where: correctionJobs,
                                    }),
                                };
                            if (table === taskUpdateProposals) {
                                return {
                                    where: vi.fn().mockResolvedValue([]),
                                };
                            }
                            if (table === users) {
                                return {
                                    where: vi.fn().mockReturnValue({
                                        for: vi
                                            .fn()
                                            .mockResolvedValue([
                                                { id: userId },
                                            ]),
                                        limit: vi.fn().mockResolvedValue([]),
                                    }),
                                };
                            }
                            if (table === recordingScreenshots) {
                                return {
                                    where: vi.fn().mockReturnValue({
                                        orderBy: vi.fn().mockReturnValue({
                                            for: vi.fn().mockResolvedValue([]),
                                        }),
                                    }),
                                };
                            }
                            if (table === learnSeenNames) {
                                return {
                                    where: vi.fn().mockReturnValue({
                                        orderBy: vi.fn().mockReturnValue({
                                            for: vi.fn().mockResolvedValue([]),
                                        }),
                                    }),
                                };
                            }
                            if (table === chatterItems) {
                                return {
                                    where: vi.fn().mockReturnValue({
                                        orderBy: vi.fn().mockResolvedValue([
                                            {
                                                id: recordingId,
                                                kind: "audio",
                                            },
                                        ]),
                                    }),
                                };
                            }
                            // The task graph lock reads the agendas linking or
                            // citing its tasks; none do so with this one.
                            if (
                                table === agendaTasks ||
                                table === agendaPoints ||
                                table === agendaSuggestions
                            ) {
                                return { where: vi.fn().mockReturnValue({}) };
                            }
                            if (table === meetingAgendas) {
                                const ordered = Object.assign(
                                    Promise.resolve([]),
                                    { for: vi.fn().mockResolvedValue([]) },
                                );
                                return {
                                    where: vi.fn().mockReturnValue({
                                        orderBy: vi
                                            .fn()
                                            .mockReturnValue(ordered),
                                    }),
                                };
                            }
                            throw new Error("Unexpected transaction select");
                        }),
                    })),
                    delete: vi.fn((table: unknown) => ({
                        where: vi.fn().mockImplementation(() => {
                            txCalls.push({
                                table: tableName(table),
                                op: "delete",
                            });
                            return Promise.resolve(undefined);
                        }),
                    })),
                    update: vi.fn((table: unknown) => ({
                        set: vi.fn((values: Record<string, unknown>) => {
                            // The recordings tombstone update now chains
                            // .returning(...) so the handler can tell
                            // whether it actually flipped the row (and
                            // therefore should emit `recording.deleted`).
                            // Other tx.update calls in this transaction
                            // (webhook_deliveries) still resolve directly.
                            const recordWrite = () => {
                                txCalls.push({
                                    table: tableName(table),
                                    op: "update",
                                });
                                txSets.push({
                                    table: tableName(table),
                                    values,
                                });
                            };
                            const wherePromise = (): Promise<unknown> => {
                                recordWrite();
                                return Promise.resolve(undefined);
                            };
                            return {
                                where: vi.fn().mockImplementation(() => {
                                    const whereResult = wherePromise();
                                    return Object.assign(whereResult, {
                                        returning: vi
                                            .fn()
                                            .mockResolvedValue(
                                                table === recordingsTable
                                                    ? [{ id: recordingId }]
                                                    : [],
                                            ),
                                    });
                                }),
                            };
                        }),
                    })),
                };
                return cb(tx);
            },
        );
    });

    /**
     * Capture the expression handed to `.where(...)` so individual tests
     * can assert that the userId scope filter is actually present. Returns
     * a `getWhereExpr()` accessor that reads the most-recent call argument.
     */
    const stubRecordingLookup = (rows: unknown[]) => {
        const whereSpy = vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(rows),
        });
        (db.select as Mock).mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
                where: whereSpy,
            }),
        });
        return {
            getWhereExpr: () => whereSpy.mock.calls.at(-1)?.[0],
        };
    };

    /**
     * Walk a Drizzle SQL/expression tree looking for a reference to the
     * given column object. Drizzle composes `and(eq(a, b), ...)` into
     * nested objects holding `queryChunks`, `left`, `right`, etc.; we
     * recurse over the common shapes. Returns true iff `col` appears
     * anywhere in the tree.
     */
    const exprReferencesColumn = (
        expr: unknown,
        col: unknown,
        seen = new Set<unknown>(),
    ): boolean => {
        if (expr == null || typeof expr !== "object") return false;
        if (expr === col) return true;
        if (seen.has(expr)) return false;
        seen.add(expr);
        for (const key of [
            "queryChunks",
            "sql",
            "left",
            "right",
            "value",
            "args",
            "chunks",
            "expr",
        ]) {
            const v = (expr as Record<string, unknown>)[key];
            if (Array.isArray(v)) {
                if (v.some((x) => exprReferencesColumn(x, col, seen)))
                    return true;
            } else if (exprReferencesColumn(v, col, seen)) {
                return true;
            }
        }
        return false;
    };

    it("scopes the recording lookup by userId (and returns 404 when no row matches)", async () => {
        const lookup = stubRecordingLookup([]);

        const res = await deleteRecording(makeRequest(), { params });
        expect(res.status).toBe(404);
        expect(createStorage).not.toHaveBeenCalled();
        expect(db.transaction).not.toHaveBeenCalled();

        // Critical: confirm the WHERE clause references `recordings.userId`.
        // Without this assertion the test would still pass if the handler
        // dropped the userId scope filter, since the mock returns [] for
        // any query.
        const whereExpr = lookup.getWhereExpr();
        expect(whereExpr).toBeDefined();
        expect(exprReferencesColumn(whereExpr, recordingsTable.userId)).toBe(
            true,
        );
        expect(exprReferencesColumn(whereExpr, recordingsTable.id)).toBe(true);
        expect(exprReferencesColumn(whereExpr, recordingsTable.deletedAt)).toBe(
            true,
        );
    });

    it("deletes storage under the recording lock, then child rows + webhook payloads + tombstone in one tx", async () => {
        const writesBeforeStorage: number[] = [];
        const deleteFile = vi.fn(async () => {
            writesBeforeStorage.push(txCalls.length);
        });
        (createStorage as Mock).mockReturnValue({
            uploadFile: vi.fn(),
            downloadFile: vi.fn(),
            deleteFile,
        });
        stubRecordingLookup([
            { id: recordingId, userId, storagePath, deletedAt: null },
        ]);

        const res = await deleteRecording(makeRequest(), { params });
        expect(res.status).toBe(200);
        expect(correctionJobs).toHaveBeenCalledOnce();
        expect(
            exprReferencesColumn(
                correctionJobs.mock.calls[0][0],
                transcriptCorrectionPasses.userId,
            ),
        ).toBe(true);
        expect(deleteRecordingAgendaInTx).toHaveBeenCalledWith(
            expect.anything(),
            { id: recordingId, userId, at: expect.any(Date) },
        );
        // Bounded by a timeout, so slow storage cannot hold the locks.
        expect(deleteFile).toHaveBeenCalledWith(
            storagePath,
            expect.any(AbortSignal),
        );
        // Storage delete runs inside the transaction, under the recording
        // lock, before any child-row write.
        expect(deleteFile.mock.invocationCallOrder[0]).toBeGreaterThan(
            (db.transaction as Mock).mock.invocationCallOrder[0],
        );
        expect(writesBeforeStorage).toHaveLength(7);
        expect(new Set(writesBeforeStorage)).toEqual(new Set([0]));
        // All writes ran in the same transaction…
        expect(txCalls).toHaveLength(16);
        // …in this order: queued jobs → transcriptions → ai_enhancements →
        // Learn dismissals → Meet evidence → webhook redaction → recording → its item.
        expect(txCalls.map((c) => `${c.op}:${c.table}`)).toEqual([
            "update:async_jobs",
            "delete:transcriptions",
            "delete:ai_enhancements",
            "delete:summary_remarks",
            "delete:task_mentions",
            "delete:recording_tasks",
            "delete:task_content_vectors",
            "delete:task_update_proposals",
            "delete:recording_task_rejections",
            "delete:learn_dismissals",
            "delete:meet_roster_snapshots",
            "update:recordings",
            "update:webhook_deliveries",
            "update:recordings",
            "update:chatter_items",
            "delete:item_shares",
        ]);
        const webhookUpdate = txSets.find(
            (entry) => entry.table === "webhook_deliveries",
        );
        expect(webhookUpdate?.values.payload).toMatchObject({
            recording_id: recordingId,
            redacted: true,
        });
        // The item is tombstoned too, and nothing waits for Learn on it.
        const itemUpdate = txSets.find(
            (entry) => entry.table === "chatter_items",
        );
        expect(itemUpdate?.values).toMatchObject({
            deletedAt: expect.any(Date),
            summaryDueAt: null,
        });
        expect(emitEvent).toHaveBeenCalledWith(
            "recording.deleted",
            userId,
            recordingId,
        );
        expect(
            (db.transaction as Mock).mock.invocationCallOrder[0],
        ).toBeLessThan((emitEvent as Mock).mock.invocationCallOrder[0]);
    });

    it("refuses to tombstone when storage delete fails for a non-not-found reason", async () => {
        const deleteFile = vi
            .fn()
            .mockRejectedValue(new Error("S3 internal error 503"));
        (createStorage as Mock).mockReturnValue({
            uploadFile: vi.fn(),
            downloadFile: vi.fn(),
            deleteFile,
        });
        stubRecordingLookup([
            { id: recordingId, userId, storagePath, deletedAt: null },
        ]);

        const res = await deleteRecording(makeRequest(), { params });
        expect(res.status).toBe(500);
        // The transaction fails before any write, so it rolls back with no
        // tombstone and no orphan: retry is safe.
        expect(db.transaction).toHaveBeenCalledTimes(1);
        expect(txCalls).toHaveLength(0);
        expect(emitEvent).not.toHaveBeenCalled();
    });

    it("still tombstones when storage reports the object is already gone", async () => {
        const deleteFile = vi
            .fn()
            .mockRejectedValue(
                new Error("Failed to delete file from local storage: ENOENT"),
            );
        (createStorage as Mock).mockReturnValue({
            uploadFile: vi.fn(),
            downloadFile: vi.fn(),
            deleteFile,
        });
        stubRecordingLookup([
            { id: recordingId, userId, storagePath, deletedAt: null },
        ]);

        const res = await deleteRecording(makeRequest(), { params });
        expect(res.status).toBe(200);
        expect(db.transaction).toHaveBeenCalledTimes(1);
        expect(txCalls.map((c) => `${c.op}:${c.table}`)).toEqual([
            "update:async_jobs",
            "delete:transcriptions",
            "delete:ai_enhancements",
            "delete:summary_remarks",
            "delete:task_mentions",
            "delete:recording_tasks",
            "delete:task_content_vectors",
            "delete:task_update_proposals",
            "delete:recording_task_rejections",
            "delete:learn_dismissals",
            "delete:meet_roster_snapshots",
            "update:recordings",
            "update:webhook_deliveries",
            "update:recordings",
            "update:chatter_items",
            "delete:item_shares",
        ]);
        expect(emitEvent).toHaveBeenCalledWith(
            "recording.deleted",
            userId,
            recordingId,
        );
    });

    it("bails out cleanly when a concurrent DELETE has already tombstoned the row", async () => {
        // Both DELETE requests pass the pre-transaction read because the
        // recording is still active when they each look it up. The
        // tombstone-detection happens under FOR UPDATE inside the
        // transaction: the loser sees `deletedAt != null` and returns
        // false from the cb so no child-row deletes, no webhook payload
        // redaction, no second `recording.deleted` emit fire.
        const deleteFile = vi.fn().mockResolvedValue(undefined);
        (createStorage as Mock).mockReturnValue({
            uploadFile: vi.fn(),
            downloadFile: vi.fn(),
            deleteFile,
        });
        stubRecordingLookup([
            { id: recordingId, userId, storagePath, deletedAt: null },
        ]);

        lockedDeletedAt = new Date("2024-02-01T00:00:00Z");

        const res = await deleteRecording(makeRequest(), { params });
        expect(res.status).toBe(200);
        expect(deleteFile).not.toHaveBeenCalled();
        expect(txCalls).toHaveLength(0);
        expect(emitEvent).not.toHaveBeenCalled();
    });
});
