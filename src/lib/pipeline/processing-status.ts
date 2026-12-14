import {
    outcomeRecord,
    type PipelineWait,
    type StepOutcome,
    waitForReason,
} from "@/lib/pipeline/outcome";
import type { ItemProcessingPresentation } from "@/lib/pipeline/presentation";
import { automaticTitleStepSettled } from "@/lib/pipeline/title-step";
import type {
    PhaseName,
    PhaseRecord,
    PhaseState,
    PhaseStepRecord,
    SummaryStepName,
} from "@/lib/pipeline/types";
import type { WorkflowActionCode } from "@/lib/pipeline/workflow-status";
import { trimHolds } from "@/lib/recordings/trim-proposal";

export interface ProcessingStep {
    state: PhaseState | "queued" | "stalled" | "manual";
    reason: string;
    retryable?: boolean;
    waitingFor: PipelineWait | null;
    actions: WorkflowActionCode[];
    steps?: Partial<Record<SummaryStepName, ProcessingStep>>;
}

export interface ProcessingQueueJob {
    id: string;
    kind: string;
    unbound?: boolean;
    bindings?: {
        phase: PhaseName;
        step?: SummaryStepName;
        generation: number;
    }[];
    status: "pending" | "processing" | "completed" | "failed";
    stale: boolean;
    retryAt: string | null;
    position: number;
    result: Record<string, unknown> | null;
    errorCode: string | null;
}

export type ProcessingInput = Omit<
    ItemProcessingPresentation,
    "steps" | "nextCheckAt" | "nextCheckInMs"
> & {
    savedSummaryReason?: "completed" | "content_changed" | "learn_changed";
    onlyImportedSummary?: boolean;
    taskReviewSkipped?: boolean;
    /** Done steps made from a transcript being replaced that the planner runs again afterwards. */
    rerunAfterTranscript?: { learn: boolean; summary: boolean };
};

export interface ProcessingPermissions {
    hasEligibleTranscript?: boolean;
    advancePending?: boolean;
    canChange: boolean;
    canFile: boolean;
    reviewUntil?: string;
    canProcessAgain?: boolean;
}

const phaseOrder: Exclude<PhaseName, "trim">[] = [
    "categorize",
    "transcribe",
    "learn",
    "summary",
    "taskReview",
    "share",
];

function isActive(step: ProcessingStep): boolean {
    return ["queued", "running", "stalled"].includes(step.state);
}

function projectRecord(
    record: PhaseRecord | PhaseStepRecord | undefined,
    jobs: ProcessingQueueJob[],
    phase: PhaseName,
    child?: SummaryStepName,
): ProcessingStep {
    const result: ProcessingStep = {
        state: record?.state ?? "pending",
        reason: record?.reason ?? "pending",
        retryable: record?.retryable,
        waitingFor:
            record &&
            ["pending", "running", "waiting"].includes(
                record.state ?? "pending",
            )
                ? (record.waitingFor ?? null)
                : null,
        actions: [],
    };
    const legacyKind =
        child === "title"
            ? "title.generate"
            : (child ??
              (phase === "transcribe"
                  ? "transcription"
                  : phase === "learn"
                    ? "learn.run"
                    : phase));
    const job = record?.jobId
        ? jobs.find(
              (job) =>
                  job.id === record.jobId &&
                  (!job.bindings?.length ||
                      job.bindings.some(
                          (binding) =>
                              binding.phase === phase &&
                              binding.step === child &&
                              binding.generation === record.generation,
                      )),
          )
        : jobs.find(
              (job) =>
                  job.unbound &&
                  (job.kind === legacyKind ||
                      (phase === "learn" &&
                          ["learn.correct", "learn.release"].includes(
                              job.kind,
                          ))) &&
                  ["pending", "processing"].includes(job.status),
          );
    if (job?.status === "pending") {
        result.state = "queued";
        result.waitingFor = job.retryAt
            ? {
                  kind: "job",
                  jobId: job.id,
                  status: "retry",
                  retryAt: job.retryAt,
              }
            : {
                  kind: "job",
                  jobId: job.id,
                  status: "queued",
                  position: job.position,
              };
        return result;
    }
    if (job?.status === "processing") {
        result.state = job.stale ? "stalled" : "running";
        result.waitingFor = { kind: "job", jobId: job.id, status: "running" };
        return result;
    }
    if (job) {
        const recorded = job.result?.outcome as StepOutcome | undefined;
        const outcome =
            recorded?.kind === "failed" && job.status !== "failed"
                ? undefined
                : recorded;
        const terminal =
            outcome ??
            (job.status === "failed"
                ? {
                      kind: "failed" as const,
                      code: job.errorCode ?? "INTERNAL_ERROR",
                      retryable: true,
                  }
                : { kind: "done" as const });
        const settled = outcomeRecord(terminal);
        return {
            ...result,
            state: settled.state,
            reason: settled.reason,
            retryable: settled.retryable,
            waitingFor: settled.waitingFor ?? null,
        };
    }
    if (["pending", "running", "waiting"].includes(result.state)) {
        if (result.state === "running") result.state = "pending";
        result.waitingFor ??= waitForReason(record?.reason);
    }
    return result;
}

