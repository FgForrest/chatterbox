import { setTimeout as delay } from "node:timers/promises";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { nanoid } from "nanoid";
import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import { explainScopedTaskCandidatePlan } from "@/db/queries/tasks";
import {
    chatterItems,
    itemShares,
    mailContents,
    mailMessages,
    mailPendingShares,
    recordingFolderAssignments,
    recordingFolders,
    recordings,
    recordingTasks,
    taskContentVectors,
    taskMentions,
    taskVectors,
    transcriptions,
    users,
} from "@/db/schema";
import { audioContentFrom } from "@/lib/content/audio-content";
import { readItemContent } from "@/lib/content/read-item-content";
import { encryptJsonField, encryptText } from "@/lib/encryption/fields";
import type { EmbeddingBatch } from "@/lib/knowledge/embeddings";
import { domainLookupHash, lookupHash } from "@/lib/knowledge/lookup-hash";
import { encodeVector } from "@/lib/knowledge/vector-search";
import type { TaskViewer } from "@/lib/tasks/access";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const { dbProxy, dbRef, embeddingClientMock } = vi.hoisted(() => {
    const ref: { current: Record<PropertyKey, unknown> | null } = {
        current: null,
    };
    return {
        dbRef: ref,
        embeddingClientMock: vi.fn(),
        dbProxy: new Proxy(
            {},
            {
                get: (_target, property: string | symbol) => {
                    if (!ref.current)
                        throw new Error("test database not ready");
                    const value = ref.current[property];
                    return typeof value === "function"
                        ? value.bind(ref.current)
                        : value;
                },
            },
        ),
    };
});

vi.mock("@/db", () => ({ db: dbProxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({
    env: {
        EMBEDDING_BASE_URL: undefined,
        EMBEDDING_MODEL: "test-embedding",
        ENCRYPTION_KEY:
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        BETTER_AUTH_SECRET: "task-candidates-test-secret",
        DATABASE_URL: "postgres://unused",
        MAIL_DOMAIN: "klepna.example",
    },
}));
vi.mock("@/lib/org/config", () => ({
    getOrgUserId: async () => "candidate-org",
    isOrgScopeVisible: () => true,
    assertOrgScopeWritable: vi.fn(),
}));
vi.mock("@/lib/export/document-sidecars", () => ({
    exportRecordingSidecarsIfEnabled: vi.fn(),
    refreshExistingRecordingSidecars: vi.fn(),
}));
vi.mock("@/lib/sharing/notify", () => ({ notifyItemChanged: vi.fn() }));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/knowledge/embeddings", () => ({
    embeddingClient: embeddingClientMock,
}));
vi.mock("@/lib/mail/addresses", () => ({
    resolveLocalPart: async (localPart: string) =>
        localPart === "owner.secret" ? { kind: "secret", localPart } : null,
}));

import {
    loadTasksPromptContext,
    persistContentVectors,
    searchAssignedMergeCandidates,
    searchMergeCandidates,
} from "@/lib/tasks/proposals";
import { TASK_CANDIDATE_LIMIT, taskContentChunks } from "@/lib/tasks/ranking";
import { mergeTaskIntoTask } from "@/lib/tasks/tasks";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;
const OWNER = "candidate-owner";
const OTHER = "candidate-other";
const ORG = "candidate-org";
const TARGET = "candidate-target";

const reviewer: TaskViewer = {
    userId: OWNER,
    emailHash: lookupHash("owner@example.test"),
    isOrg: false,
    isCurator: false,
    orgUserId: ORG,
    includeReceived: true,
};

