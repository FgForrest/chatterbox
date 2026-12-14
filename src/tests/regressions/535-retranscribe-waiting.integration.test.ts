/**
 * #535: while a recording is transcribed again, the workflow strip shows
 * Learn, Summary and Task review waiting exactly when the planner runs them
 * again once the new transcript lands, through the real Re-transcribe route,
 * the processing projection and the pipeline advance.
 *
 * Skipped unless `TEST_DATABASE_URL` points at a PostgreSQL the harness may
 * create scratch databases on.
 */

import { and, eq, inArray } from "drizzle-orm";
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
import { claimDueJobs, completeJob } from "@/db/queries/async-jobs";
import {
    aiEnhancements,
    apiCredentials,
    asyncJobs,
    itemProcessing,
    learnRuns,
    processingProfileRevisions,
    processingProfiles,
    recordingFolderAssignments,
    recordingFolders,
    transcriptions,
    users,
} from "@/db/schema";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const { dbProxy, dbRef, mockEnv } = vi.hoisted(() => {
    const ref: { current: Record<PropertyKey, unknown> | null } = {
        current: null,
    };
    const proxy = new Proxy(
        {},
        {
            get: (_target, property: string | symbol) => {
                const current = ref.current;
                if (!current) {
                    throw new Error("test database was not initialized");
                }
                const value = current[property];
                return typeof value === "function"
                    ? value.bind(current)
                    : value;
            },
        },
    );
    return {
        dbProxy: proxy,
        dbRef: ref,
        mockEnv: {
            IS_HOSTED: false,
            SELF_HOST_MODE: "shared",
            ORG_ACCOUNT_EMAIL: "org@example.test",
            ORG_ACCOUNT_PASSWORD: "organization-password",
            ENCRYPTION_KEY:
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
            DATABASE_URL: "postgres://unused",
            AUTO_SUMMARY_RATE_LIMIT_PER_HOUR: 20,
            KNOWLEDGE_MEMORY_MB: 64,
        },
    };
});

vi.mock("@/db", () => ({ db: dbProxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/lib/posthog-server", () => ({
    captureServerEvent: vi.fn().mockResolvedValue(undefined),
    captureServerException: vi.fn(),
}));
vi.mock("@/lib/folder-exports/jobs", () => ({
    enqueueExportPlansForUser: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: async () => ({ user: { id: "user-owner" } }),
    requireApiSessionActor: async () => ({
        session: { user: { id: "user-owner" } },
        actor: { userId: "user-owner" },
    }),
}));

const { createCompletion } = vi.hoisted(() => ({
    createCompletion: vi.fn(),
}));
vi.mock("openai", async (importOriginal) => {
    const actual = await importOriginal<typeof OpenAIModule>();
    return {
        ...actual,
        OpenAI: class {
            chat = { completions: { create: createCompletion } };
        },
    };
});

import { POST as retranscribe } from "@/app/api/recordings/[id]/transcribe/route";
import { encrypt } from "@/lib/encryption";
import {
    decryptText,
    encryptJsonField,
    encryptText,
} from "@/lib/encryption/fields";
import { ensureRootFolders } from "@/lib/folders/folders";
import { lookupHash } from "@/lib/knowledge/lookup-hash";
import { seedCoreVocabulary } from "@/lib/knowledge/vocabulary";
import { learnJobHandler } from "@/lib/learn/learn-job-handler";
import { llmRendering } from "@/lib/learn/llm-input";
import { ensureOrgAccount } from "@/lib/org/account";
import { pipelineAdvanceJobHandler } from "@/lib/pipeline/advance-job";
import { loadPrivateItemProcessing } from "@/lib/pipeline/presentation";
import { deriveWorkflowStatus } from "@/lib/pipeline/workflow-status";
import { parseProfileSettings } from "@/lib/profiles/settings";
import { upsertTranscription } from "@/lib/transcription/persist";
import { TRANSCRIPTION_JOB_KIND } from "@/lib/transcription/transcription-job";
import type { TranscriptTurn } from "@/lib/transcription/turns";
import { insertRecordings } from "@/tests/integration/items";
import { seedExistingPersonalProfiles } from "@/tests/integration/profile-fixtures";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

const OWNER = "user-owner";
const REC = "rec-retranscribe";
const TURNS: TranscriptTurn[] = [
    {
        speaker: "speaker_0",
        startMs: 0,
        endMs: 5_000,
        text: "Projekt Oryon běží a sklad je plný.",
    },
    {
        speaker: "speaker_1",
        startMs: 5_000,
        endMs: 9_000,
        text: "Oryon dodáme v pátek.",
    },
];
const SHOWN = ["learn", "summary", "taskReview"] as const;
type Shown = (typeof SHOWN)[number];