function outputExists(
    outputs: ProcessingInput["outputs"],
    phase: PhaseName,
): boolean {
    return phase === "transcribe"
        ? outputs.transcript
        : phase === "learn"
          ? outputs.learn
          : phase === "summary"
            ? outputs.summary
            : false;
}

/** Project durable steps and authorized queue snapshots without inventing queued work. */
export function projectProcessing(
    {
        savedSummaryReason,
        onlyImportedSummary,
        taskReviewSkipped,
        rerunAfterTranscript,
        ...data
    }: ProcessingInput,
    jobs: ProcessingQueueJob[],
    permissions: ProcessingPermissions,
    now = new Date(),
): ItemProcessingPresentation {
    const outputs = {
        ...data.outputs,
        summary:
            data.outputs.summary && !(data.manualOnly && onlyImportedSummary),
    };
    const steps = Object.fromEntries(
        phaseOrder.map((phase) => [
            phase,
            projectRecord(data.phases[phase], jobs, phase),
        ]),
    ) as Record<Exclude<PhaseName, "trim">, ProcessingStep>;
    const summary = data.phases.summary;
    const summarySteps = Object.entries(summary?.steps ?? {});
    if (
        summary &&
        summarySteps.length > 0 &&
        !(
            summarySteps.length === 1 &&
            automaticTitleStepSettled(summary.steps?.title)
        )
    ) {
        const children = Object.fromEntries(
            summarySteps.map(([step, record]) => [
                step,
                projectRecord(
                    record,
                    jobs.map((job) =>
                        step === "title" && job.result?.titleOutcome
                            ? {
                                  ...job,
                                  result: {
                                      ...job.result,
                                      outcome: job.result.titleOutcome,
                                  },
                              }
                            : job,
                    ),
                    "summary",
                    step as SummaryStepName,
                ),
            ]),
        ) as Partial<Record<SummaryStepName, ProcessingStep>>;
        if (!children.summary) {
            const unboundSummary = projectRecord(
                undefined,
                jobs,
                "summary",
                "summary",
            );
            if (isActive(unboundSummary)) children.summary = unboundSummary;
        }
        const values = Object.values(children);
        const selected = [
            "stalled",
            "running",
            "queued",
            "failed",
            "waiting",
            "pending",
            "outdated",
        ].flatMap((state) => values.filter((step) => step.state === state))[0];
        steps.summary = {
            ...(selected ??
                (values.every(
                    (child) =>
                        child.state === "done" || child.state === "skipped",
                )
                    ? {
                          state: "done" as const,
                          reason: "completed",
                          waitingFor: null,
                          actions: [],
                      }
                    : steps.summary)),
            steps: children,
            actions: [],
        };
    }
    for (const phase of phaseOrder) {
        const step = steps[phase];
        const record = data.phases[phase];
        const manual =
            ["transcribe", "learn", "summary"].includes(phase) &&
            (data.manualOnly ||
                (data.profile !== null &&
                    data.profile.automatic[
                        phase as "transcribe" | "learn" | "summary"
                    ] === false));
        const useSavedSummary =
            phase === "summary" &&
            data.manualOnly &&
            savedSummaryReason !== undefined &&
            !isActive(step) &&
            step.state !== "failed" &&
            (!record ||
                record.state === "outdated" ||
                (record.state === "skipped" &&
                    record.reason === "manual_only"));
        if (useSavedSummary) {
            step.state =
                savedSummaryReason === "completed" ? "done" : "outdated";
            step.reason = savedSummaryReason;
            step.retryable = undefined;
            step.waitingFor = null;
        } else if (
            !isActive(step) &&
            (!record || step.state === "pending") &&
            (phase === "transcribe"
                ? (permissions.hasEligibleTranscript ?? data.outputs.transcript)
                : outputExists(outputs, phase))
        ) {
            step.state = "done";
            step.reason = "content-available";
            step.waitingFor = null;
        } else if (
            (manual &&
                !isActive(step) &&
                !["learnReview", "taskReview"].includes(
                    step.waitingFor?.kind ?? "",
                ) &&
                (!record ||
                    ["pending", "waiting"].includes(record.state) ||
                    ["manual_only", "profile_off", "disabled"].includes(
                        record.reason ?? "",
                    ))) ||
            (phase === "learn" && record?.reason === "erased")
        ) {
            step.state = "manual";
            step.waitingFor = null;
        }
        if (step.waitingFor?.kind === "learnReview")
            step.waitingFor = {
                ...step.waitingFor,
                until:
                    step.reason === "review_pending"
                        ? (permissions.reviewUntil ?? step.waitingFor.until)
                        : undefined,
            };
        if (
            phase === "share" &&
            data.intents.some(
                (intent) => intent.confirmationRequired && !intent.confirmed,
            ) &&
            !isActive(step)
        ) {
            step.state = "waiting";
            step.reason = "confirmation_required";
            step.waitingFor = waitForReason(step.reason);
        }
        if (
            phase === "learn" &&
            step.state === "skipped" &&
            step.reason === "no_provider" &&
            !data.manualOnly &&
            data.profile?.automatic.learn
        ) {
            step.state = "failed";
            step.waitingFor = null;
        }
        if (
            phase === "summary" &&
            !isActive(step) &&
            !outputs.summary &&
            Object.values(step.steps ?? {}).some(
                (child) =>
                    child.state === "skipped" && child.reason === "no_provider",
            )
        ) {
            step.state = "manual";
            step.reason = "no_provider";
            step.waitingFor = null;
        }
        const actions: WorkflowActionCode[] = [];
        if (permissions.canFile && phase === "categorize") {
            if (step.reason === "needs_folder") actions.push("file");
            if (["needs_profile", "profile_unavailable"].includes(step.reason))
                actions.push("chooseProfile");
        }
        if (permissions.canChange) {
            if (
                step.state === "failed" &&
                (step.retryable !== false || step.reason === "lost") &&
                ((step.reason === "lost" &&
                    (permissions.canProcessAgain ?? permissions.canFile)) ||
                    ["transcribe", "learn", "summary"].includes(phase))
            )
                actions.push("retry");
            if (
                step.waitingFor?.kind === "learnReview" &&
                data.learnFindingsWaiting > 0
            )
                actions.push("reviewLearn");
            if (
                step.waitingFor?.kind === "taskReview" &&
                data.taskReviewWaiting > 0
            )
                actions.push("reviewTasks");
            if (
                permissions.canFile &&
                step.waitingFor?.kind === "shareConfirmation"
            )
                actions.push("shareNow");
            if (
                step.state === "outdated" &&
                data.processAgain &&
                (permissions.canProcessAgain ?? permissions.canFile)
            )
                actions.push("processAgain");
            if (step.state === "manual" && !outputExists(outputs, phase)) {
                if (phase === "transcribe") actions.push("transcribe");
                if (phase === "summary") actions.push("summarize");
                if (phase === "learn") actions.push("learn");
            }
            if (
                phase === "learn" &&
                step.state === "outdated" &&
                (data.manualOnly ||
                    (manual && step.reason === "content_changed"))
            )
                actions.push("learn");
            if (useSavedSummary && step.state === "outdated")
                actions.push("summarize");
        }
        step.actions = actions;
        for (const child of Object.values(step.steps ?? {}))
            child.actions =
                permissions.canChange &&
                child.state === "failed" &&
                child.retryable !== false
                    ? ["retry"]
                    : [];
    }
    if (rerunAfterTranscript?.learn && steps.learn.state === "done")
        steps.learn = projectRecord(undefined, [], "learn");
    const summaryRerun =
        rerunAfterTranscript?.summary === true &&
        steps.summary.state === "done";
    if (summaryRerun) steps.summary = projectRecord(undefined, [], "summary");
    if (trimHolds(data.phases.trim)) {
        const trim = projectRecord(data.phases.trim, jobs, "trim");
        const cutting = jobs.find(
            (job) =>
                job.kind === "recording.cut" &&
                ["pending", "processing"].includes(job.status),
        );
        steps.learn = cutting
            ? {
                  state: cutting.status === "processing" ? "running" : "queued",
                  reason: "trim_cutting",
                  waitingFor: { kind: "cut" },
                  actions: [],
              }
            : {
                  ...trim,
                  reason:
                      trim.waitingFor?.kind === "trimReview"
                          ? "trim_review"
                          : "trim_running",
                  actions:
                      permissions.canFile &&
                      trim.waitingFor?.kind === "trimReview"
                          ? ["reviewTrim"]
                          : [],
              };
        if (!["queued", "running"].includes(steps.summary.state))
            steps.summary = {
                state: "waiting",
                reason: "trim",
                waitingFor: { kind: "trim" },
                actions: [],
            };
    }
    const summaryStep = steps.summary.steps?.summary ?? steps.summary;
    if (
        steps.taskReview.state === "done" &&
        data.taskReviewWaiting === 0 &&
        !taskReviewSkipped &&
        (isActive(summaryStep) || summaryRerun)
    ) {
        steps.taskReview = projectRecord(undefined, [], "taskReview");
    }
    const allSteps = Object.values(steps).flatMap((step) => [
        step,
        ...Object.values(step.steps ?? {}),
    ]);
    const retries = allSteps.flatMap((step) =>
        step.waitingFor?.retryAt
            ? [Math.max(0, Date.parse(step.waitingFor.retryAt) - now.getTime())]
            : [],
    );
    const busy =
        permissions.advancePending ||
        allSteps.some(
            (step) =>
                ["queued", "running"].includes(step.state) &&
                step.waitingFor?.status !== "retry",
        );
    const stalled = allSteps.some((step) => step.state === "stalled");
    const holds = allSteps
        .flatMap((step) =>
            ["learnReview", "trimReview"].includes(
                step.waitingFor?.kind ?? "",
            ) && step.waitingFor?.until
                ? [Date.parse(step.waitingFor.until)]
                : [],
        )
        .filter((until) => Number.isFinite(until) && until > now.getTime());
    let checkCeiling = 60_000;
    if (busy) checkCeiling = 5_000;
    else if (stalled) checkCeiling = 30_000;
    else if (holds.length > 0 && retries.length === 0) checkCeiling = 600_000;
    const nextCheckInMs = Math.min(
        checkCeiling,
        ...holds.map((until) => until - now.getTime()),
        ...retries,
    );
    const nextCheckAt = new Date(now.getTime() + nextCheckInMs).toISOString();
    const jobState = (step: ProcessingStep | undefined) =>
        step?.waitingFor?.kind === "job" &&
        (step.state === "queued" || step.state === "running")
            ? step.state
            : null;
    return {
        ...data,
        steps,
        nextCheckAt,
        nextCheckInMs,
        jobs: {
            transcription: jobState(steps.transcribe),
            summary: jobState(
                steps.summary.steps
                    ? steps.summary.steps.summary
                    : steps.summary,
            ),
            topics: jobState(steps.summary.steps?.topics),
            title: jobState(steps.summary.steps?.title),
        },
    };
}
