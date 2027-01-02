/**
 * The correction pass against a real PostgreSQL: queued by a finished
 * review (or a Learn run that found nothing), holding back what automatic
 * Learn held until it ends, writing its fixes as corrections, and going
 * nowhere on a transcript changed since.
 *
 * Skipped unless `TEST_DATABASE_URL` points at a PostgreSQL the harness may
 * create scratch databases on.
 */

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
import {
    type ClaimedAsyncJob,
    claimDueJobs,
    completeJob,
    failJobAttempt,
} from "@/db/queries/async-jobs";
import {
    apiCredentials,
    asyncJobs,
    chatterItems,
    itemProcessing,
    learnReviewItems,
    learnRuns,
    mailContents,
    mailMessages,
    mailParticipants,
    mailPendingShares,
    processingProfileRevisions,
    processingProfiles,
    recordingFolderAssignments,
    recordingFolders,
    transcriptCorrectionPasses,
    transcriptCorrections,
    transcriptions,
    userSettings,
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
            SELF_HOST_MODE: "shared",
            ORG_ACCOUNT_EMAIL: "org@example.test",
            ORG_ACCOUNT_PASSWORD: "organization-password",
            ENCRYPTION_KEY:
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
            DATABASE_URL: "postgres://unused",
            AUTO_SUMMARY_RATE_LIMIT_PER_HOUR: 20,
            KNOWLEDGE_MEMORY_MB: 64,
            LEARN_BRIDGE_URL: "http://bridge.example.test/v1",
            LEARN_MCP_URL: "http://app.example.test/mcp",
        },
    };
});

