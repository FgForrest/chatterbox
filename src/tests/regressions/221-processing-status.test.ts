import { describe, expect, it } from "vitest";
import {
    type ProcessingInput,
    type ProcessingQueueJob,
    projectProcessing,
} from "@/lib/pipeline/processing-status";

const now = new Date("2026-10-23T09:00:00Z");
const base: ProcessingInput = {
    itemId: "item-veln",
    kind: "audio",
    legacy: false,
    manualOnly: false,
    phases: {},
    profile: null,
    placements: [],
    intents: [],
    outputs: { transcript: false, summary: false, learn: false },
    processAgain: false,
    processAgainReason: null,
    learnFindingsWaiting: 2,
    taskReviewWaiting: 1,
    jobs: { transcription: null, summary: null },
    failures: [],
};
const owner = { canChange: true, canFile: true };
function job(
    status: "pending" | "processing",
    stale = false,
): ProcessingQueueJob {
    return {
        id: "job-veln",
        kind: "learn.run",
        status,
        stale,
        retryAt: null,
        position: 3,
        result: null,
        errorCode: null,
    };
}
function bound() {
    return {
        ...base,
        phases: {
            learn: {
                state: "running" as const,
                reason: "started",
                jobId: "job-veln",
                generation: 2,
                at: now.toISOString(),
            },
        },
    };
}
const completed = {
    state: "done",
    generation: 1,
    at: "2026-10-23T08:00:00.000Z",
} as const;
const processed: ProcessingInput = {
    ...base,
    outputs: { transcript: true, summary: true, learn: true },
    taskReviewWaiting: 0,
    learnFindingsWaiting: 0,
    phases: {
        learn: completed,
        summary: completed,
        taskReview: { ...completed, reason: "reviewed" },
        share: { ...completed, reason: "shared" },
    },
};

