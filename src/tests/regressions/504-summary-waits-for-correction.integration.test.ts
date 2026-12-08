import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import { db } from "@/db";
import {
    claimDueJobs,
    completeJob,
    deferJob,
    prepareClaimedPipelineJob,
    reclaimStaleJobs,
    settleTerminalJobInTx,
} from "@/db/queries/async-jobs";
import { retryLostPipelineStepsInTx } from "@/db/queries/pipeline-jobs";
import { reconcilePipelineSteps } from "@/db/queries/pipeline-reconciler";
import * as trimState from "@/db/queries/trim-state";
import * as schema from "@/db/schema";
import {
    apiCredentials,
    apiRateLimitBuckets,
    asyncJobs,
    chatterItems,
    itemProcessing,
    learnRuns,
    processingProfileRevisions,
    recordingFolderAssignments,
    recordingFolders,
    transcriptCorrectionPasses,
    transcriptions,
} from "@/db/schema";
import { encrypt } from "@/lib/encryption";
import { encryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import {
    lockItemForFolderMutation,
    unshareRecordingWithOutcome,
} from "@/lib/folders/folders";
import {
    JobAbortedError,
    JobDeferredError,
    JobTimeoutError,
} from "@/lib/jobs/retryable";
import { lockOrgPeople } from "@/lib/knowledge/org-people";
import { publishKnowledgeInTx } from "@/lib/knowledge/share-knowledge";
import * as holds from "@/lib/learn/auto-learn";
import {
    releaseAutoLearnHold,
    sweepAutoLearnHolds,
} from "@/lib/learn/auto-learn";
import * as clients from "@/lib/learn/chat-clients";
import { LEARN_CORRECT_TIMEOUT_MS } from "@/lib/learn/correction-liveness";
import * as correction from "@/lib/learn/correction-pass";
import { correctionPassJobHandler } from "@/lib/learn/correction-pass-job";
import * as passQueue from "@/lib/learn/correction-pass-queue";
import { LEARN_CORRECT_JOB_KIND } from "@/lib/learn/correction-pass-queue";
import * as llmInput from "@/lib/learn/llm-input";
import { finishReview } from "@/lib/learn/review";
import * as summaryRefresh from "@/lib/learn/summary-refresh";
import { ensureOrgAccount } from "@/lib/org/account";
import { executePipelineAction } from "@/lib/pipeline/execute";
import { gatherFacts } from "@/lib/pipeline/facts";
import { planAdvance } from "@/lib/pipeline/plan";
import { updatePhaseInTx } from "@/lib/pipeline/state";
import { requestAdvanceInTx } from "@/lib/pipeline/trigger";
import { defaultProfileSettings } from "@/lib/profiles/settings";
import * as erase from "@/lib/recordings/erase";
import { requireRecordingView } from "@/lib/sharing/access";
import { queueAutoSummary } from "@/lib/summary/auto-summary";
import type * as generator from "@/lib/summary/generate-summary";
import {
    enqueueSummaryJob,
    parseSummaryJobPayload,
    SUMMARY_JOB_KIND,
} from "@/lib/summary/summary-job";
import { summaryJobHandler } from "@/lib/summary/summary-job-handler";
import { insertRecordings } from "@/tests/integration/items";
import {
    ITEM,
    OWNER,
    readyLearn,
    seedLearnFinish,
    setLearnHold,
} from "@/tests/integration/learn-finish";
import * as testState from "@/tests/integration/learn-finish-state";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

vi.mock("@/db", async () => ({
    db: (await importTestState()).learnFinishDbProxy,
    sqlClient: null,
}));
vi.mock("@/lib/env", async () => ({
    env: (await importTestState()).learnFinishEnv,
}));

function importTestState() {
    return vi.importActual<typeof testState>(
        "@/tests/integration/learn-finish-state",
    );
}
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));

const generate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/summary/generate-summary", () => ({
    generateSummaryForRecording: generate,
}));

const url = getTestDatabaseUrl();