describeWithDatabase("task candidates in an item's folder scope", () => {
    let database: TestPostgresDatabase | null = null;

    function db() {
        if (!database) throw new Error("test database not ready");
        return database.db;
    }

    async function folder(
        id: string,
        userId: string,
        parentId: string | null,
        kind: "private" | "public" | "custom" = "custom",
    ) {
        await db()
            .insert(recordingFolders)
            .values({
                id,
                userId,
                parentId,
                name: encryptText(id),
                nameHash: lookupHash(id),
                kind,
            });
    }

    async function item(id: string, userId: string, kind: "audio" | "mail") {
        await db()
            .insert(chatterItems)
            .values({
                id,
                userId,
                kind,
                title: encryptText(id),
                occurredAt: new Date("2026-10-01T00:00:00.000Z"),
            });
    }

    async function candidate(input: {
        id: string;
        itemId: string;
        userId: string;
        text: string;
        view: "private" | "org";
        decision?: "home" | "accepted" | "suggested";
        statementAt?: Date;
    }) {
        await db()
            .insert(recordingTasks)
            .values({
                id: input.id,
                itemId: input.itemId,
                userId: input.userId,
                status: "open",
                text: encryptText(input.text),
                source: "manual",
            });
        await db()
            .insert(taskMentions)
            .values({
                id: `${input.id}-mention`,
                taskId: input.id,
                itemId: input.itemId,
                userId: input.userId,
                view: input.view,
                statementAt:
                    input.statementAt ?? new Date("2026-10-01T00:00:00.000Z"),
                matchDecision: input.decision ?? "home",
            });
    }

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "task_candidates",
        );
        dbRef.current = database.db as unknown as Record<PropertyKey, unknown>;
    }, 120_000);

    afterAll(async () => {
        dbRef.current = null;
        await database?.dispose();
    }, 30_000);

    beforeEach(async () => {
        embeddingClientMock.mockReset();
        embeddingClientMock.mockReturnValue(null);
        await db().delete(users);
        await db()
            .insert(users)
            .values([
                { id: OWNER, email: "owner@example.test" },
                { id: OTHER, email: "other@example.test" },
                { id: ORG, email: "org@example.test", role: "org" },
            ]);
        await item(TARGET, OWNER, "mail");

        await folder("private-root", OWNER, null, "private");
        await folder("private-a", OWNER, "private-root");
        await folder("private-a-child", OWNER, "private-a");
        await folder("private-b", OWNER, "private-root");
        await folder("private-b-child", OWNER, "private-b");
        await folder("private-outside", OWNER, "private-root");
        await folder("org-root", ORG, null, "public");
        await folder("org-team", ORG, "org-root");
        await folder("org-team-child", ORG, "org-team");

        await db()
            .insert(recordingFolderAssignments)
            .values([
                { itemId: TARGET, userId: OWNER, folderId: "private-a" },
                { itemId: TARGET, userId: OWNER, folderId: "private-b" },
            ]);
        await db().insert(mailPendingShares).values({
            itemId: TARGET,
            userId: OWNER,
            folderId: "org-team",
        });
    });

    it("uses the scope union and descendants, includes intended Organization tasks, and respects mention visibility", async () => {
        const sources = [
            ["source-a", OWNER, "mail", "private-a-child"],
            ["source-b", OWNER, "audio", "private-b-child"],
            ["source-out", OWNER, "mail", "private-outside"],
            ["source-root", OWNER, "mail", "private-root"],
            ["source-org", OTHER, "audio", "org-team-child"],
            ["source-other-private", OTHER, "mail", "private-a-child"],
            ["source-suggested", OWNER, "mail", "private-a-child"],
        ] as const;
        for (const [id, userId, kind, folderId] of sources) {
            await item(id, userId, kind);
            await db().insert(recordingFolderAssignments).values({
                itemId: id,
                userId,
                folderId,
            });
        }
        await candidate({
            id: "task-a",
            itemId: "source-a",
            userId: OWNER,
            text: "Prepare launch brief",
            view: "private",
        });
        await candidate({
            id: "task-b",
            itemId: "source-b",
            userId: OWNER,
            text: "Review launch budget",
            view: "private",
        });
        await candidate({
            id: "task-out",
            itemId: "source-out",
            userId: OWNER,
            text: "Outside task",
            view: "private",
        });
        await candidate({
            id: "task-root",
            itemId: "source-root",
            userId: OWNER,
            text: "Root task",
            view: "private",
        });
        await candidate({
            id: "task-org",
            itemId: "source-org",
            userId: OTHER,
            text: "Organization launch task",
            view: "org",
        });
        await candidate({
            id: "task-other-private",
            itemId: "source-other-private",
            userId: OTHER,
            text: "Other user's private task",
            view: "private",
        });
        await candidate({
            id: "task-suggested",
            itemId: "source-suggested",
            userId: OWNER,
            text: "Unaccepted match",
            view: "private",
            decision: "suggested",
        });

        await db()
            .insert(recordingTasks)
            .values({
                id: "filed-own-candidate",
                userId: OWNER,
                source: "personal",
                status: "open",
                folderId: "private-a-child",
                text: encryptText("Review the launch brief"),
            });

        const context = await loadTasksPromptContext({
            recording: {
                id: TARGET,
                userId: OWNER,
                occurredAt: new Date("2026-10-15T10:00:00.000Z"),
                timezone: null,
                zonemins: null,
            },
            transcriptionId: null,
            orgView: false,
            reviewer,
            noun: "mail",
            itemText: "The launch brief and budget need review.",
        });
        const ids = [...context.refs.values()];

        expect(ids).toEqual(
            expect.arrayContaining([
                "task-a",
                "task-b",
                "task-org",
                "filed-own-candidate",
            ]),
        );
        expect(ids).not.toEqual(
            expect.arrayContaining([
                "task-out",
                "task-root",
                "task-other-private",
                "task-suggested",
            ]),
        );
        expect(context.text).toContain("Organization launch task");
        expect(context.text).not.toContain("Other user's private task");
    });

    it("masks a secret mail address in task context for an audio summary prompt", async () => {
        await item("audio-target", OWNER, "audio");
        await db().insert(recordingFolderAssignments).values({
            itemId: "audio-target",
            userId: OWNER,
            folderId: "private-a",
        });
        await item("mail-source", OWNER, "mail");
        await db().insert(recordingFolderAssignments).values({
            itemId: "mail-source",
            userId: OWNER,
            folderId: "private-a",
        });
        await candidate({
            id: "mail-task",
            itemId: "mail-source",
            userId: OWNER,
            text: "Reply to owner.secret@klepna.example",
            view: "private",
        });

        const context = await loadTasksPromptContext({
            recording: {
                id: "audio-target",
                userId: OWNER,
                occurredAt: new Date("2026-10-15T10:00:00.000Z"),
                timezone: null,
                zonemins: null,
            },
            transcriptionId: null,
            orgView: false,
            reviewer,
            noun: "recording",
            itemText: "Reply to the owner",
        });

        expect(context.text).toContain("owner.••••••@klepna.example");
        expect(context.text).not.toContain("owner.secret@klepna.example");
    });

    it("computes a missing current-generation task vector lazily and reuses it", async () => {
        await item("source-vector", OWNER, "mail");
        await db().insert(recordingFolderAssignments).values({
            itemId: "source-vector",
            userId: OWNER,
            folderId: "private-a-child",
        });
        await candidate({
            id: "task-vector",
            itemId: "source-vector",
            userId: OWNER,
            text: "Prepare launch brief",
            view: "private",
        });
        const embed = vi.fn(async (texts: readonly string[]) =>
            texts.map(() => Float32Array.from([1, 0])),
        );
        embeddingClientMock.mockReturnValue({
            model: "candidate-model",
            available: true,
            embed,
        });
        const input = {
            recording: {
                id: TARGET,
                userId: OWNER,
                occurredAt: new Date("2026-10-15T10:00:00.000Z"),
                timezone: null,
                zonemins: null,
            },
            transcriptionId: null,
            orgView: false,
            reviewer,
            noun: "mail" as const,
            itemText: "Discuss the launch brief.",
        };

        await loadTasksPromptContext(input);
        await loadTasksPromptContext(input);

        expect(embed).toHaveBeenCalledTimes(2);
        expect(embed.mock.calls[0]?.[0]).toHaveLength(2);
        expect(embed.mock.calls[1]?.[0]).toHaveLength(1);
        expect(await db().select().from(taskVectors)).toHaveLength(1);
    });

    it("sends exactly the top 40 with a stable order for ties", async () => {
        await item("source-limit", OWNER, "mail");
        await db().insert(recordingFolderAssignments).values({
            itemId: "source-limit",
            userId: OWNER,
            folderId: "private-a-child",
        });
        const ids = Array.from(
            { length: TASK_CANDIDATE_LIMIT + 2 },
            (_, index) => `task-limit-${String(index).padStart(2, "0")}`,
        );
        await db()
            .insert(recordingTasks)
            .values(
                ids.map((id) => ({
                    id,
                    itemId: "source-limit",
                    userId: OWNER,
                    status: "open" as const,
                    text: encryptText("Same candidate text"),
                    source: "manual" as const,
                })),
            );
        await db()
            .insert(taskMentions)
            .values(
                ids.map((taskId) => ({
                    id: `${taskId}-mention`,
                    taskId,
                    itemId: "source-limit",
                    userId: OWNER,
                    view: "private" as const,
                    statementAt: new Date("2026-10-01T00:00:00.000Z"),
                    matchDecision: "home" as const,
                })),
            );

        const context = await loadTasksPromptContext({
            recording: {
                id: TARGET,
                userId: OWNER,
                occurredAt: new Date("2026-10-15T10:00:00.000Z"),
                timezone: null,
                zonemins: null,
            },
            transcriptionId: null,
            orgView: false,
            reviewer,
            noun: "mail",
            itemText: "No overlapping vocabulary",
        });

        expect([...context.refs.values()]).toEqual(
            ids.slice(0, TASK_CANDIDATE_LIMIT),
        );
    });

    it("uses linked visible mentions for the folder tier and searches outside it", async () => {
        const sources = [
            ["search-in", OWNER, "private-a-child"],
            ["search-out", OWNER, "private-outside"],
            ["search-other-private", OTHER, "private-a-child"],
            ["search-other-shared-mention", OTHER, "org-team-child"],
            ["search-suggested", OWNER, "private-a-child"],
        ] as const;
        for (const [id, userId, folderId] of sources) {
            await item(id, userId, "mail");
            await db().insert(recordingFolderAssignments).values({
                itemId: id,
                userId,
                folderId,
            });
        }
        await candidate({
            id: "search-task-in",
            itemId: "search-in",
            userId: OWNER,
            text: "Prepare the quarterly launch brief",
            view: "private",
        });
        await candidate({
            id: "search-task-out",
            itemId: "search-out",
            userId: OWNER,
            text: "Prepare the quarterly launch brief outside",
            view: "private",
        });
        await candidate({
            id: "search-task-other-private",
            itemId: "search-other-private",
            userId: OTHER,
            text: "Prepare the quarterly launch brief privately",
            view: "private",
        });
        await db()
            .insert(taskMentions)
            .values({
                id: "search-task-other-private-shared-mention",
                taskId: "search-task-other-private",
                itemId: "search-other-shared-mention",
                userId: OTHER,
                view: "org",
                statementAt: new Date("2026-10-02T00:00:00.000Z"),
                matchDecision: "accepted",
            });
        await candidate({
            id: "search-task-suggested",
            itemId: "search-suggested",
            userId: OWNER,
            text: "Prepare the quarterly launch brief suggestion",
            view: "private",
            decision: "suggested",
        });

        const result = await searchMergeCandidates(reviewer, TARGET, {
            text: "quarterly launch brief",
            offset: 0,
            limit: 20,
        });

        expect(result.candidates.map(({ id, group }) => [id, group])).toEqual([
            ["search-task-in", "folder"],
            ["search-task-suggested", "other"],
            ["search-task-out", "other"],
        ]);
        expect(result.nextOffset).toBeNull();
    });

    it("finds accepted tasks from the same item without returning the source or proposals", async () => {
        await candidate({
            id: "same-item-source",
            itemId: TARGET,
            userId: OWNER,
            text: "Source task",
            view: "private",
        });
        await candidate({
            id: "same-item-target",
            itemId: TARGET,
            userId: OWNER,
            text: "Consolidate the launch notes",
            view: "private",
        });
        await db()
            .insert(recordingTasks)
            .values({
                id: "same-item-proposal",
                itemId: TARGET,
                userId: OWNER,
                status: "proposed",
                text: encryptText("Consolidate the launch notes proposal"),
                source: "riffado",
            });
        await db()
            .insert(taskMentions)
            .values({
                id: "same-item-proposal-mention",
                taskId: "same-item-proposal",
                itemId: TARGET,
                userId: OWNER,
                view: "private",
                statementAt: new Date("2026-10-01T00:00:00.000Z"),
                matchDecision: "home",
            });

        const result = await searchMergeCandidates(reviewer, TARGET, {
            text: "consolidate launch notes",
            sourceTaskId: "same-item-source",
            offset: 0,
            limit: 20,
        });

        expect(result.candidates.map((row) => row.id)).toContain(
            "same-item-target",
        );
        expect(result.candidates.map((row) => row.id)).not.toContain(
            "same-item-source",
        );
        expect(result.candidates.map((row) => row.id)).not.toContain(
            "same-item-proposal",
        );
    });

    it("finds a matching task outside the summary's top 40 and paginates", async () => {
        await item("search-many-source", OWNER, "mail");
        await db().insert(recordingFolderAssignments).values({
            itemId: "search-many-source",
            userId: OWNER,
            folderId: "private-a-child",
        });
        const ordinaryIds = Array.from(
            { length: TASK_CANDIDATE_LIMIT + 1 },
            (_, index) => `search-many-${String(index).padStart(2, "0")}`,
        );
        for (const id of ordinaryIds) {
            await candidate({
                id,
                itemId: "search-many-source",
                userId: OWNER,
                text: "Routine status follow up",
                view: "private",
            });
        }
        await candidate({
            id: "search-many-exact",
            itemId: "search-many-source",
            userId: OWNER,
            text: "Calibrate the cobalt spectrometer",
            view: "private",
            statementAt: new Date("2026-09-01T00:00:00.000Z"),
        });
        await candidate({
            id: "search-many-second",
            itemId: "search-many-source",
            userId: OWNER,
            text: "Inspect the cobalt spectrometer",
            view: "private",
            statementAt: new Date("2026-08-01T00:00:00.000Z"),
        });

        const context = await loadTasksPromptContext({
            recording: {
                id: TARGET,
                userId: OWNER,
                occurredAt: new Date("2026-10-15T10:00:00.000Z"),
                timezone: null,
                zonemins: null,
            },
            transcriptionId: null,
            orgView: false,
            reviewer,
            noun: "mail",
            itemText: "Routine status follow up",
        });
        expect([...context.refs.values()]).not.toContain("search-many-exact");

        const first = await searchMergeCandidates(reviewer, TARGET, {
            text: "cobalt spectrometer calibration",
            offset: 0,
            limit: 1,
        });
        const second = await searchMergeCandidates(reviewer, TARGET, {
            text: "cobalt spectrometer calibration",
            offset: first.nextOffset ?? 0,
            limit: 1,
        });

        expect(first.candidates.map((row) => row.id)).toEqual([
            "search-many-exact",
        ]);
        expect(first.nextOffset).toBe(1);
        expect(second.candidates.map((row) => row.id)).toEqual([
            "search-many-second",
        ]);
    });

    it("matches prefixes without diacritics", async () => {
        await item("search-prefix-source", OWNER, "mail");
        await db().insert(recordingFolderAssignments).values({
            itemId: "search-prefix-source",
            userId: OWNER,
            folderId: "private-a-child",
        });
        await candidate({
            id: "search-prefix-task",
            itemId: "search-prefix-source",
            userId: OWNER,
            text: "Inspect the mólo crane",
            view: "private",
        });

        const result = await searchMergeCandidates(reviewer, TARGET, {
            text: "mol",
            offset: 0,
            limit: 20,
        });

        expect(result.candidates.map((row) => row.id)).toEqual([
            "search-prefix-task",
        ]);
    });

    it("ranks an empty search against the item's content", async () => {
        await db()
            .update(chatterItems)
            .set({ title: encryptText("Calibrate the cobalt spectrometer") })
            .where(eq(chatterItems.id, TARGET));
        await db()
            .insert(mailMessages)
            .values({
                id: TARGET,
                userId: OWNER,
                rawHash: "target-mail",
                receivedAt: new Date("2026-10-01T00:00:00.000Z"),
                sizeBytes: 1,
                auth: {},
                senderVerified: true,
            });
        await db()
            .insert(mailContents)
            .values({
                id: "target-content",
                itemId: TARGET,
                userId: OWNER,
                revision: 3,
                parserVersion: 1,
                segments: encryptJsonField([
                    {
                        index: 0,
                        role: "body",
                        participantRef: null,
                        depth: 0,
                        at: null,
                        text: "Calibrate the cobalt spectrometer",
                    },
                ]),
            });
        await item("search-empty-similar", OWNER, "mail");
        await item("search-empty-recent", OWNER, "mail");
        await db()
            .insert(recordingFolderAssignments)
            .values([
                {
                    itemId: "search-empty-similar",
                    userId: OWNER,
                    folderId: "private-a-child",
                },
                {
                    itemId: "search-empty-recent",
                    userId: OWNER,
                    folderId: "private-a-child",
                },
            ]);
        await candidate({
            id: "search-empty-similar-task",
            itemId: "search-empty-similar",
            userId: OWNER,
            text: "Calibrate the cobalt spectrometer",
            view: "private",
            statementAt: new Date("2026-09-01T00:00:00.000Z"),
        });
        const embed = vi.fn(async (texts: readonly string[]) =>
            texts.map((value) =>
                Float32Array.from([
                    value.includes("cobalt") ? 1 : 0,
                    value.includes("catering") ? 1 : 0,
                ]),
            ),
        );
        embeddingClientMock.mockReturnValue({
            model: "candidate-model",
            available: true,
            embed,
        });
        await candidate({
            id: "search-empty-recent-task",
            itemId: "search-empty-recent",
            userId: OWNER,
            text: "Book catering",
            view: "private",
            statementAt: new Date("2026-10-10T00:00:00.000Z"),
        });
        await db()
            .insert(taskContentVectors)
            .values([
                {
                    id: "target-content-old-revision",
                    userId: OWNER,
                    itemId: TARGET,
                    contentSourceId: "target-content",
                    contentRevision: 2,
                    vectorGeneration: "candidate-model",
                    chunkIndex: 0,
                    dim: 2,
                    vector: "stale-revision",
                    inputHmac: "0".repeat(64),
                },
                {
                    id: "target-content-old-generation",
                    userId: OWNER,
                    itemId: TARGET,
                    contentSourceId: "target-content",
                    contentRevision: 3,
                    vectorGeneration: "old-model",
                    chunkIndex: 0,
                    dim: 2,
                    vector: "stale-generation",
                    inputHmac: "0".repeat(64),
                },
            ]);

        const result = await searchMergeCandidates(reviewer, TARGET, {
            text: "",
            offset: 0,
            limit: 1,
        });

        expect(result.candidates.map((row) => row.id)).toEqual([
            "search-empty-similar-task",
        ]);
        expect(result.nextOffset).toBe(1);
        embeddingClientMock.mockClear();
        const secondPage = await searchMergeCandidates(reviewer, TARGET, {
            text: "",
            offset: 1,
            limit: 1,
            pageIds: result.remaining?.map(({ id }) => id),
        });
        expect(secondPage.candidates.map((row) => row.id)).toEqual([
            "search-empty-recent-task",
        ]);
        expect(embeddingClientMock).not.toHaveBeenCalled();
        expect(embed).not.toHaveBeenCalled();
        expect(await db().select().from(taskContentVectors)).toHaveLength(2);
    });

    it("keeps successful content and task vector batches after a later batch fails", async () => {
        await db()
            .insert(mailMessages)
            .values({
                id: TARGET,
                userId: OWNER,
                rawHash: "partial-target-mail",
                receivedAt: new Date("2026-10-01T00:00:00.000Z"),
                sizeBytes: 1,
                auth: {},
                senderVerified: true,
            });
        await db()
            .insert(mailContents)
            .values({
                id: "partial-content",
                itemId: TARGET,
                userId: OWNER,
                revision: 1,
                parserVersion: 1,
                segments: encryptJsonField([
                    {
                        index: 0,
                        role: "body",
                        participantRef: null,
                        depth: 0,
                        at: null,
                        text: "Prepare the launch brief",
                    },
                ]),
            });
        await item("partial-source", OWNER, "mail");
        await db().insert(recordingFolderAssignments).values({
            itemId: "partial-source",
            userId: OWNER,
            folderId: "private-a-child",
        });
        await candidate({
            id: "partial-task-a",
            itemId: "partial-source",
            userId: OWNER,
            text: "Prepare the launch brief",
            view: "private",
        });
        await candidate({
            id: "partial-task-b",
            itemId: "partial-source",
            userId: OWNER,
            text: "Book the launch venue",
            view: "private",
        });
        let invocation = 0;
        const embed = vi.fn(
            async (
                texts: readonly string[],
                options: {
                    onBatch?: (batch: EmbeddingBatch) => void | Promise<void>;
                } = {},
            ) => {
                invocation++;
                const vectors = texts.map(() => Float32Array.from([1, 0]));
                if (invocation === 1) {
                    await options.onBatch?.({
                        start: 0,
                        texts: texts.slice(0, 2),
                        vectors: vectors.slice(0, 2),
                    });
                    throw new Error("second request failed");
                }
                await options.onBatch?.({ start: 0, texts, vectors });
                return vectors;
            },
        );
        embeddingClientMock.mockReturnValue({
            model: "candidate-model",
            available: true,
            embed,
        });
        const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
        const content = await readItemContent(OWNER, TARGET);
        if (!content) throw new Error("Missing mail content");
        const search = () =>
            loadTasksPromptContext({
                recording: {
                    id: TARGET,
                    userId: OWNER,
                    occurredAt: new Date(),
                    timezone: null,
                    zonemins: null,
                },
                transcriptionId: null,
                orgView: false,
                reviewer,
                rankingContent: { content, title: TARGET },
            });

        await search();
        warning.mockRestore();

        expect(await db().select().from(taskContentVectors)).toHaveLength(1);
        expect(await db().select().from(taskVectors)).toHaveLength(1);

        await search();

        expect(embed).toHaveBeenCalledTimes(2);
        expect(embed.mock.calls[1]?.[0]).toHaveLength(1);
        expect(await db().select().from(taskContentVectors)).toHaveLength(1);
        expect(await db().select().from(taskVectors)).toHaveLength(2);
    });

    it("keeps content vectors owner-scoped and refuses writes after mail content expires", async () => {
        const generation = "candidate-model#r1";
        const key = {
            itemId: TARGET,
            userId: OWNER,
            sourceId: nanoid(),
            revision: 1,
        };
        await db()
            .insert(mailMessages)
            .values({
                id: TARGET,
                userId: OWNER,
                rawHash: "owner-mail",
                receivedAt: new Date("2026-10-01T00:00:00.000Z"),
                sizeBytes: 2,
                auth: {},
                senderVerified: true,
            });
        await db()
            .insert(mailContents)
            .values({
                id: key.sourceId,
                itemId: TARGET,
                userId: OWNER,
                parserVersion: 1,
                revision: key.revision,
                segments: encryptJsonField([]),
            });
        await persistContentVectors(
            key,
            generation,
            ["Owner content"],
            new Map([[0, Float32Array.from([1, 0])]]),
        );
        const selectVector = () =>
            db()
                .select({
                    userId: taskContentVectors.userId,
                    inputHmac: taskContentVectors.inputHmac,
                    dim: taskContentVectors.dim,
                })
                .from(taskContentVectors);
        const ownerRows = await selectVector();

        await persistContentVectors(
            { ...key, userId: OTHER },
            generation,
            ["Other user content"],
            new Map([[0, Float32Array.from([0, 1, 0])]]),
        );

        expect(await selectVector()).toEqual(ownerRows);

        await persistContentVectors(
            key,
            generation,
            ["Changed owner content"],
            new Map([[0, Float32Array.from([1, 0, 0, 1])]]),
        );

        const updatedRows = await selectVector();
        expect(updatedRows).toHaveLength(1);
        expect(updatedRows[0]?.userId).toBe(OWNER);
        expect(updatedRows[0]?.inputHmac).not.toBe(ownerRows[0]?.inputHmac);
        expect(updatedRows[0]?.dim).toBe(4);

        await db()
            .delete(mailContents)
            .where(eq(mailContents.id, key.sourceId));
        await db()
            .delete(taskContentVectors)
            .where(eq(taskContentVectors.itemId, TARGET));
        await persistContentVectors(
            key,
            generation,
            ["Owner content"],
            new Map([[0, Float32Array.of(1, 0)]]),
        );
        expect(await selectVector()).toEqual([]);
    });

    async function reviewRecording(id: string) {
        await item(id, OWNER, "audio");
        await db()
            .insert(recordings)
            .values({
                id,
                userId: OWNER,
                deviceSn: "test-recorder",
                plaudFileId: id,
                duration: 1_000,
                endTime: new Date("2026-10-01T10:00:00.000Z"),
                filesize: 0,
                fileMd5: "",
                storageType: "local",
                storagePath: id,
                plaudVersion: "1",
            });
    }

    async function reviewProposal(id: string, itemId: string) {
        await db()
            .insert(recordingTasks)
            .values({
                id,
                itemId,
                userId: OWNER,
                status: "proposed",
                source: "riffado",
                text: encryptText("Review the launch plan"),
            });
        await db()
            .insert(taskMentions)
            .values({
                id: `${id}-mention`,
                taskId: id,
                itemId,
                userId: OWNER,
                view: "private",
                statementAt: new Date("2026-10-01T10:00:00.000Z"),
                matchDecision: "home",
            });
    }

    it("offers mergeable Organization targets during private review, before publication", async () => {
        const recording = "pending-review";
        await reviewRecording(recording);
        await db()
            .insert(mailPendingShares)
            .values({ itemId: recording, userId: OWNER, folderId: "org-team" });
        await reviewProposal("review-source", recording);
        const targets = [
            ["folder-org", OTHER, "org-team-child", "org"],
            ["outside-own", OWNER, "private-outside", "private"],
            ["received", OTHER, "private-outside", "private"],
            ["hidden", OTHER, "private-outside", "private"],
            ["closed", OWNER, "private-outside", "private"],
        ] as const;
        for (const [id, userId, folderId, view] of targets) {
            await item(`${id}-item`, userId, "mail");
            if (userId === OWNER || view === "org") {
                await db()
                    .insert(recordingFolderAssignments)
                    .values({ itemId: `${id}-item`, userId, folderId });
            }
            await candidate({
                id,
                itemId: `${id}-item`,
                userId,
                text: "Review the launch plan",
                view,
            });
        }
        await db().insert(itemShares).values({
            itemId: "received-item",
            userId: OTHER,
            receiverUserId: OWNER,
            state: "accepted",
        });
        await db()
            .update(recordingTasks)
            .set({ status: "done" })
            .where(eq(recordingTasks.id, "closed"));
        await reviewProposal("another-proposal", recording);
        const query = {
            text: "launch plan",
            offset: 0,
            limit: 20,
            sourceTaskId: "review-source",
        };
        const { candidates } = await searchMergeCandidates(
            reviewer,
            recording,
            query,
        );
        expect(
            candidates.map(({ id, group, requiresDisclosureConfirmation }) => [
                id,
                group,
                requiresDisclosureConfirmation,
            ]),
        ).toEqual([
            ["folder-org", "folder", undefined],
            ["outside-own", "other", undefined],
        ]);
        const first = await searchMergeCandidates(reviewer, recording, {
            ...query,
            limit: 1,
        });
        const second = await searchMergeCandidates(reviewer, recording, {
            ...query,
            offset: first.nextOffset ?? 0,
            limit: 1,
        });
        expect([...first.candidates, ...second.candidates]).toEqual(candidates);
        expect(second.nextOffset).toBeNull();

        await db().insert(recordingFolderAssignments).values({
            itemId: recording,
            userId: OWNER,
            folderId: "org-team",
        });
        expect(
            (
                await searchMergeCandidates(reviewer, recording, query)
            ).candidates.map(({ id }) => id),
        ).toEqual(["folder-org"]);
        await db()
            .delete(recordingFolderAssignments)
            .where(eq(recordingFolderAssignments.itemId, recording));

        for (const [index, target] of candidates.entries()) {
            const sourceId = index === 0 ? "review-source" : "another-proposal";
            await expect(
                mergeTaskIntoTask(reviewer, sourceId, target.id, {
                    reviewItemId: recording,
                }),
            ).resolves.toMatchObject({ id: target.id });
        }
    });

    it("excludes targets that would exceed the merged text or note limit", async () => {
        await candidate({
            id: "open-source",
            itemId: TARGET,
            userId: OWNER,
            text: "x".repeat(1_000),
            view: "private",
        });
        await db()
            .update(recordingTasks)
            .set({ note: encryptText("n".repeat(1_000)) })
            .where(eq(recordingTasks.id, "open-source"));
        for (const [id, text, note] of [
            ["fits", "Fits", "Note"],
            ["too-much-text", "x".repeat(1_000), ""],
            ["too-much-note", "Fits", "n".repeat(1_000)],
        ]) {
            await candidate({
                id,
                itemId: TARGET,
                userId: OWNER,
                text,
                view: "private",
            });
            await db()
                .update(recordingTasks)
                .set({ note: encryptText(note) })
                .where(eq(recordingTasks.id, id));
        }
        const page = await searchAssignedMergeCandidates(
            reviewer,
            "open-source",
            { text: "", offset: 0, limit: 20 },
        );
        expect(page?.candidates.map(({ id }) => id)).toEqual(["fits"]);
        await expect(
            mergeTaskIntoTask(reviewer, "open-source", "fits"),
        ).resolves.toMatchObject({ id: "fits" });
    });

    it("returns lexical pages during a slow semantic lookup and stops waiting after about three seconds", async () => {
        for (const [id, text] of [
            ["lexical-first", "Inspect the mooring"],
            ["lexical-second", "Inspect the mooring rope"],
            ["semantic", "Review dock hardware"],
            ["missing-vector", "Review dock equipment"],
        ]) {
            await candidate({
                id,
                itemId: TARGET,
                userId: OWNER,
                text,
                view: "private",
            });
        }
        await db()
            .insert(taskVectors)
            .values({
                userId: OWNER,
                taskId: "semantic",
                vectorGeneration: "candidate-model#r1",
                dim: 2,
                vector: encryptText(encodeVector(Float32Array.of(1, 0))),
                inputHmac: domainLookupHash(
                    "vector-input",
                    "Review dock hardware",
                ),
            });
        const embed = vi.fn(
            async (
                _texts: readonly string[],
                options?: { signal?: AbortSignal },
            ) => {
                await delay(5_000, undefined, { signal: options?.signal });
                return [Float32Array.of(1, 0)];
            },
        );
        embeddingClientMock.mockReturnValue({
            model: "candidate-model",
            available: true,
            embed,
        });
        const query = { text: "inspect mooring", offset: 0, limit: 1 };
        const start = performance.now();
        const similar = searchMergeCandidates(reviewer, TARGET, {
            ...query,
            similar: true,
        });
        const first = await searchMergeCandidates(reviewer, TARGET, query);
        const next = await searchMergeCandidates(reviewer, TARGET, {
            ...query,
            offset: first.nextOffset ?? 0,
        });
        const empty = await searchMergeCandidates(reviewer, TARGET, {
            ...query,
            text: "",
        });
        expect(performance.now() - start).toBeLessThan(2_000);
        expect(first.candidates.map(({ id }) => id)).toEqual(["lexical-first"]);
        expect(next.candidates.map(({ id }) => id)).toEqual(["lexical-second"]);
        expect(empty.candidates).toHaveLength(1);
        expect(await similar).toEqual({ candidates: [], nextOffset: null });
        expect(performance.now() - start).toBeLessThan(4_800);
        expect(embed.mock.calls.map(([inputs]) => inputs)).toEqual([
            ["inspect mooring"],
        ]);

        embed.mockResolvedValue([Float32Array.of(1, 0)]);
        const result = await searchMergeCandidates(reviewer, TARGET, {
            ...query,
            similar: true,
        });
        expect(result.candidates.map(({ id, group }) => [id, group])).toEqual([
            ["semantic", "similar"],
        ]);
        await searchMergeCandidates(reviewer, TARGET, {
            ...query,
            similar: true,
            offset: 1,
        });
        expect(embed).toHaveBeenCalledTimes(2);
    }, 10_000);

    it("shares the folder-first vector budget across search modes and stops between batches on abort", async () => {
        const text = "Review dock hardware";
        const generation = "candidate-model#r1";
        const vector = Float32Array.of(1, 0);
        const folderCount = 4_000;
        const outsideCount = 1_100;
        const rows = Array.from(
            { length: folderCount + outsideCount },
            (_, index) => ({
                id: `vector-candidate-${index}`,
                folderId: index < folderCount ? "private-a" : "private-outside",
                userId: OWNER,
                status: "open" as const,
                source: "personal" as const,
                text: encryptText(text),
                updatedAt: new Date(Date.UTC(2026, 9, 1) + index),
            }),
        );
        for (let offset = 0; offset < rows.length; offset += 500)
            await db()
                .insert(recordingTasks)
                .values(rows.slice(offset, offset + 500));
        await db()
            .insert(taskVectors)
            .values(
                [0, 4_099, 4_100].map((index) => ({
                    userId: OWNER,
                    taskId: `vector-candidate-${index}`,
                    vectorGeneration: generation,
                    dim: 2,
                    vector: encryptText(encodeVector(vector)),
                    inputHmac: domainLookupHash("vector-input", text),
                })),
            );
        await db()
            .insert(mailMessages)
            .values({
                id: TARGET,
                userId: OWNER,
                rawHash: "vector-budget-mail",
                receivedAt: new Date("2026-10-01T00:00:00.000Z"),
                sizeBytes: 1,
                auth: {},
                senderVerified: true,
            });
        await db()
            .insert(mailContents)
            .values({
                id: "vector-budget",
                itemId: TARGET,
                userId: OWNER,
                parserVersion: 1,
                revision: 1,
                segments: encryptJsonField([]),
            });
        await persistContentVectors(
            {
                itemId: TARGET,
                userId: OWNER,
                sourceId: "vector-budget",
                revision: 1,
            },
            generation,
            [TARGET],
            new Map([[0, vector]]),
        );
        const embed = vi.fn(async () => [vector]);
        embeddingClientMock.mockReturnValue({
            model: "candidate-model",
            available: true,
            embed,
        });
        const query = { text: "mooring", offset: 0, limit: 20, similar: true };
        let controller: AbortController | undefined;
        const vectorReads = vi.fn<(ids: string[]) => void>();
        const readIds = () => vectorReads.mock.calls.flatMap(([ids]) => ids);
        const logged = drizzle(db().$client, {
            logger: {
                logQuery(statement, params) {
                    if (statement.includes('from "task_vectors"')) {
                        vectorReads(
                            params.filter(
                                (value): value is string =>
                                    typeof value === "string" &&
                                    value.startsWith("vector-candidate-"),
                            ),
                        );
                        controller?.abort();
                    }
                },
            },
        });
        const original = dbRef.current;
        dbRef.current = logged as unknown as Record<PropertyKey, unknown>;
        try {
            const complete = await searchMergeCandidates(
                reviewer,
                TARGET,
                query,
            );
            expect(complete.candidates.map(({ id }) => id)).toEqual([
                "vector-candidate-0",
                "vector-candidate-4100",
            ]);
            expect(readIds()).toHaveLength(5_000);
            expect(readIds()).not.toContain("vector-candidate-4099");
            expect(embed).toHaveBeenCalledOnce();

            vectorReads.mockClear();
            await searchMergeCandidates(reviewer, TARGET, {
                ...query,
                text: "",
                similar: false,
            });
            expect(new Set(readIds())).toEqual(
                new Set(rows.slice(0, folderCount).map(({ id }) => id)),
            );
            expect(readIds()).toHaveLength(folderCount);

            controller = new AbortController();
            vectorReads.mockClear();
            const aborted = await searchMergeCandidates(reviewer, TARGET, {
                ...query,
                signal: controller.signal,
            });
            expect(aborted.candidates).toEqual([]);
            expect(vectorReads).toHaveBeenCalledOnce();
            expect(embed).toHaveBeenCalledOnce();
        } finally {
            dbRef.current = original;
        }
    });

    it.each([
        { text: "", close: "none" },
        { text: "budget", close: "none" },
        { text: "", close: "earlier" },
        { text: "", close: "anchor" },
    ])("continues past the ordered id window for $text with removal at $close", async ({
        text,
        close,
    }) => {
        await db()
            .insert(recordingTasks)
            .values(
                Array.from({ length: 85 }, (_, index) => ({
                    id: `window-candidate-${index}`,
                    folderId: index % 2 === 0 ? "private-a" : "private-outside",
                    userId: OWNER,
                    status: "open" as const,
                    source: "personal" as const,
                    text: encryptText("Budget reminder"),
                    createdAt: new Date(Date.UTC(2026, 9, 1) + index),
                })),
            );
        const query = { text, offset: 0, limit: 20 };
        const first = await searchMergeCandidates(reviewer, TARGET, query);
        const all = await searchMergeCandidates(reviewer, TARGET, {
            ...query,
            limit: 85,
        });
        expect(first.remaining).toHaveLength(60);
        expect(first.nextWindowOffset).toBe(80);
        const anchorId = first.remaining?.at(-1)?.id;
        expect(anchorId).toBeDefined();
        const closedId =
            close === "anchor" ? anchorId : first.candidates[5]?.id;
        if (close !== "none" && closedId)
            await db()
                .update(recordingTasks)
                .set({ status: "done" })
                .where(eq(recordingTasks.id, closedId));
        const ids = first.candidates.map(({ id }) => id);
        for (let offset = 0; offset < 60; offset += query.limit) {
            const page = await searchMergeCandidates(reviewer, TARGET, {
                ...query,
                offset: query.limit + offset,
                pageIds: first.remaining
                    ?.slice(offset, offset + query.limit)
                    .map(({ id }) => id),
            });
            ids.push(...page.candidates.map(({ id }) => id));
        }
        const next = await searchMergeCandidates(reviewer, TARGET, {
            ...query,
            offset: first.nextWindowOffset ?? 0,
            afterId: anchorId,
        });
        if (close === "anchor") {
            expect(next.candidates[0]?.id).toBe(all.candidates[60]?.id);
            expect(next.nextOffset).toBe(80);
        } else {
            expect(next.candidates[0]?.id).toBe(all.candidates[80]?.id);
            expect(next.nextOffset).toBeNull();
        }
        expect(next.nextWindowOffset).toBeNull();
        const refilled = next.candidates.map(({ id }) => id);
        if (next.remaining?.length) {
            const tail = await searchMergeCandidates(reviewer, TARGET, {
                ...query,
                offset: next.nextOffset ?? 0,
                pageIds: next.remaining.map(({ id }) => id),
            });
            refilled.push(...tail.candidates.map(({ id }) => id));
        }
        if (close !== "none") expect(refilled).not.toContain(closedId);
        expect([...new Set([...ids, ...refilled])]).toEqual(
            all.candidates
                .map(({ id }) => id)
                .filter((id) => close !== "anchor" || id !== closedId),
        );
    });

    it("warms the current audio content vectors from summary task context for the picker", async () => {
        const itemId = "summary-recording";
        await reviewRecording(itemId);
        await db()
            .insert(recordingFolderAssignments)
            .values({ itemId, userId: OWNER, folderId: "private-a" });
        const transcript = {
            id: nanoid(),
            recordingId: itemId,
            userId: OWNER,
            provider: "test",
            model: "test",
            revision: 3,
            detectedLanguage: null,
            text: encryptText("Speaker 1: Inspect the mooring rope"),
            turns: encryptJsonField([
                {
                    speaker: "Speaker 1",
                    startMs: 0,
                    endMs: 1_000,
                    text: "Inspect the mooring rope",
                },
            ]),
        };
        await db()
            .insert(transcriptions)
            .values([
                transcript,
                {
                    ...transcript,
                    id: "imported-transcript",
                    source: "plaud",
                    turns: null,
                    text: encryptText("Check the imported text"),
                },
            ]);
        for (const [id, text] of [
            ["literal", "Inspect the mooring rope"],
            ["related", "Review dock hardware"],
        ]) {
            await item(id, OWNER, "mail");
            await db()
                .insert(recordingFolderAssignments)
                .values({ itemId: id, userId: OWNER, folderId: "private-a" });
            await candidate({
                id,
                itemId: id,
                userId: OWNER,
                text,
                view: "private",
            });
        }
        const embed = vi.fn(async (texts: readonly string[]) =>
            texts.map((text, index) =>
                Float32Array.of(
                    index === 0 || text.includes("dock") ? 1 : 0,
                    0,
                ),
            ),
        );
        embeddingClientMock.mockReturnValue({
            model: "candidate-model",
            available: true,
            embed,
        });
        await loadTasksPromptContext({
            recording: {
                id: itemId,
                userId: OWNER,
                occurredAt: new Date(),
                timezone: null,
                zonemins: null,
            },
            transcriptionId: transcript.id,
            orgView: false,
            reviewer,
            rankingContent: { content: audioContentFrom(transcript) },
        });
        expect(await db().select().from(taskContentVectors)).toEqual([
            expect.objectContaining({
                contentSourceId: transcript.id,
                contentRevision: 3,
                itemId,
                userId: OWNER,
                inputHmac: domainLookupHash(
                    "vector-input",
                    "Inspect the mooring rope",
                ),
            }),
        ]);
        expect(embed.mock.calls[0]?.[0][0]).toBe("Inspect the mooring rope");
        embed.mockClear();
        const query = { text: "", offset: 0, limit: 20 };
        const ranked = await searchMergeCandidates(reviewer, itemId, query);
        expect(ranked.candidates.map(({ id }) => id)).toEqual([
            "related",
            "literal",
        ]);

        const longText = `Inspect the mooring rope ${"slowly ".repeat(1_000)}`;
        await db()
            .update(transcriptions)
            .set({
                revision: 4,
                text: encryptText(longText),
                turns: encryptJsonField([
                    {
                        speaker: "Speaker 1",
                        startMs: 0,
                        endMs: 1_000,
                        text: longText,
                    },
                ]),
            })
            .where(eq(transcriptions.id, transcript.id));
        const chunks = taskContentChunks(longText);
        expect(chunks.length).toBeGreaterThan(1);
        const store = (indexes: number[]) =>
            persistContentVectors(
                {
                    itemId,
                    userId: OWNER,
                    sourceId: transcript.id,
                    revision: 4,
                },
                "candidate-model#r1",
                chunks,
                new Map(indexes.map((index) => [index, Float32Array.of(1, 0)])),
            );
        await store([0]);
        const incomplete = await searchMergeCandidates(reviewer, itemId, query);
        expect(incomplete.candidates.map(({ id }) => id)).toEqual([
            "literal",
            "related",
        ]);
        await store([...chunks.keys()]);
        const complete = await searchMergeCandidates(reviewer, itemId, query);
        expect(complete.candidates.map(({ id }) => id)).toEqual([
            "related",
            "literal",
        ]);

        await db().delete(taskVectors).where(eq(taskVectors.taskId, "literal"));
        const partial = await searchMergeCandidates(reviewer, itemId, query);
        expect(partial.candidates.map(({ id }) => id)).toEqual([
            "literal",
            "related",
        ]);

        await db()
            .update(transcriptions)
            .set({ revision: 5 })
            .where(eq(transcriptions.id, transcript.id));
        const revised = await searchMergeCandidates(reviewer, itemId, query);
        expect(revised.candidates.map(({ id }) => id)).toEqual([
            "literal",
            "related",
        ]);
        expect(embed).not.toHaveBeenCalled();
    });

    it("checks the summary folder plan and finds targets in a seeded 3,000-task library", async () => {
        const folderRows = Array.from({ length: 60 }, (_, index) => ({
            id: `scale-folder-${String(index).padStart(2, "0")}`,
            userId: index < 30 ? OWNER : ORG,
            parentId: index < 30 ? "private-a" : "org-team",
            name: encryptText(`Scale ${index}`),
            nameHash: lookupHash(`scale-${index}`),
            kind: "custom" as const,
        }));
        await db().insert(recordingFolders).values(folderRows);
        const itemRows = Array.from({ length: 3_000 }, (_, index) => ({
            id: `scale-item-${String(index).padStart(4, "0")}`,
            userId: index % 3 === 1 ? OTHER : OWNER,
            kind: "mail" as const,
            title: encryptText(`Scale item ${index}`),
            occurredAt: new Date("2026-09-01T00:00:00.000Z"),
        }));
        const taskRows = itemRows.map((row, index) => ({
            id: `scale-task-${String(index).padStart(4, "0")}`,
            itemId: row.id,
            userId: row.userId,
            status: "open" as const,
            text: encryptText(`Scale task ${index}`),
            source: "manual" as const,
        }));
        const mentionRows = taskRows.map((row, index) => ({
            id: `scale-mention-${String(index).padStart(4, "0")}`,
            taskId: row.id,
            itemId: row.itemId,
            userId: row.userId,
            view: index >= 1_500 ? ("org" as const) : ("private" as const),
            statementAt: new Date("2026-09-01T00:00:00.000Z"),
            matchDecision: "home" as const,
        }));
        const assignmentRows = itemRows.map((row, index) => ({
            itemId: row.id,
            userId: row.userId,
            folderId: folderRows[Math.floor(index / 50)]?.id ?? "",
        }));
        for (let offset = 0; offset < itemRows.length; offset += 500) {
            await db()
                .insert(chatterItems)
                .values(itemRows.slice(offset, offset + 500));
            await db()
                .insert(recordingTasks)
                .values(taskRows.slice(offset, offset + 500));
            await db()
                .insert(taskMentions)
                .values(mentionRows.slice(offset, offset + 500));
            await db()
                .insert(recordingFolderAssignments)
                .values(assignmentRows.slice(offset, offset + 500));
        }

        const plan = await explainScopedTaskCandidatePlan(
            itemRows.slice(0, 50).map((row) => row.id),
        );
        expect(plan.join("\n")).toMatch(/Index Cond: \(item_id = ANY/u);
        expect(plan.join("\n")).toMatch(
            /Index Cond: \(id = mention\.task_id\)/u,
        );
        const result = await searchMergeCandidates(reviewer, TARGET, {
            text: "Scale task 25",
            offset: 0,
            limit: 5,
        });
        expect(result.candidates).toHaveLength(5);
        expect(
            result.candidates.every((row) => row.id.startsWith("scale-task-")),
        ).toBe(true);
    }, 30_000);

    it("warns and falls back when the configured embedding service fails", async () => {
        await item("source-fallback", OWNER, "mail");
        await db().insert(recordingFolderAssignments).values({
            itemId: "source-fallback",
            userId: OWNER,
            folderId: "private-a-child",
        });
        await candidate({
            id: "task-fallback",
            itemId: "source-fallback",
            userId: OWNER,
            text: "Prepare launch brief",
            view: "private",
        });
        embeddingClientMock.mockReturnValue({
            model: "candidate-model",
            available: true,
            embed: vi.fn().mockRejectedValue(new Error("offline")),
        });
        const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

        const context = await loadTasksPromptContext({
            recording: {
                id: TARGET,
                userId: OWNER,
                occurredAt: new Date("2026-10-15T10:00:00.000Z"),
                timezone: null,
                zonemins: null,
            },
            transcriptionId: null,
            orgView: false,
            reviewer,
            noun: "mail",
            itemText: "The launch brief needs preparation.",
        });

        expect([...context.refs.values()]).toContain("task-fallback");
        expect(warning).toHaveBeenCalledOnce();
        warning.mockRestore();
    });
});