vi.mock("@/db", () => ({ db: dbProxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/lib/folder-exports/jobs", () => ({
    enqueueExportPlansForUser: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));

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

import { ALL_ITEM_KINDS } from "@/lib/content/item-kinds";
import { encrypt } from "@/lib/encryption";
import {
    decryptText,
    encryptJsonField,
    encryptText,
} from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import { ensureRootFolders } from "@/lib/folders/folders";
import { isRetryableError } from "@/lib/jobs/retryable";
import { listCorrections, revertCorrection } from "@/lib/knowledge/corrections";
import { createEntity } from "@/lib/knowledge/entities";
import { knowledgeStore } from "@/lib/knowledge/knowledge-loader";
import { lookupHash } from "@/lib/knowledge/lookup-hash";
import { transcriptRewrittenInTx } from "@/lib/knowledge/transcript-rewrite";
import { seedCoreVocabulary } from "@/lib/knowledge/vocabulary";
import { AUTO_LEARN_HOLD_MS } from "@/lib/learn/auto-learn";
import { correctionPassJobHandler } from "@/lib/learn/correction-pass-job";
import { LEARN_CORRECT_JOB_KIND } from "@/lib/learn/correction-pass-queue";
import { startLearnRun } from "@/lib/learn/learn-job";
import { learnJobHandler } from "@/lib/learn/learn-job-handler";
import { finishReview } from "@/lib/learn/review";
import { ensureOrgAccount } from "@/lib/org/account";
import { pipelineAdvanceJobHandler } from "@/lib/pipeline/advance-job";
import { gatherFacts } from "@/lib/pipeline/facts";
import { planAdvance } from "@/lib/pipeline/plan";
import { loadPrivateItemProcessing } from "@/lib/pipeline/presentation";
import type { PhaseRecord } from "@/lib/pipeline/types";
import { deriveWorkflowStatus } from "@/lib/pipeline/workflow-status";
import { deriveWorkflowWidgets } from "@/lib/pipeline/workflow-widgets";
import { parseProfileSettings } from "@/lib/profiles/settings";
import { requireRecordingView } from "@/lib/sharing/access";
import { upsertTranscription } from "@/lib/transcription/persist";
import type { TranscriptTurn } from "@/lib/transcription/turns";
import { insertRecordings } from "@/tests/integration/items";
import { seedExistingPersonalProfiles } from "@/tests/integration/profile-fixtures";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

const OWNER = "user-owner";
const REC = "rec-correct";
const MAIL = "mail-learn";
const MANUAL_ONLY_POLICIES = [
    { policy: "item", placement: false },
    { policy: "placement", placement: true },
];
const LEARN_AUDIO_CASES = [
    { source: "riffado", correctAfterLearn: false },
    { source: "riffado", correctAfterLearn: true },
    { source: "plaud", correctAfterLearn: false },
    { source: "plaud", correctAfterLearn: true },
] as const;
const TURNS: TranscriptTurn[] = [
    {
        speaker: "speaker_0",
        startMs: 0,
        endMs: 5_000,
        text: "Projekt Oryon běží a sklat je plný.",
    },
    {
        speaker: "speaker_1",
        startMs: 5_000,
        endMs: 9_000,
        text: "Oryon dodáme v pátek.",
    },
];

function reply(content: unknown) {
    return {
        choices: [{ message: { content: JSON.stringify(content) } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
    };
}

describeWithDatabase("The correction pass (PostgreSQL)", () => {
    let database: TestPostgresDatabase | null = null;
    let transcriptId = "";
    let orion = "";

    function db() {
        if (!database) throw new Error("test database was not initialized");
        return database.db;
    }

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "correction_pass",
        );
        dbRef.current = database.db as unknown as Record<PropertyKey, unknown>;
    }, 120_000);

    afterAll(async () => {
        dbRef.current = null;
        await database?.dispose();
    }, 30_000);

    beforeEach(async () => {
        createCompletion.mockReset();
        knowledgeStore().invalidateAll();
        await db().delete(asyncJobs);
        await db().delete(users);
        await db().insert(users).values({ id: OWNER, email: "o@example.test" });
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
            summaryDueAt: new Date(Date.now() + AUTO_LEARN_HOLD_MS),
        });
        const [transcript] = await db()
            .insert(transcriptions)
            .values({
                recordingId: REC,
                userId: OWNER,
                text: encryptText(TURNS.map((turn) => turn.text).join("\n")),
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
            });
        orion = (
            await createEntity(OWNER, { typeKey: "project", name: "Orion" })
        ).id;
    });

    const readyRun = (transcriptRevision = 0) =>
        db()
            .insert(learnRuns)
            .values({
                userId: OWNER,
                scopeUserId: OWNER,
                itemId: REC,
                transcriptionId: transcriptId,
                view: "private",
                actorUserId: OWNER,
                trigger: "auto",
                transcriptRevision,
                vocabularyVersion: 0,
                status: "ready",
            })
            .returning({ id: learnRuns.id })
            .then((rows) => rows[0]?.id ?? "");

    const held = async () =>
        (
            await db()
                .select({ at: chatterItems.summaryDueAt })
                .from(chatterItems)
                .where(eq(chatterItems.id, REC))
        )[0]?.at ?? null;

    const passJob = async () =>
        (
            await db()
                .select()
                .from(asyncJobs)
                .where(eq(asyncJobs.kind, LEARN_CORRECT_JOB_KIND))
        )[0];

    const runPass = (passId: string, jobId: string) =>
        correctionPassJobHandler.run({
            payload: { passId },
            userId: OWNER,
            jobId,
            attempt: 1,
            maxAttempts: 2,
            signal: new AbortController().signal,
            reportProgress: () => {},
        });

    async function finish() {
        await readyRun();
        const access = await requireRecordingView(OWNER, REC, "private");
        return finishReview(access, OWNER, { versions: {} });
    }

    async function prepareItem({
        placement = false,
        manualOnly = true,
        correctAfterLearn = false,
        itemId = REC,
        channel = "audio",
        privatePlacement = false,
    }: {
        placement?: boolean;
        manualOnly?: boolean;
        correctAfterLearn?: boolean;
        itemId?: string;
        channel?: "audio" | "mail";
        privatePlacement?: boolean;
    } = {}) {
        if (!correctAfterLearn) {
            await db()
                .insert(userSettings)
                .values({ userId: OWNER, correctAfterLearn: false });
        }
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
                    eq(processingProfiles.channel, channel),
                    eq(processingProfiles.isDefault, true),
                ),
            );
        if (!profile?.profileRevisionId) throw new Error("profile missing");
        const profilePin = {
            profileId: profile.profileId,
            profileRevisionId: profile.profileRevisionId,
        };
        const folderOwner = privatePlacement ? OWNER : await ensureOrgAccount();
        if (!folderOwner) throw new Error("folder owner missing");
        if (privatePlacement) await ensureRootFolders(OWNER);
        const folderId = "review-folder";
        const [root] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(
                and(
                    eq(recordingFolders.userId, folderOwner),
                    eq(
                        recordingFolders.kind,
                        privatePlacement ? "private" : "public",
                    ),
                ),
            );
        if (!root) throw new Error("folder root missing");
        await db()
            .insert(recordingFolders)
            .values({
                id: folderId,
                userId: folderOwner,
                parentId: root.id,
                name: encryptText("Reviews"),
                nameHash: lookupHash("Reviews"),
            });
        await db()
            .insert(
                privatePlacement
                    ? recordingFolderAssignments
                    : mailPendingShares,
            )
            .values({ itemId, userId: OWNER, folderId });
        await db()
            .update(chatterItems)
            .set({ summaryDueAt: null })
            .where(
                and(
                    eq(chatterItems.id, itemId),
                    eq(chatterItems.userId, OWNER),
                ),
            );
        const categorize: PhaseRecord = {
            state: "done",
            reason: "categorized",
            generation: 1,
            at: new Date().toISOString(),
            ...(placement
                ? { placementProfile: { ...profilePin, manualOnly } }
                : {}),
        };
        await db()
            .insert(itemProcessing)
            .values({
                itemId,
                userId: OWNER,
                view: "private",
                ...profilePin,
                manualOnly: manualOnly && !placement,
                phases: { categorize },
            });
    }

    const advance = (reason = "review-finished", itemId = REC) =>
        pipelineAdvanceJobHandler.run({
            jobId: "learn-test-advance",
            userId: OWNER,
            attempt: 1,
            maxAttempts: 10,
            payload: { itemId, view: "private", reason },
            signal: new AbortController().signal,
            reportProgress: vi.fn(),
        });

    async function processing(itemId = REC) {
        const processing = await loadPrivateItemProcessing(OWNER, itemId);
        if (!processing) throw new Error("workflow missing");
        return processing;
    }

    async function workflow(itemId = REC) {
        const data = await processing(itemId);
        return deriveWorkflowStatus(data, data.kind);
    }

    async function learnStep(itemId = REC) {
        return (await workflow(itemId)).steps.find(
            (step) => step.id === "learn",
        );
    }

    async function runManualLearn(
        source: "riffado" | "plaud",
        reviewLanguage = false,
        itemId = REC,
    ) {
        createCompletion
            .mockResolvedValueOnce(reply({ mentions: [] }))
            .mockResolvedValueOnce(
                reply({
                    newRecords: [],
                    speakers: [],
                    corrections: [],
                    facts: [],
                    ...(reviewLanguage
                        ? { language: { code: "en", confidence: 1 } }
                        : {}),
                }),
            );
        const access = await requireRecordingView(OWNER, itemId, "private", {
            kinds: ALL_ITEM_KINDS,
        });
        const { runId, jobId } = await startLearnRun({
            access,
            actorUserId: OWNER,
            source,
            trigger: "manual",
        });
        const [job] = await claimDueJobs(learnJobHandler.kind, 1);
        if (!job || job.id !== jobId)
            throw new Error("queued Learn job missing");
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
        return { access, runId, result };
    }

    async function runManualLearnToReview(
        source: "riffado" | "plaud",
        itemId = REC,
    ) {
        const { access, runId, result } = await runManualLearn(
            source,
            itemId === REC,
            itemId,
        );
        expect(result).toMatchObject({
            status: "ready",
            outcome: { kind: "waiting", reason: "review_pending" },
        });
        expect((await processing(itemId)).phases.learn).toMatchObject({
            state: "waiting",
            reason: "review_pending",
            waitingFor: { kind: "learnReview" },
        });
        const findings = await db()
            .select({
                id: learnReviewItems.id,
                version: learnReviewItems.version,
                kind: learnReviewItems.kind,
            })
            .from(learnReviewItems)
            .where(
                and(
                    eq(learnReviewItems.runId, runId),
                    eq(learnReviewItems.userId, OWNER),
                ),
            );
        expect(findings.map(({ kind }) => kind)).toContain(
            itemId === REC ? "language" : "new_record",
        );
        const versions = Object.fromEntries(
            findings.map(({ id, version }) => [id, version]),
        );
        return { access, runId, versions };
    }

    async function claimCorrection() {
        const [job] = await claimDueJobs(LEARN_CORRECT_JOB_KIND, 1);
        if (!job) throw new Error("queued correction job missing");
        return job;
    }

    function runClaimedCorrection(job: ClaimedAsyncJob) {
        return correctionPassJobHandler.run({
            payload: correctionPassJobHandler.parsePayload(job.payload),
            userId: job.userId,
            jobId: job.id,
            claimToken: job.claimToken,
            attempt: job.attempts,
            maxAttempts: job.maxAttempts,
            signal: new AbortController().signal,
            reportProgress: vi.fn(),
        });
    }

    async function completeCorrection(job: ClaimedAsyncJob) {
        const result = await runClaimedCorrection(job);
        await expect(
            completeJob({
                jobId: job.id,
                claimToken: job.claimToken,
                result: result ?? null,
            }),
        ).resolves.toBe(true);
        return result;
    }

    async function finishCorrection() {
        createCompletion.mockResolvedValueOnce(reply({ fixes: [] }));
        await expect(
            completeCorrection(await claimCorrection()),
        ).resolves.toMatchObject({
            status: "finished",
            outcome: { kind: "done", reason: "correction_finished" },
        });
    }

    async function expectWorkflowJobs(correctAfterLearn: boolean) {
        const jobs = await db()
            .select({ kind: asyncJobs.kind })
            .from(asyncJobs)
            .where(eq(asyncJobs.userId, OWNER))
            .orderBy(asyncJobs.kind);
        expect(jobs.map(({ kind }) => kind)).toEqual([
            ...(correctAfterLearn ? [LEARN_CORRECT_JOB_KIND] : []),
            "learn.run",
            "pipeline.advance",
        ]);
    }

    const saveTranscript = (
        turns: TranscriptTurn[],
        source: "riffado" | "plaud" = "riffado",
    ) =>
        upsertTranscription({
            userId: OWNER,
            recordingId: REC,
            text: turns.map((turn) => turn.text).join("\n"),
            turns,
            detectedLanguage: "cs",
            provider: source === "plaud" ? "plaud" : "ElevenLabs",
            model: source === "plaud" ? "plaud-native" : "scribe_v2+diarize",
            source,
        });

    it("is queued by a finished review, holds the release, and writes its fixes", async () => {
        const finished = await finish();
        expect(finished).toMatchObject({
            status: "finished",
            correcting: true,
        });
        expect(await held()).not.toBeNull();
        const job = await passJob();
        expect(job?.status).toBe("pending");
        const passId = (job?.payload as { passId: string }).passId;

        createCompletion.mockResolvedValueOnce(
            reply({
                fixes: [
                    {
                        turn: 0,
                        heard: "Oryon",
                        replacement: "Orion",
                        context: "",
                        target: { entityId: orion },
                    },
                    {
                        turn: 0,
                        heard: "sklat",
                        replacement: "sklad",
                        context: "",
                        target: null,
                    },
                    {
                        turn: 1,
                        heard: "dodáme v pátek a víc",
                        replacement: "x",
                        context: "",
                        target: null,
                    },
                ],
            }),
        );
        const result = await runPass(passId, job?.id ?? "");
        expect(result).toMatchObject({
            status: "finished",
            written: 3,
            outcome: { kind: "done", reason: "correction_finished" },
        });

        const corrections = await listCorrections(OWNER, transcriptId);
        expect(
            corrections.map((c) => [
                c.turnIndex,
                c.heard,
                c.replacement,
                c.kind,
                c.targetEntityId,
                c.passId,
            ]),
        ).toEqual([
            [0, "Oryon", "Orion", "fix", orion, passId],
            [0, "sklat", "sklad", "fix", null, passId],
            [1, "Oryon", "Orion", "fix", orion, passId],
        ]);
        const [pass] = await db()
            .select()
            .from(transcriptCorrectionPasses)
            .where(eq(transcriptCorrectionPasses.id, passId));
        expect(pass?.status).toBe("finished");
        expect(pass?.path).toBe("fallback");
        expect(pass?.stats).toMatchObject({
            written: 3,
            proposed: 3,
            dropped_not_found: 1,
        });
        // What automatic Learn held back is released now.
        expect(await held()).toBeNull();
        const release = await db()
            .select()
            .from(asyncJobs)
            .where(eq(asyncJobs.kind, "pipeline.advance"));
        expect(release).toHaveLength(1);
        // The model read the Almanac and the transcript.
        const prompt = JSON.stringify(createCompletion.mock.calls[0]?.[0]);
        expect(prompt).toContain("Orion");
        expect(prompt).toContain("sklat");
    });

    it("fails a cut-off bridge correction on the first attempt and releases the hold", async () => {
        await db()
            .update(apiCredentials)
            .set({
                provider: "Codex",
                baseUrl: mockEnv.LEARN_BRIDGE_URL,
                defaultModel: "my-model",
            })
            .where(eq(apiCredentials.userId, OWNER));
        await finish();
        expect(await held()).not.toBeNull();
        const job = await claimCorrection();
        const { passId } = correctionPassJobHandler.parsePayload(job.payload);
        createCompletion.mockResolvedValue({
            choices: [
                {
                    finish_reason: "length",
                    message: { content: '{"fixes":[]}' },
                },
            ],
        });

        const error = await runClaimedCorrection(job).catch(
            (error: unknown) => error,
        );
        expect(error).toMatchObject({ code: ErrorCode.AI_PROVIDER_API_ERROR });
        expect(createCompletion).toHaveBeenCalledTimes(1);
        expect(createCompletion.mock.calls[0]?.[0]).toMatchObject({
            max_tokens: 4_000,
            response_format: { type: "json_schema" },
        });
        await expect(
            failJobAttempt({
                jobId: job.id,
                claimToken: job.claimToken,
                message: "Output limit reached",
                code: ErrorCode.AI_PROVIDER_API_ERROR,
                retryable: isRetryableError(error),
                delayMs: 0,
            }),
        ).resolves.toMatchObject({ status: "failed" });
        expect(await passJob()).toMatchObject({
            status: "failed",
            attempts: 1,
        });
        const [pass] = await db()
            .select()
            .from(transcriptCorrectionPasses)
            .where(
                and(
                    eq(transcriptCorrectionPasses.id, passId),
                    eq(transcriptCorrectionPasses.userId, OWNER),
                ),
            );
        expect(pass?.status).toBe("failed");
        expect(await held()).toBeNull();
        expect(await listCorrections(OWNER, transcriptId)).toEqual([]);
    });

    it("does not write again what was undone, a name or plain words", async () => {
        const fixes = [
            {
                turn: 0,
                heard: "Oryon",
                replacement: "Orion",
                context: "",
                target: { entityId: orion },
            },
            {
                turn: 0,
                heard: "sklat",
                replacement: "sklad",
                context: "",
                target: null,
            },
        ];
        await finish();
        const first = await passJob();
        createCompletion.mockResolvedValueOnce(reply({ fixes }));
        await runPass(
            (first?.payload as { passId: string }).passId,
            first?.id ?? "",
        );
        const written = await listCorrections(OWNER, transcriptId);
        expect(written.length).toBeGreaterThan(1);
        for (const { id } of written)
            await revertCorrection({
                userId: OWNER,
                transcriptionId: transcriptId,
                actorUserId: OWNER,
                orgUserId: null,
                correctionId: id,
            });

        await db()
            .delete(asyncJobs)
            .where(eq(asyncJobs.kind, LEARN_CORRECT_JOB_KIND));
        await finish();
        const second = await passJob();
        // The model may name the thing this time and not the next.
        createCompletion.mockResolvedValueOnce(
            reply({ fixes: fixes.map((fix) => ({ ...fix, target: null })) }),
        );
        await expect(
            runPass(
                (second?.payload as { passId: string }).passId,
                second?.id ?? "",
            ),
        ).resolves.toMatchObject({ status: "finished", written: 0 });
        expect(await listCorrections(OWNER, transcriptId)).toEqual([]);
    });

    it.each([
        "cancelled",
        "superseded",
        "finished",
    ] as const)("reports the final %s pass outcome after the model returns", async (status) => {
        await finish();
        const job = await passJob();
        const passId = String(job?.payload.passId);
        createCompletion.mockImplementationOnce(async () => {
            if (status === "cancelled") {
                await db()
                    .update(transcriptCorrectionPasses)
                    .set({ status: "cancelled" })
                    .where(
                        and(
                            eq(transcriptCorrectionPasses.id, passId),
                            eq(transcriptCorrectionPasses.userId, OWNER),
                        ),
                    );
            } else if (status === "superseded") {
                await db()
                    .update(transcriptions)
                    .set({ revision: 1 })
                    .where(
                        and(
                            eq(transcriptions.id, transcriptId),
                            eq(transcriptions.userId, OWNER),
                        ),
                    );
            }
            return reply({ fixes: [] });
        });
        expect(await runPass(passId, job?.id ?? "")).toMatchObject({
            status,
            written: 0,
            outcome:
                status === "finished"
                    ? { kind: "done", reason: "correction_finished" }
                    : { kind: "skipped", reason: status },
        });
        expect(await listCorrections(OWNER, transcriptId)).toEqual([]);
    });

    it("settles automatic Learn after Finish with the correction pass off", async () => {
        await db()
            .insert(userSettings)
            .values({ userId: OWNER, correctAfterLearn: false });
        await seedExistingPersonalProfiles(OWNER, mockEnv);
        const runId = await readyRun();
        const [finding] = await db()
            .insert(learnReviewItems)
            .values({
                runId,
                userId: OWNER,
                kind: "language",
                fingerprintHmac: "0".repeat(64),
                payload: encryptJsonField({
                    language: "en",
                    detectedLanguage: "cs",
                }),
            })
            .returning({
                id: learnReviewItems.id,
                version: learnReviewItems.version,
            });
        if (!finding) throw new Error("review finding missing");
        const at = new Date().toISOString();
        await db()
            .insert(itemProcessing)
            .values({
                itemId: REC,
                userId: OWNER,
                view: "private",
                manualOnly: false,
                phases: {
                    categorize: {
                        state: "done",
                        reason: "legacy",
                        generation: 1,
                        at,
                    },
                    learn: {
                        state: "waiting",
                        reason: "review_pending",
                        generation: 1,
                        at,
                        inputs: {
                            contentId: transcriptId,
                            contentSourceId: "riffado",
                            contentRevision: 0,
                        },
                    },
                },
            });
        expect(await learnStep()).toMatchObject({
            state: "review",
            actions: ["reviewLearn"],
        });
        const access = await requireRecordingView(OWNER, REC, "private");
        const finished = await finishReview(access, OWNER, {
            versions: { [finding.id]: finding.version },
        });
        expect(finished.status).toBe("finished");
        expect(finished.correcting).toBe(false);
        expect(await passJob()).toBeUndefined();
        expect(await held()).toBeNull();
        await advance();
        expect(await learnStep()).toMatchObject({ state: "done", actions: [] });
    });

    describe.each(
        MANUAL_ONLY_POLICIES,
    )("manual-only Learn under the $policy policy", ({ placement }) => {
        async function prepareAudio(correctAfterLearn = false) {
            await prepareItem({ placement, correctAfterLearn });
            await advance("arrival");
        }

        it.each(
            LEARN_AUDIO_CASES,
        )("keeps Learn Done after Finish on $source (correction pass $correctAfterLearn) without starting downstream work", async ({
            source,
            correctAfterLearn,
        }) => {
            await prepareAudio(correctAfterLearn);
            if (source === "plaud") {
                await expect(
                    saveTranscript(TURNS, source),
                ).resolves.toMatchObject({
                    committed: true,
                });
                expect(
                    (await gatherFacts(REC, "private", OWNER)).content,
                ).toMatchObject({
                    contentId: transcriptId,
                    contentSourceId: "riffado",
                });
            }
            const { access, runId, versions } =
                await runManualLearnToReview(source);
            await advance("step-settled");
            expect(await learnStep()).toMatchObject({
                state: "review",
                reason: "manual_review_pending",
                actions: ["reviewLearn"],
            });
            await expect(
                finishReview(access, OWNER, { runId, versions }),
            ).resolves.toMatchObject({
                status: "finished",
                correcting: correctAfterLearn,
            });

            if (correctAfterLearn) {
                await advance();
                expect(await learnStep()).toMatchObject({ state: "queued" });
                await finishCorrection();
            }
            for (let n = 0; n < 3; n++) {
                const facts = await gatherFacts(REC, "private", OWNER);
                expect(facts.manualOnly).toBe(true);
                expect(facts.share?.confirmationRequired).toBe(true);
                expect(
                    planAdvance(facts).actions.filter(
                        (action) => action.type !== "markPhase",
                    ),
                ).toEqual([]);
                await advance();
                expect(await learnStep()).toMatchObject({
                    state: "done",
                    reason:
                        correctAfterLearn && source === "riffado"
                            ? "correction_finished"
                            : "manual_finished",
                    actions: [],
                });
            }
            await expectWorkflowJobs(correctAfterLearn);
            const data = await processing();
            if (!correctAfterLearn) {
                expect(deriveWorkflowWidgets(data).learn).toMatchObject({
                    frame: "dialog",
                    active: false,
                    action: null,
                });
                expect(data.phases.learn?.waitingFor).toBeUndefined();
                expect(data.phases.learn?.outcome).toBeUndefined();
            }
        });

        it.each([
            { source: "riffado", correctAfterLearn: false },
            { source: "plaud", correctAfterLearn: false },
            { source: "plaud", correctAfterLearn: true },
        ] as const)("keeps Learn Done when Finish on $source precedes the advance from review_pending (correction pass $correctAfterLearn)", async ({
            source,
            correctAfterLearn,
        }) => {
            await prepareAudio(correctAfterLearn);
            if (source === "plaud") await saveTranscript(TURNS, source);
            const { access, runId, versions } =
                await runManualLearnToReview(source);
            expect(await learnStep()).toMatchObject({
                state: "review",
                reason: "review_pending",
                actions: ["reviewLearn"],
            });
            await expect(
                finishReview(access, OWNER, { runId, versions }),
            ).resolves.toMatchObject({
                status: "finished",
                correcting: correctAfterLearn,
            });
            if (correctAfterLearn) {
                await advance();
                expect(await learnStep()).toMatchObject({ state: "queued" });
                await finishCorrection();
            }
            for (let n = 0; n < 3; n++) {
                await advance();
                expect(await learnStep()).toMatchObject({
                    state: "done",
                    reason: "manual_finished",
                    actions: [],
                });
            }
        });

        it("returns to Manual when a ready Plaud run is superseded", async () => {
            await prepareAudio();
            await expect(saveTranscript(TURNS, "plaud")).resolves.toMatchObject(
                {
                    committed: true,
                },
            );
            const { runId } = await runManualLearnToReview("plaud");
            await advance("step-settled");
            expect(await learnStep()).toMatchObject({
                state: "review",
                reason: "manual_review_pending",
                actions: ["reviewLearn"],
            });
            await expect(
                saveTranscript(
                    [{ ...TURNS[0], text: "Nový přepis." }],
                    "plaud",
                ),
            ).resolves.toMatchObject({ committed: true });
            const [run] = await db()
                .select({ status: learnRuns.status })
                .from(learnRuns)
                .where(
                    and(eq(learnRuns.id, runId), eq(learnRuns.userId, OWNER)),
                );
            expect(run?.status).toBe("superseded");
            for (let n = 0; n < 3; n++) {
                await advance("transcription");
                expect(await learnStep()).toMatchObject({
                    state: "manual",
                    reason: "manual_only",
                    actions: ["learn"],
                });
            }
        });

        it("offers Learn again when a new transcript outdates a finished review", async () => {
            await prepareAudio();
            const { access, runId, versions } =
                await runManualLearnToReview("riffado");
            await advance("step-settled");
            await expect(
                finishReview(access, OWNER, { runId, versions }),
            ).resolves.toMatchObject({ status: "finished" });
            await advance();
            await expect(
                saveTranscript([{ ...TURNS[0], text: "Nový přepis." }]),
            ).resolves.toMatchObject({ committed: true });
            for (let n = 0; n < 2; n++) {
                await advance("transcription");
                expect(await learnStep()).toMatchObject({
                    state: "outdated",
                    reason: "content_changed",
                    actions: ["learn"],
                });
            }
        });

        it.each(
            LEARN_AUDIO_CASES,
        )("keeps Learn Done with nothing to review on $source (correction pass $correctAfterLearn)", async ({
            source,
            correctAfterLearn,
        }) => {
            await prepareAudio(correctAfterLearn);
            if (source === "plaud") await saveTranscript(TURNS, source);
            const { result } = await runManualLearn(source);
            expect(result).toMatchObject({ status: "finished" });
            if (correctAfterLearn) {
                await finishCorrection();
            } else {
                expect(result).toMatchObject({ outcome: { kind: "done" } });
            }
            for (let n = 0; n < 3; n++) {
                await advance("learn-finished");
                expect(await learnStep()).toMatchObject({
                    state: "done",
                    actions: [],
                });
            }
            await expectWorkflowJobs(correctAfterLearn);
        });

        it("keeps settled Plaud Learn Outdated after a new Riffado revision before advance", async () => {
            await prepareAudio();
            await saveTranscript(TURNS, "plaud");
            const { result } = await runManualLearn("plaud");
            expect(result).toMatchObject({
                status: "finished",
                outcome: { kind: "done", reason: "released" },
            });
            expect((await processing()).phases.learn).toMatchObject({
                state: "done",
                inputs: { contentSourceId: "plaud" },
            });

            await expect(
                saveTranscript([{ ...TURNS[0], text: "Nový přepis." }]),
            ).resolves.toMatchObject({ committed: true });
            expect(
                (await gatherFacts(REC, "private", OWNER)).content,
            ).toMatchObject({ contentId: transcriptId, contentRevision: 1 });
            for (let n = 0; n < 3; n++) {
                await advance("transcription");
                expect(await learnStep()).toMatchObject({
                    state: "outdated",
                    reason: "content_changed",
                    actions: ["learn"],
                });
            }
        });

        it("offers Learn for an item that has never been run", async () => {
            await prepareAudio();
            expect(await learnStep()).toMatchObject({
                state: "manual",
                reason: "manual_only",
                actions: ["learn"],
            });
        });
    });

    it.each([
        "cancelled",
        "failed",
    ] as const)("does not show manual-only Learn Done after a %s correction pass", async (status) => {
        await prepareItem({ correctAfterLearn: true, privatePlacement: true });
        await advance("arrival");
        const { access, runId, versions } =
            await runManualLearnToReview("riffado");
        await advance("step-settled");
        await expect(
            finishReview(access, OWNER, { runId, versions }),
        ).resolves.toMatchObject({ status: "finished", correcting: true });
        const job = await claimCorrection();
        const { passId } = correctionPassJobHandler.parsePayload(job.payload);
        if (status === "cancelled") {
            createCompletion.mockImplementationOnce(async () => {
                await db()
                    .update(transcriptCorrectionPasses)
                    .set({ status })
                    .where(
                        and(
                            eq(transcriptCorrectionPasses.id, passId),
                            eq(transcriptCorrectionPasses.userId, OWNER),
                        ),
                    );
                return reply({ fixes: [] });
            });
            await expect(completeCorrection(job)).resolves.toMatchObject({
                outcome: { kind: "skipped", reason: "cancelled" },
            });
        } else {
            const error = new AppError(
                ErrorCode.AI_PROVIDER_API_ERROR,
                "The test provider rejected the request",
                502,
            );
            createCompletion.mockRejectedValueOnce(error);
            await expect(runClaimedCorrection(job)).rejects.toMatchObject({
                code: error.code,
            });
            await expect(
                failJobAttempt({
                    jobId: job.id,
                    claimToken: job.claimToken,
                    message: error.message,
                    code: error.code,
                    retryable: false,
                    delayMs: 0,
                }),
            ).resolves.toMatchObject({ status: "failed" });
        }
        const [pass] = await db()
            .select({ status: transcriptCorrectionPasses.status })
            .from(transcriptCorrectionPasses)
            .where(
                and(
                    eq(transcriptCorrectionPasses.id, passId),
                    eq(transcriptCorrectionPasses.userId, OWNER),
                ),
            );
        expect(pass?.status).toBe(status);
        for (let n = 0; n < 3; n++) {
            await advance();
            expect((await learnStep())?.state).not.toBe("done");
        }
        const jobs = await db()
            .select({ kind: asyncJobs.kind })
            .from(asyncJobs)
            .where(eq(asyncJobs.userId, OWNER));
        expect(
            jobs
                .map(({ kind }) => kind)
                .filter(
                    (kind) =>
                        ![
                            "learn.run",
                            LEARN_CORRECT_JOB_KIND,
                            "pipeline.advance",
                        ].includes(kind),
                ),
        ).toEqual([]);
    });

    it("keeps manual-only Learn Done after Finish on mail", async () => {
        const receivedAt = new Date();
        await db()
            .insert(chatterItems)
            .values({
                id: MAIL,
                userId: OWNER,
                kind: "mail",
                title: encryptText("Weekly update"),
                occurredAt: receivedAt,
            });
        await db().insert(mailMessages).values({
            id: MAIL,
            userId: OWNER,
            rawHash: "mail-learn-hash",
            receivedAt,
            sizeBytes: 120,
            auth: {},
            senderVerified: true,
        });
        await db()
            .insert(mailParticipants)
            .values({
                itemId: MAIL,
                userId: OWNER,
                ref: "p1",
                roles: ["from"],
                address: encryptText("jitka@example.test"),
                name: encryptText("Jitka Dvořáková"),
                authenticated: true,
            });
        await db()
            .insert(mailContents)
            .values({
                id: "mail-learn-content",
                itemId: MAIL,
                userId: OWNER,
                revision: 1,
                parserVersion: 1,
                segments: encryptJsonField([
                    {
                        index: 0,
                        role: "body",
                        participantRef: "p1",
                        text: "The weekly update is ready.",
                    },
                ]),
            });
        await prepareItem({ itemId: MAIL, channel: "mail" });
        await advance("arrival", MAIL);
        const { access, runId, versions } = await runManualLearnToReview(
            "riffado",
            MAIL,
        );
        await advance("step-settled", MAIL);
        expect(await learnStep(MAIL)).toMatchObject({
            state: "review",
            actions: ["reviewLearn"],
        });
        await expect(
            finishReview(access, OWNER, { runId, versions }),
        ).resolves.toMatchObject({ status: "finished", correcting: false });
        for (let n = 0; n < 3; n++) {
            await advance("review-finished", MAIL);
            expect(await learnStep(MAIL)).toMatchObject({
                state: "done",
                reason: "manual_finished",
                actions: [],
            });
        }
    });

    it.each(
        MANUAL_ONLY_POLICIES,
    )("shows completed Transcribe under the $policy policy", async ({
        placement,
    }) => {
        await db()
            .delete(transcriptions)
            .where(
                and(
                    eq(transcriptions.id, transcriptId),
                    eq(transcriptions.userId, OWNER),
                ),
            );
        await prepareItem({ placement });
        await advance("arrival");
        const transcribeStep = async () =>
            (await workflow()).steps.find((step) => step.id === "transcribe");
        expect(await transcribeStep()).toMatchObject({ state: "manual" });
        await expect(saveTranscript(TURNS)).resolves.toMatchObject({
            committed: true,
        });
        for (let n = 0; n < 2; n++) {
            await advance("transcription");
            expect(await transcribeStep()).toMatchObject({ state: "done" });
        }
    });

    it("supersedes an old queued pass so the rewritten transcript gets its own pass", async () => {
        await finish();
        const oldJob = await passJob();
        const oldPassId = (oldJob?.payload as { passId: string }).passId;

        await db().transaction(async (tx) => {
            await tx
                .update(transcriptions)
                .set({ revision: 1 })
                .where(
                    and(
                        eq(transcriptions.id, transcriptId),
                        eq(transcriptions.userId, OWNER),
                    ),
                );
            await transcriptRewrittenInTx(tx, {
                userId: OWNER,
                transcriptionId: transcriptId,
                previous: {
                    turns: TURNS,
                    labels: ["speaker_0", "speaker_1"],
                },
                next: {
                    turns: TURNS,
                    labels: ["speaker_0", "speaker_1"],
                },
            });
        });

        const [cancelledJob] = await db()
            .select({ status: asyncJobs.status })
            .from(asyncJobs)
            .where(eq(asyncJobs.id, oldJob?.id ?? ""));
        const [supersededPass] = await db()
            .select({ status: transcriptCorrectionPasses.status })
            .from(transcriptCorrectionPasses)
            .where(eq(transcriptCorrectionPasses.id, oldPassId));
        expect(cancelledJob?.status).toBe("failed");
        expect(supersededPass?.status).toBe("superseded");

        await db()
            .update(chatterItems)
            .set({ summaryDueAt: new Date(Date.now() + AUTO_LEARN_HOLD_MS) })
            .where(
                and(eq(chatterItems.id, REC), eq(chatterItems.userId, OWNER)),
            );
        await readyRun(1);
        const access = await requireRecordingView(OWNER, REC, "private");
        const finished = await finishReview(access, OWNER, { versions: {} });
        expect(finished).toMatchObject({
            status: "finished",
            correcting: true,
        });

        const [newJob] = await db()
            .select()
            .from(asyncJobs)
            .where(
                and(
                    eq(asyncJobs.kind, LEARN_CORRECT_JOB_KIND),
                    eq(asyncJobs.status, "pending"),
                ),
            );
        const newPassId = (newJob?.payload as { passId: string }).passId;
        expect(newPassId).not.toBe(oldPassId);
        expect(await held()).not.toBeNull();

        createCompletion.mockResolvedValueOnce(reply({ fixes: [] }));
        await expect(
            runPass(newPassId, newJob?.id ?? ""),
        ).resolves.toMatchObject({ status: "finished", written: 0 });
        expect(await held()).toBeNull();
    });

    it("goes nowhere on a transcript changed since, and still releases", async () => {
        await finish();
        const job = await passJob();
        const passId = (job?.payload as { passId: string }).passId;
        await db()
            .update(transcriptions)
            .set({ revision: 1 })
            .where(eq(transcriptions.id, transcriptId));
        const result = await runPass(passId, job?.id ?? "");
        expect(result).toMatchObject({ skipped: "superseded", written: 0 });
        expect(createCompletion).not.toHaveBeenCalled();
        expect(
            await db()
                .select()
                .from(transcriptCorrections)
                .where(eq(transcriptCorrections.transcriptionId, transcriptId)),
        ).toEqual([]);
        expect(await held()).toBeNull();
    });

    it("is queued by a Learn run that found nothing to review", async () => {
        const [run] = await db()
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
                status: "queued",
            })
            .returning({ id: learnRuns.id });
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
        await learnJobHandler.run({
            payload: { runId: run?.id ?? "" },
            userId: OWNER,
            jobId: "learn-job",
            attempt: 1,
            maxAttempts: 2,
            signal: new AbortController().signal,
            reportProgress: () => {},
        });
        const [finishedRun] = await db()
            .select({ status: learnRuns.status })
            .from(learnRuns)
            .where(eq(learnRuns.id, run?.id ?? ""));
        expect(finishedRun?.status).toBe("finished");
        const job = await passJob();
        expect(job?.status).toBe("pending");
        // Still held: the pass releases it.
        expect(await held()).not.toBeNull();
        const passes = await db()
            .select()
            .from(transcriptCorrectionPasses)
            .where(
                and(
                    eq(transcriptCorrectionPasses.recordingId, REC),
                    eq(transcriptCorrectionPasses.learnRunId, run?.id ?? ""),
                ),
            );
        expect(passes).toHaveLength(1);
    });

    describe.each([
        { profile: "manual-only", manualOnly: true },
        { profile: "automatic", manualOnly: false },
    ])("Plaud Learn beside an own transcript in the $profile profile", ({
        manualOnly,
    }) => {
        it.each([
            { review: false, midAdvance: false },
            { review: false, midAdvance: true },
            { review: true, midAdvance: false },
            { review: true, midAdvance: true },
        ])("reads Learn Done after a hand run (review $review, advance during the job $midAdvance)", async ({
            review,
            midAdvance,
        }) => {
            await prepareItem({ manualOnly });
            await advance("arrival");
            await expect(saveTranscript(TURNS, "plaud")).resolves.toMatchObject(
                { committed: true },
            );
            createCompletion
                .mockResolvedValueOnce(reply({ mentions: [] }))
                .mockResolvedValueOnce(
                    reply({
                        newRecords: [],
                        speakers: [],
                        corrections: [],
                        facts: [],
                        ...(review
                            ? { language: { code: "en", confidence: 1 } }
                            : {}),
                    }),
                );
            const access = await requireRecordingView(OWNER, REC, "private", {
                kinds: ALL_ITEM_KINDS,
            });
            const { jobId, runId } = await startLearnRun({
                access,
                actorUserId: OWNER,
                source: "plaud",
                trigger: "manual",
            });
            const [job] = await claimDueJobs(learnJobHandler.kind, 1);
            if (!job || job.id !== jobId)
                throw new Error("queued Learn job missing");

            if (midAdvance) await advance("learn-started");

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
            expect(result).toMatchObject({
                status: review ? "ready" : "finished",
            });
            if (review) {
                await advance("step-settled");
                expect(await learnStep()).toMatchObject({
                    state: "review",
                    actions: ["reviewLearn"],
                });
                const findings = await db()
                    .select({
                        id: learnReviewItems.id,
                        version: learnReviewItems.version,
                    })
                    .from(learnReviewItems)
                    .where(
                        and(
                            eq(learnReviewItems.runId, runId),
                            eq(learnReviewItems.userId, OWNER),
                        ),
                    );
                await expect(
                    finishReview(access, OWNER, {
                        runId,
                        versions: Object.fromEntries(
                            findings.map(({ id, version }) => [id, version]),
                        ),
                    }),
                ).resolves.toMatchObject({ status: "finished" });
            }

            for (let n = 0; n < 3; n++) {
                await advance("learn-finished");
                expect(await learnStep()).toMatchObject({ state: "done" });
            }
        });

        it.each([
            "riffado",
            "plaud",
        ] as const)("offers Learn again when a new %s transcript outdates a hand run with nothing to review", async (source) => {
            await prepareItem({ manualOnly });
            await advance("arrival");
            await expect(saveTranscript(TURNS, "plaud")).resolves.toMatchObject(
                { committed: true },
            );
            const { result } = await runManualLearn("plaud");
            expect(result).toMatchObject({
                status: "finished",
                outcome: { kind: "done", reason: "released" },
            });
            await advance("learn-finished");
            expect(await learnStep()).toMatchObject({
                state: "done",
                actions: [],
            });

            await expect(
                saveTranscript([{ ...TURNS[0], text: "Nový přepis." }], source),
            ).resolves.toMatchObject({ committed: true });
            for (let n = 0; n < 2; n++) {
                await advance("transcription");
                expect(await learnStep()).toMatchObject({
                    state: "outdated",
                    reason: "content_changed",
                    actions: ["learn"],
                });
            }
        });

        it("keeps Learn Done after a Plaud Finish whose correction pass writes fixes", async () => {
            await prepareItem({ manualOnly, correctAfterLearn: true });
            await advance("arrival");
            await saveTranscript(TURNS, "plaud");
            const { access, runId, versions } =
                await runManualLearnToReview("plaud");
            await advance("step-settled");
            await expect(
                finishReview(access, OWNER, { runId, versions }),
            ).resolves.toMatchObject({ status: "finished", correcting: true });
            await advance();
            createCompletion.mockResolvedValueOnce(
                reply({
                    fixes: [
                        {
                            turn: 0,
                            heard: "Oryon",
                            replacement: "Orion",
                            context: "",
                            target: { entityId: orion },
                        },
                    ],
                }),
            );
            await expect(
                completeCorrection(await claimCorrection()),
            ).resolves.toMatchObject({ status: "finished" });
            for (let n = 0; n < 3; n++) {
                await advance();
                expect(await learnStep()).toMatchObject({
                    state: "done",
                    actions: [],
                });
            }
        });

        it("keeps Learn on the own transcript Done when a new Plaud transcript arrives", async () => {
            await prepareItem({ manualOnly });
            await advance("arrival");
            await saveTranscript(TURNS, "plaud");
            const { result } = await runManualLearn("riffado", false);
            expect(result).toMatchObject({ status: "finished" });
            await advance("learn-finished");
            expect(await learnStep()).toMatchObject({ state: "done" });
            await expect(
                saveTranscript(
                    [{ ...TURNS[0], text: "Nový přepis." }],
                    "plaud",
                ),
            ).resolves.toMatchObject({ committed: true });
            for (let n = 0; n < 3; n++) {
                await advance("transcription");
                expect(await learnStep()).toMatchObject({
                    state: "done",
                    actions: [],
                });
            }
        });
    });

    describe("manual Learn in an automatic profile", () => {
        async function switchAutomaticLearnOff() {
            const revisions = await db()
                .select({
                    id: processingProfileRevisions.id,
                    settings: processingProfileRevisions.settings,
                })
                .from(processingProfileRevisions)
                .innerJoin(
                    processingProfiles,
                    eq(
                        processingProfiles.currentRevisionId,
                        processingProfileRevisions.id,
                    ),
                )
                .where(
                    and(
                        eq(processingProfiles.ownerUserId, OWNER),
                        eq(processingProfiles.channel, "audio"),
                    ),
                );
            for (const revision of revisions) {
                const settings = parseProfileSettings(
                    "audio",
                    JSON.parse(decryptText(revision.settings)),
                );
                settings.steps.learn.automatic = false;
                await db()
                    .update(processingProfileRevisions)
                    .set({ settings: encryptText(JSON.stringify(settings)) })
                    .where(eq(processingProfileRevisions.id, revision.id));
            }
        }

        it("does not read a superseded ready Plaud run as a finished review", async () => {
            await prepareItem({ manualOnly: false });
            await switchAutomaticLearnOff();
            await advance("arrival");
            await expect(saveTranscript(TURNS, "plaud")).resolves.toMatchObject(
                { committed: true },
            );
            const { runId } = await runManualLearnToReview("plaud");
            await advance("step-settled");
            expect(await learnStep()).toMatchObject({
                state: "review",
                actions: ["reviewLearn"],
            });

            await expect(
                saveTranscript(
                    [{ ...TURNS[0], text: "Nový přepis." }],
                    "plaud",
                ),
            ).resolves.toMatchObject({ committed: true });
            const [run] = await db()
                .select({ status: learnRuns.status })
                .from(learnRuns)
                .where(
                    and(eq(learnRuns.id, runId), eq(learnRuns.userId, OWNER)),
                );
            expect(run?.status).toBe("superseded");

            for (let n = 0; n < 3; n++) {
                await advance("transcription");
                const data = await processing();
                expect(data.phases.learn).not.toMatchObject({
                    state: "done",
                    reason: "manual_finished",
                });
                expect((await learnStep())?.actions).toContain("learn");
            }
        });
    });
});