describe("#221 explicit processing response", () => {
    it.each([
        ["pending", false, "queued"],
        ["processing", false, "running"],
        ["processing", true, "stalled"],
    ] as const)("shows first-run pending Task review while a replacement summary is %s (stale: %s)", (status, stale, state) => {
        const summaryPhase = {
            ...completed,
            steps: {
                summary: {
                    ...bound().phases.learn,
                    contentId: "content-veln",
                    contentRevision: 1,
                },
            },
        };
        const jobs = [{ ...job(status, stale), kind: "summary" }];
        const firstRun = projectProcessing(
            { ...processed, phases: { summary: summaryPhase } },
            jobs,
            owner,
            now,
        );
        const rerun = projectProcessing(
            {
                ...processed,
                phases: { ...processed.phases, summary: summaryPhase },
            },
            jobs,
            owner,
            now,
        );

        expect(rerun.steps.summary.steps?.summary?.state).toBe(state);
        expect(rerun.steps.taskReview).toEqual(firstRun.steps.taskReview);
        expect(firstRun.steps.taskReview).toMatchObject({
            state: "pending",
            reason: "pending",
            waitingFor: { kind: "pending" },
            actions: [],
        });
    });

    it.each([
        ["title", "title.generate"],
        ["topics", "topics"],
    ] as const)("leaves Task review done when only the %s job is running", (step, kind) => {
        const input = { contentId: "content-veln", contentRevision: 1 };
        const { steps } = projectProcessing(
            {
                ...processed,
                phases: {
                    ...processed.phases,
                    summary: {
                        ...completed,
                        steps: {
                            summary: { ...completed, ...input },
                            [step]: { ...bound().phases.learn, ...input },
                        },
                    },
                },
            },
            [{ ...job("pending"), kind }],
            owner,
            now,
        );
        expect(steps.summary.state).toBe("queued");
        expect(steps.summary.steps?.summary?.state).toBe("done");
        expect(steps.taskReview.state).toBe("done");
    });

    it.each([
        ["needs_review", "waiting", 1, false],
        ["reviewed", "done", 0, true],
    ] as const)("keeps Task review %s during Summary regeneration", (reason, state, taskReviewWaiting, taskReviewSkipped) => {
        const data = {
            ...processed,
            taskReviewWaiting,
            taskReviewSkipped,
            phases: {
                ...processed.phases,
                summary: bound().phases.learn,
                taskReview: { ...completed, reason, state },
            },
        };
        const first = projectProcessing(data, [], owner, now);
        const rerun = projectProcessing(
            data,
            [{ ...job("processing"), kind: "summary" }],
            owner,
            now,
        );
        expect(rerun.steps.summary.state).toBe("running");
        expect(rerun.steps.taskReview).toEqual(first.steps.taskReview);
        expect(rerun.steps.taskReview).toMatchObject({
            state,
            reason,
            waitingFor: state === "waiting" ? { kind: "taskReview" } : null,
            actions: state === "waiting" ? ["reviewTasks"] : [],
        });
    });

    it.each([
        {
            rerun: { learn: true, summary: true },
            skipped: false,
            learn: "pending",
            summary: "pending",
            taskReview: "pending",
        },
        {
            rerun: { learn: false, summary: true },
            skipped: false,
            learn: "done",
            summary: "pending",
            taskReview: "pending",
        },
        {
            rerun: { learn: true, summary: false },
            skipped: false,
            learn: "pending",
            summary: "done",
            taskReview: "done",
        },
        {
            rerun: { learn: true, summary: true },
            skipped: true,
            learn: "pending",
            summary: "pending",
            taskReview: "done",
        },
    ] as const)("shows the steps a new transcript runs again as first-run pending ($rerun, Task review skipped: $skipped)", ({
        rerun,
        skipped,
        learn,
        summary,
        taskReview,
    }) => {
        const transcription = {
            ...job("processing"),
            kind: "transcription",
            unbound: true,
        };
        const firstRun = projectProcessing(
            { ...base, phases: {} },
            [transcription],
            owner,
            now,
        );
        const { steps } = projectProcessing(
            {
                ...processed,
                taskReviewSkipped: skipped,
                rerunAfterTranscript: rerun,
            },
            [transcription],
            owner,
            now,
        );

        expect(steps.transcribe.state).toBe("running");
        expect(steps.learn.state).toBe(learn);
        expect(steps.summary.state).toBe(summary);
        expect(steps.taskReview.state).toBe(taskReview);
        if (learn === "pending")
            expect(steps.learn).toEqual(firstRun.steps.learn);
        if (summary === "pending")
            expect(steps.summary).toEqual(firstRun.steps.summary);
        if (taskReview === "pending")
            expect(steps.taskReview).toEqual(firstRun.steps.taskReview);
    });

    it("leaves a Learn step that is not done as it is when a new transcript runs Learn again", () => {
        const waiting = {
            ...processed,
            learnFindingsWaiting: 1,
            phases: {
                ...processed.phases,
                learn: {
                    ...completed,
                    state: "waiting" as const,
                    reason: "review_pending",
                },
            },
        };
        const before = projectProcessing(waiting, [], owner, now);
        const after = projectProcessing(
            {
                ...waiting,
                rerunAfterTranscript: { learn: true, summary: false },
            },
            [],
            owner,
            now,
        );
        expect(after.steps.learn).toEqual(before.steps.learn);
        expect(after.steps.learn.actions).toEqual(["reviewLearn"]);
    });

    it("checks again within five seconds while an advance is pending", () => {
        const idle = projectProcessing(base, [], owner, now);
        const permissions = { ...owner, advancePending: true };
        const pending = projectProcessing(base, [], permissions, now);

        expect(pending.nextCheckInMs).toBeLessThanOrEqual(5_000);
        expect(pending.steps).toEqual(idle.steps);
    });
    it.each([
        "pending",
        "processing",
    ] as const)("presents a %s job and a five-second check", (status) => {
        const result = projectProcessing(bound(), [job(status)], owner, now);
        expect(result.steps.learn).toMatchObject({
            state: status === "pending" ? "queued" : "running",
            waitingFor: {
                kind: "job",
                status: status === "pending" ? "queued" : "running",
                jobId: "job-veln",
                ...(status === "pending" ? { position: 3 } : {}),
            },
            actions: [],
        });
        expect(result.nextCheckAt).toBe("2026-10-23T09:00:05.000Z");
        expect(result.nextCheckInMs).toBe(5_000);
    });
    it("does not present a queue without a live pending job", () => {
        const result = projectProcessing(bound(), [], owner, now);
        expect(result.steps.learn.state).toBe("pending");
        expect(result.steps.learn.waitingFor?.kind).not.toBe("job");
        expect(result.nextCheckAt).toBe("2026-10-23T09:01:00.000Z");
    });
    it("uses the database staleness verdict", () => {
        expect(
            projectProcessing(bound(), [job("processing", false)], owner, now)
                .steps.learn.state,
        ).toBe("running");
        expect(
            projectProcessing(bound(), [job("processing", true)], owner, now)
                .steps.learn.state,
        ).toBe("stalled");
    });
    it("waits thirty seconds for the reconciler when a job is stalled", () => {
        const result = projectProcessing(
            bound(),
            [job("processing", true)],
            owner,
            now,
        );
        expect(result.nextCheckInMs).toBe(30_000);
    });
    it.each([
        30_000, 90_000,
    ])("waits until a scheduled retry, capped at one minute (%s ms)", (delay) => {
        const retryAt = new Date(now.getTime() + delay).toISOString();
        const result = projectProcessing(
            bound(),
            [{ ...job("pending"), retryAt }],
            owner,
            now,
        );
        expect(result.steps.learn).toMatchObject({
            state: "queued",
            waitingFor: { kind: "job", status: "retry", retryAt },
        });
        expect(result.steps.learn.waitingFor?.position).toBeUndefined();
        expect(result.jobs.transcription).toBeNull();
        expect(result.nextCheckInMs).toBe(Math.min(delay, 60_000));
    });
    it("keeps a scheduled manual retry visible over an earlier output", () => {
        const retryAt = new Date(now.getTime() + 90_000).toISOString();
        const result = projectProcessing(
            {
                ...base,
                manualOnly: true,
                outputs: { ...base.outputs, transcript: true },
            },
            [
                {
                    ...job("pending"),
                    kind: "transcription",
                    unbound: true,
                    retryAt,
                },
            ],
            owner,
            now,
        );
        expect(result.steps.transcribe).toMatchObject({
            state: "queued",
            waitingFor: { status: "retry", retryAt },
        });
        expect(result.nextCheckInMs).toBe(60_000);
    });
    it("offers the owner Learn again on an outdated manual-only item", () => {
        const outdated = {
            ...completed,
            state: "outdated" as const,
            reason: "content_changed",
        };
        const data = {
            ...processed,
            manualOnly: true,
            phases: { ...processed.phases, learn: outdated, summary: outdated },
        };
        const { steps } = projectProcessing(data, [], owner, now);
        expect(steps.learn).toMatchObject({
            state: "outdated",
            actions: ["learn"],
        });
        expect(steps.summary.actions).toEqual([]);
        expect(
            projectProcessing(
                data,
                [],
                { canChange: false, canFile: false },
                now,
            ).steps.learn.actions,
        ).toEqual([]);
    });
    it.each([
        [false, "content_changed", ["learn"]],
        [true, "content_changed", []],
        [false, "profile_changed", []],
    ] as const)("offers Learn on an outdated step only when the profile's Learn is manual (automatic: %s, %s)", (automaticLearn, reason, actions) => {
        const outdated = { ...completed, state: "outdated" as const, reason };
        const data: ProcessingInput = {
            ...processed,
            profile: {
                id: "profile-veln",
                name: "Meetings",
                scope: "personal",
                revisionId: "revision-veln",
                automatic: {
                    transcribe: true,
                    learn: automaticLearn,
                    summary: false,
                },
            },
            phases: { ...processed.phases, learn: outdated },
        };
        const { steps } = projectProcessing(data, [], owner, now);
        expect(steps.learn).toMatchObject({ state: "outdated", actions });
        expect(
            projectProcessing(
                data,
                [],
                { canChange: false, canFile: false },
                now,
            ).steps.learn.actions,
        ).toEqual([]);
    });
    it.each([
        {
            item: "an imported summary in a manual-only item",
            manualOnly: true,
            onlyImportedSummary: true,
            summary: { state: "manual", actions: ["summarize"] },
        },
        {
            item: "an own summary in a manual-only item",
            manualOnly: true,
            onlyImportedSummary: false,
            summary: { state: "done", reason: "content-available" },
        },
        {
            item: "an imported summary outside manual-only",
            manualOnly: false,
            onlyImportedSummary: true,
            summary: { state: "done", reason: "content-available" },
        },
    ] as const)("projects Summary without a record from $item", ({
        manualOnly,
        onlyImportedSummary,
        summary,
    }) => {
        const data: ProcessingInput = {
            ...base,
            manualOnly,
            onlyImportedSummary,
            outputs: { ...base.outputs, summary: true },
        };
        expect(
            projectProcessing(data, [], owner, now).steps.summary,
        ).toMatchObject(summary);
    });
    it("reads only an imported summary as missing beside a provider-skipped summary step", () => {
        const input = { contentId: "content-veln", contentRevision: 1 };
        const project = (summary: boolean, onlyImportedSummary: boolean) =>
            projectProcessing(
                {
                    ...base,
                    manualOnly: true,
                    onlyImportedSummary,
                    outputs: { ...base.outputs, summary },
                    phases: {
                        summary: {
                            ...completed,
                            steps: {
                                title: { ...completed, ...input },
                                summary: {
                                    ...completed,
                                    ...input,
                                    state: "skipped",
                                    reason: "no_provider",
                                },
                            },
                        },
                    },
                },
                [],
                owner,
                now,
            ).steps.summary;
        expect(project(false, false)).toMatchObject({
            state: "manual",
            reason: "no_provider",
            actions: ["summarize"],
        });
        expect(project(true, true)).toEqual(project(false, false));
    });
    it.each([
        "review_pending_timeout",
        "manual_review_pending",
    ])("clears a carried Learn deadline for %s", (reason) => {
        const until = new Date(now.getTime() + 900_000).toISOString();
        const live = {
            ...base,
            phases: {
                learn: {
                    state: "waiting" as const,
                    reason: "review_pending",
                    waitingFor: { kind: "learnReview", until },
                    generation: 1,
                    at: now.toISOString(),
                },
            },
        };
        expect(
            projectProcessing(live, [], { ...owner, reviewUntil: until }, now)
                .steps.learn.waitingFor?.until,
        ).toBe(until);
        const result = projectProcessing(
            { ...live, phases: { learn: { ...live.phases.learn, reason } } },
            [],
            { ...owner, reviewUntil: until },
            now,
        );
        expect(result.steps.learn.waitingFor?.until).toBeUndefined();
        expect(result.steps.learn.reason).toBe(reason);
        expect(result.nextCheckInMs).toBe(60_000);
    });
    it.each([
        ["completed", "done"],
        ["failed", "failed"],
        ["pending", "queued"],
        ["processing", "running"],
    ] as const)("projects a %s job carrying an old retryable outcome as %s", (status, state) => {
        const result = projectProcessing(
            bound(),
            [
                {
                    ...job("processing"),
                    status,
                    result: {
                        outcome: {
                            kind: "failed",
                            code: "PROVIDER_FAILED",
                            retryable: true,
                        },
                    },
                },
            ],
            owner,
            now,
        );
        expect(result.steps.learn.state).toBe(state);
        expect(result.steps.learn.actions).toEqual(
            status === "failed" ? ["retry"] : [],
        );
    });
    it.each([
        ["learn", "review_pending", "learnReview", "reviewLearn"],
        ["categorize", "needs_folder", "folder", "file"],
        ["categorize", "needs_profile", "profile", "chooseProfile"],
        ["share", "confirmation_required", "shareConfirmation", "shareNow"],
        ["share", "org_unavailable", "organization", null],
        ["share", "gate_blocked", "shareGate", null],
        ["categorize", "waiting_for_curator", "organization", null],
        ["taskReview", "needs_review", "taskReview", "reviewTasks"],
    ] as const)("maps %s / %s with the canonical wait", (phase, reason, kind, action) => {
        const result = projectProcessing(
            {
                ...base,
                phases: {
                    [phase]: {
                        state: "waiting",
                        reason,
                        generation: 1,
                        at: now.toISOString(),
                    },
                },
            },
            [],
            owner,
            now,
        );
        expect(result.steps[phase].waitingFor).toEqual({ kind });
        expect(result.steps[phase].actions).toEqual(action ? [action] : []);
    });
    it.each([
        30_000, 900_000,
    ])("checks at the Learn hold end, capped to ten minutes (%s ms)", (duration) => {
        const until = new Date(now.getTime() + duration).toISOString();
        const result = projectProcessing(
            {
                ...base,
                phases: {
                    learn: {
                        state: "waiting",
                        reason: "review_pending",
                        waitingFor: { kind: "learnReview", until },
                        generation: 1,
                        at: now.toISOString(),
                    },
                },
            },
            [],
            owner,
            now,
        );
        expect(result.steps.learn.waitingFor?.until).toBe(until);
        expect(Date.parse(result.nextCheckAt) - now.getTime()).toBe(
            Math.min(duration, 600_000),
        );
    });
    it.each([
        "PROVIDER_FAILED",
        "lost",
    ])("keeps the failure code %s and authorized retry", (reason) => {
        const data = {
            ...base,
            phases: {
                learn: {
                    state: "failed" as const,
                    reason,
                    generation: 1,
                    at: now.toISOString(),
                },
            },
        };
        expect(
            projectProcessing(data, [], owner, now).steps.learn,
        ).toMatchObject({
            state: "failed",
            reason,
            waitingFor: null,
            actions: ["retry"],
        });
        expect(
            projectProcessing(
                data,
                [],
                { canChange: false, canFile: false },
                now,
            ).steps.learn.actions,
        ).toEqual([]);
    });
    it.each([
        "member",
        "curator",
        "owner",
    ] as const)("filters review and filing actions for %s", (role) => {
        const data: ProcessingInput = {
            ...base,
            phases: {
                categorize: {
                    state: "waiting",
                    reason: "needs_folder",
                    generation: 1,
                    at: now.toISOString(),
                },
                learn: {
                    state: "waiting",
                    reason: "review_pending",
                    generation: 1,
                    at: now.toISOString(),
                },
                summary: {
                    state: "outdated",
                    reason: "profile_changed",
                    generation: 1,
                    at: now.toISOString(),
                },
            },
            processAgain: true,
        };
        const result = projectProcessing(
            data,
            [],
            { canChange: role !== "member", canFile: role === "owner" },
            now,
        );
        expect(result.steps.categorize.actions).toEqual(
            role === "owner" ? ["file"] : [],
        );
        expect(result.steps.learn.actions).toEqual(
            role !== "member" ? ["reviewLearn"] : [],
        );
        expect(result.steps.summary.actions).toEqual(
            role === "owner" ? ["processAgain"] : [],
        );
    });
    it.each([
        "summary",
        "topics",
        "title",
    ] as const)("projects each %s child job, failure and allowed retry", (child) => {
        const data: ProcessingInput = {
            ...base,
            phases: {
                summary: {
                    state: "running",
                    generation: 1,
                    at: now.toISOString(),
                    steps: {
                        [child]: {
                            state: "running",
                            jobId: "job-veln",
                            contentId: "content-veln",
                            contentRevision: 1,
                            generation: 1,
                        },
                    },
                },
            },
        };
        const result = projectProcessing(data, [job("pending")], owner, now);
        expect(result.steps.summary.steps?.[child]?.state).toBe("queued");
        expect(result.steps.summary.waitingFor?.position).toBe(3);
    });
    it("keeps a live unbound manual job visible even when an earlier output exists", () => {
        const queued = {
            ...job("pending"),
            kind: "transcription",
            unbound: true,
        };
        const result = projectProcessing(
            {
                ...base,
                outputs: { ...base.outputs, transcript: true },
                manualOnly: true,
            },
            [queued],
            owner,
            now,
        );
        expect(result.steps.transcribe.state).toBe("queued");
        expect(result.jobs.transcription).toBe("queued");
    });
    it("does not hide a pending companion job behind a provider skip", () => {
        const data: ProcessingInput = {
            ...base,
            phases: {
                summary: {
                    state: "running",
                    generation: 2,
                    at: now.toISOString(),
                    steps: {
                        summary: {
                            state: "skipped",
                            reason: "no_provider",
                            generation: 2,
                            contentId: "content-veln",
                            contentRevision: 1,
                        },
                        topics: {
                            state: "running",
                            jobId: "job-veln",
                            generation: 2,
                            contentId: "content-veln",
                            contentRevision: 1,
                        },
                    },
                },
            },
        };
        const result = projectProcessing(data, [job("pending")], owner, now);
        expect(result.steps.summary.state).toBe("queued");
        expect(result.steps.summary.steps?.summary?.state).toBe("skipped");
    });
    it("does not present another generation's job as this step's queue", () => {
        const stale = {
            ...job("pending"),
            bindings: [{ phase: "learn" as const, generation: 3 }],
        };
        expect(
            projectProcessing(bound(), [stale], owner, now).steps.learn.state,
        ).not.toBe("queued");
    });
});
