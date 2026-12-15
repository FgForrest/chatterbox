import { and, eq } from "drizzle-orm";
import type * as OpenAI from "openai";
import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import { POST as categorizePost } from "@/app/api/recordings/[id]/categorize/route";
import { POST as processAgainPost } from "@/app/api/recordings/[id]/process-again/route";
import { GET, POST } from "@/app/api/recordings/[id]/summary/route";
import {
    type ClaimedAsyncJob,
    cancelActiveJobsInTx,
    claimDueJobs,
    completeJob,
    failJobAttempt,
} from "@/db/queries/async-jobs";
import {
    aiEnhancements,
    apiCredentials,
    asyncJobs,
    chatterItems,
    folderDefaultProfiles,
    itemProcessing,
    mailContents,
    mailMessages,
    mailPendingShares,
    people,
    processingProfiles,
    recordingFolderAssignments,
    recordingFolders,
    transcriptions,
    users,
} from "@/db/schema";
import { encrypt } from "@/lib/encryption";
import {
    decryptText,
    encryptJsonField,
    encryptText,
} from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import { ensureRootFolders } from "@/lib/folders/folders";
import {
    acceptCorrection,
    revertCorrection,
} from "@/lib/knowledge/corrections";
import { ensureOrgAccount } from "@/lib/org/account";
import { pipelineAdvanceJobHandler } from "@/lib/pipeline/advance-job";
import { gatherFacts } from "@/lib/pipeline/facts";
import { planAdvance } from "@/lib/pipeline/plan";
import { loadPrivateItemProcessing } from "@/lib/pipeline/presentation";
import {
    type PipelineAdvanceReason,
    requestAdvance,
} from "@/lib/pipeline/trigger";
import { deriveWorkflowStatus } from "@/lib/pipeline/workflow-status";
import { bindPlacementProfileInTx } from "@/lib/profiles/placement-binding";
import { defaultProfileSettings } from "@/lib/profiles/settings";
import { createProfile } from "@/lib/profiles/store";
import { eraseLocalArtifact } from "@/lib/recordings/erase";
import type * as storageFactory from "@/lib/storage/factory";
import { summaryJobHandler } from "@/lib/summary/summary-job-handler";
import { taskViewerById } from "@/lib/tasks/access";
import { acceptReview } from "@/lib/tasks/tasks";
import {
    upsertEnhancement,
    upsertTranscription,
} from "@/lib/transcription/persist";
import { localActor } from "@/tests/helpers/session-actor";
import { insertRecordings } from "@/tests/integration/items";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";
import { seedExistingPersonalProfiles } from "@/tests/integration/profile-fixtures";

const { dbRef, dbProxy, createCompletion, mockEnv } = vi.hoisted(() => {
    const ref: { current: Record<PropertyKey, unknown> | null } = {
        current: null,
    };
    return {
        dbRef: ref,
        dbProxy: new Proxy(
            {},
            {
                get: (_target, key: PropertyKey) => {
                    if (!ref.current)
                        throw new Error("test database not ready");
                    const value = ref.current[key];
                    return typeof value === "function"
                        ? value.bind(ref.current)
                        : value;
                },
            },
        ),
        createCompletion: vi.fn(),
        mockEnv: {
            IS_HOSTED: false,
            SELF_HOST_MODE: "shared",
            ORG_ACCOUNT_EMAIL: "org@example.test",
            ORG_ACCOUNT_PASSWORD: "organization-password",
            ENCRYPTION_KEY:
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            BETTER_AUTH_SECRET: "manual-summary-test-secret",
            DATABASE_URL: "postgres://unused",
            MAIL_FORMER_ORG_NICKNAMES: [],
            AUTO_SUMMARY_RATE_LIMIT_PER_HOUR: 100,
        },
    };
});

vi.mock("@/db", () => ({ db: dbProxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: async () => ({ user: { id: OWNER } }),
    requireApiSessionActor: async () => ({
        session: { user: { id: OWNER } },
        actor: localActor(OWNER),
    }),
}));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/storage/factory", async (importOriginal) => ({
    ...(await importOriginal<typeof storageFactory>()),
    createMediaStorage: () => ({ deleteFile: vi.fn() }),
    createPlainStorage: () => ({ deleteFile: vi.fn() }),
}));
vi.mock("@/lib/posthog-server", () => ({
    captureServerEvent: vi.fn(),
    captureServerException: vi.fn(),
}));
vi.mock("openai", async (importOriginal) => ({
    ...(await importOriginal<typeof OpenAI>()),
    OpenAI: class {
        chat = { completions: { create: createCompletion } };
    },
}));

const OWNER = "manual-summary-owner";
const ITEM = "manual-summary-item";
const FOLDER = "manual-summary-folder";
const PLACEMENT_FOLDER = "manual-summary-placement";
const SUMMARY = "The checklist needs an update.";
const TITLE = "Checklist planning";
const TASK = "Update the checklist";
const NOW = new Date("2026-10-21T10:00:00Z");
const routeContext = { params: Promise.resolve({ id: ITEM }) };
const summaryUrl = `http://localhost/api/recordings/${ITEM}/summary?view=private`;
const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

