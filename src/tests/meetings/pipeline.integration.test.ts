import { and, eq } from "drizzle-orm";
import type * as OpenAIModule from "openai";
import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import { z } from "zod";
import {
    agendaPoints,
    agendaSuggestions,
    agendaTasks,
    aiEnhancements,
    aiUsageEvents,
    apiCredentials,
    asyncJobs,
    chatterItems,
    folderDefaultProfiles,
    itemShares,
    meetingAgendas,
    processingProfileRevisions,
    processingProfiles,
    recordingFolderAssignments,
    recordingFolders,
    recordings,
    recordingTasks,
    taskMentions,
    taskStatusTransitions,
    users,
} from "@/db/schema";
import { insertRecordings } from "@/tests/integration/items";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";
import { seededAudioProfileSettings } from "@/tests/profiles/seeded-profile-fixture";

const { ref, proxy, complete } = vi.hoisted(() => {
    const ref: { current: Record<PropertyKey, unknown> | null } = {
        current: null,
    };
    return {
        ref,
        complete: vi.fn(),
        proxy: new Proxy(
            {},
            {
                get(_target, key) {
                    if (!ref.current) throw new Error("Database not ready");
                    const value = ref.current[key];
                    return typeof value === "function"
                        ? value.bind(ref.current)
                        : value;
                },
            },
        ),
    };
});
vi.mock("@/db", () => ({ db: proxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({
    env: {
        ENCRYPTION_KEY:
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        BETTER_AUTH_SECRET: "agenda-pipeline-test",
        AUTHZ_MODE: "local",
        SELF_HOST_MODE: "shared",
    },
}));
vi.mock("@/lib/org/config", () => ({
    getOrgUserId: async () => null,
    isOrgAccount: async () => false,
    isOrgScopeVisible: () => true,
    isOrgScopeEnabled: () => false,
    assertOrgScopeWritable: () => undefined,
    assertNotOrgAccount: async () => undefined,
}));
vi.mock("@/lib/authz/curator", () => ({
    userCuratesOrganizationNow: async () => false,
    actsForOrganization: async () => false,
}));
vi.mock("@/lib/knowledge/embeddings", () => ({ embeddingClient: () => null }));
vi.mock("@/lib/mail/redact", () => ({
    secretAddressMasker: async () => (text: string) => text,
}));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/folder-exports/jobs", () => ({
    enqueueExportPlansForUser: async () => undefined,
}));
vi.mock("openai", async (importOriginal) => ({
    ...(await importOriginal<typeof OpenAIModule>()),
    OpenAI: class {
        chat = { completions: { create: complete } };
    },
}));

import { db } from "@/db";
import { writeSummaryAgenda } from "@/db/queries/agenda-pipeline";
import { agendaSuggestionInputs } from "@/db/queries/agenda-suggestions";
import { claimDueJobs, enqueueJob } from "@/db/queries/async-jobs";
import { loadStatistics } from "@/db/queries/statistics";
import { setDefaultProvider } from "@/lib/ai/default-provider";
import { encrypt } from "@/lib/encryption";
import {
    decryptJsonField,
    decryptText,
    encryptJsonField,
    encryptText,
} from "@/lib/encryption/fields";
import { lookupHash } from "@/lib/knowledge/lookup-hash";
import type { McpCaller } from "@/lib/mcp/caller";
import { MEETING_TOOLS } from "@/lib/mcp/tools/meetings";
import { blockDraftPayloadSchema } from "@/lib/meetings/block-draft";
import { meetingPipelineMessage } from "@/lib/meetings/messages";
import {
    agendaPlanBlock,
    agendaSpellingTerms,
    loadRecordingAgenda,
} from "@/lib/meetings/pipeline-context";
import {
    acceptBlockSuggestion,
    changePoint,
    getMeeting,
    prepareMeeting,
} from "@/lib/meetings/service";
import {
    agendaSuggestionsJobHandler,
    enqueueAgendaSuggestions,
} from "@/lib/meetings/suggestions-job";
import { agendaSuggestionsAvailability } from "@/lib/meetings/suggestions-provider";
import { resolveStepProviderSelection } from "@/lib/profiles/providers";
import type { ProviderPin } from "@/lib/profiles/settings";
import { metricIndex } from "@/lib/statistics/data";
import { taskViewerById } from "@/lib/tasks/access";
import { loadTasksPromptContext } from "@/lib/tasks/proposals";
import { upsertEnhancement } from "@/lib/transcription/persist";

const databaseUrl = getTestDatabaseUrl();
const suite = databaseUrl ? describe : describe.skip;
const start = new Date("2026-10-20T10:00:00Z");
const end = new Date("2026-10-20T11:00:00Z");