(url ? describe : describe.skip)(
    "#504 summary waits for transcript correction",
    () => {
        let database: TestPostgresDatabase;

        beforeAll(async () => {
            database = await createMigratedTestDatabase(
                url ?? "",
                "learn_finish_504",
            );
            testState.learnFinishDb.current = database.db;
        }, 120000);

        afterAll(async () => {
            testState.learnFinishDb.current = undefined;
            await database?.dispose();
        });

        beforeEach(async () => {
            generate.mockReset().mockResolvedValue({ committed: false });
            await seedLearnFinish();
            await database.db.insert(apiCredentials).values({
                userId: OWNER,
                provider: "openai",
                apiKey: encrypt("test-key"),
                defaultModel: "gpt-4o-mini",
                isDefaultEnhancement: true,
            });
        });

        const automatic = {
            userId: OWNER,
            recordingId: ITEM,
            trigger: "auto",
        } as const;

        async function finish(
            source: "riffado" | "plaud",
            quick = false,
            orgId?: string,
        ) {
            const run = await readyLearn(source, orgId);
            const access = await requireRecordingView(OWNER, ITEM, run.view);
            return finishReview(access, OWNER, {
                versions: {},
                runId: run.id,
                source,
                quick,
            });
        }

        async function share() {
            const orgId = await ensureOrgAccount();
            if (!orgId) throw new Error("Missing Organization account");
            const [folder] = await database.db
                .select({ id: recordingFolders.id })
                .from(recordingFolders)
                .where(eq(recordingFolders.userId, orgId));
            await database.db.insert(recordingFolderAssignments).values({
                itemId: ITEM,
                userId: OWNER,
                folderId: folder.id,
            });
            return orgId;
        }

        async function summaries() {
            return database.db
                .select()
                .from(asyncJobs)
                .where(
                    and(
                        eq(asyncJobs.kind, SUMMARY_JOB_KIND),
                        eq(asyncJobs.userId, OWNER),
                    ),
                );
        }

        function runSummary(
            job: Awaited<ReturnType<typeof claimDueJobs>>[number],
        ) {
            return summaryJobHandler.run({
                payload: parseSummaryJobPayload(job.payload),
                userId: job.userId,
                jobId: job.id,
                attempt: job.attempts,
                maxAttempts: job.maxAttempts,
                signal: new AbortController().signal,
                reportProgress: () => {},
            });
        }

        async function claimSummary() {
            const [job] = await claimDueJobs(SUMMARY_JOB_KIND, 1);
            if (!job) throw new Error("Missing summary job");
            return job;
        }

        it("blocks the owner enqueue while the Organization-view pass is live", async () => {
            const orgId = await share();
            expect(await finish("riffado", false, orgId)).toMatchObject({
                correcting: true,
            });
            const facts = await gatherFacts(ITEM, "private", OWNER);
            expect(facts.learnCorrectionInFlight).toBe(true);
            await queueAutoSummary(OWNER, ITEM, null);
            expect(await summaries()).toHaveLength(0);
            await expect(
                queueAutoSummary(OWNER, ITEM, null, { strict: true }),
            ).rejects.toBeInstanceOf(JobDeferredError);
            expect(planAdvance(facts).actions).not.toContainEqual(
                expect.objectContaining({ type: "queueSummary" }),
            );
        });

        it.each([
            "complete",
            "fail",
        ] as const)("defers an automatic summary queued before ordinary Finish and resumes after %s", async (end) => {
            expect(
                await enqueueSummaryJob({ ...automatic, ownerUserId: OWNER }),
            ).not.toBeNull();
            expect(await finish("riffado")).toMatchObject({ correcting: true });
            const job = await claimSummary();
            await expect(runSummary(job)).rejects.toBeInstanceOf(
                JobDeferredError,
            );
            expect(generate).not.toHaveBeenCalled();
            await deferJob({
                jobId: job.id,
                claimToken: job.claimToken,
                delayMs: 60_000,
                wakeOn: "correction-settlement",
            });
            expect(await claimDueJobs(SUMMARY_JOB_KIND, 1)).toEqual([]);
            await database.db
                .delete(asyncJobs)
                .where(eq(asyncJobs.kind, "pipeline.advance"));

            const [passJob] = await claimDueJobs(LEARN_CORRECT_JOB_KIND, 1);
            if (!passJob) throw new Error("Missing correction job");
            if (end === "complete") {
                await completeJob({
                    jobId: passJob.id,
                    claimToken: passJob.claimToken,
                    result: {
                        outcome: { kind: "skipped", reason: "cancelled" },
                    },
                });
            } else {
                await db.transaction((tx) =>
                    settleTerminalJobInTx(tx, {
                        jobId: passJob.id,
                        claimToken: passJob.claimToken,
                        status: "failed",
                    }),
                );
            }
            expect(
                (await gatherFacts(ITEM, "private", OWNER))
                    .learnCorrectionInFlight,
            ).toBe(false);
            const [advance] = await database.db
                .select()
                .from(asyncJobs)
                .where(
                    and(
                        eq(asyncJobs.kind, "pipeline.advance"),
                        eq(asyncJobs.subjectId, ITEM),
                        eq(asyncJobs.status, "pending"),
                    ),
                );
            expect(advance).toBeDefined();
            const resumed = await claimSummary();
            expect(resumed.id).toBe(job.id);
            await runSummary(resumed);
            expect(generate).toHaveBeenCalledOnce();
        });

        it("defers the automatic stale-reading retry if Finish queues a pass during generation", async () => {
            const refreshDue = vi
                .spyOn(summaryRefresh, "summaryRefreshDue")
                .mockResolvedValue({});
            await enqueueSummaryJob(automatic);
            generate.mockImplementationOnce(async () => {
                expect(await finish("riffado")).toMatchObject({
                    correcting: true,
                });
                return {
                    ownerUserId: OWNER,
                    keyPoints: [],
                    summaryVersion: { id: "summary", revision: 1 },
                };
            });
            try {
                await runSummary(await claimSummary());
                expect(refreshDue).toHaveBeenCalledOnce();
                expect(generate).toHaveBeenCalledOnce();
                expect(
                    await db.select().from(apiRateLimitBuckets),
                ).toHaveLength(0);
            } finally {
                refreshDue.mockRestore();
            }
        });

        it("allows an automatic summary when the pass is for the non-preferred source", async () => {
            await readyLearn("riffado");
            expect(await finish("plaud")).toMatchObject({ correcting: true });
            expect(
                (await gatherFacts(ITEM, "private", OWNER))
                    .learnCorrectionInFlight,
            ).toBe(false);
            expect(await enqueueSummaryJob(automatic)).not.toBeNull();
            await runSummary(await claimSummary());
            expect(generate).toHaveBeenCalledOnce();
        });

        it.each([
            ["riffado", "private"],
            ["plaud", "private"],
            ["riffado", "org"],
            ["plaud", "org"],
        ] as const)("quick-finish queues the %s pass in the %s view", async (source, view) => {
            const orgId = view === "org" ? await share() : undefined;
            expect(await finish(source, true, orgId)).toMatchObject({
                correcting: true,
            });
            expect(
                await database.db.select().from(transcriptCorrectionPasses),
            ).toMatchObject([{ view, status: "queued" }]);
            expect(await enqueueSummaryJob(automatic)).toBeNull();
        });

        it("lets a manual summary start while a correction pass is live", async () => {
            expect(await finish("riffado")).toMatchObject({ correcting: true });
            await enqueueSummaryJob({ ...automatic, trigger: "manual" });
            await runSummary(await claimSummary());
            expect(generate).toHaveBeenCalledOnce();
        });

        it("binds correction after manual Finish when processing has no Learn phase", async () => {
            expect(
                (await gatherFacts(ITEM, "private", OWNER)).phases.learn,
            ).toBeUndefined();
            expect(await finish("riffado")).toMatchObject({ correcting: true });
            const [pass] = await db.select().from(transcriptCorrectionPasses);
            const [job] = await db
                .select()
                .from(asyncJobs)
                .where(eq(asyncJobs.kind, LEARN_CORRECT_JOB_KIND));
            expect(job.payload).toMatchObject({ passId: pass.id });
            expect(
                (await gatherFacts(ITEM, "private", OWNER)).phases.learn,
            ).toMatchObject({
                state: "running",
                reason: "correcting",
                jobId: job.id,
                inputs: {
                    contentId: pass.transcriptionId,
                    contentSourceId: "riffado",
                    contentRevision: pass.transcriptRevision,
                },
            });
        });

        it("lets a manual request take over an automatic job parked for correction", async () => {
            await enqueueSummaryJob(automatic);
            await finish("riffado");
            await database.db
                .update(asyncJobs)
                .set({ attempts: 1 })
                .where(eq(asyncJobs.kind, SUMMARY_JOB_KIND));
            const automaticJob = await claimSummary();
            await expect(runSummary(automaticJob)).rejects.toMatchObject({
                wakeOn: "correction-settlement",
            });
            await deferJob({
                jobId: automaticJob.id,
                claimToken: automaticJob.claimToken,
                delayMs: 60_000,
                wakeOn: "correction-settlement",
            });
            const request = await enqueueSummaryJob({
                ...automatic,
                trigger: "manual",
            });
            expect(request.job.id).toBe(automaticJob.id);
            expect(request.job.attempts).toBe(0);
            const manualJob = await claimSummary();
            expect(manualJob.payload.trigger).toBe("manual");
            await runSummary(manualJob);
            expect(generate).toHaveBeenCalledOnce();
        });

        it.each([
            false,
            true,
        ])("keeps the timeout exemption after a late Finish (summary already queued: %s)", async (alreadyQueued) => {
            const run = await readyLearn("riffado");
            await setLearnHold(new Date(Date.now() - 1_000));
            expect(await releaseAutoLearnHold(ITEM, { expired: true })).toBe(
                true,
            );
            const phases = () =>
                database.db
                    .select({ phases: itemProcessing.phases })
                    .from(itemProcessing)
                    .where(eq(itemProcessing.itemId, ITEM));
            expect((await phases())[0].phases.learn?.reason).toBe(
                "review_pending_timeout",
            );
            const queued = alreadyQueued
                ? await enqueueSummaryJob(automatic)
                : null;
            if (alreadyQueued) expect(queued).not.toBeNull();
            const access = await requireRecordingView(OWNER, ITEM, "private");
            expect(
                await finishReview(access, OWNER, {
                    versions: {},
                    runId: run.id,
                    quick: true,
                }),
            ).toMatchObject({ correcting: true });
            expect((await phases())[0].phases.learn?.reason).toBe("correcting");
            const facts = await gatherFacts(ITEM, "private", OWNER);
            expect(facts.learnCorrectionInFlight).toBe(false);
            if (!alreadyQueued)
                expect(planAdvance(facts).actions).toContainEqual(
                    expect.objectContaining({ type: "queueSummary" }),
                );
            expect(planAdvance(facts).actions).not.toContainEqual(
                expect.objectContaining({
                    type: "markPhase",
                    phase: "learn",
                    record: expect.objectContaining({ reason: "correcting" }),
                }),
            );
            await db.transaction((tx) =>
                updatePhaseInTx(tx, ITEM, "private", OWNER, "learn", {
                    state: "outdated",
                    reason: "content_changed",
                    generation: facts.generation + 1,
                    at: facts.at,
                }),
            );
            expect(
                (await gatherFacts(ITEM, "private", OWNER))
                    .learnCorrectionInFlight,
            ).toBe(false);
            const expected = queued ?? (await enqueueSummaryJob(automatic));
            expect(expected).not.toBeNull();
            const job = await claimSummary();
            expect(job.id).toBe(expected?.job.id);
            await runSummary(job);
            expect(generate).toHaveBeenCalledOnce();
        });
        async function finishExisting(
            run: Awaited<ReturnType<typeof readyLearn>>,
            source: "plaud" | "riffado",
        ) {
            return finishReview(
                await requireRecordingView(OWNER, ITEM, "private"),
                OWNER,
                { versions: {}, runId: run.id, source, quick: true },
            );
        }
        it("retains a correction for each quick-finished source", async () => {
            const plaud = await readyLearn("plaud");
            const riffado = await readyLearn("riffado");
            await finishExisting(plaud, "plaud");
            const second = await finishExisting(riffado, "riffado");
            const facts = await gatherFacts(ITEM, "private", OWNER);
            const summary = await enqueueSummaryJob(automatic);
            expect({
                second: second.correcting,
                blocks: facts.learnCorrectionInFlight,
                queuedSummary: !!summary,
            }).toEqual({ second: true, blocks: true, queuedSummary: false });
        });
        it("promotes a parked job whose recheck is already due", async () => {
            await enqueueSummaryJob(automatic);
            await finish("riffado");
            const job = await claimSummary();
            await expect(runSummary(job)).rejects.toMatchObject({
                wakeOn: "correction-settlement",
            });
            await deferJob({
                jobId: job.id,
                claimToken: job.claimToken,
                delayMs: 0,
                wakeOn: "correction-settlement",
            });
            const request = await enqueueSummaryJob({
                ...automatic,
                trigger: "manual",
                presetId: "manual-selection",
            });
            expect({
                trigger: request.job.payload.trigger,
                preset: request.job.payload.presetId,
                priority: request.job.priority,
            }).toEqual({
                trigger: "manual",
                preset: "manual-selection",
                priority: 10,
            });
        });
        it("makes a summary after a held prequeued job and terminal correction failure", async () => {
            const review = await readyLearn("riffado");
            await enqueueSummaryJob(automatic);
            await setLearnHold(new Date(Date.now() + 60_000));
            await finishExisting(review, "riffado");
            const job = await claimSummary();
            const result = {
                skipped: "held",
                outcome: { kind: "skipped", reason: "held" },
            };
            await completeJob({
                jobId: job.id,
                claimToken: job.claimToken,
                result,
            });
            const [passJob] = await claimDueJobs(LEARN_CORRECT_JOB_KIND, 1);
            await db.transaction((tx) =>
                settleTerminalJobInTx(tx, {
                    jobId: passJob.id,
                    claimToken: passJob.claimToken,
                    status: "failed",
                    code: "lost",
                }),
            );
            await releaseAutoLearnHold(ITEM);
            const facts = await gatherFacts(ITEM, "private", OWNER);
            expect(facts.summaryDueAt).toBeNull();
            expect(planAdvance(facts).actions).toContainEqual(
                expect.objectContaining({ type: "queueSummary" }),
            );
        });
        it("does not grant release to a superseded quick finish", async () => {
            const run = await readyLearn("riffado");
            await db
                .update(transcriptions)
                .set({ revision: 1 })
                .where(eq(transcriptions.id, run.transcriptionId));
            expect((await finishExisting(run, "riffado")).status).toBe(
                "superseded",
            );
            const facts = await gatherFacts(ITEM, "private", OWNER);
            expect(facts.phases.learn?.reason).not.toBe("released");
        });
        it("settles a cancelled pass that nobody claimed", async () => {
            await finish("riffado");
            const [job] = await db
                .select()
                .from(asyncJobs)
                .where(eq(asyncJobs.kind, LEARN_CORRECT_JOB_KIND));
            await db.transaction((tx) =>
                settleTerminalJobInTx(tx, {
                    jobId: job.id,
                    cancelForUserId: job.userId,
                    status: "failed",
                    code: "cancelled",
                }),
            );
            const [pass] = await db.select().from(transcriptCorrectionPasses);
            expect(pass.status).toBe("cancelled");
            expect(await enqueueSummaryJob(automatic)).not.toBeNull();
        });
        it("parks a summary even while the matching review hold is set", async () => {
            const review = await readyLearn("riffado");
            await enqueueSummaryJob(automatic);
            await setLearnHold(new Date(Date.now() + 60_000));
            await finishExisting(review, "riffado");
            await expect(
                runSummary(await claimSummary()),
            ).rejects.toBeInstanceOf(JobDeferredError);
        });
        it("keeps a timeout when retrying a lost correction", async () => {
            const run = await readyLearn("riffado");
            await setLearnHold(new Date(Date.now() - 1000));
            await releaseAutoLearnHold(ITEM, { expired: true });
            await finishExisting(run, "riffado");
            const [job] = await claimDueJobs(LEARN_CORRECT_JOB_KIND, 1);
            await db.transaction((tx) =>
                settleTerminalJobInTx(tx, {
                    jobId: job.id,
                    claimToken: job.claimToken,
                    status: "failed",
                    code: "lost",
                }),
            );
            expect(
                (await gatherFacts(ITEM, "private", OWNER)).phases.learn
                    ?.reviewTimeouts?.riffado,
            ).toBeDefined();
            await db.transaction((tx) =>
                retryLostPipelineStepsInTx(tx, ITEM, OWNER),
            );
            expect(
                (await gatherFacts(ITEM, "private", OWNER)).phases.learn
                    ?.reviewTimeouts?.riffado,
            ).toBeDefined();
        });
        it("does not spend an hourly summary slot on correction deferral", async () => {
            await finish("riffado");
            await db.delete(apiRateLimitBuckets);
            await expect(
                queueAutoSummary(OWNER, ITEM, null, { strict: true }),
            ).rejects.toBeInstanceOf(JobDeferredError);
            expect(await summaries()).toHaveLength(0);
            expect(await db.select().from(apiRateLimitBuckets)).toHaveLength(0);
        });
        it("checks the input used by generation when preferred source changes after admission", async () => {
            await readyLearn("plaud");
            await enqueueSummaryJob(automatic);
            const job = await claimSummary();
            const actual = await vi.importActual<typeof generator>(
                "@/lib/summary/generate-summary",
            );
            generate.mockImplementationOnce(actual.generateSummaryForRecording);
            const allow = vi
                .spyOn(erase, "allowManualArtifactGeneration")
                .mockImplementationOnce(async () => {
                    await finish("riffado");
                    expect(
                        (await gatherFacts(ITEM, "private", OWNER))
                            .learnCorrectionInFlight,
                    ).toBe(true);
                    return true;
                });
            const render = vi
                .spyOn(llmInput, "modelInput")
                .mockImplementationOnce(async (transcript) => {
                    throw new Error(`rendered live input ${transcript.id}`);
                });
            try {
                await expect(runSummary(job)).rejects.toBeInstanceOf(
                    JobDeferredError,
                );
            } finally {
                allow.mockRestore();
                render.mockRestore();
            }
        });
        it("rechecks a deferral when terminal settlement wins the write race", async () => {
            await enqueueSummaryJob(automatic);
            await finish("riffado");
            const job = await claimSummary();
            const error = await runSummary(job).catch((e) => e);
            expect(error).toBeInstanceOf(JobDeferredError);
            const [passJob] = await claimDueJobs(LEARN_CORRECT_JOB_KIND, 1);
            await completeJob({
                jobId: passJob.id,
                claimToken: passJob.claimToken,
                result: {
                    outcome: { kind: "done", reason: "correction_finished" },
                },
            });
            await deferJob({
                jobId: job.id,
                claimToken: job.claimToken,
                delayMs: error.delayMs,
                wakeOn: error.wakeOn,
            });
            expect(error.delayMs).toBe(5000);
            expect(await claimDueJobs(SUMMARY_JOB_KIND, 1)).toHaveLength(0);
            await db
                .update(asyncJobs)
                .set({ nextAttemptAt: new Date(0) })
                .where(eq(asyncJobs.id, job.id));
            const resumed = await claimSummary();
            expect(resumed.attempts).toBe(job.attempts);
            await runSummary(resumed);
            expect(generate).toHaveBeenCalledOnce();
        }, 20000);

        it("keeps a non-preferred pass executable across a replan", async () => {
            await readyLearn("riffado");
            await finish("plaud", true);
            await db.transaction((tx) =>
                requestAdvanceInTx(tx, {
                    itemId: ITEM,
                    userId: OWNER,
                    view: "private",
                    reason: "review-finished",
                }),
            );
            const facts = await gatherFacts(ITEM, "private", OWNER);
            for (const action of planAdvance(facts).actions)
                if (action.type === "markPhase")
                    await executePipelineAction({
                        action,
                        itemId: ITEM,
                        userId: OWNER,
                        view: "private",
                        generation: facts.generation,
                    });
            const [passJob] = await claimDueJobs(LEARN_CORRECT_JOB_KIND, 1);
            expect(
                await prepareClaimedPipelineJob(passJob.id, passJob.claimToken),
            ).toBe(true);
        });
        it("releases a held summary with only an unrelated pass left", async () => {
            const preferred = await readyLearn("riffado");
            await db
                .update(learnRuns)
                .set({ status: "finished" })
                .where(eq(learnRuns.id, preferred.id));
            await setLearnHold(new Date(Date.now() + 60_000));
            await finish("plaud", true);
            const facts = await gatherFacts(ITEM, "private", OWNER);
            expect(facts.learnRunOpen).toBe(false);
            expect(facts.learnCorrectionInFlight).toBe(false);
            expect(facts.summaryDueAt).toBeNull();
        });
        it("keeps the Learn review waiting after successful correction with another review open", async () => {
            await readyLearn("plaud");
            await setLearnHold(new Date(Date.now() + 60_000));
            await finish("riffado", true);
            const [job] = await claimDueJobs(LEARN_CORRECT_JOB_KIND, 1);
            const stub = vi
                .spyOn(correction, "runCorrectionPass")
                .mockResolvedValue({
                    fixes: [],
                    calls: 1,
                    repairs: 0,
                    windows: 1,
                    failedWindows: 0,
                });
            try {
                const result = await correctionPassJobHandler.run({
                    jobId: job.id,
                    claimToken: job.claimToken,
                    userId: job.userId,
                    attempt: job.attempts,
                    maxAttempts: job.maxAttempts,
                    payload: correctionPassJobHandler.parsePayload(job.payload),
                    signal: new AbortController().signal,
                    reportProgress: () => {},
                });
                await completeJob({
                    jobId: job.id,
                    claimToken: job.claimToken,
                    result: result ?? undefined,
                });
                const facts = await gatherFacts(ITEM, "private", OWNER);
                expect(facts.learnRunOpen).toBe(true);
                expect(facts.summaryDueAt).not.toBeNull();
                expect(facts.phases.learn?.reason).not.toBe("released");
            } finally {
                stub.mockRestore();
            }
        });
        it("retains the current worker's pass when a reclaimed attempt fails", async () => {
            await finish("riffado", true);
            const [old] = await claimDueJobs(LEARN_CORRECT_JOB_KIND, 1);
            let current: typeof old | undefined;
            const stub = vi
                .spyOn(clients, "learnChatClients")
                .mockImplementationOnce(async () => {
                    await db
                        .update(asyncJobs)
                        .set({ heartbeatAt: new Date(Date.now() - 180_000) })
                        .where(eq(asyncJobs.id, old.id));
                    await reclaimStaleJobs(120_000);
                    [current] = await claimDueJobs(LEARN_CORRECT_JOB_KIND, 1);
                    expect(current.claimToken).not.toBe(old.claimToken);
                    throw new AppError(
                        ErrorCode.INVALID_INPUT,
                        "old attempt ended",
                        400,
                    );
                });
            try {
                await expect(
                    correctionPassJobHandler.run({
                        jobId: old.id,
                        claimToken: old.claimToken,
                        userId: old.userId,
                        attempt: old.attempts,
                        maxAttempts: old.maxAttempts,
                        payload: correctionPassJobHandler.parsePayload(
                            old.payload,
                        ),
                        signal: new AbortController().signal,
                        reportProgress: () => {},
                    }),
                ).rejects.toThrow("old attempt ended");
                const [pass] = await db
                    .select()
                    .from(transcriptCorrectionPasses);
                const facts = await gatherFacts(ITEM, "private", OWNER);
                expect({
                    pass: pass.status,
                    live: facts.learnCorrectionInFlight,
                    queuedSummary: !!(await enqueueSummaryJob(automatic)),
                }).toEqual({
                    pass: "running",
                    live: true,
                    queuedSummary: false,
                });
            } finally {
                stub.mockRestore();
            }
        });
        it("keeps a newer timeout when an older planner mark commits last", async () => {
            const run = await readyLearn("riffado");
            await setLearnHold(new Date(Date.now() - 1000));
            await releaseAutoLearnHold(ITEM, { expired: true });
            await db
                .update(transcriptions)
                .set({ revision: 1 })
                .where(eq(transcriptions.id, run.transcriptionId));
            const facts = await gatherFacts(ITEM, "private", OWNER);
            const action = planAdvance(facts).actions.find(
                (a) =>
                    a.type === "markPhase" &&
                    a.phase === "learn" &&
                    a.record.reason === "content_changed",
            );
            if (!action) throw new Error("Missing outdated mark");
            await setLearnHold(new Date(Date.now() - 1000));
            await releaseAutoLearnHold(ITEM, { expired: true });
            expect(
                (await gatherFacts(ITEM, "private", OWNER)).phases.learn
                    ?.reviewTimeouts?.riffado.contentRevision,
            ).toBe(1);
            await executePipelineAction({
                action,
                itemId: ITEM,
                userId: OWNER,
                view: "private",
                generation: facts.generation,
            });
            expect(
                (await gatherFacts(ITEM, "private", OWNER)).phases.learn
                    ?.reviewTimeouts?.riffado.contentRevision,
            ).toBe(1);
        });

        it("queues a fresh preferred summary after the nonpreferred Finish", async () => {
            const preferred = await readyLearn("riffado");
            await db
                .update(learnRuns)
                .set({ status: "finished" })
                .where(eq(learnRuns.id, preferred.id));
            await finish("plaud", true);
            expect(await summaries()).toHaveLength(0);
            const facts = await gatherFacts(ITEM, "private", OWNER);
            for (const action of planAdvance(facts).actions)
                await executePipelineAction({
                    action,
                    itemId: ITEM,
                    userId: OWNER,
                    view: "private",
                    generation: facts.generation,
                });
            const queued = await summaries();
            expect(queued).toMatchObject([
                {
                    status: "pending",
                    payload: { recordingId: ITEM, trigger: "auto" },
                },
            ]);
            const [passJob] = await claimDueJobs(LEARN_CORRECT_JOB_KIND, 1);
            const admitted = await prepareClaimedPipelineJob(
                passJob.id,
                passJob.claimToken,
            );
            const later = new Date(Date.now() + 24 * 60 * 60 * 1000);
            await reconcilePipelineSteps(5, 5, later);
            const after = await gatherFacts(ITEM, "private", OWNER);
            const [row] = await db
                .select()
                .from(asyncJobs)
                .where(eq(asyncJobs.id, passJob.id));
            expect(admitted).toBe(true);
            expect(
                after.phases.learn?.jobId === row.id && row.status === "failed",
            ).toBe(false);
            const job = await claimSummary();
            expect(job.id).toBe(queued[0].id);
            await runSummary(job);
            expect(generate).toHaveBeenCalledWith(
                OWNER,
                ITEM,
                expect.objectContaining({
                    reading: expect.objectContaining({
                        transcript: expect.objectContaining({
                            id: preferred.transcriptionId,
                            source: "riffado",
                        }),
                    }),
                }),
            );
        });

        it("serializes enqueue behind an uncommitted Finish on another connection", async () => {
            const entered = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            const queue = passQueue.queueCorrectionPassInTx;
            const fence = vi
                .spyOn(passQueue, "queueCorrectionPassInTx")
                .mockImplementationOnce(async (...args) => {
                    const result = await queue(...args);
                    entered.resolve();
                    await release.promise;
                    return result;
                });
            const finishing = finish("riffado");
            try {
                await entered.promise;
                const enqueuing = enqueueSummaryJob(automatic);
                try {
                    await vi.waitFor(async () => {
                        const [wait] = await db.execute(
                            sql`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%"recordings"%'`,
                        );
                        expect(wait.waiting).toBeGreaterThan(0);
                    });
                } finally {
                    release.resolve();
                }
                expect(await finishing).toMatchObject({ correcting: true });
                expect(await enqueuing).toBeNull();
            } finally {
                release.resolve();
                fence.mockRestore();
            }
        });
        it.each([
            "review_pending_timeout",
            "review_finished_after_timeout",
        ])("carries legacy marker %s across binding", async (reason) => {
            const run = await readyLearn("riffado");
            await db.transaction((tx) =>
                updatePhaseInTx(tx, ITEM, "private", OWNER, "learn", {
                    state: "waiting",
                    reason,
                    inputs: {
                        contentId: run.transcriptionId,
                        contentRevision: 0,
                        contentSourceId: "riffado",
                    },
                    generation: 0,
                    at: new Date().toISOString(),
                }),
            );
            const access = await requireRecordingView(OWNER, ITEM, "private");
            expect(
                await finishReview(access, OWNER, {
                    runId: run.id,
                    quick: true,
                    source: "riffado",
                    versions: {},
                }),
            ).toMatchObject({ correcting: true });
            const facts = await gatherFacts(ITEM, "private", OWNER);
            expect(
                facts.phases.learn?.reviewTimeouts?.riffado.contentRevision,
            ).toBe(0);
            expect(facts.learnCorrectionInFlight).toBe(false);
            expect(await enqueueSummaryJob(automatic)).not.toBeNull();
        });
        it("ignores an active correction for a superseded revision", async () => {
            await finish("riffado");
            await db
                .update(transcriptions)
                .set({ revision: 1 })
                .where(eq(transcriptions.recordingId, ITEM));
            expect(
                (await gatherFacts(ITEM, "private", OWNER))
                    .learnCorrectionInFlight,
            ).toBe(false);
            expect(await enqueueSummaryJob(automatic)).not.toBeNull();
            await runSummary(await claimSummary());
            expect(generate).toHaveBeenCalledOnce();
        });
        it("rejects an expired claim before calling the correction provider", async () => {
            await finish("riffado");
            const [job] = await claimDueJobs(LEARN_CORRECT_JOB_KIND, 1);
            await db
                .update(asyncJobs)
                .set({
                    startedAt: new Date(
                        Date.now() - LEARN_CORRECT_TIMEOUT_MS - 1_000,
                    ),
                })
                .where(eq(asyncJobs.id, job.id));
            const provider = vi.spyOn(correction, "runCorrectionPass");
            try {
                await expect(
                    correctionPassJobHandler.run({
                        jobId: job.id,
                        claimToken: job.claimToken,
                        userId: job.userId,
                        attempt: job.attempts,
                        maxAttempts: job.maxAttempts,
                        payload: correctionPassJobHandler.parsePayload(
                            job.payload,
                        ),
                        signal: new AbortController().signal,
                        reportProgress: () => {},
                    }),
                ).rejects.toBeInstanceOf(JobTimeoutError);
                expect(provider).not.toHaveBeenCalled();
            } finally {
                provider.mockRestore();
            }
        });

        it("reconciles an outdated Learn marker that still names a terminal correction", async () => {
            await finish("riffado");
            const facts = await gatherFacts(ITEM, "private", OWNER);
            const learn = facts.phases.learn;
            if (!learn?.jobId) throw new Error("Missing correction binding");
            await db
                .update(asyncJobs)
                .set({ status: "failed" })
                .where(eq(asyncJobs.id, learn.jobId));
            await db
                .update(itemProcessing)
                .set({
                    phases: {
                        ...facts.phases,
                        learn: {
                            ...learn,
                            state: "outdated",
                            reason: "content_changed",
                            generation: learn.generation + 1,
                        },
                    },
                })
                .where(eq(itemProcessing.itemId, ITEM));
            expect(await reconcilePipelineSteps()).toBeGreaterThan(0);
            expect(
                (await gatherFacts(ITEM, "private", OWNER)).phases.learn?.jobId,
            ).toBeUndefined();
        });

        it("lets an overdue queued pass run after the summary is unblocked", async () => {
            await finish("riffado");
            await db
                .update(asyncJobs)
                .set({
                    createdAt: new Date(
                        Date.now() - LEARN_CORRECT_TIMEOUT_MS - 1000,
                    ),
                })
                .where(eq(asyncJobs.kind, LEARN_CORRECT_JOB_KIND));
            await db
                .delete(asyncJobs)
                .where(eq(asyncJobs.kind, "pipeline.advance"));
            expect(await reconcilePipelineSteps()).toBeGreaterThan(0);
            expect(
                await db
                    .select()
                    .from(asyncJobs)
                    .where(eq(asyncJobs.kind, "pipeline.advance")),
            ).toHaveLength(1);
            expect(await enqueueSummaryJob(automatic)).not.toBeNull();
            const [job] = await claimDueJobs(LEARN_CORRECT_JOB_KIND, 1);
            const provider = vi
                .spyOn(correction, "runCorrectionPass")
                .mockResolvedValue({
                    fixes: [],
                    calls: 1,
                    windows: 1,
                    repairs: 0,
                    failedWindows: 0,
                });
            try {
                if (await prepareClaimedPipelineJob(job.id, job.claimToken)) {
                    await correctionPassJobHandler
                        .run({
                            jobId: job.id,
                            claimToken: job.claimToken,
                            userId: job.userId,
                            attempt: job.attempts,
                            maxAttempts: job.maxAttempts,
                            payload: correctionPassJobHandler.parsePayload(
                                job.payload,
                            ),
                            signal: new AbortController().signal,
                            reportProgress: () => {},
                        })
                        .catch(() => undefined);
                }
                expect(provider).toHaveBeenCalledOnce();
                const [pass] = await db
                    .select()
                    .from(transcriptCorrectionPasses);
                expect(pass.status).toBe("finished");
            } finally {
                provider.mockRestore();
            }
        });

        it("Round 2: duplicate enqueue incurs a single debit", async () => {
            await readyLearn("riffado");
            await db.delete(apiRateLimitBuckets);
            await queueAutoSummary(OWNER, ITEM, null, { strict: true });
            await queueAutoSummary(OWNER, ITEM, null, { strict: true });
            const [bucket] = await db.select().from(apiRateLimitBuckets);
            expect({
                jobs: (await summaries()).length,
                debits: bucket.count,
            }).toEqual({ jobs: 1, debits: 1 });
        });
        it.each([
            false,
            true,
        ])("Round 2: erasing Learn cancels a correction (legacy claimed job: %s)", async (legacy) => {
            await finish("riffado", true);
            if (legacy) {
                await db
                    .update(asyncJobs)
                    .set({ subjectId: ITEM })
                    .where(eq(asyncJobs.kind, LEARN_CORRECT_JOB_KIND));
                await claimDueJobs(LEARN_CORRECT_JOB_KIND, 1);
            }
            await erase.eraseLearnResults(OWNER, ITEM);
            const [job] = await db
                .select()
                .from(asyncJobs)
                .where(eq(asyncJobs.kind, LEARN_CORRECT_JOB_KIND));
            const [pass] = await db.select().from(transcriptCorrectionPasses);
            expect(job).toMatchObject({ status: "failed", claimToken: null });
            expect(pass).toMatchObject({
                status: "cancelled",
                learnRunId: null,
            });
        });
        it("Round 2: finishing a nonpreferred source only releases the reviewed input", async () => {
            const profile = defaultProfileSettings("audio");
            profile.steps.learn.automatic = true;
            profile.steps.learn.correctAfterLearn = false;
            profile.steps.trim.automatic = false;
            profile.steps.summary.automatic = true;
            await db
                .update(processingProfileRevisions)
                .set({ settings: encryptText(JSON.stringify(profile)) });
            const preferred = await readyLearn("riffado");
            await db.delete(learnRuns).where(eq(learnRuns.id, preferred.id));
            await finish("plaud", true);
            const facts = await gatherFacts(ITEM, "private", OWNER);
            const actions = planAdvance(facts).actions.map((a) => a.type);
            expect(facts.phases.learn).toMatchObject({
                inputs: { contentSourceId: "plaud" },
                reason: "released",
            });
            expect(facts.preferredLearnFinished).toBe(false);
            expect(actions).toContain("startAutoLearn");
        });
        it("Round 2: a current-release job subject is still admitted, blocks and settles", async () => {
            await finish("riffado", true);
            await db
                .update(asyncJobs)
                .set({ subjectId: ITEM })
                .where(eq(asyncJobs.kind, LEARN_CORRECT_JOB_KIND));
            expect(await enqueueSummaryJob(automatic)).toBeNull();
            const [job] = await claimDueJobs(LEARN_CORRECT_JOB_KIND, 1);
            expect(
                await prepareClaimedPipelineJob(job.id, job.claimToken),
            ).toBe(true);
            await db.transaction((tx) =>
                settleTerminalJobInTx(tx, {
                    jobId: job.id,
                    claimToken: job.claimToken,
                    status: "failed",
                    code: "cancelled",
                }),
            );
            expect(await enqueueSummaryJob(automatic)).toBeTruthy();
        });
        it("Round 2: admission renders with the one free pool connection", async () => {
            await readyLearn("riffado");
            await enqueueSummaryJob(automatic);
            const job = await claimSummary();
            const client = postgres(database.url, { max: 1 });
            testState.learnFinishDb.current = drizzle(client, { schema });
            const run = runSummary(job).then(
                () => "finished",
                () => "closed",
            );
            try {
                const outcome = await Promise.race([
                    run,
                    new Promise((r) =>
                        setTimeout(() => r("waiting for connection"), 3000),
                    ),
                ]);
                expect(outcome).toBe("finished");
            } finally {
                testState.learnFinishDb.current = database.db;
                await client.end({ timeout: 0 });
                await run;
            }
        });
        it("Round 2: sweep paginates a fractional timestamp without repeating the held row", async () => {
            await finish("riffado", true);
            await database.sql`update chatter_items set summary_due_at = date_trunc('second', now() + interval '1 hour') + interval '123456 microseconds' where id = ${ITEM}`;
            const [recording] = await db.select().from(schema.recordings);
            const later = "later-item";
            await insertRecordings(db, {
                ...recording,
                id: later,
                plaudFileId: later,
                filename: encryptText("Later recording"),
                startTime: new Date(),
            });
            await db
                .update(chatterItems)
                .set({ summaryDueAt: new Date(Date.now() + 2 * 60 * 60_000) })
                .where(eq(chatterItems.id, later));
            const progress = {};
            const sweep = sweepAutoLearnHolds(new Date(), 1, progress);
            try {
                expect(
                    await Promise.race([
                        sweep,
                        new Promise((r) =>
                            setTimeout(() => r("still scanning"), 700),
                        ),
                    ]),
                ).toBe(0);
                expect(await sweepAutoLearnHolds(new Date(), 1, progress)).toBe(
                    1,
                );
                const [hold] = await db
                    .select({ dueAt: chatterItems.summaryDueAt })
                    .from(chatterItems)
                    .where(eq(chatterItems.id, ITEM));
                expect(hold.dueAt).not.toBeNull();
            } finally {
                await db
                    .update(chatterItems)
                    .set({ summaryDueAt: null })
                    .where(eq(chatterItems.id, ITEM));
                await sweep;
            }
        });

        it("Round 2: committed correction keeps its successful outcome after a lost completion", async () => {
            const profile = defaultProfileSettings("audio");
            profile.steps.learn.automatic = true;
            profile.steps.learn.correctAfterLearn = true;
            profile.steps.trim.automatic = false;
            await db
                .update(processingProfileRevisions)
                .set({ settings: encryptText(JSON.stringify(profile)) });
            await finish("riffado", true);
            const stub = vi
                .spyOn(correction, "runCorrectionPass")
                .mockResolvedValue({
                    fixes: [],
                    calls: 1,
                    repairs: 0,
                    windows: 1,
                    failedWindows: 0,
                });
            const run = async (
                job: Awaited<ReturnType<typeof claimDueJobs>>[number],
            ) => {
                expect(
                    await prepareClaimedPipelineJob(job.id, job.claimToken),
                ).toBe(true);
                return correctionPassJobHandler.run({
                    jobId: job.id,
                    userId: job.userId,
                    claimToken: job.claimToken,
                    attempt: job.attempts,
                    maxAttempts: job.maxAttempts,
                    payload: correctionPassJobHandler.parsePayload(job.payload),
                    signal: new AbortController().signal,
                    reportProgress: vi.fn(),
                });
            };
            try {
                const [first] = await claimDueJobs(LEARN_CORRECT_JOB_KIND, 1);
                expect(await run(first)).toMatchObject({
                    outcome: { kind: "done" },
                });
                await db
                    .update(asyncJobs)
                    .set({ heartbeatAt: new Date(0) })
                    .where(eq(asyncJobs.id, first.id));
                await reclaimStaleJobs(60000);
                const [again] = await claimDueJobs(LEARN_CORRECT_JOB_KIND, 1);
                const result = await run(again);
                await completeJob({
                    jobId: again.id,
                    claimToken: again.claimToken,
                    result: result ?? undefined,
                });
                const facts = await gatherFacts(ITEM, "private", OWNER);
                const actions = planAdvance(facts).actions.map((a) => a.type);
                expect({
                    state: facts.phases.learn?.state,
                    reason: facts.phases.learn?.reason,
                    restarts: actions.includes("startAutoLearn"),
                    calls: stub.mock.calls.length,
                }).toEqual({
                    state: "done",
                    reason: "correction_finished",
                    restarts: false,
                    calls: 1,
                });
            } finally {
                stub.mockRestore();
            }
        });

        it.each([
            false,
            true,
        ])("Round 3: a locked elapsed wait leaves another item eligible (same owner: %s)", async (sameOwner) => {
            await finish("riffado", true);
            const other = sameOwner ? OWNER : "second-owner",
                item = "second-item";
            if (!sameOwner)
                await db
                    .insert(schema.users)
                    .values({ id: other, email: "second@example.test" });
            const [rec] = await db.select().from(schema.recordings);
            await insertRecordings(db, {
                ...rec,
                id: item,
                userId: other,
                filename: encryptText("Second"),
                startTime: new Date(),
                plaudFileId: "second",
            });
            const [tr] = await db.select().from(transcriptions);
            const [t2] = await db
                .insert(transcriptions)
                .values({
                    ...tr,
                    id: "second-transcript",
                    recordingId: item,
                    userId: other,
                })
                .returning();
            await db.insert(itemProcessing).values({
                itemId: item,
                userId: other,
                view: "private",
                phases: {},
            });
            const [firstRun] = await db.select().from(learnRuns);
            const [otherRun] = await db
                .insert(learnRuns)
                .values({
                    ...firstRun,
                    id: "second-run",
                    itemId: item,
                    userId: other,
                    actorUserId: other,
                    scopeUserId: other,
                    transcriptionId: t2.id,
                    profileRevisionId: null,
                })
                .returning();
            const [pass] = await db.select().from(transcriptCorrectionPasses);
            const [p2] = await db
                .insert(transcriptCorrectionPasses)
                .values({
                    ...pass,
                    id: "second-pass",
                    learnRunId: otherRun.id,
                    userId: other,
                    actorUserId: other,
                    scopeUserId: other,
                    transcriptionId: t2.id,
                    recordingId: item,
                })
                .returning();
            await db
                .update(asyncJobs)
                .set({
                    createdAt: new Date(
                        Date.now() - LEARN_CORRECT_TIMEOUT_MS - 30000,
                    ),
                })
                .where(eq(asyncJobs.kind, LEARN_CORRECT_JOB_KIND));
            await db.insert(asyncJobs).values({
                kind: LEARN_CORRECT_JOB_KIND,
                subjectId: item,
                userId: other,
                payload: { passId: p2.id },
                createdAt: new Date(
                    Date.now() - LEARN_CORRECT_TIMEOUT_MS - 10000,
                ),
            });
            const locked = Promise.withResolvers<void>(),
                release = Promise.withResolvers<void>();
            const ownerTx = db.transaction(async (tx) => {
                await tx
                    .select()
                    .from(itemProcessing)
                    .where(eq(itemProcessing.itemId, ITEM))
                    .for("update");
                locked.resolve();
                await release.promise;
            });
            await locked.promise;
            try {
                for (let i = 0; i < 2; i++) await reconcilePipelineSteps(1, 1);
                const [j] = await db
                    .select()
                    .from(asyncJobs)
                    .where(
                        and(
                            eq(asyncJobs.kind, LEARN_CORRECT_JOB_KIND),
                            eq(asyncJobs.subjectId, item),
                        ),
                    );
                expect(j.payload.summaryWaitElapsed).toBe(true);
            } finally {
                release.resolve();
                await ownerTx;
            }
        });

        async function claimCorrectionWithOutdatedBinding() {
            const old = await readyLearn("plaud");
            await finishExisting(old, "plaud");
            await readyLearn("riffado");
            const [processing] = await db.select().from(itemProcessing);
            const learn = processing.phases.learn;
            if (!learn) throw new Error("Missing Learn binding");
            const [job] = await db
                .update(asyncJobs)
                .set({ subjectId: ITEM })
                .where(eq(asyncJobs.kind, LEARN_CORRECT_JOB_KIND))
                .returning();
            await db.update(itemProcessing).set({
                phases: {
                    ...processing.phases,
                    learn: {
                        ...learn,
                        state: "outdated",
                        reason: "content_changed",
                        jobId: job.id,
                        generation: learn.generation + 1,
                    },
                },
            });
            const [claim] = await claimDueJobs(LEARN_CORRECT_JOB_KIND, 1);
            return claim;
        }

        it("Round 2: a valid correction survives an old outdated binding written before upgrade", async () => {
            const claim = await claimCorrectionWithOutdatedBinding();
            const admitted = await prepareClaimedPipelineJob(
                claim.id,
                claim.claimToken,
            );
            const [pass] = await db.select().from(transcriptCorrectionPasses);
            const [after] = await db
                .select()
                .from(asyncJobs)
                .where(eq(asyncJobs.id, claim.id));
            expect({ admitted, pass: pass.status, job: after.status }).toEqual({
                admitted: true,
                pass: "queued",
                job: "processing",
            });
        });

        it.each([
            "cancelled",
            "superseded",
        ] as const)("settles a stale correction claim when the pass becomes %s before the recording lock", async (status) => {
            const job = await claimCorrectionWithOutdatedBinding();
            const payload = correctionPassJobHandler.parsePayload(job.payload);
            const lockRecording = trimState.lockTrimRecording;
            const interleave = vi
                .spyOn(trimState, "lockTrimRecording")
                .mockImplementationOnce(async (...args) => {
                    await db.transaction(async (other) => {
                        await lockRecording(other, OWNER, ITEM);
                        await other
                            .update(transcriptCorrectionPasses)
                            .set({ status })
                            .where(
                                eq(
                                    transcriptCorrectionPasses.id,
                                    payload.passId,
                                ),
                            );
                    });
                    return lockRecording(...args);
                });
            const provider = vi
                .spyOn(correction, "runCorrectionPass")
                .mockResolvedValue({
                    fixes: [],
                    calls: 1,
                    repairs: 0,
                    windows: 1,
                    failedWindows: 0,
                });
            try {
                const admitted = await prepareClaimedPipelineJob(
                    job.id,
                    job.claimToken,
                );
                if (admitted)
                    await correctionPassJobHandler.run({
                        jobId: job.id,
                        claimToken: job.claimToken,
                        userId: job.userId,
                        attempt: job.attempts,
                        maxAttempts: job.maxAttempts,
                        payload,
                        signal: new AbortController().signal,
                        reportProgress: vi.fn(),
                    });
                expect(interleave).toHaveBeenCalledOnce();
                expect(provider).not.toHaveBeenCalled();
                expect(admitted).toBe(false);
                const [settled] = await db
                    .select()
                    .from(asyncJobs)
                    .where(eq(asyncJobs.id, job.id));
                expect(settled).toMatchObject({
                    status: "failed",
                    errorCode: "superseded",
                    claimToken: null,
                });
                const [pass] = await db
                    .select()
                    .from(transcriptCorrectionPasses)
                    .where(eq(transcriptCorrectionPasses.id, payload.passId));
                expect(pass.status).toBe(status);
            } finally {
                interleave.mockRestore();
                provider.mockRestore();
            }
        });
        it.each([
            "withdrawal",
            "legacy withdrawal",
            "publication",
            "publication with finished Learn only",
            "publication after nonpreferred Finish",
            "scope change without cancellation",
        ] as const)("Round 3: %s fences a correction already at the provider", async (transition) => {
            const finishedOnly =
                transition === "publication with finished Learn only";
            const nonpreferred =
                transition === "publication after nonpreferred Finish";
            const publishing =
                transition === "publication" || finishedOnly || nonpreferred;
            const outward =
                publishing ||
                transition === "scope change without cancellation";
            const profile = defaultProfileSettings("audio");
            profile.steps.summary.automatic = false;
            profile.steps.learn.automatic = false;
            profile.steps.learn.correctAfterLearn = true;
            await db
                .update(processingProfileRevisions)
                .set({ settings: encryptText(JSON.stringify(profile)) });
            const org = outward ? await ensureOrgAccount() : await share();
            if (!org) throw new Error("Missing Organization account");
            if (finishedOnly) {
                const run = await readyLearn("riffado");
                await db
                    .update(learnRuns)
                    .set({
                        inputs: {
                            contentId: run.transcriptionId,
                            contentRevision: run.transcriptRevision,
                            contentSourceId: "riffado",
                        },
                    })
                    .where(eq(learnRuns.id, run.id));
                const access = await requireRecordingView(
                    OWNER,
                    ITEM,
                    "private",
                );
                expect(
                    await finishReview(access, OWNER, {
                        runId: run.id,
                        source: "riffado",
                    }),
                ).toMatchObject({ correcting: true });
            } else {
                expect(
                    await finish(
                        nonpreferred ? "plaud" : "riffado",
                        false,
                        outward ? undefined : org,
                    ),
                ).toMatchObject({ correcting: true });
            }
            if (nonpreferred) {
                const preferred = await readyLearn("riffado");
                await db
                    .update(learnRuns)
                    .set({ status: "cancelled" })
                    .where(eq(learnRuns.id, preferred.id));
            }
            const other =
                outward && !finishedOnly && !nonpreferred
                    ? await readyLearn("plaud")
                    : undefined;
            if (transition === "legacy withdrawal")
                await db
                    .update(asyncJobs)
                    .set({ subjectId: `org:${ITEM}` })
                    .where(eq(asyncJobs.kind, LEARN_CORRECT_JOB_KIND));
            const [job] = await claimDueJobs(LEARN_CORRECT_JOB_KIND, 1);
            expect(
                await prepareClaimedPipelineJob(job.id, job.claimToken, org),
            ).toBe(true);
            const provider = vi
                .spyOn(correction, "runCorrectionPass")
                .mockImplementationOnce(async () => {
                    if (finishedOnly || nonpreferred) {
                        expect(
                            await db
                                .select()
                                .from(learnRuns)
                                .where(
                                    and(
                                        eq(learnRuns.itemId, ITEM),
                                        eq(learnRuns.userId, OWNER),
                                        eq(learnRuns.view, "private"),
                                        inArray(learnRuns.status, [
                                            "queued",
                                            "running",
                                            "ready",
                                        ]),
                                    ),
                                ),
                        ).toHaveLength(0);
                    }
                    if (outward) {
                        const [folder] = await db
                            .select({ id: recordingFolders.id })
                            .from(recordingFolders)
                            .where(eq(recordingFolders.userId, org));
                        if (publishing) {
                            await db.transaction(async (tx) => {
                                await lockOrgPeople(tx);
                                await lockItemForFolderMutation(
                                    tx,
                                    ITEM,
                                    OWNER,
                                );
                                await tx
                                    .insert(recordingFolderAssignments)
                                    .values({
                                        itemId: ITEM,
                                        userId: OWNER,
                                        folderId: folder.id,
                                    });
                                await publishKnowledgeInTx(tx, {
                                    recordingId: ITEM,
                                    ownerUserId: OWNER,
                                    orgUserId: org,
                                });
                            });
                        } else {
                            await db.insert(recordingFolderAssignments).values({
                                itemId: ITEM,
                                userId: OWNER,
                                folderId: folder.id,
                            });
                        }
                    } else {
                        expect(
                            await unshareRecordingWithOutcome(OWNER, ITEM, {
                                withdraw: true,
                            }),
                        ).toBe(true);
                    }
                    return {
                        fixes: [
                            {
                                turn: 0,
                                heard: "sentence",
                                replacement: "phrase",
                                context: "",
                                target: null,
                            },
                        ],
                        calls: 1,
                        repairs: 0,
                        windows: 1,
                        failedWindows: 0,
                    };
                });
            try {
                const result = await correctionPassJobHandler
                    .run({
                        jobId: job.id,
                        userId: job.userId,
                        claimToken: job.claimToken,
                        attempt: job.attempts,
                        maxAttempts: job.maxAttempts,
                        payload: correctionPassJobHandler.parsePayload(
                            job.payload,
                        ),
                        signal: new AbortController().signal,
                        reportProgress: () => {},
                    })
                    .catch((error: unknown) => {
                        if (!(error instanceof JobAbortedError)) throw error;
                    });
                expect(provider).toHaveBeenCalledOnce();
                expect(
                    await db.select().from(schema.transcriptCorrections),
                ).toHaveLength(0);
                if (
                    nonpreferred ||
                    transition === "scope change without cancellation"
                ) {
                    expect(result).toMatchObject({
                        status: "cancelled",
                        written: 0,
                    });
                    await completeJob({
                        jobId: job.id,
                        claimToken: job.claimToken,
                        result: result ?? undefined,
                    });
                } else {
                    const [settled] = await db
                        .select()
                        .from(asyncJobs)
                        .where(eq(asyncJobs.id, job.id));
                    expect(settled).toMatchObject({
                        status: "failed",
                        claimToken: null,
                    });
                }
                const [pass] = await db
                    .select()
                    .from(transcriptCorrectionPasses);
                expect(pass.status).toBe("cancelled");
                if (transition === "publication" && other) {
                    const [run] = await db
                        .select()
                        .from(learnRuns)
                        .where(eq(learnRuns.id, other.id));
                    expect(run.status).toBe("cancelled");
                }
            } finally {
                provider.mockRestore();
            }
        });

        it("Round 3: sweep after interrupted Finish on a nonpreferred source only releases the reviewed input", async () => {
            const profile = defaultProfileSettings("audio");
            profile.steps.learn.automatic = true;
            profile.steps.learn.correctAfterLearn = false;
            profile.steps.trim.automatic = false;
            profile.steps.summary.automatic = true;
            await db
                .update(processingProfileRevisions)
                .set({ settings: encryptText(JSON.stringify(profile)) });
            const preferred = await readyLearn("riffado");
            await db.delete(learnRuns).where(eq(learnRuns.id, preferred.id));
            await db
                .update(chatterItems)
                .set({ summaryDueAt: new Date(Date.now() + 3600000) })
                .where(eq(chatterItems.id, ITEM));
            const release = vi
                .spyOn(holds, "releaseAutoLearnHold")
                .mockResolvedValueOnce(false);
            try {
                await finish("plaud", true);
            } finally {
                release.mockRestore();
            }
            expect(await sweepAutoLearnHolds()).toBe(1);
            const facts = await gatherFacts(ITEM, "private", OWNER);
            const actions = planAdvance(facts).actions.map((a) => a.type);
            expect(facts.summaryDueAt).toBeNull();
            expect(facts.phases.learn).toMatchObject({
                reason: "released",
                inputs: { contentSourceId: "plaud" },
            });
            expect(facts.preferredLearnFinished).toBe(false);
            expect(actions).toContain("startAutoLearn");
        });

        it.each([
            "recording",
            "processing",
        ] as const)("the hold sweep revisits a locked %s row without delaying another owner", async (row) => {
            const [rec] = await db
                .select()
                .from(schema.recordings)
                .where(eq(schema.recordings.id, ITEM));
            const second = "another-recording";
            const secondOwner = "another-owner";
            await db
                .insert(schema.users)
                .values({ id: secondOwner, email: "another@example.test" });
            await insertRecordings(db, {
                ...rec,
                id: second,
                userId: secondOwner,
                filename: encryptText("Next"),
                startTime: new Date(),
                plaudFileId: "another",
            });
            await setLearnHold(new Date(Date.now() - 120_000));
            await db
                .update(chatterItems)
                .set({ summaryDueAt: new Date(Date.now() - 60_000) })
                .where(eq(chatterItems.id, second));
            const locked = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            const lock = db.transaction(async (tx) => {
                const rows =
                    row === "recording"
                        ? await tx
                              .select({ id: schema.recordings.id })
                              .from(schema.recordings)
                              .where(eq(schema.recordings.id, ITEM))
                              .for("update")
                        : await tx
                              .select({ id: itemProcessing.itemId })
                              .from(itemProcessing)
                              .where(
                                  and(
                                      eq(itemProcessing.itemId, ITEM),
                                      eq(itemProcessing.userId, OWNER),
                                      eq(itemProcessing.view, "private"),
                                  ),
                              )
                              .for("update");
                locked.resolve();
                await release.promise;
                expect(rows).toHaveLength(1);
            });
            await locked.promise;
            const progress = {};
            const now = new Date();
            const sweep = sweepAutoLearnHolds(now, 2, progress);
            const timeout = Promise.withResolvers<string>();
            const timer = setTimeout(
                () => timeout.resolve("waiting for lock"),
                3000,
            );
            try {
                expect(await Promise.race([sweep, timeout.promise])).toBe(1);
                const [other] = await db
                    .select()
                    .from(chatterItems)
                    .where(eq(chatterItems.id, second));
                expect(other.summaryDueAt).toBeNull();
                const [first] = await db
                    .select()
                    .from(chatterItems)
                    .where(eq(chatterItems.id, ITEM));
                expect(first.summaryDueAt).not.toBeNull();
            } finally {
                clearTimeout(timer);
                release.resolve();
                await lock;
                await sweep;
            }
            expect(await sweepAutoLearnHolds(now, 2, progress)).toBe(0);
            expect(await sweepAutoLearnHolds(now, 2, progress)).toBe(1);
            const [first] = await db
                .select()
                .from(chatterItems)
                .where(eq(chatterItems.id, ITEM));
            expect(first.summaryDueAt).toBeNull();
        });
    },
);