function reply(content: unknown) {
    return {
        choices: [{ message: { content: JSON.stringify(content) } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
    };
}

describeWithDatabase(
    "#535 Re-transcribe and the workflow strip (PostgreSQL)",
    () => {
        let database: TestPostgresDatabase | null = null;
        let transcriptId = "";

        function db() {
            if (!database) throw new Error("test database was not initialized");
            return database.db;
        }

        beforeAll(async () => {
            database = await createMigratedTestDatabase(
                testDatabaseUrl ?? "",
                "retranscribe_535",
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
                .values({ id: OWNER, email: "o@example.test" });
            await ensureOrgAccount();
            await seedCoreVocabulary();
            await insertRecordings(db(), {
                id: REC,
                userId: OWNER,
                deviceSn: "SN-1",
                plaudFileId: "plaud-1",
                filename: encryptText("Weekly"),
                duration: 9_000,
                startTime: new Date("2026-09-01T10:00:00Z"),
                endTime: new Date("2026-09-01T10:00:09Z"),
                filesize: 11,
                fileMd5: "0".repeat(32),
                storageType: "local",
                storagePath: `${OWNER}/rec.mp3`,
                plaudVersion: "1",
            });
            const [transcript] = await db()
                .insert(transcriptions)
                .values({
                    recordingId: REC,
                    userId: OWNER,
                    text: encryptText(
                        TURNS.map((turn) => turn.text).join("\n"),
                    ),
                    turns: encryptJsonField(TURNS),
                    detectedLanguage: "cs",
                    provider: "ElevenLabs",
                    model: "scribe_v2+diarize",
                    source: "riffado",
                })
                .returning({ id: transcriptions.id });
            transcriptId = transcript?.id ?? "";
            await db()
                .insert(apiCredentials)
                .values({
                    userId: OWNER,
                    provider: "openai",
                    apiKey: encrypt("key"),
                    defaultModel: "gpt-4o-mini",
                    isDefaultEnhancement: true,
                    isDefaultTranscription: true,
                });
        });

        type SavedSummary = "fingerprinted" | "unfingerprinted" | "inputless";

        async function prepare({
            learn,
            summary,
            editedSummary = false,
            savedSummary = "fingerprinted",
        }: {
            learn: boolean;
            summary: boolean;
            editedSummary?: boolean;
            savedSummary?: SavedSummary;
        }) {
            await seedExistingPersonalProfiles(OWNER, mockEnv);
            const [profile] = await db()
                .select({
                    profileId: processingProfiles.id,
                    profileRevisionId: processingProfiles.currentRevisionId,
                })
                .from(processingProfiles)
                .where(
                    and(
                        eq(processingProfiles.ownerUserId, OWNER),
                        eq(processingProfiles.channel, "audio"),
                        eq(processingProfiles.isDefault, true),
                    ),
                );
            if (!profile?.profileRevisionId) throw new Error("profile missing");
            const [revision] = await db()
                .select({ settings: processingProfileRevisions.settings })
                .from(processingProfileRevisions)
                .where(
                    eq(
                        processingProfileRevisions.id,
                        profile.profileRevisionId,
                    ),
                );
            if (!revision) throw new Error("profile revision missing");
            const settings = parseProfileSettings(
                "audio",
                JSON.parse(decryptText(revision.settings)),
            );
            settings.steps.learn.automatic = learn;
            settings.steps.learn.correctAfterLearn = false;
            settings.steps.summary.automatic = summary;
            settings.steps.title.automatic = false;
            settings.steps.topics.automatic = false;
            settings.steps.tasks.enabled = false;
            await db()
                .update(processingProfileRevisions)
                .set({ settings: encryptText(JSON.stringify(settings)) })
                .where(
                    eq(
                        processingProfileRevisions.id,
                        profile.profileRevisionId,
                    ),
                );

            await ensureRootFolders(OWNER);
            const [root] = await db()
                .select({ id: recordingFolders.id })
                .from(recordingFolders)
                .where(
                    and(
                        eq(recordingFolders.userId, OWNER),
                        eq(recordingFolders.kind, "private"),
                    ),
                );
            if (!root) throw new Error("folder root missing");
            await db()
                .insert(recordingFolders)
                .values({
                    id: "folder-weekly",
                    userId: OWNER,
                    parentId: root.id,
                    name: encryptText("Weekly"),
                    nameHash: lookupHash("Weekly"),
                });
            await db().insert(recordingFolderAssignments).values({
                itemId: REC,
                userId: OWNER,
                folderId: "folder-weekly",
            });

            const input = {
                contentId: transcriptId,
                contentSourceId: "riffado",
                contentRevision: 0,
            };
            const at = new Date().toISOString();
            await db()
                .insert(learnRuns)
                .values({
                    userId: OWNER,
                    scopeUserId: OWNER,
                    itemId: REC,
                    transcriptionId: transcriptId,
                    view: "private",
                    actorUserId: OWNER,
                    trigger: "auto",
                    transcriptRevision: 0,
                    vocabularyVersion: 0,
                    status: "finished",
                    inputs: { contentId: transcriptId, contentRevision: 0 },
                });
            await db()
                .insert(aiEnhancements)
                .values({
                    itemId: REC,
                    userId: OWNER,
                    transcriptionId: transcriptId,
                    summary: encryptText("Weekly summary"),
                    provider: "openai",
                    model: "gpt-4o-mini",
                    ...(savedSummary === "inputless" ? {} : { inputs: input }),
                    ...(savedSummary === "fingerprinted"
                        ? {
                              inputFingerprint: (
                                  await llmRendering(transcriptId)
                              )?.fingerprint,
                          }
                        : {}),
                    ...(editedSummary ? { editedAt: new Date() } : {}),
                });
            await db()
                .insert(itemProcessing)
                .values({
                    itemId: REC,
                    userId: OWNER,
                    view: "private",
                    profileId: profile.profileId,
                    profileRevisionId: profile.profileRevisionId,
                    requestedGeneration: 1,
                    processedGeneration: 1,
                    phases: {
                        categorize: {
                            state: "done",
                            reason: "categorized",
                            generation: 1,
                            at,
                        },
                        transcribe: {
                            state: "done",
                            reason: "content-available",
                            generation: 1,
                            at,
                            inputs: input,
                        },
                        learn: {
                            state: "done",
                            reason: "released",
                            generation: 1,
                            at,
                            inputs: input,
                        },
                        summary: {
                            state: "done",
                            reason: "completed",
                            generation: 1,
                            at,
                            inputs: input,
                            steps: {
                                summary: {
                                    ...input,
                                    state: "done",
                                    reason: "generated",
                                    generation: 1,
                                },
                            },
                        },
                        taskReview: {
                            state: "done",
                            reason: "reviewed",
                            generation: 1,
                            at,
                        },
                    },
                });
        }

        const advance = (reason = "transcription") =>
            pipelineAdvanceJobHandler.run({
                jobId: "retranscribe-test-advance",
                userId: OWNER,
                attempt: 1,
                maxAttempts: 10,
                payload: { itemId: REC, view: "private", reason },
                signal: new AbortController().signal,
                reportProgress: vi.fn(),
            });

        async function strip() {
            const data = await loadPrivateItemProcessing(OWNER, REC);
            if (!data) throw new Error("workflow missing");
            const steps = deriveWorkflowStatus(data, data.kind).steps;
            return Object.fromEntries(
                steps.map((step) => [step.id, step.state]),
            ) as Record<string, string>;
        }

        function expectWaiting(
            states: Record<string, string>,
            waiting: readonly Shown[],
        ) {
            expect(
                Object.fromEntries(SHOWN.map((id) => [id, states[id]])),
            ).toEqual(
                Object.fromEntries(
                    SHOWN.map((id) => [
                        id,
                        waiting.includes(id) ? "waiting" : "done",
                    ]),
                ),
            );
        }

        async function queuedKinds() {
            return (
                await db()
                    .select({ kind: asyncJobs.kind })
                    .from(asyncJobs)
                    .where(
                        and(
                            eq(asyncJobs.userId, OWNER),
                            inArray(asyncJobs.status, [
                                "pending",
                                "processing",
                            ]),
                        ),
                    )
            )
                .map(({ kind }) => kind)
                .filter((kind) => kind !== "pipeline.advance")
                .sort();
        }

        async function requestRetranscription() {
            const response = await retranscribe(
                new Request(
                    `http://localhost/api/recordings/${REC}/transcribe`,
                    {
                        method: "POST",
                        body: JSON.stringify({ retranscribe: true }),
                    },
                ),
                { params: Promise.resolve({ id: REC }) },
            );
            expect(response.status).toBe(202);
        }

        async function landTranscription() {
            const [job] = await claimDueJobs(TRANSCRIPTION_JOB_KIND, 1);
            if (!job) throw new Error("queued transcription job missing");
            await expect(
                upsertTranscription({
                    userId: OWNER,
                    recordingId: REC,
                    text: "Projekt Orion běží.",
                    turns: [{ ...TURNS[0], text: "Projekt Orion běží." }],
                    detectedLanguage: "cs",
                    provider: "ElevenLabs",
                    model: "scribe_v2+diarize",
                    source: "riffado",
                }),
            ).resolves.toMatchObject({ committed: true });
            await expect(
                completeJob({
                    jobId: job.id,
                    claimToken: job.claimToken,
                    result: null,
                }),
            ).resolves.toBe(true);
        }

        async function runAutomaticLearn() {
            createCompletion
                .mockResolvedValueOnce(reply({ mentions: [] }))
                .mockResolvedValueOnce(
                    reply({
                        newRecords: [],
                        speakers: [],
                        corrections: [],
                        facts: [],
                    }),
                );
            const [job] = await claimDueJobs(learnJobHandler.kind, 1);
            if (!job) throw new Error("queued Learn job missing");
            const result = await learnJobHandler.run({
                payload: learnJobHandler.parsePayload(job.payload),
                userId: job.userId,
                jobId: job.id,
                claimToken: job.claimToken,
                attempt: job.attempts,
                maxAttempts: job.maxAttempts,
                signal: new AbortController().signal,
                reportProgress: vi.fn(),
            });
            await expect(
                completeJob({
                    jobId: job.id,
                    claimToken: job.claimToken,
                    result: result ?? null,
                }),
            ).resolves.toBe(true);
        }

        it.each<{
            profile: string;
            learn: boolean;
            summary: boolean;
            editedSummary?: boolean;
            savedSummary?: SavedSummary;
            waiting: Shown[];
        }>([
            {
                profile: "automatic Learn and Summary",
                learn: true,
                summary: true,
                waiting: ["learn", "summary", "taskReview"],
            },
            {
                profile: "automatic Summary only",
                learn: false,
                summary: true,
                waiting: ["summary", "taskReview"],
            },
            {
                profile: "automatic Learn and a hand-edited summary",
                learn: true,
                summary: true,
                editedSummary: true,
                waiting: ["learn"],
            },
            {
                profile: "nothing automatic after Transcribe",
                learn: false,
                summary: false,
                waiting: [],
            },
            {
                profile:
                    "automatic Learn and Summary, a summary without a reading fingerprint",
                learn: true,
                summary: true,
                savedSummary: "unfingerprinted",
                waiting: ["learn"],
            },
            {
                profile:
                    "automatic Summary only, a summary without a reading fingerprint",
                learn: false,
                summary: true,
                savedSummary: "unfingerprinted",
                waiting: ["summary", "taskReview"],
            },
            {
                profile:
                    "automatic Summary only, a summary without recorded inputs",
                learn: false,
                summary: true,
                savedSummary: "inputless",
                waiting: [],
            },
        ])("shows waiting exactly what runs again with $profile", async ({
            learn,
            summary,
            editedSummary,
            savedSummary,
            waiting,
        }) => {
            await prepare({ learn, summary, editedSummary, savedSummary });
            await advance("arrival");
            expect(await queuedKinds()).toEqual([]);
            expectWaiting(await strip(), []);

            await requestRetranscription();
            const transcribing = await strip();
            expect(transcribing.transcribe).toBe("queued");
            expectWaiting(transcribing, waiting);

            await landTranscription();
            expectWaiting(await strip(), waiting);

            await advance();
            const restarted: Shown[] = [];
            let kinds = await queuedKinds();
            if (kinds.includes("learn.run")) {
                restarted.push("learn");
                await runAutomaticLearn();
                await advance("learn-finished");
                kinds = await queuedKinds();
            }
            if (kinds.includes("summary"))
                restarted.push("summary", "taskReview");
            expect(restarted).toEqual(waiting);
        });

        it("reads the earlier steps as done again when the transcription job fails", async () => {
            await prepare({ learn: true, summary: true });
            await advance("arrival");
            await requestRetranscription();
            expectWaiting(await strip(), ["learn", "summary", "taskReview"]);

            await db()
                .update(asyncJobs)
                .set({ status: "failed", completedAt: new Date() })
                .where(
                    and(
                        eq(asyncJobs.userId, OWNER),
                        eq(asyncJobs.kind, TRANSCRIPTION_JOB_KIND),
                    ),
                );
            expectWaiting(await strip(), []);
            await advance();
            expect(await queuedKinds()).toEqual([]);
            expectWaiting(await strip(), []);
        });
    },
);
