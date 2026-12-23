/**
 * The generic job worker.
 *
 * This is where the promise "unattended work is not lost when the container
 * restarts" is actually kept, so the cases below are mostly about failure:
 * a claim taken over mid-run, a handler that ignores its timeout, a payload
 * written by a different deploy, a job that has used its attempts. Each of
 * them has a wrong behaviour that looks fine in the happy path -- running a
 * job twice, holding a worker slot forever, retrying something that can never
 * succeed -- and none of them would show up in a test that only queues a job
 * and watches it finish.
 */

import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    type MockInstance,
    vi,
} from "vitest";

const { queries, housekeeping, storageSweep } = vi.hoisted(() => ({
    housekeeping: { runHousekeeping: vi.fn() },
    storageSweep: { runStorageDeletionSweep: vi.fn() },
    queries: {
        claimDueJobs: vi.fn(),
        completeJob: vi.fn(),
        deferJob: vi.fn(),
        failJobAttempt: vi.fn(),
        heartbeatJob: vi.fn(),
        prepareClaimedPipelineJob: vi.fn(),
        reclaimStaleJobs: vi.fn(),
        buryExhaustedStaleJobs: vi.fn(),
        releaseClaimedJobs: vi.fn(),
        countPendingJobs: vi.fn(),
    },
}));

vi.mock("@/db/queries/async-jobs", () => queries);
vi.mock("@/lib/jobs/housekeeping", () => housekeeping);
vi.mock("@/lib/jobs/storage-deletion-sweep", () => storageSweep);
vi.mock("@/lib/org/config", () => ({ getOrgUserId: async () => null }));

import { AppError, ErrorCode } from "@/lib/errors";
import { clearJobHandlers, registerJobHandler } from "@/lib/jobs/registry";
import { JobAbortedError, JobDeferredError } from "@/lib/jobs/retryable";
import type { JobHandler } from "@/lib/jobs/types";
import { InvalidJobPayloadError } from "@/lib/jobs/types";
import {
    __resetJobWorkerForTests,
    heldClaims,
    releaseInFlightJobs,
    tick,
    waitForIdle,
} from "@/lib/jobs/worker";

interface TestPayload {
    value?: string;
}

function testHandler(
    overrides: Partial<JobHandler<TestPayload>> = {},
): JobHandler<TestPayload> {
    return {
        kind: "test",
        concurrency: 1,
        maxAttempts: 3,
        timeoutMs: 5_000,
        parsePayload: (raw) => raw as TestPayload,
        run: async () => ({ ok: true }),
        ...overrides,
    };
}

/** A claimed row as `claimDueJobs` returns it. */
function claimed(overrides: Record<string, unknown> = {}) {
    return {
        id: "job-1",
        userId: "user-1",
        kind: "test",
        subjectId: "rec-1",
        payload: {},
        attempts: 1,
        maxAttempts: 3,
        claimToken: "token-1",
        ...overrides,
    };
}

/**
 * A handler whose runs all hang until released. Every started run is held, not
 * just the most recent, so a test that starts two and releases once does not
 * leave the first hanging forever.
 */
function heldJobs() {
    const resolvers: (() => void)[] = [];
    return {
        run: () =>
            new Promise<{ ok: true }>((resolve) => {
                resolvers.push(() => resolve({ ok: true }));
            }),
        releaseAll: () => {
            for (const resolve of resolvers.splice(0)) resolve();
        },
    };
}

/** Claim the given jobs once, then nothing on later ticks. */
function claimOnce(...jobs: ReturnType<typeof claimed>[]) {
    queries.claimDueJobs.mockResolvedValueOnce(jobs).mockResolvedValue([]);
}

async function runTick() {
    await tick();
    await waitForIdle();
}

