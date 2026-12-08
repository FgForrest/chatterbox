import { and, eq } from "drizzle-orm";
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
    claimDueJobs,
    completeJob,
    failJobAttempt,
    prepareClaimedPipelineJob,
} from "@/db/queries/async-jobs";
import { reconcilePipelineSteps } from "@/db/queries/pipeline-reconciler";
import {
    apiCredentials,
    asyncJobs,
    chatterItems,
    itemProcessing,
    learnRuns,
    processingProfileRevisions,
} from "@/db/schema";
import { encrypt } from "@/lib/encryption";
import { encryptText } from "@/lib/encryption/fields";
import {
    releaseAutoLearnHold,
    startAutomaticLearn,
    sweepAutoLearnHolds,
} from "@/lib/learn/auto-learn";
import {
    failLearnRunAfterTerminalJob,
    LEARN_JOB_KIND,
} from "@/lib/learn/learn-job";
import { learnJobHandler } from "@/lib/learn/learn-job-handler";
import { finishReview, skipFailedLearn } from "@/lib/learn/review";
import { pipelineAdvanceJobHandler } from "@/lib/pipeline/advance-job";
import { defaultProfileSettings } from "@/lib/profiles/settings";
import { requireRecordingView } from "@/lib/sharing/access";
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

const url = getTestDatabaseUrl();