function jobContext(job: ClaimedAsyncJob) {
    return {
        userId: job.userId,
        jobId: job.id,
        claimToken: job.claimToken,
        attempt: job.attempts,
        maxAttempts: job.maxAttempts,
        signal: new AbortController().signal,
        reportProgress: vi.fn(),
    };
}

describeWithDatabase(
    "manual-only Summary (PostgreSQL)",
    { timeout: 15_000 },
    () => {
        let database: TestPostgresDatabase;
        const db = () => database.db;

        beforeAll(async () => {
            database = await createMigratedTestDatabase(
                testDatabaseUrl ?? "",
                "manual_only_summary",
            );
            dbRef.current = database.db as unknown as Record<
                PropertyKey,
                unknown
            >;
        }, 120_000);

        afterAll(async () => {
            dbRef.current = null;
            await database?.dispose();
        }, 30_000);

        beforeEach(async () => {
            createCompletion.mockReset();
            await db().delete(asyncJobs);
            await db().delete(users);
            await db()
                .insert(users)
                .values({ id: OWNER, email: "owner@example.test" });
            await db()
                .insert(apiCredentials)
                .values({
                    userId: OWNER,
                    provider: "openai",
                    apiKey: encrypt("test-key"),
                    defaultModel: "gpt-4o-mini",
                    isDefaultEnhancement: true,
                });
            await seedExistingPersonalProfiles(OWNER, mockEnv);
        });

        function saveTranscript(
            text = TASK,
            source: "riffado" | "plaud" = "riffado",
        ) {
            return upsertTranscription({
                userId: OWNER,
                recordingId: ITEM,
                source,
                text,
                turns: [
                    { speaker: "speaker_0", text, startMs: 0, endMs: 1_000 },
                ],
                detectedLanguage: null,
                provider: "test",
                model: "test",
            });
        }

        async function prepare(
            policy: "item" | "placement",
            kind: "audio" | "mail" = "audio",
            source: "riffado" | "plaud" = "riffado",
            automatic?: {
                profile: { id: string; currentRevisionId: string | null };
                privatePlacement: boolean;
            },
        ) {
            if (kind === "audio") {
                await insertRecordings(db(), {
                    id: ITEM,
                    userId: OWNER,
                    filename: encryptText("Checklist recording"),
                    deviceSn: "test-device",
                    plaudFileId: ITEM,
                    duration: 1_000,
                    startTime: NOW,
                    endTime: new Date(NOW.getTime() + 1_000),
                    filesize: 10,
                    fileMd5: "0".repeat(32),
                    storageType: "local",
                    storagePath: "test.mp3",
                    plaudVersion: "1",
                });
            } else {
                await db()
                    .insert(chatterItems)
                    .values({
                        id: ITEM,
                        userId: OWNER,
                        kind,
                        title: encryptText("Checklist mail"),
                        occurredAt: NOW,
                    });
                await db()
                    .insert(mailMessages)
                    .values({
                        id: ITEM,
                        userId: OWNER,
                        rawHash: "0".repeat(64),
                        receivedAt: NOW,
                        sizeBytes: 120,
                        auth: {},
                        senderVerified: true,
                    });
                await db()
                    .insert(mailContents)
                    .values({
                        id: "mail-content",
                        itemId: ITEM,
                        userId: OWNER,
                        revision: 1,
                        parserVersion: 1,
                        segments: encryptJsonField([
                            { index: 0, role: "body", text: TASK },
                        ]),
                    });
            }
            const [defaultProfile] = await db()
                .select({
                    profileId: processingProfiles.id,
                    profileRevisionId: processingProfiles.currentRevisionId,
                })
                .from(processingProfiles)
                .where(
                    and(
                        eq(processingProfiles.ownerUserId, OWNER),
                        eq(processingProfiles.channel, kind),
                        eq(processingProfiles.isDefault, true),
                    ),
                );
            const profile = automatic
                ? {
                      profileId: automatic.profile.id,
                      profileRevisionId: automatic.profile.currentRevisionId,
                  }
                : defaultProfile;
            if (!profile?.profileRevisionId) throw new Error("profile missing");
            const pin = {
                ...profile,
                profileRevisionId: profile.profileRevisionId,
            };
            const org = await ensureOrgAccount();
            if (!org) throw new Error("Organization account missing");
            const [root] = await db()
                .select({ id: recordingFolders.id })
                .from(recordingFolders)
                .where(
                    and(
                        eq(recordingFolders.userId, org),
                        eq(recordingFolders.kind, "public"),
                    ),
                );
            if (!root) throw new Error("Organization folder root missing");
            await db()
                .insert(recordingFolders)
                .values({
                    id: FOLDER,
                    userId: org,
                    parentId: root.id,
                    name: encryptText("Review folder"),
                    nameHash: "manual-summary-folder-hash",
                });
            if (automatic?.privatePlacement) {
                await ensureRootFolders(OWNER);
                const [privateRoot] = await db()
                    .select({ id: recordingFolders.id })
                    .from(recordingFolders)
                    .where(
                        and(
                            eq(recordingFolders.userId, OWNER),
                            eq(recordingFolders.kind, "private"),
                        ),
                    );
                if (!privateRoot)
                    throw new Error("Private folder root missing");
                await db()
                    .insert(recordingFolders)
                    .values({
                        id: PLACEMENT_FOLDER,
                        userId: OWNER,
                        parentId: privateRoot.id,
                        name: encryptText("Placement folder"),
                        nameHash: "manual-summary-placement-hash",
                    });
                await db().insert(recordingFolderAssignments).values({
                    itemId: ITEM,
                    userId: OWNER,
                    folderId: PLACEMENT_FOLDER,
                });
            } else {
                await db()
                    .insert(mailPendingShares)
                    .values({ itemId: ITEM, userId: OWNER, folderId: FOLDER });
            }
            await db()
                .insert(itemProcessing)
                .values({
                    itemId: ITEM,
                    userId: OWNER,
                    view: "private",
                    ...pin,
                    manualOnly: !automatic && policy === "item",
                    phases: {
                        categorize: {
                            state: "done",
                            reason: "categorized",
                            generation: 1,
                            at: NOW.toISOString(),
                            ...(policy === "placement"
                                ? {
                                      profileChoice: "placement",
                                      placementProfile: {
                                          ...pin,
                                          manualOnly: !automatic,
                                      },
                                  }
                                : {}),
                        },
                    },
                });
            if (kind === "audio") {
                await expect(
                    saveTranscript(TASK, source),
                ).resolves.toMatchObject({
                    committed: true,
                });
            }
            await advance("arrival");
            expect((await gatherFacts(ITEM, "private", OWNER)).manualOnly).toBe(
                !automatic,
            );
        }

        async function claim(kind: string) {
            const [job] = await claimDueJobs(kind, 1);
            if (!job) throw new Error(`No queued ${kind} job`);
            return job;
        }

        async function complete(
            job: ClaimedAsyncJob,
            result: Record<string, unknown> | null,
        ) {
            await expect(
                completeJob({
                    jobId: job.id,
                    claimToken: job.claimToken,
                    result,
                }),
            ).resolves.toBe(true);
        }

        async function advance(reason: PipelineAdvanceReason = "summary") {
            expect(
                await requestAdvance({
                    itemId: ITEM,
                    userId: OWNER,
                    view: "private",
                    reason,
                }),
            ).not.toBeNull();
            await runPendingAdvance();
        }

        async function runPendingAdvance() {
            const job = await claim(pipelineAdvanceJobHandler.kind);
            const result = await pipelineAdvanceJobHandler.run({
                ...jobContext(job),
                payload: pipelineAdvanceJobHandler.parsePayload(job.payload),
            });
            await complete(job, result ?? null);
        }

        async function workflow() {
            const processing = await loadPrivateItemProcessing(OWNER, ITEM);
            if (!processing) throw new Error("item processing missing");
            const status = deriveWorkflowStatus(processing, processing.kind);
            return {
                ...processing,
                strip: status.steps,
                status: status.status,
            };
        }

        async function categorize(
            profile: { profileId: string } | { manualOnly: true },
        ) {
            const response = await categorizePost(
                new Request(
                    `http://localhost/api/recordings/${ITEM}/categorize`,
                    {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({
                            folderIds: [FOLDER],
                            ...profile,
                        }),
                    },
                ),
                routeContext,
            );
            expect(response.status, await response.text()).toBe(200);
            await runPendingAdvance();
        }

        async function automaticProfile() {
            const settings = defaultProfileSettings("audio");
            settings.steps.trim.automatic = false;
            settings.steps.learn.automatic = false;
            settings.steps.summary.automatic = true;
            settings.steps.title.automatic = true;
            return createProfile({
                ownerUserId: OWNER,
                actor: localActor(OWNER),
                scope: "personal",
                channel: "audio",
                name: "Automatic summaries",
                settings,
            });
        }

        async function bindManualOnlyFolder() {
            const orgUserId = await ensureOrgAccount();
            if (!orgUserId) throw new Error("Organization account missing");
            await db().transaction(async (tx) => {
                await tx
                    .select({ id: chatterItems.id })
                    .from(chatterItems)
                    .where(
                        and(
                            eq(chatterItems.id, ITEM),
                            eq(chatterItems.userId, OWNER),
                        ),
                    )
                    .for("update");
                await tx.insert(folderDefaultProfiles).values({
                    folderId: PLACEMENT_FOLDER,
                    channel: "audio",
                    manualOnly: true,
                });
                await bindPlacementProfileInTx(tx, {
                    itemId: ITEM,
                    ownerUserId: OWNER,
                    orgUserId,
                });
            });
            await advance("categorized");
        }

        async function runAutomaticSummary() {
            const job = await claim(summaryJobHandler.kind);
            expect(summaryJobHandler.parsePayload(job.payload).trigger).toBe(
                "auto",
            );
            const result = await finishSummary(job);
            await runPendingAdvance();
            return { id: job.id, result };
        }

        async function prepareBoundSummary(
            policy: "item" | "placement",
            title = TITLE,
        ) {
            const profile = await automaticProfile();
            await prepare("placement", "audio", "riffado", {
                profile,
                privatePlacement: policy === "placement",
            });
            const summary = mockSummary();
            createCompletion
                .mockResolvedValueOnce(summary)
                .mockResolvedValueOnce(completion(title));
            const first = await runAutomaticSummary();
            if (policy === "item") await categorize({ manualOnly: true });
            else await bindManualOnlyFolder();
            const current = await workflow();
            expect(current.manualOnly).toBe(true);
            expect(
                current.phases.categorize?.placementProfile?.manualOnly,
            ).toBe(policy === "placement" ? true : undefined);
            expect(current.phases.summary?.steps?.summary).toBeDefined();
            return {
                first,
                profileId: profile.id,
                titleStep: current.phases.summary?.steps?.title,
            };
        }

        async function storedTitle() {
            const [item] = await db()
                .select({ title: chatterItems.title })
                .from(chatterItems)
                .where(
                    and(
                        eq(chatterItems.id, ITEM),
                        eq(chatterItems.userId, OWNER),
                    ),
                );
            return decryptText(item?.title);
        }

        async function startSummary() {
            const response = await POST(
                new Request(summaryUrl, {
                    method: "POST",
                    headers: {
                        accept: "text/event-stream",
                        "content-type": "application/json",
                    },
                    body: "{}",
                }),
                routeContext,
            );
            expect(response.headers.get("content-type")).toContain(
                "text/event-stream",
            );
            return response;
        }

        function runSummary(job: ClaimedAsyncJob) {
            return summaryJobHandler.run({
                ...jobContext(job),
                payload: summaryJobHandler.parsePayload(job.payload),
            });
        }

        async function finishSummary(job: ClaimedAsyncJob) {
            const result = await runSummary(job);
            expect(result).toMatchObject({ outcome: { kind: "done" } });
            await complete(job, result ?? null);
            return result;
        }

        async function failSummary(job: ClaimedAsyncJob) {
            const error = new AppError(
                ErrorCode.AI_PROVIDER_API_ERROR,
                "test provider failed",
                400,
            );
            createCompletion.mockRejectedValueOnce(error);
            await expect(runSummary(job)).rejects.toThrow(error.message);
            await expect(
                failJobAttempt({
                    jobId: job.id,
                    claimToken: job.claimToken,
                    code: error.code,
                    message: error.message,
                    delayMs: 0,
                    retryable: false,
                }),
            ).resolves.toMatchObject({ status: "failed" });
        }

        async function cancelSummary(job: ClaimedAsyncJob) {
            await db().transaction((tx) =>
                cancelActiveJobsInTx(tx, {
                    userId: OWNER,
                    kind: summaryJobHandler.kind,
                    subjectId: ITEM,
                    payloadValues: { key: "trigger", values: ["manual"] },
                    message: "test cancelled",
                }),
            );
            await expect(
                completeJob({
                    jobId: job.id,
                    claimToken: job.claimToken,
                    result: { outcome: { kind: "done" } },
                }),
            ).resolves.toBe(false);
        }

        function completion(content: string) {
            return {
                choices: [
                    {
                        message: { content },
                    },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 10 },
            };
        }

        function mockSummary(withTask = false) {
            const result = completion(
                JSON.stringify({
                    summary: SUMMARY,
                    keyPoints: [],
                    actionItems: withTask ? [{ text: TASK }] : [],
                }),
            );
            createCompletion.mockResolvedValue(result);
            return result;
        }

        async function interruptSummary(
            status: "failed" | "cancelled",
            bound = false,
        ) {
            const response = await startSummary();
            const job = await claim(summaryJobHandler.kind);
            if (bound)
                expect(
                    (await workflow()).phases.summary?.steps?.summary?.jobId,
                ).toBe(job.id);
            if (status === "failed") await failSummary(job);
            else await cancelSummary(job);
            expect(await response.text()).toContain('"type":"error"');
            return job.id;
        }

        async function summarize(withTask = false, bound = false) {
            mockSummary(withTask);
            const response = await startSummary();
            expect((await workflow()).steps.summary).toMatchObject({
                state: "queued",
                actions: [],
            });
            const job = await claim(summaryJobHandler.kind);
            if (bound)
                expect(
                    (await workflow()).phases.summary?.steps?.summary?.jobId,
                ).toBe(job.id);
            expect((await workflow()).steps.summary).toMatchObject({
                state: "running",
                actions: [],
            });
            await finishSummary(job);
            expect
                .soft(
                    (await workflow()).strip.find(({ id }) => id === "summary"),
                )
                .toMatchObject({
                    state: "done",
                    actions: [],
                });
            expect(await response.text()).toContain('"type":"result"');
            expect(
                (await gatherFacts(ITEM, "private", OWNER)).summary.exists,
            ).toBe(true);
            return job.id;
        }

        async function expectJobs(summaryIds: string[]) {
            const jobs = await db()
                .select({
                    kind: asyncJobs.kind,
                    id: asyncJobs.id,
                    status: asyncJobs.status,
                })
                .from(asyncJobs)
                .where(eq(asyncJobs.userId, OWNER));
            expect(
                jobs
                    .filter(
                        ({ kind }) => kind !== pipelineAdvanceJobHandler.kind,
                    )
                    .map(({ kind, id }) => ({ kind, id }))
                    .sort((a, b) => a.id.localeCompare(b.id)),
            ).toEqual(
                summaryIds
                    .toSorted((a, b) => a.localeCompare(b))
                    .map((id) => ({ kind: summaryJobHandler.kind, id })),
            );
            expect(
                jobs.every(
                    ({ status }) =>
                        status !== "pending" && status !== "processing",
                ),
            ).toBe(true);
        }

        async function expectDoneAfterAdvances(taskCount: number) {
            const summarySteps = [];
            for (let attempt = 0; attempt < 3; attempt++) {
                await advance();
                const { strip, taskReviewWaiting, intents } = await workflow();
                summarySteps.push(strip.find(({ id }) => id === "summary"));
                expect(taskReviewWaiting).toBe(taskCount);
                expect(
                    strip.find(({ id }) => id === "taskReview"),
                ).toMatchObject(
                    taskCount
                        ? { state: "review", actions: ["reviewTasks"] }
                        : { state: "done", actions: [] },
                );
                expect(intents).toMatchObject([
                    { confirmationRequired: true, confirmed: false },
                ]);
            }
            expect.soft(summarySteps).toMatchObject(
                Array.from({ length: 3 }, () => ({
                    state: "done",
                    actions: [],
                })),
            );
        }

        describe.each(["item", "placement"] as const)("%s policy", (policy) => {
            it("offers Summarize until a hand-run summary saves and leaves its task for review", async () => {
                await prepare(policy);
                expect((await workflow()).steps.summary).toMatchObject({
                    state: "manual",
                    reason: "manual_only",
                    actions: ["summarize"],
                });
                const summaryId = await summarize(true);
                expect((await workflow()).steps.learn).toMatchObject({
                    state: "manual",
                    actions: ["learn"],
                });
                await expectDoneAfterAdvances(1);
                await expectJobs([summaryId]);
            });

            it.each([
                {
                    source: "riffado",
                    replacement: "same transcript at a higher revision",
                },
                { source: "plaud", replacement: "new preferred transcript" },
            ] as const)("offers Summarize again after a $replacement", async ({
                source,
            }) => {
                await prepare(policy, "audio", source);
                const first = await summarize();
                await expectDoneAfterAdvances(0);
                await expect(
                    saveTranscript("The checklist now has another section."),
                ).resolves.toMatchObject({ committed: true });
                for (let attempt = 0; attempt < 3; attempt++) {
                    await advance("transcript");
                    const { strip, status } = await workflow();
                    expect
                        .soft(strip.find(({ id }) => id === "summary"))
                        .toMatchObject({
                            state: "outdated",
                            reason: "content_changed",
                            actions: ["summarize"],
                        });
                    expect.soft(status).toMatchObject({
                        message: "shareConfirmation",
                        action: "shareNow",
                    });
                }
                const response = await GET(
                    new Request(summaryUrl),
                    routeContext,
                );
                expect(await response.json()).toMatchObject({
                    summary: SUMMARY,
                });
                await expectJobs([first]);
                const second = await summarize();
                await expectDoneAfterAdvances(0);
                await expectJobs([first, second]);
            });

            it.each([
                "failed",
                "cancelled",
            ] as const)("stays Manual after a %s job and reaches Done on a successful retry", async (status) => {
                await prepare(policy);
                const jobId = await interruptSummary(status);
                for (let attempt = 0; attempt < 3; attempt++) {
                    await advance();
                    expect((await workflow()).steps.summary).toMatchObject({
                        state: "manual",
                        actions: ["summarize"],
                    });
                }
                expect(
                    (await gatherFacts(ITEM, "private", OWNER)).summary.exists,
                ).toBe(false);
                await expectJobs([jobId]);
                const retryId = await summarize();
                await expectDoneAfterAdvances(0);
                await expectJobs([jobId, retryId]);
            });
        });

        async function transcriptInput() {
            const [transcript] = await db()
                .select({
                    contentId: transcriptions.id,
                    contentSourceId: transcriptions.source,
                    contentRevision: transcriptions.revision,
                })
                .from(transcriptions)
                .where(
                    and(
                        eq(transcriptions.recordingId, ITEM),
                        eq(transcriptions.userId, OWNER),
                        eq(transcriptions.source, "riffado"),
                    ),
                );
            if (!transcript) throw new Error("test transcript missing");
            return transcript;
        }

        async function acceptReadingCorrection() {
            const orgUserId = await ensureOrgAccount();
            const { contentId: transcriptionId, contentRevision: revision } =
                await transcriptInput();
            await db()
                .insert(people)
                .values({
                    id: "planner",
                    userId: OWNER,
                    displayName: encryptText("Alex Example"),
                });
            const correctionId = await acceptCorrection({
                userId: OWNER,
                actorUserId: OWNER,
                orgUserId,
                transcriptionId,
                revision,
                kind: "correct",
                target: { personId: "planner" },
                replacement: "Alex",
                anchor: {
                    turnIndex: 0,
                    charStart: 0,
                    charEnd: 6,
                    heard: "Update",
                },
            });
            await advance("summary-input-changed");
            return { orgUserId, transcriptionId, correctionId };
        }

        async function correctReading() {
            const correction = await acceptReadingCorrection();
            const { strip, status, phases } = await workflow();
            expect(phases.summary?.reason).toBe("learn_changed");
            expect
                .soft(strip.find(({ id }) => id === "summary"))
                .toMatchObject({
                    state: "outdated",
                    reason: "learn_changed",
                    actions: ["summarize"],
                });
            expect.soft(status).toMatchObject({
                message: "shareConfirmation",
                action: "shareNow",
            });
            return correction;
        }

        async function revertReading(
            correction: Awaited<ReturnType<typeof correctReading>>,
        ) {
            await revertCorrection({
                userId: OWNER,
                actorUserId: OWNER,
                ...correction,
            });
            await advance("summary-input-changed");
        }

        it.each([
            "item",
            "placement",
        ] as const)("returns to Done when a Learn correction is reverted under the %s policy", async (policy) => {
            await prepare(policy);
            const summaryId = await summarize();
            await revertReading(await correctReading());
            const { strip, status } = await workflow();
            expect
                .soft(strip.find(({ id }) => id === "summary"))
                .toMatchObject({
                    state: "done",
                    actions: [],
                });
            expect.soft(status).toMatchObject({
                message: "shareConfirmation",
                action: "shareNow",
            });
            await expectDoneAfterAdvances(0);
            await expectJobs([summaryId]);
        });

        it.each([
            "item",
            "placement",
        ] as const)("clears the Learn staleness marker after regenerating under the %s policy", async (policy) => {
            await prepare(policy);
            const first = await summarize();
            await correctReading();
            const second = await summarize();
            await expectDoneAfterAdvances(0);
            expect((await workflow()).phases.summary?.reason).toBe(
                "manual_only",
            );
            await expectJobs([first, second]);
        });

        it.each([
            "item",
            "placement",
        ] as const)("keeps the first automatic title through a correction revert under the %s policy", async (policy) => {
            const { first, profileId } = await prepareBoundSummary(policy);
            expect(first.result).toMatchObject({
                titleOutcome: { kind: "done" },
            });
            expect(await storedTitle()).toBe(TITLE);
            await revertReading(await acceptReadingCorrection());

            await categorize({
                profileId:
                    policy === "item"
                        ? profileId
                        : (await automaticProfile()).id,
            });
            expect(
                (await workflow()).strip.find(({ id }) => id === "summary"),
            ).toMatchObject({
                state: "outdated",
                reason: "profile_changed",
                actions: ["processAgain"],
            });
            const response = await processAgainPost(
                new Request(
                    `http://localhost/api/recordings/${ITEM}/process-again`,
                    {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: "{}",
                    },
                ),
                routeContext,
            );
            expect(response.status, await response.text()).toBe(200);
            await runPendingAdvance();
            mockSummary();
            const calls = createCompletion.mock.calls.length;
            const { result } = await runAutomaticSummary();
            expect(result).toMatchObject({
                titleOutcome: { kind: "skipped", reason: "already_generated" },
            });
            expect(createCompletion).toHaveBeenCalledTimes(calls + 1);
            expect(await storedTitle()).toBe(TITLE);
        });

        it("carries only the settled title when an item-policy hand summary is demoted and re-marked", async () => {
            const { first, titleStep } = await prepareBoundSummary("item");
            expect(first.result).toMatchObject({
                titleOutcome: { kind: "done" },
            });
            const second = await summarize(false, true);
            expect((await workflow()).phases.summary?.state).toBe("done");
            await expectDoneAfterAdvances(0);
            const { phases } = await workflow();
            const marker = phases.summary;
            expect(marker).toStrictEqual({
                state: "skipped",
                reason: "manual_only",
                generation: expect.any(Number),
                at: expect.any(String),
                steps: { title: titleStep },
            });
            await expectJobs([first.id, second]);

            const facts = await gatherFacts(ITEM, "private", OWNER);
            const generation = facts.generation + 1;
            expect(
                planAdvance({
                    ...facts,
                    generation,
                    phases: {
                        ...facts.phases,
                        categorize: {
                            state: "done",
                            reason: "process_again",
                            generation,
                            at: facts.at,
                        },
                    },
                }).actions,
            ).toContainEqual({
                type: "markPhase",
                phase: "summary",
                record: { ...marker, generation, at: facts.at },
            });
        });

        it.each([
            "settled",
            "unsettled",
        ] as const)("demotes a phase without content when the title is %s", async (state) => {
            const settled = state === "settled";
            const { first, titleStep, profileId } = await prepareBoundSummary(
                "item",
                settled ? TITLE : "",
            );
            expect(first.result).toMatchObject({
                titleOutcome: { kind: settled ? "done" : "skipped" },
            });
            expect(titleStep?.state).toBe(settled ? "done" : "outdated");
            await eraseLocalArtifact(OWNER, ITEM, "transcript");
            await eraseLocalArtifact(OWNER, ITEM, "summary");
            await advance("transcript");
            const { phases, steps, strip } = await workflow();
            expect(phases.summary).toStrictEqual({
                state: "skipped",
                reason: "manual_only",
                generation: expect.any(Number),
                at: expect.any(String),
                steps: settled ? { title: titleStep } : {},
            });
            expect(steps.summary).toMatchObject({
                state: "manual",
                reason: "manual_only",
                actions: ["summarize"],
            });
            expect(strip.find(({ id }) => id === "summary")).toMatchObject({
                state: "manual",
                reason: "manual_only",
                actions: ["summarize"],
            });
            await expectJobs([first.id]);

            await categorize({ profileId });
            expect(
                (await workflow()).strip.find(({ id }) => id === "summary"),
            ).toMatchObject({
                state: "outdated",
                reason: "profile_changed",
                actions: ["processAgain"],
            });
        });

        it("keeps the Summary record when a correction is reverted during bound regeneration", async () => {
            await prepareBoundSummary("item");
            mockSummary();
            const response = await startSummary();
            const job = await claim(summaryJobHandler.kind);
            expect(
                (await workflow()).phases.summary?.steps?.summary?.jobId,
            ).toBe(job.id);
            const correction = await acceptReadingCorrection();
            expect((await workflow()).phases.summary?.reason).toBe(
                "learn_changed",
            );
            await revertReading(correction);
            const facts = await gatherFacts(ITEM, "private", OWNER);
            expect(facts.summary).toMatchObject({
                stale: false,
                jobActive: true,
            });
            expect(facts.phases.summary).toMatchObject({
                state: "outdated",
                reason: "learn_changed",
                steps: { summary: { jobId: job.id } },
            });
            await finishSummary(job);
            expect(await response.text()).toContain('"type":"result"');
            await advance();
            expect((await workflow()).phases.summary).toMatchObject({
                state: "skipped",
                reason: "manual_only",
            });
        });

        it("offers Process again after switching a hand-summarized item to an automatic profile", async () => {
            await prepare("item");
            mockSummary();
            const response = await startSummary();
            const job = await claim(summaryJobHandler.kind);
            await finishSummary(job);
            expect(await response.text()).toContain('"type":"result"');
            await advance();
            await expectReadableSummary();

            const profile = await automaticProfile();
            await categorize({ profileId: profile.id });
            const { manualOnly, processAgain, strip } = await workflow();
            expect(manualOnly).toBe(false);
            expect(processAgain).toBe(true);
            expect(strip.find(({ id }) => id === "summary")).toMatchObject({
                state: "outdated",
                reason: "profile_changed",
                actions: ["processAgain"],
            });
            await expectJobs([job.id]);
        });

        it.each([
            "placement",
            "item",
        ] as const)("shows a recorded regeneration failure under the %s policy", async (policy) => {
            const { first } = await prepareBoundSummary(policy);
            const jobId = await interruptSummary("failed", true);
            if (policy === "placement") await runPendingAdvance();
            const { steps, strip, status } = await workflow();
            expect(steps.summary).toMatchObject({
                state: "failed",
                reason: ErrorCode.AI_PROVIDER_API_ERROR,
                actions: [],
            });
            expect(strip.find(({ id }) => id === "summary")).toMatchObject({
                state: "problem",
                reason: ErrorCode.AI_PROVIDER_API_ERROR,
                actions: [],
            });
            expect(status).toEqual({
                actor: "problem",
                message: "failureProvider",
                params: { step: "summary" },
            });
            if (policy === "item") await runPendingAdvance();
            await expectReadableSummary();
            await expectJobs([first.id, jobId]);
        });

        async function expectReadableSummary() {
            expect(
                await (await GET(new Request(summaryUrl), routeContext)).json(),
            ).toMatchObject({ summary: SUMMARY });
        }

        it("keeps the previous summary Outdated when its regeneration is cancelled", async () => {
            await prepare("item");
            const first = await summarize();
            await expect(
                saveTranscript("The checklist now has another section."),
            ).resolves.toMatchObject({
                committed: true,
            });
            await advance("transcript");
            const jobId = await interruptSummary("cancelled");
            for (let attempt = 0; attempt < 3; attempt++) {
                await advance();
                expect
                    .soft(
                        (await workflow()).strip.find(
                            ({ id }) => id === "summary",
                        ),
                    )
                    .toMatchObject({
                        state: "outdated",
                        reason: "content_changed",
                        actions: ["summarize"],
                    });
            }
            await expectReadableSummary();
            await expectJobs([first, jobId]);
        });

        it.each([
            {
                artifact: "missing content id",
                summary: { state: "done", reason: "completed", actions: [] },
            },
            {
                artifact: "missing revision",
                summary: { state: "done", reason: "completed", actions: [] },
            },
            {
                artifact: "missing summary",
                summary: {
                    state: "manual",
                    reason: "manual_only",
                    actions: ["summarize"],
                },
            },
        ] as const)("reads a stored summary row with $artifact without starting a summary", async ({
            artifact,
            summary,
        }) => {
            await prepare("item");
            const transcript = await transcriptInput();
            await db()
                .insert(aiEnhancements)
                .values({
                    itemId: ITEM,
                    userId: OWNER,
                    transcriptionId: transcript.contentId,
                    source: "riffado",
                    summary:
                        artifact === "missing summary"
                            ? null
                            : encryptText("Earlier notes"),
                    keyPoints: [],
                    actionItems: [],
                    provider: "test",
                    model: "test",
                    inputs: {
                        contentSourceId: "riffado",
                        ...(artifact === "missing content id"
                            ? {}
                            : { contentId: transcript.contentId }),
                        ...(artifact === "missing revision"
                            ? {}
                            : { contentRevision: transcript.contentRevision }),
                    },
                });
            for (let attempt = 0; attempt < 3; attempt++) {
                await advance();
                expect
                    .soft(
                        (await workflow()).strip.find(
                            ({ id }) => id === "summary",
                        ),
                    )
                    .toMatchObject(summary);
            }
            await expectJobs([]);
            const summaryId = await summarize();
            await expectDoneAfterAdvances(0);
            await expectJobs([summaryId]);
        });

        it.each([
            "item",
            "placement",
        ] as const)("reads an uncomparable hand summary Outdated after a Learn correction under the %s policy", async (policy) => {
            await prepare(policy);
            const summaryId = await summarize();
            await db()
                .update(aiEnhancements)
                .set({ inputs: { contentSourceId: "riffado" } })
                .where(
                    and(
                        eq(aiEnhancements.itemId, ITEM),
                        eq(aiEnhancements.userId, OWNER),
                        eq(aiEnhancements.source, "riffado"),
                    ),
                );
            await advance();
            expect(
                (await workflow()).strip.find(({ id }) => id === "summary"),
            ).toMatchObject({
                state: "done",
                reason: "completed",
                actions: [],
            });
            await correctReading();
            await advance();
            expect(
                (await workflow()).strip.find(({ id }) => id === "summary"),
            ).toMatchObject({
                state: "outdated",
                reason: "learn_changed",
                actions: ["summarize"],
            });
            await expectJobs([summaryId]);
        });

        it.each([
            "item",
            "placement",
        ] as const)("puts Task review before Share now and Share now right after the last decision under the %s policy", async (policy) => {
            await prepare(policy);
            const summaryId = await summarize(true);
            await expect(
                saveTranscript("The checklist now has another section."),
            ).resolves.toMatchObject({ committed: true });
            await advance("transcript");
            expect((await workflow()).status).toMatchObject({
                message: "taskReview",
                params: { count: 1 },
                action: "reviewTasks",
            });
            await acceptReview(await taskViewerById(OWNER), ITEM);
            for (const settled of [false, true]) {
                if (settled) await runPendingAdvance();
                const { strip, status, taskReviewWaiting } = await workflow();
                expect(taskReviewWaiting).toBe(0);
                expect(status).toMatchObject({
                    message: "shareConfirmation",
                    action: "shareNow",
                });
                expect(strip.find(({ id }) => id === "summary")).toMatchObject({
                    state: "outdated",
                    reason: "content_changed",
                    actions: ["summarize"],
                });
            }
            await expectJobs([summaryId]);
        });

        it.each([
            "item",
            "placement",
        ] as const)("keeps a hand-made summary Done after its transcript is erased under the %s policy", async (policy) => {
            await prepare(policy);
            const summaryId = await summarize();
            await eraseLocalArtifact(OWNER, ITEM, "transcript");
            for (let attempt = 0; attempt < 3; attempt++) {
                await advance("transcript");
                expect
                    .soft(
                        (await workflow()).strip.find(
                            ({ id }) => id === "summary",
                        ),
                    )
                    .toMatchObject({
                        state: "done",
                        reason: "completed",
                        actions: [],
                    });
            }
            await expectReadableSummary();
            await expectJobs([summaryId]);
        });

        it.each([
            "item",
            "placement",
        ] as const)("offers Summarize beside an imported Plaud summary under the %s policy", async (policy) => {
            await prepare(policy, "audio", "plaud");
            const withoutSummary = (await workflow()).steps.summary;
            expect(withoutSummary).toMatchObject({
                state: "manual",
                reason: "manual_only",
                actions: ["summarize"],
            });
            const [plaudTranscript] = await db()
                .select({ id: transcriptions.id })
                .from(transcriptions)
                .where(
                    and(
                        eq(transcriptions.recordingId, ITEM),
                        eq(transcriptions.userId, OWNER),
                        eq(transcriptions.source, "plaud"),
                    ),
                );
            if (!plaudTranscript) throw new Error("Plaud transcript missing");
            await expect(
                upsertEnhancement({
                    userId: OWNER,
                    recordingId: ITEM,
                    transcriptionId: plaudTranscript.id,
                    summary: "Imported notes",
                    keyPoints: [],
                    actionItems: [],
                    source: "plaud",
                    provider: "plaud",
                    model: "plaud-native",
                }),
            ).resolves.toMatchObject({ committed: true });
            for (let attempt = 0; attempt < 3; attempt++) {
                await advance();
                const { outputs, steps, strip } = await workflow();
                expect(outputs.summary).toBe(true);
                expect.soft(steps.summary).toEqual(withoutSummary);
                expect
                    .soft(strip.find(({ id }) => id === "summary"))
                    .toMatchObject({
                        state: "manual",
                        actions: ["summarize"],
                    });
            }
            await expectJobs([]);
            const summaryId = await summarize();
            await expectDoneAfterAdvances(0);
            await expectJobs([summaryId]);
        });

        it("keeps a manually summarized mail item Done after subsequent advances", async () => {
            await prepare("placement", "mail");
            const summaryId = await summarize();
            await expectDoneAfterAdvances(0);
            await expectJobs([summaryId]);
        });
    },
);