describe("job worker", () => {
    let logged: MockInstance<typeof console.error>;

    beforeEach(() => {
        logged = vi.spyOn(console, "error").mockImplementation(() => {});
        vi.clearAllMocks();
        __resetJobWorkerForTests();
        clearJobHandlers();
        queries.claimDueJobs.mockResolvedValue([]);
        queries.reclaimStaleJobs.mockResolvedValue(0);
        queries.buryExhaustedStaleJobs.mockResolvedValue(0);
        housekeeping.runHousekeeping.mockResolvedValue({});
        storageSweep.runStorageDeletionSweep.mockResolvedValue({
            deleted: 0,
            more: false,
        });
        queries.heartbeatJob.mockResolvedValue(true);
        queries.prepareClaimedPipelineJob.mockResolvedValue(true);
        queries.completeJob.mockResolvedValue(true);
        queries.releaseClaimedJobs.mockResolvedValue(0);
        queries.countPendingJobs.mockResolvedValue(0);
        queries.failJobAttempt.mockResolvedValue({
            status: "pending",
            attempts: 1,
        });
    });

    afterEach(() => {
        logged.mockRestore();
        __resetJobWorkerForTests();
        clearJobHandlers();
    });

    it("runs a claimed job and records its result against the claim", async () => {
        registerJobHandler(
            testHandler({ run: async () => ({ provider: "openai" }) }),
        );
        claimOnce(claimed());

        await runTick();

        expect(queries.completeJob).toHaveBeenCalledWith({
            jobId: "job-1",
            claimToken: "token-1",
            result: { provider: "openai" },
        });
        expect(queries.failJobAttempt).not.toHaveBeenCalled();
    });

    it("retries a deadlocked completion without repeating paid work", async () => {
        const run = vi.fn().mockResolvedValue({ outcome: { kind: "done" } });
        const failure = vi.fn();
        registerJobHandler(testHandler({ run, onTerminalFailure: failure }));
        queries.completeJob
            .mockRejectedValueOnce(
                Object.assign(new Error("deadlock"), {
                    cause: { code: "40P01" },
                }),
            )
            .mockResolvedValue(true);
        claimOnce(claimed());
        await runTick();
        expect(run).toHaveBeenCalledOnce();
        expect(queries.completeJob).toHaveBeenCalledTimes(2);
        expect(queries.failJobAttempt).not.toHaveBeenCalled();
        expect(failure).not.toHaveBeenCalled();
    });

    it("bounds completion retries and keeps settlement errors out of handler failure handling", async () => {
        const run = vi.fn().mockResolvedValue({ outcome: { kind: "done" } });
        registerJobHandler(testHandler({ run }));
        queries.completeJob.mockRejectedValue(
            new Error("database unavailable"),
        );
        claimOnce(claimed());
        vi.useFakeTimers();
        try {
            const ticked = runTick();
            await vi.advanceTimersByTimeAsync(0);
            expect(queries.completeJob).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(499);
            expect(queries.completeJob).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(1);
            expect(queries.completeJob).toHaveBeenCalledTimes(2);
            await vi.advanceTimersByTimeAsync(1_999);
            expect(queries.completeJob).toHaveBeenCalledTimes(2);
            await vi.advanceTimersByTimeAsync(1);
            expect(queries.completeJob).toHaveBeenCalledTimes(3);
            await vi.advanceTimersByTimeAsync(4_999);
            expect(queries.completeJob).toHaveBeenCalledTimes(3);
            await vi.advanceTimersByTimeAsync(1);
            await ticked;
        } finally {
            vi.useRealTimers();
        }
        expect(run).toHaveBeenCalledOnce();
        expect(queries.completeJob).toHaveBeenCalledTimes(4);
        expect(queries.failJobAttempt).not.toHaveBeenCalled();
        expect(logged).toHaveBeenCalledExactlyOnceWith(
            "[job-worker] could not settle completed job job-1:",
            expect.any(Error),
        );
    });

    it("settles after a connection reset clears without repeating the handler", async () => {
        const run = vi.fn().mockResolvedValue({ outcome: { kind: "done" } });
        registerJobHandler(testHandler({ run }));
        queries.completeJob
            .mockRejectedValueOnce(new Error("connection reset"))
            .mockResolvedValue(true);
        claimOnce(claimed());
        vi.useFakeTimers();
        try {
            const ticked = runTick();
            await vi.advanceTimersByTimeAsync(499);
            expect(queries.completeJob).toHaveBeenCalledOnce();
            await vi.advanceTimersByTimeAsync(1);
            await ticked;
        } finally {
            vi.useRealTimers();
        }
        expect(run).toHaveBeenCalledOnce();
        expect(queries.completeJob).toHaveBeenCalledTimes(2);
        expect(queries.failJobAttempt).not.toHaveBeenCalled();
    });

    it("hands the handler the payload its own parser produced", async () => {
        const run = vi.fn().mockResolvedValue(undefined);
        registerJobHandler(
            testHandler({
                parsePayload: (raw) => ({ value: String(raw.value ?? "") }),
                run,
            }),
        );
        claimOnce(claimed({ payload: { value: 42 } }));

        await runTick();

        expect(run.mock.calls[0][0]).toMatchObject({
            jobId: "job-1",
            userId: "user-1",
            attempt: 1,
            maxAttempts: 3,
            payload: { value: "42" },
        });
    });

    it("requeues a retryable failure with a wait", async () => {
        registerJobHandler(
            testHandler({
                run: async () => {
                    throw new Error("fetch failed");
                },
            }),
        );
        claimOnce(claimed());

        await runTick();

        expect(queries.failJobAttempt).toHaveBeenCalledWith(
            expect.objectContaining({
                jobId: "job-1",
                claimToken: "token-1",
                retryable: true,
                delayMs: expect.any(Number),
            }),
        );
        expect(queries.failJobAttempt.mock.calls[0][0].delayMs).toBeGreaterThan(
            0,
        );
    });

    it("routes a typed failed outcome through the retry and terminal settlement path", async () => {
        registerJobHandler(
            testHandler({
                run: async () => ({
                    outcome: { kind: "failed", code: "lost", retryable: true },
                }),
            }),
        );
        claimOnce(claimed());
        await runTick();
        expect(queries.completeJob).not.toHaveBeenCalled();
        expect(queries.failJobAttempt).toHaveBeenCalledWith(
            expect.objectContaining({ code: "lost", retryable: true }),
        );
    });

    it("puts off a job that says it is not time yet, without a failure", async () => {
        queries.deferJob.mockResolvedValue(true);
        registerJobHandler(
            testHandler({
                run: async () => {
                    throw new JobDeferredError(90_000);
                },
            }),
        );
        claimOnce(claimed());

        await runTick();

        expect(queries.deferJob).toHaveBeenCalledWith({
            jobId: "job-1",
            claimToken: "token-1",
            delayMs: 90_000,
        });
        expect(queries.failJobAttempt).not.toHaveBeenCalled();
        expect(queries.completeJob).not.toHaveBeenCalled();
    });

    it("buries a failure that another attempt cannot fix", async () => {
        registerJobHandler(
            testHandler({
                run: async () => {
                    throw new AppError(
                        ErrorCode.AI_PROVIDER_NOT_CONFIGURED,
                        "No AI provider configured",
                        400,
                    );
                },
            }),
        );
        queries.failJobAttempt.mockResolvedValue({
            status: "failed",
            attempts: 1,
        });
        claimOnce(claimed());

        await runTick();

        // `retryable: false` is what stops the queue spending two more
        // multi-pass runs discovering the same missing configuration.
        expect(queries.failJobAttempt).toHaveBeenCalledWith(
            expect.objectContaining({ retryable: false }),
        );
    });

    it("stores the mapped message, not the raw one", async () => {
        registerJobHandler(
            testHandler({
                run: async () => {
                    throw new Error("connection to db://user:hunter2@h failed");
                },
            }),
        );
        claimOnce(claimed());

        await runTick();

        // The row is read back by the browser, so the message on it has to be
        // the safe one. The original still reaches the console.
        expect(queries.failJobAttempt.mock.calls[0][0].message).not.toContain(
            "hunter2",
        );
    });

    it("treats an unparseable payload as permanent", async () => {
        registerJobHandler(
            testHandler({
                parsePayload: () => {
                    throw new InvalidJobPayloadError("test", "no recordingId");
                },
                run: async () => ({ ok: true }),
            }),
        );
        claimOnce(claimed({ payload: { nonsense: true } }));

        await runTick();

        // A payload that does not parse now will not parse in thirty seconds.
        expect(queries.failJobAttempt).toHaveBeenCalledWith(
            expect.objectContaining({ retryable: false }),
        );
    });

    it("fails an attempt that runs past its handler's ceiling", async () => {
        let aborted = false;
        registerJobHandler(
            testHandler({
                timeoutMs: 10,
                run: async ({ signal }) => {
                    signal.addEventListener("abort", () => {
                        aborted = true;
                    });
                    // Deliberately ignores the signal, as a wedged provider
                    // call would: the worker must not depend on cooperation
                    // to get its slot back.
                    await new Promise((resolve) => setTimeout(resolve, 5_000));
                    return { ok: true };
                },
            }),
        );
        claimOnce(claimed());

        await runTick();

        expect(aborted).toBe(true);
        expect(queries.completeJob).not.toHaveBeenCalled();
        expect(queries.failJobAttempt).toHaveBeenCalledWith(
            // A timeout is usually a provider that stopped answering, so it
            // gets another go rather than being buried.
            expect.objectContaining({ retryable: true }),
        );
    });

    it("abandons a job whose claim was taken over mid-run", async () => {
        // `heartbeatJob` returning false is the queue saying "this is not
        // yours any more". Continuing would mean two workers running the same
        // job, which for a summary means paying twice.
        queries.heartbeatJob.mockResolvedValue(false);
        registerJobHandler(
            testHandler({
                // Comfortably past the heartbeat interval, so the reason the
                // run ends is the lost claim and not its own time limit.
                timeoutMs: 120_000,
                run: async ({ signal }) =>
                    new Promise((_resolve, reject) => {
                        signal.addEventListener("abort", () =>
                            reject(new JobAbortedError()),
                        );
                    }),
            }),
        );
        claimOnce(claimed());

        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
            const ticked = runTick();
            await vi.advanceTimersByTimeAsync(13_000);
            await ticked;
        } finally {
            vi.useRealTimers();
        }

        expect(queries.completeJob).not.toHaveBeenCalled();
        expect(queries.failJobAttempt).toHaveBeenCalledWith(
            expect.objectContaining({ retryable: false }),
        );
    });

    it("says nothing when the write finds the claim already gone", async () => {
        // `failJobAttempt` returning null means another worker owns the job.
        // There is nothing to record against a claim we no longer hold.
        queries.failJobAttempt.mockResolvedValue(null);
        registerJobHandler(
            testHandler({
                run: async () => {
                    throw new Error("fetch failed");
                },
            }),
        );
        claimOnce(claimed());

        await runTick();

        expect(logged).not.toHaveBeenCalled();
    });

    it("reports only the terminal failure, not each retry", async () => {
        registerJobHandler(
            testHandler({
                run: async () => {
                    throw new Error("fetch failed");
                },
            }),
        );
        claimOnce(claimed());
        await runTick();
        // Still retrying: reporting here would be noise for a job that may
        // well succeed on its next attempt.
        expect(logged).not.toHaveBeenCalled();

        queries.failJobAttempt.mockResolvedValue({
            status: "failed",
            attempts: 3,
        });
        claimOnce(claimed({ attempts: 3 }));
        await runTick();
        expect(logged).toHaveBeenCalledExactlyOnceWith(
            "[job-worker] job job-1 (test) failed permanently after 3 attempt(s):",
            expect.any(Error),
        );
    });

    it("notifies a handler only after its job reaches terminal failure", async () => {
        const onTerminalFailure = vi.fn().mockResolvedValue(undefined);
        registerJobHandler(
            testHandler({
                run: async () => {
                    throw new Error("fetch failed");
                },
                onTerminalFailure,
            }),
        );
        claimOnce(claimed({ payload: { value: "retrying" } }));
        await runTick();
        expect(onTerminalFailure).not.toHaveBeenCalled();

        queries.failJobAttempt.mockResolvedValue({
            status: "failed",
            attempts: 3,
        });
        claimOnce(claimed({ attempts: 3, payload: { value: "terminal" } }));
        await runTick();

        expect(onTerminalFailure).toHaveBeenCalledWith({
            jobId: "job-1",
            userId: "user-1",
            payload: { value: "terminal" },
            errorCode: "INTERNAL_ERROR",
            errorMessage: "An unexpected error occurred",
        });
    });

    it("asks each kind only for the slots it has free", async () => {
        const gate = heldJobs();
        registerJobHandler(testHandler({ concurrency: 2, run: gate.run }));
        queries.claimDueJobs.mockResolvedValue([claimed()]);

        await tick();
        expect(queries.claimDueJobs).toHaveBeenCalledWith("test", 2);

        // One is now in flight, so the next sweep may take only one more --
        // this is the budget that stops several multi-pass jobs from
        // saturating the agent bridge at once.
        queries.claimDueJobs.mockResolvedValue([claimed({ id: "job-2" })]);
        await tick();
        expect(queries.claimDueJobs).toHaveBeenLastCalledWith("test", 1);

        gate.releaseAll();
        await waitForIdle();
    });

    it("does not claim for a kind that is already saturated", async () => {
        const gate = heldJobs();
        registerJobHandler(testHandler({ concurrency: 1, run: gate.run }));
        queries.claimDueJobs.mockResolvedValue([claimed()]);

        await tick();
        queries.claimDueJobs.mockClear();
        await tick();

        expect(queries.claimDueJobs).not.toHaveBeenCalled();
        gate.releaseAll();
        await waitForIdle();
    });

    it("frees the slot again once the job settles", async () => {
        registerJobHandler(testHandler({ concurrency: 1 }));
        claimOnce(claimed());

        await runTick();
        queries.claimDueJobs.mockClear();
        queries.claimDueJobs.mockResolvedValue([]);
        await tick();

        expect(queries.claimDueJobs).toHaveBeenCalledWith("test", 1);
    });

    it("looks for abandoned work on every sweep", async () => {
        registerJobHandler(testHandler());
        queries.reclaimStaleJobs.mockResolvedValue(2);
        queries.buryExhaustedStaleJobs.mockResolvedValue(1);

        await runTick();

        // This is the restart path: a container killed mid-job leaves a row
        // nothing is heartbeating, and only this notices.
        expect(queries.reclaimStaleJobs).toHaveBeenCalled();
        expect(queries.buryExhaustedStaleJobs).toHaveBeenCalled();
    });

    it("survives a database that is refusing the sweep", async () => {
        registerJobHandler(testHandler());
        queries.reclaimStaleJobs.mockRejectedValue(new Error("db down"));

        // A worker that throws out of its own interval stops sweeping
        // forever, which would silently strand every queued job.
        await expect(tick()).resolves.toBeUndefined();
        expect(logged).toHaveBeenCalledExactlyOnceWith(
            "[job-worker] tick failed:",
            expect.any(Error),
        );
    });

    it("says in the log that deleting stored files failed", async () => {
        const failure = new Error("storage down");
        storageSweep.runStorageDeletionSweep.mockRejectedValue(failure);

        await runTick();

        expect(logged).toHaveBeenCalledExactlyOnceWith(
            "[job-worker] storage-deletion-sweep failed:",
            failure,
        );
    });

    it("skips a kind whose handler this deploy no longer has", async () => {
        // Nothing registered for "test", so nothing claims those rows -- they
        // wait rather than erroring on every sweep.
        queries.claimDueJobs.mockResolvedValue([claimed()]);
        await runTick();
        expect(queries.claimDueJobs).not.toHaveBeenCalled();
    });

    it("tracks the claims it is holding, and forgets them when done", async () => {
        const gate = heldJobs();
        registerJobHandler(testHandler({ run: gate.run }));
        queries.claimDueJobs.mockResolvedValue([claimed()]);

        await tick();
        expect(heldClaims()).toEqual([
            { jobId: "job-1", claimToken: "token-1" },
        ]);

        gate.releaseAll();
        await waitForIdle();
        expect(heldClaims()).toEqual([]);
    });

    it("releases in-flight claims so the next instance can start at once", async () => {
        queries.releaseClaimedJobs.mockResolvedValue(1);

        await releaseInFlightJobs([{ jobId: "job-1", claimToken: "token-1" }]);

        expect(queries.releaseClaimedJobs).toHaveBeenCalledWith([
            { jobId: "job-1", claimToken: "token-1" },
        ]);
    });

    it("does not fail a shutdown over a release that could not be written", async () => {
        // The stale reclaim is the backstop and needs nothing from us, so a
        // failure here costs a couple of minutes of latency, never the job.
        queries.releaseClaimedJobs.mockRejectedValue(new Error("db gone"));
        await expect(
            releaseInFlightJobs([{ jobId: "job-1", claimToken: "t" }]),
        ).resolves.toBeUndefined();
    });

    it("writes nothing when there is nothing to release", async () => {
        await releaseInFlightJobs([]);
        expect(queries.releaseClaimedJobs).not.toHaveBeenCalled();
    });

    it("runs housekeeping once, not on every sweep", async () => {
        registerJobHandler(testHandler());

        await runTick();
        expect(housekeeping.runHousekeeping).toHaveBeenCalledTimes(1);

        await runTick();
        expect(housekeeping.runHousekeeping).toHaveBeenCalledTimes(1);
    });

    it("continues bounded storage sweep passes on subsequent ticks while housekeeping stays idle", async () => {
        storageSweep.runStorageDeletionSweep
            .mockResolvedValueOnce({ deleted: 4, more: true })
            .mockResolvedValueOnce({ deleted: 4, more: true })
            .mockResolvedValueOnce({ deleted: 1, more: false });
        for (let pass = 0; pass < 4; pass++) {
            await tick();
            await waitForIdle();
        }
        expect(storageSweep.runStorageDeletionSweep).toHaveBeenCalledTimes(3);
        expect(housekeeping.runHousekeeping).toHaveBeenCalledOnce();
    });

    it("keeps claiming while housekeeping is still running", async () => {
        registerJobHandler(testHandler());
        let finishHousekeeping: (value: Record<string, number>) => void =
            () => {};
        housekeeping.runHousekeeping.mockReturnValue(
            new Promise((resolve) => {
                finishHousekeeping = resolve;
            }),
        );

        await tick();
        await tick();

        expect(queries.claimDueJobs).toHaveBeenCalledTimes(2);
        expect(housekeeping.runHousekeeping).toHaveBeenCalledTimes(1);
        finishHousekeeping({});
        await waitForIdle();
    });

    it("waits out the hourly interval after a failed housekeeping run", async () => {
        // A persistent failure retried on every 5-second tick would rerun every
        // prune and the instance-wide storage snapshot in a tight loop.
        housekeeping.runHousekeeping.mockRejectedValue(
            new Error("snapshot failed"),
        );
        const errorSpy = vi
            .spyOn(console, "error")
            .mockImplementation(() => {});
        try {
            await runTick();
            await runTick();
            await runTick();
            expect(housekeeping.runHousekeeping).toHaveBeenCalledTimes(1);
        } finally {
            errorSpy.mockRestore();
        }
    });

    it("survives a housekeeping failure", async () => {
        registerJobHandler(testHandler());
        housekeeping.runHousekeeping.mockRejectedValue(new Error("db down"));
        const errorSpy = vi
            .spyOn(console, "error")
            .mockImplementation(() => {});

        await runTick();
        errorSpy.mockRestore();

        expect(queries.claimDueJobs).toHaveBeenCalledTimes(1);
    });
});