(url ? describe : describe.skip)(
    "#506 quick finish preserves another source hold",
    () => {
        let database: TestPostgresDatabase;

        beforeAll(async () => {
            database = await createMigratedTestDatabase(
                url ?? "",
                "learn_finish_506",
            );
            testState.learnFinishDb.current = database.db;
        }, 120000);

        afterAll(async () => {
            testState.learnFinishDb.current = undefined;
            await database?.dispose();
        });

        beforeEach(async () => {
            await seedLearnFinish(false);
        });

        it.each([
            true,
            false,
        ])("releases the hold only after the last ready source finishes (second source: %s)", async (twoSources) => {
            const riffado = await readyLearn("riffado");
            const plaud = twoSources ? await readyLearn("plaud") : null;
            const dueAt = new Date(Date.now() + 60_000);
            await setLearnHold(dueAt);
            const access = await requireRecordingView(OWNER, ITEM, "private");
            expect(
                await finishReview(access, OWNER, {
                    versions: {},
                    runId: riffado.id,
                    source: "riffado",
                    quick: true,
                }),
            ).toMatchObject({ correcting: false, status: "finished" });

            const held = async () =>
                (
                    await database.db
                        .select({ dueAt: chatterItems.summaryDueAt })
                        .from(chatterItems)
                        .where(eq(chatterItems.id, ITEM))
                )[0].dueAt;
            const phase = async () =>
                (
                    await database.db
                        .select({ phases: itemProcessing.phases })
                        .from(itemProcessing)
                        .where(eq(itemProcessing.itemId, ITEM))
                )[0].phases.learn;

            if (plaud) {
                expect(await held()).toEqual(dueAt);
                expect((await phase())?.reason).not.toBe("released");
                expect(
                    (
                        await database.db
                            .select({ status: learnRuns.status })
                            .from(learnRuns)
                            .where(eq(learnRuns.id, plaud.id))
                    )[0].status,
                ).toBe("ready");
                await finishReview(access, OWNER, {
                    versions: {},
                    runId: plaud.id,
                    source: "plaud",
                    quick: true,
                });
            }
            expect(await held()).toBeNull();
            expect(await phase()).toMatchObject({
                state: "done",
                reason: "released",
                inputs: { contentId: (plaud ?? riffado).transcriptionId },
            });
        });

        it.each([
            "attempts exhausted",
            "dead job",
            "cancelled",
            "superseded",
            "found nothing",
            "owner skipped",
            "no run",
        ] as const)("releases without repeating automatic Learn (%s)", async (scenario) => {
            const db = database.db;
            const profile = defaultProfileSettings("audio");
            profile.steps.trim.automatic = false;
            profile.steps.learn.automatic = true;
            profile.steps.learn.correctAfterLearn = false;
            profile.steps.summary.automatic = true;
            profile.steps.title.automatic = false;
            profile.steps.topics.automatic = false;
            await db.update(processingProfileRevisions).set({
                settings: encryptText(JSON.stringify(profile)),
            });
            await db.insert(apiCredentials).values({
                userId: OWNER,
                provider: "openai",
                apiKey: encrypt("test-key"),
                defaultModel: "gpt-4o-mini",
                isDefaultEnhancement: true,
            });
            const placeholder = await readyLearn("riffado");
            await db.delete(learnRuns).where(eq(learnRuns.id, placeholder.id));

            async function settleLearn(
                job: Awaited<ReturnType<typeof claimDueJobs>>[number],
                ending: Exclude<typeof scenario, "no run">,
            ) {
                const payload = learnJobHandler.parsePayload(job.payload);
                if (ending === "dead job") {
                    await db.delete(asyncJobs).where(eq(asyncJobs.id, job.id));
                    expect(await sweepAutoLearnHolds()).toBe(1);
                    return;
                }
                expect(
                    await prepareClaimedPipelineJob(job.id, job.claimToken),
                ).toBe(true);
                if (
                    ending === "attempts exhausted" ||
                    ending === "owner skipped"
                ) {
                    expect(
                        await failJobAttempt({
                            jobId: job.id,
                            claimToken: job.claimToken,
                            retryable: true,
                            delayMs: 0,
                            code: "TEST_FAILURE",
                            message: "Test provider failed",
                        }),
                    ).toMatchObject({ status: "failed" });
                    if (ending === "attempts exhausted") {
                        await learnJobHandler.onTerminalFailure?.({
                            jobId: job.id,
                            userId: OWNER,
                            payload,
                            errorCode: "TEST_FAILURE",
                        });
                    } else {
                        await failLearnRunAfterTerminalJob(
                            payload.runId,
                            OWNER,
                            "TEST_FAILURE",
                        );
                        await skipFailedLearn(
                            await requireRecordingView(OWNER, ITEM, "private"),
                            OWNER,
                            payload.runId,
                        );
                    }
                    return;
                }

                const foundNothing = ending === "found nothing";
                await db
                    .update(learnRuns)
                    .set({
                        status: foundNothing ? "finished" : ending,
                        finishedAt: new Date(),
                        ...(foundNothing ? { stats: { items: 0 } } : {}),
                    })
                    .where(eq(learnRuns.id, payload.runId));
                if (foundNothing) {
                    expect(await releaseAutoLearnHold(ITEM)).toBe(true);
                    await completeJob({
                        jobId: job.id,
                        claimToken: job.claimToken,
                        result: {
                            outcome: { kind: "done", reason: "released" },
                        },
                    });
                    return;
                }
                const result = await learnJobHandler.run({
                    jobId: job.id,
                    claimToken: job.claimToken,
                    userId: OWNER,
                    attempt: job.attempts,
                    maxAttempts: job.maxAttempts,
                    payload,
                    signal: new AbortController().signal,
                    reportProgress: vi.fn(),
                });
                await completeJob({
                    jobId: job.id,
                    claimToken: job.claimToken,
                    result: result ?? undefined,
                });
            }

            async function claimLearn() {
                await db
                    .update(asyncJobs)
                    .set({ maxAttempts: 1 })
                    .where(
                        and(
                            eq(asyncJobs.userId, OWNER),
                            eq(asyncJobs.kind, LEARN_JOB_KIND),
                            eq(asyncJobs.status, "pending"),
                        ),
                    );
                const [job] = await claimDueJobs(LEARN_JOB_KIND, 1);
                return job;
            }

            if (scenario === "no run") {
                await setLearnHold(new Date(Date.now() + 60_000));
                expect(await releaseAutoLearnHold(ITEM)).toBe(true);
            } else {
                expect(
                    await startAutomaticLearn({
                        userId: OWNER,
                        itemId: ITEM,
                        source: "riffado",
                        timed: true,
                    }),
                ).toEqual({ status: "started" });
                const first = await claimLearn();
                expect(first).toBeDefined();
                await settleLearn(first, scenario);
            }

            let additionalRuns = 0;
            let quiet = false;
            for (let pass = 0; pass < 5; pass++) {
                await reconcilePipelineSteps();
                const [advance] = await claimDueJobs("pipeline.advance", 1);
                if (advance) {
                    const result = await pipelineAdvanceJobHandler.run({
                        jobId: advance.id,
                        claimToken: advance.claimToken,
                        userId: OWNER,
                        attempt: advance.attempts,
                        maxAttempts: advance.maxAttempts,
                        payload: pipelineAdvanceJobHandler.parsePayload(
                            advance.payload,
                        ),
                        signal: new AbortController().signal,
                        reportProgress: vi.fn(),
                    });
                    await completeJob({
                        jobId: advance.id,
                        claimToken: advance.claimToken,
                        result: result ?? undefined,
                    });
                }
                const next = await claimLearn();
                if (next) {
                    const [run] = await db
                        .select()
                        .from(learnRuns)
                        .where(
                            eq(
                                learnRuns.id,
                                learnJobHandler.parsePayload(next.payload)
                                    .runId,
                            ),
                        );
                    expect(run).toMatchObject({
                        trigger: "auto",
                        transcriptionId: placeholder.transcriptionId,
                        transcriptRevision: 0,
                    });
                    additionalRuns++;
                    await settleLearn(
                        next,
                        scenario === "no run" ? "found nothing" : scenario,
                    );
                }
                if (!advance && !next) {
                    quiet = true;
                    break;
                }
            }

            const [summary] = await db
                .select({ id: asyncJobs.id })
                .from(asyncJobs)
                .where(
                    and(
                        eq(asyncJobs.userId, OWNER),
                        eq(asyncJobs.kind, "summary"),
                        eq(asyncJobs.subjectId, ITEM),
                    ),
                );
            const result = {
                scenario,
                additionalRuns,
                summaryQueued: Boolean(summary),
                quiet,
            };
            expect(result).toMatchObject({
                additionalRuns: 0,
                summaryQueued: true,
                quiet: true,
            });
            if (
                scenario === "cancelled" ||
                scenario === "superseded" ||
                scenario === "no run"
            ) {
                const [current] = await db
                    .select({ phases: itemProcessing.phases })
                    .from(itemProcessing)
                    .where(
                        and(
                            eq(itemProcessing.itemId, ITEM),
                            eq(itemProcessing.userId, OWNER),
                            eq(itemProcessing.view, "private"),
                        ),
                    );
                expect(current.phases.learn).toMatchObject({
                    state: "skipped",
                    reason: "released",
                    inputs: {
                        contentId: placeholder.transcriptionId,
                        contentRevision: 0,
                    },
                });
            }
        });
    },
);