suite("meeting processing pipeline (PostgreSQL)", () => {
    let database: TestPostgresDatabase;
    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            databaseUrl ?? "",
            "meeting_pipeline",
        );
        ref.current = database.db as unknown as Record<PropertyKey, unknown>;
    }, 120_000);
    afterAll(async () => {
        ref.current = null;
        await database?.dispose();
    });
    async function recording(id: string, userId = "owner") {
        await insertRecordings(database.db, {
            id,
            userId,
            filename: encryptText("Acme recording"),
            startTime: start,
            endTime: end,
            duration: 3_600_000,
            filesize: 1,
            fileMd5: "a".repeat(32),
            storageType: "local",
            storagePath: `${id}.ogg`,
            deviceSn: "test",
            plaudFileId: id,
            plaudVersion: "1",
        });
    }
    beforeEach(async () => {
        complete.mockReset();
        await db.delete(users);
        await db.insert(users).values([
            { id: "owner", email: "owner@example.com", uiLocale: "cs-CZ" },
            { id: "other", email: "other@example.com" },
        ]);
        await db.insert(recordingFolders).values([
            {
                id: "root",
                userId: "owner",
                parentId: null,
                kind: "private",
                name: encryptText("Root"),
                nameHash: lookupHash("Root"),
            },
            {
                id: "folder",
                userId: "owner",
                parentId: "root",
                kind: "custom",
                name: encryptText("Acme"),
                nameHash: lookupHash("Acme"),
            },
        ]);
        await recording("recording");
        await recording("previous");
        await db.insert(chatterItems).values({
            id: "meeting",
            userId: "owner",
            kind: "meeting",
            title: encryptText("Acme meeting"),
            occurredAt: start,
            deletedAt: end,
        });
        await db.insert(meetingAgendas).values({
            id: "agenda",
            userId: "owner",
            meetingItemId: "meeting",
            recordingItemId: "recording",
            plannedStart: start,
            plannedEnd: end,
            liveStartedAt: start,
            liveEndedAt: end,
            absorbedAt: end,
            state: "held",
            calendarEventId: "explicit-event",
            calendarSeriesId: "series",
        });
        await db.insert(recordingFolderAssignments).values(
            ["meeting", "recording", "previous"].map((itemId) => ({
                userId: "owner",
                itemId,
                folderId: "folder",
                createdAt: new Date("2026-10-21T10:00:00Z"),
            })),
        );
        await db.insert(agendaPoints).values([
            {
                id: "p1",
                userId: "owner",
                agendaId: "agenda",
                text: encryptText("Acme roadmap"),
                discussedAt: start,
            },
            {
                id: "p2",
                userId: "owner",
                agendaId: "agenda",
                parentId: "p1",
                text: encryptText("Jitka Dvořáková"),
                position: 1,
                note: encryptText("Only a hint"),
            },
        ]);
    });
    const write = (version = 0, covered = ["p2"]) =>
        upsertEnhancement({
            userId: "owner",
            recordingId: "recording",
            transcriptionId: null,
            summary: "### Agenda\n\nAcme",
            keyPoints: [],
            actionItems: [],
            source: "riffado",
            provider: "test",
            model: "test",
            summaryWriteMode: "regenerate",
            pipeline: "legacy",
            agenda: {
                id: "agenda",
                userId: "owner",
                version,
                outcome: {
                    covered,
                    notCovered: [],
                    unplanned: ["Unplanned topic"],
                },
            },
        });
    async function standalone() {
        await db
            .update(meetingAgendas)
            .set({ recordingItemId: null, absorbedAt: null, state: "planned" })
            .where(eq(meetingAgendas.id, "agenda"));
        await db
            .update(chatterItems)
            .set({ deletedAt: null })
            .where(eq(chatterItems.id, "meeting"));
    }
    async function provider() {
        const settings = seededAudioProfileSettings();
        settings.steps.summary.provider = {
            credentialId: "folder-provider",
            scope: "personal",
        };
        await db.insert(apiCredentials).values({
            id: "folder-provider",
            userId: "owner",
            provider: "Custom",
            apiKey: encrypt("test-key"),
            defaultModel: "local-model",
            baseUrl: "http://localhost:1234/v1",
        });
        await db.insert(processingProfiles).values({
            id: "profile",
            ownerUserId: "owner",
            scope: "personal",
            channel: "audio",
            name: encryptText("Acme profile"),
            currentRevisionId: "revision",
        });
        await db.insert(processingProfileRevisions).values({
            id: "revision",
            profileId: "profile",
            settings: encryptText(JSON.stringify(settings)),
        });
        await db.insert(folderDefaultProfiles).values({
            folderId: "folder",
            channel: "audio",
            profileId: "profile",
        });
    }
    async function task(id: string, position: number, changed = false) {
        await db.insert(recordingTasks).values({
            id,
            userId: "owner",
            itemId: "previous",
            status: changed ? "done" : "open",
            text: encryptText(id),
            source: "manual",
            createdAt: new Date("2026-10-19T10:00:00Z"),
            statusChangedAt: changed ? new Date("2026-10-20T10:30:00Z") : null,
        });
        await db.insert(taskMentions).values({
            taskId: id,
            userId: "owner",
            itemId: "previous",
            view: "private",
            matchDecision: "home",
            statementAt: start,
        });
        if (position >= 0)
            await db.insert(agendaTasks).values({
                agendaId: "agenda",
                userId: "owner",
                taskId: id,
                position,
                origin: "last_meeting",
            });
    }
    it("reads a decrypted plan, preserves its explicit event, and refuses invisible recordings", async () => {
        const agenda = await loadRecordingAgenda("owner", "recording");
        expect(agenda?.calendarEventId).toBe("explicit-event");
        expect(agenda?.points[1]).toMatchObject({
            parentId: "p1",
            text: "Jitka Dvořáková",
            note: "Only a hint",
        });
        expect(agendaSpellingTerms(agenda)).toContain("Dvořáková");
        expect(await loadRecordingAgenda("other", "recording")).toBeNull();
        expect(await loadRecordingAgenda("owner", "previous")).toBeNull();
    });
    it("stores encrypted outcomes with the summary and overwrites all prior classifications", async () => {
        expect(await write()).toMatchObject({
            committed: true,
            summaryVersion: { id: expect.any(String), revision: 0 },
        });
        const [agenda] = await db.select().from(meetingAgendas);
        expect(decryptJsonField(agenda.outcomeUnplanned)).toEqual([
            "Unplanned topic",
        ]);
        expect(JSON.stringify(agenda.outcomeUnplanned)).not.toContain(
            "Unplanned",
        );
        const [summary] = await db.select().from(aiEnhancements);
        expect(agenda.outcomeSummaryId).toBe(summary.id);
        expect(
            (
                await db
                    .select()
                    .from(agendaPoints)
                    .where(eq(agendaPoints.id, "p1"))
            )[0].summaryOutcome,
        ).toBe("not_covered");
        expect(await write(1, ["p1", "foreign"])).toMatchObject({
            committed: true,
            summaryVersion: { id: summary.id, revision: 1 },
        });
        expect(
            (
                await db
                    .select()
                    .from(agendaPoints)
                    .where(eq(agendaPoints.id, "p2"))
            )[0].summaryOutcome,
        ).toBe("not_covered");
    });
    it("does not write a summary or outcomes after the plan is detached or changed", async () => {
        await db
            .update(meetingAgendas)
            .set({ recordingItemId: null })
            .where(eq(meetingAgendas.id, "agenda"));
        expect(await write()).toEqual({ committed: false, reason: "outdated" });
        expect(await db.select().from(aiEnhancements)).toHaveLength(0);
    });
    it("prioritizes agenda tasks in review order and suppresses tasks changed live", async () => {
        await task("ranked roadmap", -1);
        await task("second reviewed", 1);
        await task("first reviewed", 0);
        await task("already closed", 2, true);
        await task("changed then reopened", 3);
        await db.insert(taskStatusTransitions).values({
            taskId: "changed then reopened",
            actorUserId: "owner",
            fromStatus: "open",
            toStatus: "done",
            createdAt: new Date("2026-10-20T10:30:00Z"),
        });
        const agenda = await loadRecordingAgenda("owner", "recording");
        const context = await loadTasksPromptContext({
            recording: {
                id: "recording",
                userId: "owner",
                occurredAt: start,
                timezone: null,
                zonemins: null,
            },
            transcriptionId: null,
            orgView: false,
            reviewer: await taskViewerById("owner"),
            itemText: "ranked roadmap",
            agendaTasks: agenda?.tasks,
        });
        expect([...context.refs.values()].slice(0, 2)).toEqual([
            "first reviewed",
            "second reviewed",
        ]);
        expect([...context.refs.values()]).not.toContain("already closed");
        expect([...context.refs.values()]).not.toContain(
            "changed then reopened",
        );
        expect(context.text).toContain("Already decided");
        expect(
            agenda?.tasks.find((task) => task.id === "already closed")
                ?.changedDuringMeeting,
        ).toBe(true);
    });
    it("offers transcript-uncovered points as carry-over suggestions without adding them", async () => {
        await write();
        const next = await prepareMeeting("owner", {
            folderId: "folder",
            title: "Next",
            start: "2026-10-28T10:00:00Z",
        });
        const suggestions = await db
            .select()
            .from(agendaSuggestions)
            .where(eq(agendaSuggestions.agendaId, next.id));
        expect(suggestions.map((row) => row.originPointId)).toEqual(["p1"]);
        expect(
            await db
                .select()
                .from(agendaPoints)
                .where(eq(agendaPoints.agendaId, next.id)),
        ).toHaveLength(0);
    });
    it("uses visible summaries and open tasks, with no transcript input", async () => {
        await standalone();
        await task("review", -1);
        await recording("hidden", "other");
        await db
            .insert(recordingFolderAssignments)
            .values({ itemId: "hidden", userId: "other", folderId: "folder" });
        await db.insert(aiEnhancements).values(
            ["previous", "hidden"].map((itemId) => ({
                itemId,
                userId: itemId === "hidden" ? "other" : "owner",
                source: "riffado" as const,
                provider: "test",
                model: "test",
                summary: encryptText("Earlier Acme summary"),
            })),
        );
        await db.insert(aiEnhancements).values({
            itemId: "previous",
            userId: "owner",
            source: "plaud",
            provider: "test",
            model: "test",
            summary: encryptText("Older imported summary"),
        });
        const [agenda] = await db.select().from(meetingAgendas);
        const inputs = await agendaSuggestionInputs({
            agenda,
            folderId: "folder",
            userId: "owner",
            orgUserId: null,
            viewer: await taskViewerById("owner"),
        });
        expect(inputs.draft.folderItems.map((row) => row.itemId)).toEqual([
            "previous",
        ]);
        expect(inputs.draft.folderItems[0].summary).toBe(
            "Earlier Acme summary",
        );
        expect(inputs.draft.tasks.map((row) => row.id)).toEqual(["review"]);
    });
    it("uses a prior series recording without an agenda as the occurrence cutoff", async () => {
        await standalone();
        await db
            .update(recordings)
            .set({ calendarSeriesId: "series" })
            .where(eq(recordings.id, "previous"));
        await db
            .update(chatterItems)
            .set({ occurredAt: new Date("2026-10-10T10:00:00Z") })
            .where(eq(chatterItems.id, "previous"));
        await db.insert(aiEnhancements).values(
            ["previous", "recording"].map((itemId) => ({
                itemId,
                userId: "owner",
                source: "riffado" as const,
                provider: "test",
                model: "test",
                summary: encryptText(itemId),
            })),
        );
        await db
            .update(recordingFolderAssignments)
            .set({ createdAt: new Date("2026-10-09T10:00:00Z") })
            .where(eq(recordingFolderAssignments.itemId, "previous"));
        const [agenda] = await db.select().from(meetingAgendas);
        const inputs = await agendaSuggestionInputs({
            agenda,
            folderId: "folder",
            userId: "owner",
            orgUserId: null,
            viewer: await taskViewerById("owner"),
        });
        expect(inputs.draft.folderItems.map((row) => row.itemId)).toEqual([
            "recording",
        ]);
        expect(inputs.draft.previousMeeting).toMatchObject({
            itemIds: ["previous"],
            summary: "previous",
        });
        expect(inputs.draft.window.since).toBe("2026-10-10T10:00:00.000Z");
    });
    async function snapshot(requestedAt = new Date("2026-10-25T10:00:00Z")) {
        const [agenda] = await db
            .select()
            .from(meetingAgendas)
            .where(eq(meetingAgendas.id, "agenda"));
        return agendaSuggestionInputs({
            agenda,
            folderId: "folder",
            userId: "owner",
            orgUserId: null,
            viewer: await taskViewerById("owner"),
            requestedAt,
        });
    }

    async function seriesPlan(at: Date, recordingItemId?: string) {
        await db.insert(chatterItems).values({
            id: "last-meeting-item",
            userId: "owner",
            kind: "meeting",
            title: encryptText("Previous Acme meeting"),
            occurredAt: at,
            deletedAt: recordingItemId ? at : null,
        });
        await db.insert(meetingAgendas).values({
            id: "last-meeting",
            userId: "owner",
            meetingItemId: "last-meeting-item",
            plannedStart: at,
            state: "held",
            calendarSeriesId: "series",
            recordingItemId,
            absorbedAt: recordingItemId ? at : null,
        });
    }

    it("uses the latest held series agenda and ignores internal recordings when setting the window", async () => {
        await standalone();
        const previousAt = new Date("2026-10-12T10:00:00Z");
        await seriesPlan(previousAt);
        await db.insert(agendaPoints).values([
            {
                id: "checked",
                agendaId: "last-meeting",
                userId: "owner",
                text: encryptText("Reviewed design"),
                discussedAt: previousAt,
                summaryOutcome: "not_covered",
            },
            {
                id: "child",
                parentId: "checked",
                agendaId: "last-meeting",
                userId: "owner",
                text: encryptText("Open detail"),
            },
            {
                id: "grandchild",
                parentId: "child",
                agendaId: "last-meeting",
                userId: "owner",
                text: encryptText("Open question"),
            },
        ]);
        await db
            .update(chatterItems)
            .set({ occurredAt: new Date("2026-10-18T10:00:00Z") })
            .where(eq(chatterItems.id, "previous"));
        const { draft } = await snapshot();
        expect(draft.window).toEqual({
            since: previousAt.toISOString(),
            until: start.toISOString(),
            basis: "previous_meeting",
        });
        expect(draft.previousMeeting).toEqual({
            title: "Previous Acme meeting",
            itemIds: ["last-meeting-item"],
            date: previousAt.toISOString(),
            summary: null,
            agenda: [
                {
                    text: "Reviewed design",
                    outcome: "discussed",
                    children: [
                        {
                            text: "Open detail",
                            outcome: "open",
                            children: [
                                {
                                    text: "Open question",
                                    outcome: "open",
                                    children: [],
                                },
                            ],
                        },
                    ],
                },
            ],
        });
    });

    it("combines an absorbed agenda and its recording parts from the same local day", async () => {
        await standalone();
        const earlier = new Date("2026-10-11T22:15:00Z");
        const later = new Date("2026-10-12T08:00:00Z");
        await db
            .update(users)
            .set({ timeZone: "Europe/Prague" })
            .where(eq(users.id, "owner"));
        await seriesPlan(earlier, "previous");
        await db.insert(agendaPoints).values({
            id: "covered",
            agendaId: "last-meeting",
            userId: "owner",
            text: encryptText("Covered design"),
            summaryOutcome: "covered",
        });
        await recording("first-part");
        await db
            .update(chatterItems)
            .set({ occurredAt: later })
            .where(eq(chatterItems.id, "previous"));
        await db
            .update(chatterItems)
            .set({ occurredAt: earlier })
            .where(eq(chatterItems.id, "first-part"));
        for (const id of ["previous", "first-part"]) {
            await db
                .update(recordings)
                .set({ calendarSeriesId: "series" })
                .where(eq(recordings.id, id));
        }
        await db.insert(recordingFolderAssignments).values({
            itemId: "first-part",
            folderId: "folder",
            userId: "owner",
        });
        await db.insert(aiEnhancements).values(
            ["previous", "first-part", "recording"].map((itemId) => ({
                itemId,
                userId: "owner",
                provider: "test",
                model: "test",
                summary: encryptText(itemId),
            })),
        );
        const { draft, predecessorItemId, sinceItemId } = await snapshot();
        expect(draft.window.since).toBe(earlier.toISOString());
        expect(draft.previousMeeting).toMatchObject({
            title: "Previous Acme meeting",
            itemIds: ["last-meeting-item", "first-part", "previous"],
            summary: "first-part\n\nprevious",
            agenda: [
                { text: "Covered design", outcome: "covered", children: [] },
            ],
        });
        expect(predecessorItemId).toBe("previous");
        expect(sinceItemId).toBe("first-part");
        expect(draft.folderItems.map((row) => row.itemId)).toEqual([
            "recording",
        ]);
    });

    it("uses a 30-day window without a series, sorts arrivals and applies both cutoffs", async () => {
        await standalone();
        await seriesPlan(new Date("2026-10-12T10:00:00Z"));
        await db
            .update(meetingAgendas)
            .set({ calendarSeriesId: null })
            .where(eq(meetingAgendas.id, "agenda"));
        const arrivals = [
            ["since", "2026-09-20T10:00:00Z"],
            ["returned", "2026-09-20T10:01:00Z"],
            ["recent", "2026-10-19T10:00:00Z"],
            ["until", "2026-10-20T10:00:00Z"],
            ["future", "2026-10-20T10:01:00Z"],
        ];
        for (const [id, at] of arrivals) {
            await recording(id);
            await db
                .update(chatterItems)
                .set({ occurredAt: new Date(at) })
                .where(eq(chatterItems.id, id));
        }
        await db.insert(recordingFolderAssignments).values(
            arrivals.map(([itemId]) => ({
                itemId,
                folderId: "folder",
                userId: "owner",
                createdAt: new Date("2026-09-01T10:00:00Z"),
            })),
        );
        await db.insert(aiEnhancements).values(
            arrivals.map(([itemId]) => ({
                itemId,
                userId: "owner",
                provider: "test",
                model: "test",
                summary: encryptText(itemId),
            })),
        );
        const { draft } = await snapshot();
        expect(draft.window).toEqual({
            since: "2026-09-20T10:00:00.000Z",
            until: start.toISOString(),
            basis: "fixed_30_days",
        });
        expect(draft.previousMeeting).toBeNull();
        expect(draft.folderItems.map((row) => row.itemId)).toEqual([
            "until",
            "recent",
            "returned",
        ]);
        const early = new Date("2026-10-19T09:30:00Z");
        expect((await snapshot(early)).draft.window.until).toBe(
            early.toISOString(),
        );
    });

    it("budgets recent and older tasks by occurrence, status history and previous agenda priority", async () => {
        await standalone();
        const before = new Date("2026-08-01T10:00:00Z");
        const recent = new Date("2026-10-19T10:00:00Z");
        await seriesPlan(new Date("2026-10-10T10:00:00Z"));
        await recording("unfiled");
        const taskRow = (
            id: string,
            extra: Partial<typeof recordingTasks.$inferInsert> = {},
        ): typeof recordingTasks.$inferInsert => ({
            id,
            userId: "owner",
            itemId: "previous",
            status: "open",
            text: encryptText(id),
            source: "manual",
            createdAt: before,
            ...extra,
        });
        await db.insert(recordingTasks).values([
            ...Array.from({ length: 158 }, (_, index) =>
                taskRow(`recent-${index}`, { createdAt: recent }),
            ),
            taskRow("completed", {
                status: "done",
                statusChangedAt: recent,
                assigneeHint: encryptText("Jitka Dvořáková"),
            }),
            taskRow("mentioned", { itemId: "unfiled" }),
            taskRow("older-done", {
                status: "done",
                statusChangedAt: before,
                updatedAt: recent,
            }),
            taskRow("personal", {
                itemId: null,
                source: "personal",
                createdAt: recent,
            }),
            taskRow("new-but-removed", { createdAt: recent }),
            taskRow("cited", {
                createdAt: new Date("2026-10-05T10:00:00Z"),
            }),
            taskRow("snapshot", {
                createdAt: new Date("2026-10-06T10:00:00Z"),
            }),
            taskRow("overdue", { dueDate: "2026-10-15" }),
            ...Array.from({ length: 42 }, (_, index) =>
                taskRow(`old-${String(index).padStart(2, "0")}`),
            ),
        ]);
        await db.insert(taskMentions).values({
            taskId: "mentioned",
            itemId: "recording",
            userId: "owner",
            view: "private",
            matchDecision: "accepted",
            statementAt: start,
        });
        await db.insert(agendaPoints).values({
            id: "cite-point",
            agendaId: "last-meeting",
            userId: "owner",
            text: encryptText("Review cited task"),
            sources: { itemIds: [], taskIds: ["cited"] },
        });
        await db.insert(agendaTasks).values([
            {
                agendaId: "agenda",
                userId: "owner",
                taskId: "new-but-removed",
                origin: "older",
                removedAt: recent,
            },
            {
                agendaId: "last-meeting",
                userId: "owner",
                taskId: "snapshot",
                origin: "last_meeting",
            },
        ]);
        const { draft, omitted } = await snapshot();
        const ids = draft.tasks.map((row) => row.id);
        expect(ids).toHaveLength(200);
        expect(ids.slice(0, 160)).toEqual(
            expect.arrayContaining(["recent-0", "completed", "mentioned"]),
        );
        expect(ids.slice(160, 164)).toEqual([
            "cited",
            "snapshot",
            "overdue",
            "old-00",
        ]);
        for (const id of [
            "older-done",
            "personal",
            "new-but-removed",
            "old-41",
        ])
            expect(ids).not.toContain(id);
        expect(draft.tasks.find((row) => row.id === "completed")).toMatchObject(
            {
                assignee: "Jitka Dvořáková",
                status: "done",
                statusSince: recent.toISOString(),
                overdue: false,
                sourceItemId: "previous",
            },
        );
        expect(draft.tasks.find((row) => row.id === "overdue")?.overdue).toBe(
            true,
        );
        expect(omitted).toEqual({ folderItems: 0, tasks: 5 });
    });

    it("does not use a hidden mention or an inaccessible restricted folder to include a task", async () => {
        await standalone();
        await db.insert(recordingFolders).values({
            id: "restricted",
            userId: "other",
            name: encryptText("Restricted"),
            nameHash: "restricted",
            restrictedAt: start,
        });
        await recording("private-mention", "other");
        await recording("unfiled");
        await db.insert(recordingFolderAssignments).values([
            { itemId: "private-mention", userId: "other", folderId: "folder" },
            {
                itemId: "meeting",
                userId: "owner",
                folderId: "restricted",
                withheld: true,
            },
            {
                itemId: "recording",
                userId: "owner",
                folderId: "restricted",
                withheld: true,
            },
        ]);
        await db.insert(recordingTasks).values({
            id: "hidden-mention-task",
            userId: "owner",
            itemId: "unfiled",
            text: encryptText("Hidden link"),
            status: "open",
            source: "manual",
            createdAt: new Date("2026-10-19T10:00:00Z"),
        });
        await db.insert(taskMentions).values({
            taskId: "hidden-mention-task",
            itemId: "private-mention",
            userId: "other",
            view: "private",
            matchDecision: "accepted",
            statementAt: start,
        });
        await db.insert(aiEnhancements).values([
            {
                itemId: "private-mention",
                userId: "other",
                provider: "test",
                model: "test",
                summary: encryptText("Private"),
            },
            {
                itemId: "recording",
                userId: "owner",
                provider: "test",
                model: "test",
                summary: encryptText("Restricted"),
            },
        ]);
        await db
            .delete(recordingFolderAssignments)
            .where(
                and(
                    eq(recordingFolderAssignments.folderId, "folder"),
                    eq(recordingFolderAssignments.itemId, "recording"),
                ),
            );
        const [agenda] = await db.select().from(meetingAgendas);
        const { draft } = await agendaSuggestionInputs({
            agenda,
            folderId: ["folder", "restricted"],
            userId: "owner",
            orgUserId: null,
            viewer: await taskViewerById("owner"),
        });
        expect(draft.meeting.folder).toBe("Acme");
        expect(draft.folderItems).toEqual([]);
        expect(draft.tasks).toEqual([]);
    });

    it("resolves the summary selection, then an agenda pointer, then an agenda pin", async () => {
        await standalone();
        await provider();
        await db.insert(apiCredentials).values(
            ["agenda-default", "agenda-pin"].map((id) => ({
                id,
                userId: "owner",
                provider: "Custom",
                apiKey: encrypt("test-key"),
                defaultModel: id,
            })),
        );
        const summary: ProviderPin = {
            scope: "personal",
            credentialId: "folder-provider",
        };
        const actorUserId = "owner";
        const opts = {
            step: "agenda" as const,
            actorUserId,
            inheritedPins: { title: null, summary },
        };
        expect(
            (await resolveStepProviderSelection({ ...opts, pin: null }))
                .credential,
        ).toEqual(
            (
                await resolveStepProviderSelection({
                    actorUserId,
                    step: "summary",
                    pin: summary,
                })
            ).credential,
        );
        await setDefaultProvider(actorUserId, "agenda", "agenda-default");
        expect(
            (await resolveStepProviderSelection({ ...opts, pin: null }))
                .credential?.id,
        ).toBe("agenda-default");
        expect(
            (
                await resolveStepProviderSelection({
                    ...opts,
                    pin: { scope: "personal", credentialId: "agenda-pin" },
                })
            ).credential?.id,
        ).toBe("agenda-pin");
    });
    it("fails clearly without a provider and does not queue a paid job", async () => {
        await standalone();
        expect(
            await agendaSuggestionsAvailability("owner", "agenda"),
        ).toMatchObject({ available: false });
        await expect(
            enqueueAgendaSuggestions("owner", "agenda"),
        ).rejects.toMatchObject({ statusCode: 409 });
        expect(complete).not.toHaveBeenCalled();
    });
    it("queues one durable suggestions job for repeated requests", async () => {
        await standalone();
        await provider();
        const first = await enqueueAgendaSuggestions("owner", "agenda");
        const second = await enqueueAgendaSuggestions("owner", "agenda");
        expect(first).toMatchObject({ available: true });
        expect(second.jobId).toBe(first.jobId);
        expect(await db.select().from(asyncJobs)).toMatchObject([
            {
                kind: "agenda.suggestions",
                subjectId: "agenda",
                status: "pending",
                maxAttempts: 3,
                payload: { agendaId: "agenda" },
            },
        ]);
        expect(complete).not.toHaveBeenCalled();
    });
    it("claims at most one suggestions job per user across workers", async () => {
        for (const [userId, subjectId] of [
            ["owner", "one"],
            ["owner", "two"],
            ["other", "three"],
        ]) {
            await enqueueJob({
                userId,
                kind: "agenda.suggestions",
                subjectId,
                payload: { agendaId: subjectId },
            });
        }
        const claimed = await claimDueJobs("agenda.suggestions", 10);
        expect(claimed).toHaveLength(2);
        expect(new Set(claimed.map((job) => job.userId))).toEqual(
            new Set(["owner", "other"]),
        );
        expect(await claimDueJobs("agenda.suggestions", 10)).toEqual([]);
    });
    it("refuses a missing pinned provider instead of using another configured card", async () => {
        await standalone();
        await provider();
        await db.delete(apiCredentials);
        await db.insert(apiCredentials).values({
            id: "other-provider",
            userId: "owner",
            provider: "Custom",
            apiKey: encrypt("test-key"),
            defaultModel: "other-model",
        });
        expect(
            await agendaSuggestionsAvailability("owner", "agenda"),
        ).toMatchObject({ available: false, errorCode: "NOT_FOUND" });
        await expect(
            enqueueAgendaSuggestions("owner", "agenda"),
        ).rejects.toMatchObject({ statusCode: 404 });
        expect(await db.select().from(asyncJobs)).toHaveLength(0);
    });
    it("disables suggestions when the chosen card has no Default Model", async () => {
        await standalone();
        await provider();
        await db.update(apiCredentials).set({ defaultModel: null });
        expect(
            await agendaSuggestionsAvailability("owner", "agenda"),
        ).toMatchObject({
            available: false,
            errorCode: "AI_PROVIDER_NOT_CONFIGURED",
        });
    });
    it("runs the folder's pinned model, validates sources, preserves dismissals and records usage", async () => {
        await standalone();
        await provider();
        await task("open-task", -1);
        await db.insert(agendaSuggestions).values({
            userId: "owner",
            agendaId: "agenda",
            kind: "block",
            text: encryptText("Dismissed point"),
            payload: encryptJsonField({ v: 1, order: 0, lines: [] }),
            sources: { itemIds: [], taskIds: ["open-task"] },
            state: "dismissed",
        });
        complete.mockResolvedValue({
            choices: [
                {
                    message: {
                        content: JSON.stringify({
                            blocks: [
                                {
                                    title: "Check Acme progress",
                                    delivered: [],
                                    taskIds: ["open-task"],
                                    discuss: [],
                                },
                                {
                                    title: "Dismissed point",
                                    delivered: [],
                                    taskIds: ["open-task"],
                                    discuss: [],
                                },
                                {
                                    title: "Invented source",
                                    delivered: [
                                        {
                                            text: "Unknown",
                                            itemIds: ["hidden"],
                                            taskIds: [],
                                        },
                                    ],
                                    taskIds: [],
                                    discuss: [],
                                },
                            ],
                        }),
                    },
                },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 50 },
        });
        const result = await runDraft();
        expect(result).toEqual({ count: 1 });
        expect(complete.mock.calls[0][0].model).toBe("local-model");
        expect(JSON.stringify(complete.mock.calls[0][0])).not.toContain(
            "transcriptions",
        );
        const rows = await db.select().from(agendaSuggestions);
        expect(rows).toHaveLength(2);
        expect(
            decryptText(rows.find((row) => row.state === "open")?.text ?? ""),
        ).toBe("Check Acme progress");
        expect(rows.find((row) => row.state === "open")).toMatchObject({
            kind: "block",
            parentPointId: null,
        });
        expect(await db.select().from(agendaPoints)).toHaveLength(2);
        expect(await db.select().from(aiUsageEvents)).toMatchObject([
            {
                operation: "topics",
                model: "local-model",
                inputTokens: 100,
                outputTokens: 50,
            },
        ]);
        await db
            .update(apiCredentials)
            .set({ disabledAt: new Date() })
            .where(eq(apiCredentials.id, "folder-provider"));
        expect(
            await agendaSuggestionsAvailability("owner", "agenda"),
        ).toMatchObject({ available: false, errorCode: "CONFLICT" });
    });
    async function runDraft() {
        const { jobId } = await enqueueAgendaSuggestions("owner", "agenda");
        const [claim] = await claimDueJobs("agenda.suggestions", 1);
        expect(claim?.id).toBe(jobId);
        return agendaSuggestionsJobHandler.run({
            userId: "owner",
            payload: { agendaId: "agenda" },
            jobId,
            claimToken: claim.claimToken,
            attempt: claim.attempts,
            maxAttempts: claim.maxAttempts,
            signal: new AbortController().signal,
            reportProgress: vi.fn(),
        });
    }

    it("leaves open blocks and the agenda revision intact when the inference claim is cancelled", async () => {
        await standalone();
        await provider();
        await db.insert(agendaSuggestions).values({
            id: "existing",
            userId: "owner",
            agendaId: "agenda",
            kind: "block",
            text: encryptText("Keep this draft"),
            sources: { itemIds: [], taskIds: [] },
            payload: encryptJsonField({ v: 1, order: 0, lines: [] }),
        });
        const before = await getMeeting("owner", "agenda");
        complete.mockImplementation(async () => {
            await db
                .update(asyncJobs)
                .set({ status: "failed", claimToken: null })
                .where(
                    and(
                        eq(asyncJobs.userId, "owner"),
                        eq(asyncJobs.kind, "agenda.suggestions"),
                    ),
                );
            return {
                choices: [
                    {
                        finish_reason: "stop",
                        message: { content: '{"blocks":[]}' },
                    },
                ],
            };
        });
        await runDraft();
        expect(complete).toHaveBeenCalledOnce();
        expect(
            await db
                .select({ id: agendaSuggestions.id })
                .from(agendaSuggestions),
        ).toEqual([{ id: "existing" }]);
        expect((await getMeeting("owner", "agenda")).version).toBe(
            before.version,
        );
    });

    it("does not rewrite the newer claim's source IDs or call the provider", async () => {
        await standalone();
        await provider();
        const { jobId } = await enqueueAgendaSuggestions("owner", "agenda");
        const [claim] = await claimDueJobs("agenda.suggestions", 1);
        const currentPayload = {
            agendaId: "agenda",
            sourceItemIds: ["newer-source"],
        };
        await db
            .update(asyncJobs)
            .set({
                claimToken: "newer-claim",
                attempts: 2,
                payload: currentPayload,
            })
            .where(and(eq(asyncJobs.id, jobId), eq(asyncJobs.userId, "owner")));
        complete.mockResolvedValue({
            choices: [
                {
                    finish_reason: "stop",
                    message: { content: '{"blocks":[]}' },
                },
            ],
        });
        await agendaSuggestionsJobHandler.run({
            userId: "owner",
            payload: { agendaId: "agenda" },
            jobId,
            claimToken: claim.claimToken,
            attempt: 1,
            maxAttempts: 3,
            signal: new AbortController().signal,
            reportProgress: vi.fn(),
        });
        const [current] = await db
            .select()
            .from(asyncJobs)
            .where(eq(asyncJobs.id, jobId));
        expect(current.payload).toEqual(currentPayload);
        expect(complete).not.toHaveBeenCalled();
    });

    it("carries predecessor point sources through an agenda-to-recording citation and applies viewer and MCP permissions", async () => {
        await standalone();
        await provider();
        const previousAt = new Date("2026-10-12T10:00:00Z");
        await seriesPlan(previousAt, "previous");
        await db
            .update(chatterItems)
            .set({ occurredAt: previousAt })
            .where(eq(chatterItems.id, "previous"));
        await db.insert(chatterItems).values({
            id: "private-mail",
            userId: "owner",
            kind: "mail",
            title: encryptText("Follow-up email"),
            occurredAt: previousAt,
        });
        await db.insert(recordingTasks).values({
            id: "private-predecessor-task",
            itemId: "private-mail",
            userId: "owner",
            source: "manual",
            status: "done",
            text: encryptText("Review the email"),
        });
        await db.insert(agendaPoints).values({
            id: "mail-point",
            agendaId: "last-meeting",
            userId: "owner",
            text: encryptText("Follow up on the mail topic"),
            sources: {
                itemIds: ["private-mail"],
                taskIds: ["private-predecessor-task"],
            },
        });
        await db.insert(itemShares).values(
            ["meeting", "previous", "last-meeting-item"].map((itemId) => ({
                itemId,
                userId: "owner",
                receiverUserId: "other",
                state: "accepted" as const,
            })),
        );
        expect(await getMeeting("other", "last-meeting")).toMatchObject({
            unchanged: false,
            recordingItemId: "previous",
        });
        complete.mockResolvedValue({
            choices: [
                {
                    finish_reason: "stop",
                    message: {
                        content: JSON.stringify({
                            blocks: [
                                {
                                    title: "Mail follow-up",
                                    delivered: [],
                                    discuss: [
                                        {
                                            text: "Confirm the mail follow-up",
                                            itemIds: ["last-meeting-item"],
                                            taskIds: [],
                                        },
                                    ],
                                    taskIds: [],
                                },
                            ],
                        }),
                    },
                },
            ],
        });
        expect(await runDraft()).toEqual({ count: 1 });
        const prompt = complete.mock.calls[0][0].messages[1].content;
        expect(prompt).toContain("Follow up on the mail topic");
        expect(prompt).not.toContain("private-mail");
        expect(prompt).not.toContain("private-predecessor-task");
        const [stored] = await db.select().from(agendaSuggestions);
        expect(
            blockDraftPayloadSchema.parse(decryptJsonField(stored.payload))
                .lines,
        ).toMatchObject([
            {
                sources: {
                    itemIds: ["previous", "private-mail"],
                    taskIds: ["private-predecessor-task"],
                },
            },
        ]);
        expect(await getMeeting("other", "agenda")).toMatchObject({
            suggestions: [],
        });
        const caller: McpCaller = {
            kind: "user",
            userId: "owner",
            email: "owner@example.com",
            subject: "owner",
            clientId: "test",
            orgUserId: null,
            roles: new Set(["tasks:read"]),
        };
        const tool = MEETING_TOOLS.find(
            (entry) => entry.name === "get_meeting",
        );
        if (!tool) throw new Error("Missing get_meeting");
        const args = z
            .object(tool.input(caller))
            .parse({ meetingId: "agenda" });
        expect(await tool.run({ caller, touched: [] }, args)).toMatchObject({
            meeting: { suggestions: [] },
        });
        caller.roles.add("mail:read");
        expect(await tool.run({ caller, touched: [] }, args)).toMatchObject({
            meeting: { suggestions: [{ id: stored.id }] },
        });
    });

    it("normalizes and caps blocks and replaces only the previous open block draft", async () => {
        await standalone();
        await provider();
        await db
            .update(apiCredentials)
            .set({ maxOutputTokens: 7_000 })
            .where(eq(apiCredentials.id, "folder-provider"));
        const taskIds = Array.from(
            { length: 10 },
            (_, index) => `task-${index}`,
        );
        for (const id of taskIds) await task(id, -1);
        const row = {
            userId: "owner",
            agendaId: "agenda",
            sources: { itemIds: [], taskIds: [] },
        };
        const emptyPayload = encryptJsonField({ v: 1, order: 0, lines: [] });
        await db.insert(agendaSuggestions).values([
            {
                ...row,
                id: "open",
                kind: "block",
                text: encryptText("Replace me"),
                payload: emptyPayload,
            },
            {
                ...row,
                id: "old-ai",
                kind: "ai",
                text: encryptText("Legacy point"),
            },
            {
                ...row,
                id: "added",
                kind: "block",
                state: "added",
                text: encryptText("Previously accepted"),
                payload: emptyPayload,
            },
            {
                ...row,
                id: "dismissed",
                kind: "block",
                state: "dismissed",
                text: encryptText("Rejected topic"),
                payload: emptyPayload,
            },
        ]);
        const delivered = Array.from({ length: 7 }, (_, index) => ({
            text: ` Delivered ${index} `,
            itemIds: ["previous"],
            taskIds: [taskIds[index]],
        }));
        const discuss = Array.from({ length: 7 }, (_, index) => ({
            text: `Discuss ${index}`,
            itemIds: ["previous"],
            taskIds: [],
        }));
        const block = {
            title: "Useful block",
            delivered: [
                {
                    text: "Task restatement",
                    itemIds: [],
                    taskIds: [taskIds[0]],
                },
                ...delivered,
            ],
            taskIds: ["unknown-task", ...taskIds],
            discuss,
        };
        const valid = { delivered: [], taskIds: [], discuss: [discuss[0]] };
        complete.mockResolvedValue({
            choices: [
                {
                    finish_reason: "stop",
                    message: {
                        content: JSON.stringify({
                            blocks: [
                                { ...valid, title: "ＡＣＭＥ   roadmap" },
                                { ...valid, title: "rejected topic" },
                                {
                                    ...valid,
                                    title: "Unknown source",
                                    discuss: [
                                        {
                                            text: "Mixed",
                                            itemIds: ["previous", "unknown"],
                                            taskIds: [],
                                        },
                                    ],
                                },
                                {
                                    ...valid,
                                    title: "Ungrounded",
                                    discuss: [
                                        {
                                            text: "Missing sources",
                                            itemIds: [],
                                            taskIds: [],
                                        },
                                    ],
                                },
                                block,
                                {
                                    ...valid,
                                    title: "Second block",
                                    taskIds: [taskIds[0], taskIds[8]],
                                },
                                ...Array.from({ length: 6 }, (_, index) => ({
                                    ...valid,
                                    title: `Follow-up ${index}`,
                                })),
                            ],
                        }),
                    },
                },
            ],
        });
        expect(await runDraft()).toEqual({ count: 6 });
        expect(complete.mock.calls[0][0].max_tokens).toBe(7000);
        const rows = await db.select().from(agendaSuggestions);
        expect(rows.map((entry) => entry.id)).toEqual(
            expect.arrayContaining(["old-ai", "added", "dismissed"]),
        );
        expect(rows.map((entry) => entry.id)).not.toContain("open");
        const drafts = rows.filter(
            (entry) => entry.kind === "block" && entry.state === "open",
        );
        const byOrder = drafts
            .map((entry) => ({
                title: decryptText(entry.text),
                payload: blockDraftPayloadSchema.parse(
                    decryptJsonField(entry.payload),
                ),
            }))
            .sort((a, b) => a.payload.order - b.payload.order);
        expect(byOrder.map((entry) => entry.title)).toEqual([
            // Builds on the existing point of that name.
            "",
            "Useful block",
            "Second block",
            "Follow-up 0",
            "Follow-up 1",
            "Follow-up 2",
        ]);
        expect(byOrder[1].payload.lines).toHaveLength(20);
        expect(byOrder[1].payload.lines[0]).toMatchObject({
            kind: "point",
            group: "delivered",
            text: "Delivered 0",
        });
        expect(
            byOrder[1].payload.lines
                .filter((line) => line.kind === "task")
                .map((line) => line.taskId),
        ).toEqual(taskIds.slice(0, 8));
        expect(
            byOrder[2].payload.lines
                .filter((line) => line.kind === "task")
                .map((line) => line.taskId),
        ).toEqual([taskIds[8]]);
        expect(
            new Set(byOrder[1].payload.lines.map((line) => line.key)).size,
        ).toBe(20);
        expect(byOrder[1].payload.window).toMatchObject({
            until: start.toISOString(),
            predecessorItemId: null,
        });
    });

    it.each([
        { reason: "length", content: '{"blocks":[]}' },
        { reason: "stop", content: '{"blocks":[' },
    ])("rejects $reason replies without saving or replacing a draft", async ({
        reason,
        content,
    }) => {
        await standalone();
        await provider();
        await db.insert(agendaSuggestions).values({
            id: "existing",
            userId: "owner",
            agendaId: "agenda",
            kind: "block",
            text: encryptText("Existing draft"),
            sources: { itemIds: [], taskIds: [] },
            payload: encryptJsonField({ v: 1, order: 0, lines: [] }),
        });
        complete.mockResolvedValue({
            choices: [{ finish_reason: reason, message: { content } }],
        });
        await expect(runDraft()).rejects.toMatchObject({
            code: "AI_PROVIDER_API_ERROR",
            statusCode: 502,
            message: meetingPipelineMessage("cs-CZ", "invalidResponse"),
        });
        expect(
            (await db.select().from(agendaSuggestions)).map((row) => row.id),
        ).toEqual(["existing"]);
    });

    it("succeeds with an empty response and replaces any prior open block draft", async () => {
        await standalone();
        await provider();
        await db.insert(agendaSuggestions).values({
            userId: "owner",
            agendaId: "agenda",
            kind: "block",
            text: encryptText("Existing draft"),
            sources: { itemIds: [], taskIds: [] },
            payload: encryptJsonField({ v: 1, order: 0, lines: [] }),
        });
        complete.mockResolvedValue({
            choices: [
                {
                    finish_reason: "stop",
                    message: { content: '{"blocks":[]}' },
                },
            ],
        });
        expect(await runDraft()).toEqual({ count: 0 });
        expect(complete.mock.calls[0][0].max_tokens).toBe(12_000);
        expect(await db.select().from(agendaSuggestions)).toEqual([]);
    });

    it("lets a visible predecessor plan ground a block when its attached recording is private", async () => {
        await standalone();
        await provider();
        await recording("private-series-recording", "other");
        await seriesPlan(
            new Date("2026-10-12T10:00:00Z"),
            "private-series-recording",
        );
        await db.insert(agendaPoints).values({
            id: "discussed",
            agendaId: "last-meeting",
            userId: "owner",
            text: encryptText("Review milestones"),
            summaryOutcome: "not_covered",
            discussedAt: new Date("2026-10-12T11:00:00Z"),
        });
        expect((await snapshot()).draft.previousMeeting).toMatchObject({
            itemIds: ["last-meeting-item"],
            summary: null,
            agenda: [{ text: "Review milestones", outcome: "discussed" }],
        });
        complete.mockResolvedValue({
            choices: [
                {
                    finish_reason: "stop",
                    message: {
                        content: JSON.stringify({
                            blocks: [
                                {
                                    title: "Milestones",
                                    delivered: [],
                                    taskIds: [],
                                    discuss: [
                                        {
                                            text: "Confirm the dates",
                                            itemIds: ["last-meeting-item"],
                                            taskIds: [],
                                        },
                                    ],
                                },
                            ],
                        }),
                    },
                },
            ],
        });
        expect(await runDraft()).toEqual({ count: 1 });
        const detail = await getMeeting("owner", "agenda");
        expect(detail.unchanged).toBe(false);
        if (detail.unchanged) throw new Error("Expected draft detail");
        expect(detail.suggestions).toMatchObject([
            { kind: "block", text: "Milestones" },
        ]);
        await acceptBlockSuggestion(
            "owner",
            "agenda",
            detail.suggestions[0].id,
        );
        expect(await getMeeting("owner", "agenda")).toMatchObject({
            pointTree: expect.arrayContaining([
                expect.objectContaining({ text: "Milestones" }),
            ]),
        });
    });

    it("clips oversized context and records omitted folder items and tasks in the stored window", async () => {
        await standalone();
        await provider();
        await db.insert(aiEnhancements).values({
            itemId: "previous",
            userId: "owner",
            provider: "test",
            model: "test",
            summary: encryptText("a".repeat(120_000)),
        });
        await task("short", -1);
        await task("long", -1);
        await db
            .update(recordingTasks)
            .set({
                text: encryptText("b".repeat(120_000)),
                createdAt: new Date("2026-10-18T10:00:00Z"),
            })
            .where(eq(recordingTasks.id, "long"));
        complete.mockResolvedValue({
            choices: [
                {
                    finish_reason: "stop",
                    message: {
                        content: JSON.stringify({
                            blocks: [
                                {
                                    title: "Follow-up",
                                    delivered: [],
                                    taskIds: ["short", "long"],
                                    discuss: [],
                                },
                            ],
                        }),
                    },
                },
            ],
        });
        expect(await runDraft()).toEqual({ count: 1 });
        const prompt = complete.mock.calls[0][0].messages[1].content;
        expect(prompt.length).toBeLessThanOrEqual(120_000);
        expect(JSON.parse(prompt)).toMatchObject({
            folderItems: [],
            tasks: [{ id: "short" }],
        });
        const [stored] = await db.select().from(agendaSuggestions);
        expect(
            blockDraftPayloadSchema.parse(decryptJsonField(stored.payload))
                .window?.omitted,
        ).toEqual({ folderItems: 1, tasks: 1 });
    });
    it("keeps owner-only agenda task text out of Organization candidates, decided tasks and the plan", async () => {
        await task("Owner-only agenda task", 0);
        await task("Owner-only decided task", 1, true);
        const agenda = await loadRecordingAgenda("owner", "recording");
        const context = await loadTasksPromptContext({
            recording: {
                id: "recording",
                userId: "owner",
                occurredAt: start,
                timezone: null,
                zonemins: null,
            },
            transcriptionId: null,
            orgView: true,
            reviewer: await taskViewerById("other"),
            agendaTasks: agenda?.tasks,
        });
        expect(context.refs.size).toBe(0);
        expect(context.text).not.toContain("Owner-only");
        expect(
            agendaPlanBlock(
                agenda
                    ? { ...agenda, tasks: [...(context.agendaTasks ?? [])] }
                    : null,
            ),
        ).not.toContain("Owner-only");
    });
    it("preserves the last outcome when a later summary omits agendaOutcome", async () => {
        await write();
        const [before] = await db.select().from(meetingAgendas);
        await db.transaction((tx) =>
            writeSummaryAgenda(
                tx,
                {
                    id: before.id,
                    userId: before.userId,
                    version: before.version,
                    outcome: null,
                },
                "unused",
            ),
        );
        const [after] = await db.select().from(meetingAgendas);
        expect(after).toEqual(before);
        expect(
            (
                await db
                    .select()
                    .from(agendaPoints)
                    .where(eq(agendaPoints.id, "p2"))
            )[0].summaryOutcome,
        ).toBe("covered");
    });
    it("commits paid suggestions after a concurrent tick, and deduplicates titles added during generation", async () => {
        await standalone();
        await provider();
        await task("open-task", -1);
        complete.mockImplementation(async () => {
            await changePoint("owner", "agenda", "p1", {
                version: 0,
                discussed: true,
            });
            await db.delete(agendaPoints).where(eq(agendaPoints.id, "p2"));
            await db.insert(agendaPoints).values({
                userId: "owner",
                agendaId: "agenda",
                text: encryptText("Already added"),
                authorUserId: "owner",
            });
            return {
                choices: [
                    {
                        message: {
                            content: JSON.stringify({
                                blocks: [
                                    {
                                        title: "New suggestion",
                                        delivered: [],
                                        taskIds: ["open-task"],
                                        discuss: [],
                                    },
                                    {
                                        title: "Already added",
                                        delivered: [],
                                        taskIds: ["open-task"],
                                        discuss: [],
                                    },
                                ],
                            }),
                        },
                    },
                ],
                usage: { prompt_tokens: 100, completion_tokens: 50 },
            };
        });
        expect(await runDraft()).toEqual({ count: 1 });
        const suggestions = await db.select().from(agendaSuggestions);
        expect(suggestions).toHaveLength(1);
        expect(decryptText(suggestions[0].text)).toBe("New suggestion");
        expect(suggestions[0].parentPointId).toBeNull();
    });
    it.each([
        "pending",
        "processing",
        "failed",
    ] as const)("exposes durable suggestions state %s and invalidates the polling cursor", async (status) => {
        await standalone();
        const before = await getMeeting("owner", "agenda");
        await db.insert(asyncJobs).values({
            userId: "owner",
            kind: "agenda.suggestions",
            subjectId: "agenda",
            status,
            payload: { agendaId: "agenda" },
            errorCode: status === "failed" ? "AI_PROVIDER_API_ERROR" : null,
        });
        const after = await getMeeting("owner", "agenda", before.cursor);
        expect(after).toMatchObject({
            unchanged: false,
            aiSuggestions: {
                job: {
                    state:
                        status === "pending"
                            ? "queued"
                            : status === "processing"
                              ? "running"
                              : "failed",
                },
            },
        });
        if (!after.unchanged && status === "failed")
            expect(after.aiSuggestions.job.errorCode).toBe(
                "AI_PROVIDER_API_ERROR",
            );
    });
    it("keeps suggestion usage counted after absorption without counting a summary activity", async () => {
        await db.insert(aiUsageEvents).values({
            itemId: "meeting",
            userId: "owner",
            actorUserId: "owner",
            payerUserId: "owner",
            operation: "topics",
            provider: "test",
            model: "test",
            costUsd: "0.25",
        });
        const stats = await loadStatistics("owner", "mine", "UTC");
        expect(
            stats.daily[metricIndex.summaries].every((count) => count === 0),
        ).toBe(true);
        expect(
            stats.daily[metricIndex.topicsCost].reduce(
                (sum, value) => sum + value,
                0,
            ),
        ).toBe(0.25);
        expect(stats.modelDays.reduce((sum, row) => sum + row[3], 0)).toBe(1);
        expect(stats.modelDays.reduce((sum, row) => sum + row[4], 0)).toBe(
            0.25,
        );
    });
});
