import { learnReviewTimedOut } from "@/lib/pipeline/learn-timeout";
import {
    markPhasesOutdatedForInputs,
    processAgainPending,
} from "@/lib/pipeline/outdated";
import {
    automaticTitleSettled,
    automaticTitleStepSettled,
} from "@/lib/pipeline/title-step";
import {
    currentTranscriptionPhase,
    learnHoldReleased,
    minimumProcessingGeneration,
    pipelineContent,
} from "@/lib/pipeline/transcript-policy";
import type {
    ContentRevisionInput,
    PhaseRecord,
    PipelineAction,
    PipelineFacts,
    PipelinePlan,
    SummaryStepName,
} from "@/lib/pipeline/types";
import { trimHolds } from "@/lib/recordings/trim-proposal";
import { isShareReviewProblem } from "@/lib/sharing/share-gate";

function sameContent(
    content: ContentRevisionInput | undefined,
    input: ContentRevisionInput,
): boolean {
    return (
        content?.contentId === input.contentId &&
        content.contentSourceId === input.contentSourceId &&
        content.contentRevision === input.contentRevision
    );
}

function sameInput(
    record: PhaseRecord | undefined,
    input: ContentRevisionInput,
): boolean {
    return sameContent(record?.inputs, input);
}

function markPhase(
    facts: PipelineFacts,
    phase:
        | "categorize"
        | "transcribe"
        | "trim"
        | "learn"
        | "summary"
        | "taskReview"
        | "share",
    state: PhaseRecord["state"],
    reason: string,
    input?: ContentRevisionInput,
): PipelineAction {
    return {
        type: "markPhase",
        phase,
        record: {
            state,
            reason,
            generation: facts.generation,
            ...(input ? { inputs: input } : {}),
            at: facts.at,
            ...(input && facts.profile
                ? { profileRevisionId: facts.profile.revisionId }
                : {}),
        },
    };
}

function phaseMatches(
    record: PhaseRecord | undefined,
    state: PhaseRecord["state"],
    reason: string,
    minimumGeneration: number | undefined,
    input?: ContentRevisionInput,
): boolean {
    return (
        record?.state === state &&
        record.reason === reason &&
        (minimumGeneration === undefined ||
            record.generation >= minimumGeneration) &&
        (!input || sameInput(record, input))
    );
}

function markManualOnlyPhase(
    facts: PipelineFacts,
    phase: "transcribe" | "learn" | "summary",
): PipelineAction {
    const action = markPhase(facts, phase, "skipped", "manual_only");
    const title =
        phase === "summary" ? facts.phases.summary?.steps?.title : undefined;
    if (
        action.type === "markPhase" &&
        title &&
        automaticTitleStepSettled(title)
    )
        action.record.steps = { title };
    return action;
}

const PROVIDER_BLOCKED_REASONS = new Set([
    "no_provider",
    "NO_PROVIDER",
    "NO_TRANSCRIPTION_PROVIDER",
]);

/** Whether a skip or failure reason means no usable AI provider was configured. */
export function isProviderBlockedReason(
    reason: string | null | undefined,
): boolean {
    return reason != null && PROVIDER_BLOCKED_REASONS.has(reason);
}

/** Whether the current input already has a step request that needs no retry. */
export function stepRequested(
    record: PhaseRecord | undefined,
    step: SummaryStepName,
    input: ContentRevisionInput,
    minimumGeneration?: number,
    retryNoProvider = false,
    retryHeld = false,
    keepStoredTopics = false,
): boolean {
    if (step === "topics" && keepStoredTopics) return true;
    const requested = record?.steps?.[step];
    return (
        requested?.contentId === input.contentId &&
        (requested.contentSourceId ?? record?.inputs?.contentSourceId) ===
            input.contentSourceId &&
        requested.contentRevision === input.contentRevision &&
        requested.state !== "outdated" &&
        !(
            step === "summary" &&
            requested.state === "skipped" &&
            requested.reason === "reading_changed"
        ) &&
        !(
            retryHeld &&
            requested.state === "skipped" &&
            requested.reason === "held"
        ) &&
        !(
            retryNoProvider &&
            ["skipped", "failed"].includes(requested.state ?? "") &&
            isProviderBlockedReason(requested.reason)
        ) &&
        (minimumGeneration === undefined ||
            requested.generation >= minimumGeneration)
    );
}

function stepProviderAvailable(
    facts: PipelineFacts,
    step: SummaryStepName,
): boolean {
    return (
        facts.stepAvailability?.[step] === "available" ||
        (facts.stepAvailability?.[step] === undefined &&
            facts.hasEnhancementCredential)
    );
}

function summaryRunsAutomatically(facts: PipelineFacts): boolean {
    return (
        !facts.summary.edited &&
        facts.profile?.automatic.summary === true &&
        stepProviderAvailable(facts, "summary")
    );
}

function summaryStepMarker(
    facts: PipelineFacts,
    input: ContentRevisionInput,
    step: SummaryStepName,
    steps: NonNullable<PhaseRecord["steps"]>,
    reason: string,
): PipelineAction {
    if (
        step === "summary" &&
        facts.profile?.automatic.title &&
        !automaticTitleSettled(facts.phases)
    ) {
        steps.title = {
            contentId: input.contentId,
            contentSourceId: input.contentSourceId,
            contentRevision: input.contentRevision,
            generation: facts.generation,
            profileRevisionId: facts.profile.revisionId,
            state: "pending",
        };
    }
    steps[step] = {
        contentId: input.contentId,
        contentSourceId: input.contentSourceId,
        contentRevision: input.contentRevision,
        generation: facts.generation,
        profileRevisionId: facts.profile?.revisionId,
        state: "pending",
    };
    return {
        type: "markPhase",
        phase: "summary",
        record: {
            state: "pending",
            reason,
            generation: facts.generation,
            inputs: input,
            at: facts.at,
            steps: { ...steps },
            staleFingerprint: facts.phases.summary?.staleFingerprint,
            profileRevisionId: facts.profile?.revisionId,
        },
    };
}

function skippedSummaryStepMarker(
    facts: PipelineFacts,
    input: ContentRevisionInput,
    step: SummaryStepName,
    steps: NonNullable<PhaseRecord["steps"]>,
    reason: string,
): PipelineAction {
    steps[step] = {
        contentId: input.contentId,
        contentSourceId: input.contentSourceId,
        contentRevision: input.contentRevision,
        generation: facts.generation,
        profileRevisionId: facts.profile?.revisionId,
        state: "skipped",
        reason,
    };
    const currentSteps = Object.values(steps).filter(
        (candidate) =>
            candidate.contentId === input.contentId &&
            (candidate.contentSourceId ??
                facts.phases.summary?.inputs?.contentSourceId) ===
                input.contentSourceId &&
            candidate.contentRevision === input.contentRevision,
    );
    const done = currentSteps.every(
        (candidate) =>
            candidate.state === "done" || candidate.state === "skipped",
    );
    return {
        type: "markPhase",
        phase: "summary",
        record: {
            state: done ? "done" : "pending",
            reason: done ? "completed" : reason,
            generation: facts.generation,
            inputs: input,
            at: facts.at,
            steps: { ...steps },
            staleFingerprint: facts.phases.summary?.staleFingerprint,
            profileRevisionId: facts.profile?.revisionId,
        },
    };
}

function plaudTasksPending(
    facts: PipelineFacts,
    input: ContentRevisionInput,
    minimumGeneration?: number,
): boolean {
    const source = facts.plaudTasks;
    if (
        facts.item.kind !== "audio" ||
        !source ||
        facts.summary.edited ||
        (facts.summary.manualRefreshOnly && facts.summary.source !== "plaud") ||
        facts.profile?.tasksEnabled === false ||
        !facts.profile?.automatic.summary ||
        stepProviderAvailable(facts, "summary")
    ) {
        return false;
    }
    const step = facts.phases.summary?.steps?.summary;
    const outcome = step?.outcome;
    const plaudTerminal =
        ((step?.state === "failed" && outcome?.kind === "failed") ||
            (step?.state === "skipped" &&
                step.reason === "outdated" &&
                outcome?.kind === "skipped")) &&
        outcome.plaudAction === true;
    const sameFingerprint = step?.sourceFingerprint === source.fingerprint;
    if (
        sameFingerprint &&
        plaudTerminal &&
        step.sourceRevision !== source.sourceRevision
    )
        return true;

    if (minimumGeneration === undefined && sameFingerprint) {
        return (
            step.state === "skipped" &&
            (step.reason === "source_changed" ||
                (source.hasUnnormalizedItems === true &&
                    step.reason === "outdated" &&
                    step.outcome?.kind === "skipped" &&
                    !step.outcome.usesNormalizedPlaudItems))
        );
    }
    return (
        !stepRequested(
            facts.phases.summary,
            "summary",
            input,
            minimumGeneration,
        ) ||
        !sameFingerprint ||
        (step.reason !== "plaud_tasks" && !plaudTerminal)
    );
}

function plaudTasksAction(
    facts: PipelineFacts,
    input: ContentRevisionInput,
    steps: NonNullable<PhaseRecord["steps"]>,
): PipelineAction {
    const source = facts.plaudTasks;
    if (!source?.fingerprint) throw new Error("Plaud task source is missing");
    const { fingerprint: sourceFingerprint, sourceRevision } = source;
    const keepMatchingProposals =
        !facts.phases.summary?.steps?.summary?.sourceFingerprint &&
        !facts.summary.refreshRequested &&
        !processAgainPending(facts.phases);
    const content = {
        contentId: input.contentId,
        contentSourceId: input.contentSourceId,
        contentRevision: input.contentRevision,
    };
    steps.summary = {
        ...content,
        generation: facts.generation,
        profileRevisionId: facts.profile?.revisionId,
        state: "done",
        reason: "plaud_tasks",
        sourceFingerprint,
        sourceRevision,
    };
    const currentSteps = Object.values(steps).filter(
        (candidate) =>
            candidate.contentId === input.contentId &&
            (candidate.contentSourceId ??
                facts.phases.summary?.inputs?.contentSourceId) ===
                input.contentSourceId &&
            candidate.contentRevision === input.contentRevision,
    );
    const done = currentSteps.every(
        (candidate) =>
            candidate.state === "done" || candidate.state === "skipped",
    );
    return {
        type: "applyPlaudTasks",
        sourceFingerprint,
        ...(keepMatchingProposals && { keepMatchingProposals: true }),
        content,
        record: {
            state: done ? "done" : "pending",
            reason: done ? "completed" : "plaud_tasks",
            generation: facts.generation,
            inputs: content,
            at: facts.at,
            steps: { ...steps },
            staleFingerprint: facts.phases.summary?.staleFingerprint,
            profileRevisionId: facts.profile?.revisionId,
        },
        ...(source.hasUnnormalizedItems && {
            hasUnnormalizedItems: true,
        }),
    };
}

function summaryFailureRecord(facts: PipelineFacts): PhaseRecord | null {
    const summary = facts.phases.summary;
    if (!summary?.steps || !facts.summary.failed) return null;
    const steps = { ...summary.steps };
    let changed = false;
    for (const step of ["title", "topics", "summary"] as const) {
        const current = steps[step];
        const failed = facts.summary.failed[step];
        if (
            !current ||
            !failed ||
            current.state === "failed" ||
            current.state === "done" ||
            current.state === "skipped" ||
            current.state === "outdated" ||
            Date.parse(failed.completedAt) < Date.parse(summary.at)
        ) {
            continue;
        }
        steps[step] = {
            ...current,
            state: "failed",
            reason: failed.errorCode,
            generation: facts.generation,
        };
        changed = true;
    }
    if (!changed) return null;
    return {
        ...summary,
        generation: facts.generation,
        at: facts.at,
        steps,
    };
}

function recoveredSummaryRecord(
    facts: PipelineFacts,
    input: ContentRevisionInput,
): PhaseRecord | null {
    const summary = facts.phases.summary;
    if (
        !facts.summary.current ||
        facts.summary.refreshRequested ||
        facts.summary.jobActive ||
        !summary ||
        !sameInput(summary, input) ||
        ["done", "failed", "skipped"].includes(
            summary.steps?.summary?.state ?? "",
        ) ||
        summary.reason === "profile_changed"
    )
        return null;
    const steps = {
        ...summary.steps,
        summary: {
            ...summary.steps?.summary,
            ...input,
            state: "done" as const,
            reason: "generated",
            generation: facts.generation,
            profileRevisionId: facts.profile?.revisionId,
        },
    };
    const done = Object.values(steps).every(
        (step) => step.state === "done" || step.state === "skipped",
    );
    return {
        ...summary,
        steps,
        state: done ? "done" : "pending",
        reason: done ? "completed" : summary.reason,
        generation: facts.generation,
        at: facts.at,
    };
}

function planMail(
    facts: PipelineFacts,
    input: ContentRevisionInput,
    minimumGeneration?: number,
): PipelineAction[] {
    const mail = facts.mail;
    if (!mail || mail.autoGenerated) {
        return [];
    }

    const actions: PipelineAction[] = [];
    const steps = { ...facts.phases.summary?.steps };
    for (const step of ["summary"] as const) {
        if (
            step === "summary" &&
            (facts.summary.edited || facts.summary.manualRefreshOnly)
        )
            continue;
        if (
            facts.profile?.automatic[step] &&
            !stepProviderAvailable(facts, step) &&
            !stepRequested(facts.phases.summary, step, input, minimumGeneration)
        ) {
            actions.push(
                skippedSummaryStepMarker(
                    facts,
                    input,
                    step,
                    steps,
                    "no_provider",
                ),
            );
        }
    }
    if (
        summaryRunsAutomatically(facts) &&
        !facts.summary.manualRefreshOnly &&
        !stepRequested(
            facts.phases.summary,
            "summary",
            input,
            minimumGeneration,
            true,
            learnHoldReleased(facts.phases.learn),
        )
    ) {
        actions.push({ type: "queueSummary", presetId: null, strict: true });
        actions.push(
            summaryStepMarker(facts, input, "summary", steps, "mail-arrival"),
        );
    }

    return actions;
}

function learnSkipReason(
    facts: PipelineFacts,
    content: NonNullable<PipelineFacts["content"]>,
): "profile_off" | "hosted" | "no_provider" | "no_timings" | null {
    if (facts.item.kind === "audio" && !content.timed) return "no_timings";
    const automatic =
        facts.profile?.learn?.automatic ??
        facts.profile?.automatic.learn ??
        false;
    if (!automatic) return "profile_off";
    const availability =
        facts.learnAvailability ??
        (facts.hasEnhancementCredential ? "available" : "no_provider");
    if (availability !== "available") return availability;
    return null;
}

function autoLearnSource(
    facts: PipelineFacts,
    content: NonNullable<PipelineFacts["content"]>,
): Extract<PipelineAction, { type: "startAutoLearn" }>["source"] {
    if (facts.item.kind === "mail") return "mail";
    if (content.contentSourceId === "plaud") return "plaud";
    return "riffado";
}

function learnSkipMatches(
    learn: PhaseRecord | undefined,
    reason: NonNullable<ReturnType<typeof learnSkipReason>>,
    minimumGeneration: number | undefined,
    input: ContentRevisionInput,
): boolean {
    return (
        phaseMatches(learn, "skipped", reason, minimumGeneration, input) ||
        (reason === "profile_off" &&
            phaseMatches(
                learn,
                "skipped",
                "disabled",
                minimumGeneration,
                input,
            ))
    );
}

function sameProblems(
    left: PhaseRecord["problems"],
    right: NonNullable<PipelineFacts["share"]>["problems"],
): boolean {
    const previous = left ?? [];
    return (
        previous.length === right.length &&
        right.every((problem, index) => {
            const prior = previous[index];
            if (problem.kind !== prior?.kind) return false;
            if (
                problem.kind === "tasks_unreviewed" &&
                prior.kind === "tasks_unreviewed"
            )
                return prior.waiting === problem.waiting;
            if (
                problem.kind === "unresolved_speakers" &&
                prior.kind === "unresolved_speakers"
            )
                return (
                    prior.source === problem.source &&
                    prior.labels.length === problem.labels.length &&
                    problem.labels.every(
                        (label, i) => label === prior.labels[i],
                    )
                );
            return true;
        })
    );
}

function planShareBlock(
    facts: PipelineFacts,
    actions: PipelineAction[],
): boolean {
    const problems = facts.share?.problems ?? [];
    if (problems.length === 0) return false;
    const current = facts.phases.share;
    if (
        current?.state !== "waiting" ||
        current.reason !== "gate_blocked" ||
        !sameProblems(current.problems, problems)
    ) {
        const waiting = markPhase(facts, "share", "waiting", "gate_blocked");
        if (waiting.type === "markPhase") waiting.record.problems = problems;
        actions.push(waiting);
    }
    return true;
}

function shareHeld(facts: PipelineFacts): boolean {
    return Boolean(
        facts.share?.cutJobActive ||
            trimHolds(facts.phases.trim) ||
            facts.phases.share?.jobId ||
            facts.phases.share?.state === "failed",
    );
}

function shareAwaitsConfirmation(facts: PipelineFacts): boolean {
    return Boolean(facts.manualOnly && facts.share?.confirmationRequired);
}

function planShare(facts: PipelineFacts, actions: PipelineAction[]): void {
    if (facts.categorization.intendedFolderIds.length === 0) return;
    if (shareHeld(facts)) return;
    if ((facts.phases.share?.generation ?? -1) >= facts.generation) return;
    if (shareAwaitsConfirmation(facts)) {
        if (
            !phaseMatches(
                facts.phases.share,
                "waiting",
                "confirmation_required",
                facts.generation,
            )
        ) {
            actions.push(
                markPhase(facts, "share", "waiting", "confirmation_required"),
            );
        }
        return;
    }
    if (planShareBlock(facts, actions)) return;
    const summaryQueued = actions.some(
        (action) => action.type === "queueSummary",
    );
    if (
        summaryQueued ||
        (facts.summary.phaseJobActive ?? facts.summary.jobActive)
    ) {
        return;
    }
    actions.push({ type: "executeShares" });
}

function planReleasedAudio(
    facts: PipelineFacts,
    input: ContentRevisionInput,
    releaseGeneration: number,
    keepStoredTopics: boolean,
    minimumGeneration?: number,
): PipelineAction[] {
    const actions: PipelineAction[] = [];
    const steps = { ...facts.phases.summary?.steps };
    const notRequested = (step: SummaryStepName, retryNoProvider = false) =>
        !stepRequested(
            facts.phases.summary,
            step,
            input,
            minimumGeneration === undefined
                ? releaseGeneration
                : Math.max(releaseGeneration, minimumGeneration),
            retryNoProvider,
            true,
            keepStoredTopics,
        );
    for (const step of ["topics", "summary"] as const) {
        if (
            step === "summary" &&
            (facts.summary.edited || facts.summary.manualRefreshOnly)
        )
            continue;
        if (
            facts.profile?.automatic[step] &&
            !stepProviderAvailable(facts, step) &&
            notRequested(step)
        ) {
            if (
                step === "summary" &&
                plaudTasksPending(facts, input, minimumGeneration)
            ) {
                continue;
            }
            actions.push(
                skippedSummaryStepMarker(
                    facts,
                    input,
                    step,
                    steps,
                    "no_provider",
                ),
            );
        }
    }

    if (
        facts.profile?.automatic.topics &&
        stepProviderAvailable(facts, "topics") &&
        notRequested("topics", true)
    ) {
        actions.push({
            type: "queueTopics",
            strict: true,
            ...(input.contentSourceId === "plaud"
                ? { source: "plaud" as const }
                : {}),
        });
        actions.push(
            summaryStepMarker(facts, input, "topics", steps, "learn-released"),
        );
    }

    if (plaudTasksPending(facts, input, minimumGeneration)) {
        actions.push(plaudTasksAction(facts, input, steps));
    } else if (
        summaryRunsAutomatically(facts) &&
        !facts.summary.manualRefreshOnly &&
        !facts.summary.jobActive &&
        (!facts.summary.exists ||
            facts.summary.stale ||
            facts.summary.refreshRequested) &&
        notRequested("summary", true)
    ) {
        actions.push({
            type: "queueSummary",
            presetId: null,
            strict: true,
        });
        actions.push(
            summaryStepMarker(facts, input, "summary", steps, "learn-released"),
        );
    }
    return actions;
}

function planTranscriptAudio(
    facts: PipelineFacts,
    input: ContentRevisionInput & { timed: boolean },
    keepStoredTopics: boolean,
    minimumGeneration?: number,
): PipelineAction[] {
    const actions: PipelineAction[] = [];
    const steps = { ...facts.phases.summary?.steps };
    const notRequested = (step: SummaryStepName, retryNoProvider = false) =>
        !stepRequested(
            facts.phases.summary,
            step,
            input,
            minimumGeneration,
            retryNoProvider,
            step === "summary" && !facts.summaryDueAt,
            keepStoredTopics,
        );
    const providerSteps = input.timed
        ? (["topics", "summary"] as const)
        : (["summary"] as const);
    for (const step of providerSteps) {
        if (
            step === "summary" &&
            (facts.summary.edited || facts.summary.manualRefreshOnly)
        )
            continue;
        if (
            facts.profile?.automatic[step] &&
            !stepProviderAvailable(facts, step) &&
            notRequested(step)
        ) {
            if (
                step === "summary" &&
                plaudTasksPending(facts, input, minimumGeneration)
            ) {
                continue;
            }
            actions.push(
                skippedSummaryStepMarker(
                    facts,
                    input,
                    step,
                    steps,
                    "no_provider",
                ),
            );
        }
    }

    if (!input.timed) {
        if (notRequested("topics")) {
            actions.push(
                skippedSummaryStepMarker(
                    facts,
                    input,
                    "topics",
                    steps,
                    "no_timings",
                ),
            );
        }
    } else if (
        facts.profile?.automatic.topics &&
        stepProviderAvailable(facts, "topics") &&
        notRequested("topics", true)
    ) {
        actions.push({
            type: "queueTopics",
            strict: true,
            ...(input.contentSourceId === "plaud"
                ? { source: "plaud" as const }
                : {}),
        });
        actions.push(
            summaryStepMarker(facts, input, "topics", steps, "transcript"),
        );
    }

    if (plaudTasksPending(facts, input, minimumGeneration)) {
        actions.push(plaudTasksAction(facts, input, steps));
    } else if (
        summaryRunsAutomatically(facts) &&
        !facts.summary.manualRefreshOnly &&
        notRequested("summary", true)
    ) {
        actions.push({
            type: "queueSummary",
            presetId: null,
            strict: true,
        });
        actions.push(
            summaryStepMarker(facts, input, "summary", steps, "transcript"),
        );
    }
    return actions;
}

function legacyContentAlreadyHandled(facts: PipelineFacts): boolean {
    const categorize = facts.phases.categorize;
    if (categorize?.reason !== "legacy") return false;
    if (!facts.content) return true;
    const input = facts.content;
    const learn = facts.phases.learn;
    if (
        learn?.reason !== "legacy" ||
        learn.state !== "done" ||
        !sameInput(learn, input)
    ) {
        return false;
    }
    const steps =
        facts.item.kind === "audio"
            ? (["title", "topics", "summary"] as const)
            : (["title", "summary"] as const);
    return steps.every((step) =>
        stepRequested(facts.phases.summary, step, input),
    );
}

function taskReviewActions(
    facts: PipelineFacts,
    summarySettled = facts.phases.summary?.state === "done" ||
        facts.phases.summary?.state === "skipped",
): PipelineAction[] {
    if (facts.taskReview.proposals + facts.taskReview.followUps === 0) {
        if (
            (!summarySettled && !facts.phases.taskReview) ||
            phaseMatches(
                facts.phases.taskReview,
                "done",
                "reviewed",
                facts.generation,
            )
        ) {
            return [];
        }
        return [markPhase(facts, "taskReview", "done", "reviewed")];
    }
    if (
        phaseMatches(
            facts.phases.taskReview,
            "waiting",
            "needs_review",
            facts.generation,
        )
    ) {
        return [];
    }
    return [markPhase(facts, "taskReview", "waiting", "needs_review")];
}

function automaticTranscribePhase(
    facts: PipelineFacts,
    state: "running" | "failed",
    reason: string,
): PipelineAction {
    return {
        type: "markPhase",
        phase: "transcribe",
        record: {
            state,
            reason,
            automatic: true,
            generation: facts.generation,
            at: facts.at,
        },
    };
}

function placementPreservesStartedPhase(
    facts: PipelineFacts,
    record: PhaseRecord | undefined,
): boolean {
    return Boolean(
        facts.phases.categorize?.placementProfile &&
            record &&
            (record.state === "done" ||
                record.state === "running" ||
                record.state === "failed" ||
                Object.values(record.steps ?? {}).some(
                    (step) =>
                        step.state === "done" ||
                        step.state === "running" ||
                        step.state === "pending",
                )),
    );
}

/**
 * Which completed steps the planner runs again once a new own transcript of a
 * recording replaces their input: the Learn skip rule, and the Summary
 * conditions of the path that follows (a Learn release requires a summary
 * the new reading makes stale).
 */
export function rerunsAfterNewTranscript(facts: PipelineFacts): {
    learn: boolean;
    summary: boolean;
} {
    const content = pipelineContent(facts);
    if (facts.manualOnly || facts.item.kind !== "audio" || !content)
        return { learn: false, summary: false };
    const learn =
        learnSkipReason(facts, {
            ...content,
            timed: facts.transcription?.riffado?.timed ?? content.timed,
        }) === null;
    const next = facts.summary.afterNewTranscript;
    return {
        learn,
        summary:
            summaryRunsAutomatically(facts) &&
            next?.replaceable !== false &&
            (!learn ||
                !facts.summary.exists ||
                next?.stale === true ||
                facts.summary.refreshRequested === true),
    };
}

/** Decide the work due solely from durable item facts. */
export function planAdvance(facts: PipelineFacts): PipelinePlan {
    const plan = planProcessing(facts);
    if (
        facts.view === "private" &&
        facts.item.exists &&
        !facts.item.deleted &&
        facts.categorization.intendedFolderIds.length > 0 &&
        facts.share?.problems.some(isShareReviewProblem) &&
        !shareHeld(facts) &&
        !shareAwaitsConfirmation(facts) &&
        !plan.actions.some(
            (action) =>
                action.type === "completeCategorization" ||
                (action.type === "markPhase" && action.phase === "share"),
        )
    ) {
        planShareBlock(facts, plan.actions);
    }
    return plan;
}

function planProcessing(facts: PipelineFacts): PipelinePlan {
    if (facts.view === "org") return { actions: [] };
    if (!facts.item.exists || facts.item.deleted) {
        return { actions: [], reason: "gone" };
    }

    if (legacyContentAlreadyHandled(facts)) {
        const actions: PipelineAction[] = facts.legacyFallback
            ? Object.entries(facts.phases).flatMap(([phase, record]) =>
                  record
                      ? [
                            {
                                type: "markPhase" as const,
                                phase: phase as keyof PipelineFacts["phases"],
                                record,
                            },
                        ]
                      : [],
              )
            : [];
        if (facts.item.kind === "audio") planShare(facts, actions);
        return { actions };
    }

    const mail = facts.mail;
    if (
        facts.item.kind === "mail" &&
        (mail?.autoGenerated || mail?.unreadable)
    ) {
        const reason = mail.autoGenerated ? "machine_sent" : "unreadable";
        if (
            phaseMatches(
                facts.phases.categorize,
                "not_processed",
                reason,
                facts.generation,
            )
        ) {
            return { actions: [] };
        }
        return {
            actions: [markPhase(facts, "categorize", "not_processed", reason)],
        };
    }

    const placementCount =
        facts.categorization.placementFolderIds.length +
        facts.categorization.intendedFolderIds.length;
    const categorize = facts.phases.categorize;
    const legacyCategorized =
        categorize?.state === "done" && categorize.reason === "legacy";
    const categorized =
        facts.legacyContinuation === true ||
        facts.profileUnavailable === true ||
        (categorize?.state === "done" &&
            (legacyCategorized ||
                facts.phases.share?.reason === "cancelled" ||
                (placementCount > 0 && facts.categorization.profileAssigned)));
    const actions: PipelineAction[] = [];
    if (!categorized) {
        if (placementCount === 0) {
            if (
                phaseMatches(
                    categorize,
                    "waiting",
                    "needs_folder",
                    facts.generation,
                )
            ) {
                return { actions: [] };
            }
            return {
                actions: [
                    markPhase(facts, "categorize", "waiting", "needs_folder"),
                ],
            };
        }
        if (!facts.categorization.profileAssigned) {
            const resolved = facts.categorization.resolvedProfile;
            if (resolved) {
                return {
                    actions: [
                        {
                            type: "completeCategorization",
                            ...resolved,
                        },
                    ],
                };
            }
            if (
                phaseMatches(
                    categorize,
                    "waiting",
                    "needs_profile",
                    facts.generation,
                )
            ) {
                return { actions: [] };
            }
            return {
                actions: [
                    markPhase(facts, "categorize", "waiting", "needs_profile"),
                ],
            };
        }
        actions.push(markPhase(facts, "categorize", "done", "categorized"));
    }

    if (facts.profileUnavailable) {
        if (
            !phaseMatches(
                categorize,
                "failed",
                "profile_unavailable",
                undefined,
            )
        ) {
            actions.push(
                markPhase(facts, "categorize", "failed", "profile_unavailable"),
            );
        }
        return { actions };
    }

    const minimumGeneration = minimumProcessingGeneration(facts);
    const summaryMinimumGeneration = facts.summary.refreshRequested
        ? categorize?.summaryRefresh?.generation
        : minimumGeneration;

    const profileHasAutomaticStep =
        facts.profile?.transcribe?.automatic === true ||
        Object.values(facts.profile?.automatic ?? {}).some(Boolean);
    const waitingForProcessAgain = processAgainPending(facts.phases);
    if (
        waitingForProcessAgain &&
        !facts.manualOnly &&
        profileHasAutomaticStep &&
        facts.phases.trim?.state !== "outdated"
    ) {
        planShare(facts, actions);
        return { actions };
    }

    const profileTranscription = facts.profile?.transcribe;
    const content = pipelineContent(facts);

    const transcribeSkipReason = facts.transcription?.contentReaped
        ? "content_reaped"
        : facts.transcription?.audioReaped
          ? "audio_reaped"
          : null;
    if (!content) {
        if (
            facts.item.kind === "audio" &&
            transcribeSkipReason &&
            !phaseMatches(
                facts.phases.transcribe,
                "skipped",
                transcribeSkipReason,
                minimumGeneration,
            )
        ) {
            actions.push(
                markPhase(facts, "transcribe", "skipped", transcribeSkipReason),
            );
        }
        if (facts.manualOnly) {
            const transcribe = facts.phases.transcribe;
            const failure = facts.transcription?.failed;
            if (
                transcribe?.state === "running" &&
                failure &&
                Date.parse(failure.completedAt) >= Date.parse(transcribe.at)
            ) {
                actions.push(
                    automaticTranscribePhase(
                        facts,
                        "failed",
                        failure.errorCode,
                    ),
                );
            }
            for (const phase of ["transcribe", "learn", "summary"] as const) {
                const current = facts.phases[phase];
                if (placementPreservesStartedPhase(facts, current)) continue;
                if (
                    current?.state === "skipped" &&
                    current.reason === "manual_only" &&
                    (minimumGeneration === undefined ||
                        current.generation >= minimumGeneration)
                ) {
                    continue;
                }
                actions.push(markManualOnlyPhase(facts, phase));
            }
            actions.push(...taskReviewActions(facts, true));
            planShare(facts, actions);
            return { actions };
        }
        if (facts.item.kind === "audio") {
            if (transcribeSkipReason) return { actions };
            if (profileTranscription?.automatic) {
                const transcribe = currentTranscriptionPhase(facts.phases);
                const failed = facts.transcription?.failed;
                if (
                    failed &&
                    transcribe?.state === "running" &&
                    transcribe.reason === "automatic" &&
                    Date.parse(failed.completedAt) >= Date.parse(transcribe.at)
                ) {
                    actions.push(
                        automaticTranscribePhase(
                            facts,
                            "failed",
                            failed.errorCode,
                        ),
                    );
                } else if (transcribe?.state === "failed") {
                    return { actions };
                } else if (!facts.transcription?.jobActive) {
                    if (facts.transcription?.sharedReadOnly) return { actions };
                    actions.push({ type: "queueTranscription" });
                    actions.push(
                        automaticTranscribePhase(facts, "running", "automatic"),
                    );
                } else if (
                    !phaseMatches(
                        facts.phases.transcribe,
                        "running",
                        "automatic",
                        minimumGeneration,
                    )
                ) {
                    actions.push(
                        automaticTranscribePhase(facts, "running", "automatic"),
                    );
                }
            } else if (
                !phaseMatches(
                    facts.phases.transcribe,
                    "waiting",
                    "needs_transcript",
                    minimumGeneration,
                )
            ) {
                actions.push(
                    markPhase(
                        facts,
                        "transcribe",
                        "waiting",
                        "needs_transcript",
                    ),
                );
            }
        } else if (
            !phaseMatches(
                facts.phases.learn,
                "waiting",
                "needs_content",
                minimumGeneration,
            )
        ) {
            actions.push(markPhase(facts, "learn", "waiting", "needs_content"));
        }
        return { actions };
    }

    if (
        facts.item.kind === "audio" &&
        content.contentSourceId !== "riffado" &&
        content.contentSourceId !== "plaud"
    ) {
        return { actions: [], reason: "gone" };
    }

    const input = {
        contentId: content.contentId,
        contentSourceId: content.contentSourceId,
        contentRevision: content.contentRevision,
    };
    const learnBeforeOutdating = facts.phases.learn;
    const latestRun = facts.latestLearnRun;
    const summary = facts.phases.summary;
    const keepStoredTopics =
        !facts.summary.refreshRequested &&
        !waitingForProcessAgain &&
        (!summary?.inputs || sameInput(summary, input)) &&
        facts.storedTopics?.some((stored) => sameContent(stored, input)) ===
            true;
    const outdated = markPhasesOutdatedForInputs(
        facts.phases,
        input,
        facts.generation,
        facts.at,
        facts.summary.stale,
        facts.summary.staleFingerprint,
        keepStoredTopics && facts.summary.manualRefreshOnly === true,
    );
    if (
        learnBeforeOutdating?.reason === "manual_finished" &&
        sameInput(learnBeforeOutdating, input) &&
        latestRun?.status === "finished" &&
        !latestRun.input
    ) {
        outdated.phases.learn = {
            ...learnBeforeOutdating,
            state: "outdated",
            reason: "content_changed",
            generation: facts.generation,
            at: facts.at,
        };
        outdated.changed.push("learn");
    }
    for (const phase of outdated.changed) {
        const record = outdated.phases[phase];
        if (record) actions.push({ type: "markPhase", phase, record });
    }
    facts = { ...facts, phases: outdated.phases };
    const recoveredSummary = recoveredSummaryRecord(facts, input);
    if (recoveredSummary) {
        actions.push({
            type: "markPhase",
            phase: "summary",
            record: recoveredSummary,
        });
        facts = {
            ...facts,
            phases: { ...facts.phases, summary: recoveredSummary },
        };
    }
    const failedSummary = summaryFailureRecord(facts);
    if (failedSummary) {
        actions.push({
            type: "markPhase",
            phase: "summary",
            record: failedSummary,
        });
        facts = {
            ...facts,
            phases: { ...facts.phases, summary: failedSummary },
        };
    }

    if (facts.item.kind === "mail") {
        if (
            !phaseMatches(
                facts.phases.transcribe,
                "skipped",
                "not-applicable",
                minimumGeneration,
            )
        ) {
            actions.push(
                markPhase(facts, "transcribe", "skipped", "not-applicable"),
            );
        }
    } else {
        const transcribeReason =
            content.contentSourceId === "plaud"
                ? "plaud-transcript"
                : "content-available";
        if (
            !phaseMatches(
                facts.phases.transcribe,
                "done",
                transcribeReason,
                minimumGeneration,
                input,
            )
        ) {
            actions.push(
                markPhase(facts, "transcribe", "done", transcribeReason, input),
            );
        }
    }

    const learn = facts.phases.learn;
    const jobSettledCurrentRun =
        latestRun?.status === "finished" &&
        latestRun.input !== undefined &&
        sameInput(learnBeforeOutdating, latestRun.input) &&
        (sameInput(learnBeforeOutdating, input) ||
            sameInput(facts.phases.transcribe, input));
    const jobSettledDone =
        jobSettledCurrentRun &&
        learnBeforeOutdating?.state === "done" &&
        learn?.state === "outdated";
    if (facts.manualOnly) {
        if (trimHolds(facts.phases.trim)) {
            actions.push({ type: "resolveTrim", reason: "profile_off" });
            return { actions };
        }
        if (
            facts.summaryDueAt &&
            Date.parse(facts.summaryDueAt) < Date.parse(facts.at)
        ) {
            actions.push({ type: "releaseLearnTimeout" });
        } else if (facts.learnRunReadyForReview) {
            const reason = facts.summaryDueAt
                ? "review_pending"
                : "manual_review_pending";
            if (
                !phaseMatches(
                    learn,
                    "waiting",
                    reason,
                    minimumGeneration,
                    input,
                )
            ) {
                actions.push({
                    type: "markPhase",
                    phase: "learn",
                    record: {
                        ...learn,
                        state: "waiting",
                        reason,
                        generation: facts.generation,
                        at: facts.at,
                        inputs: input,
                    },
                });
            }
        } else if (
            facts.summaryDueAt &&
            !facts.learnRunInFlight &&
            !facts.learnCorrectionInFlight
        ) {
            actions.push({ type: "releaseLearnHold" });
        } else if (
            latestRun?.status === "finished" &&
            latestRun.input &&
            (learn?.state === "running" ||
                (learn?.state === "waiting" &&
                    learn.reason === "manual_review_pending" &&
                    sameInput(learn, input)) ||
                (jobSettledCurrentRun &&
                    learnBeforeOutdating?.state === "waiting" &&
                    learnBeforeOutdating.reason === "review_pending") ||
                jobSettledDone) &&
            !facts.learnRunOpen &&
            !facts.learnCorrectionInFlight
        ) {
            actions.push(
                markPhase(facts, "learn", "done", "manual_finished", input),
            );
        }
        for (const phase of ["learn", "summary"] as const) {
            const current = facts.phases[phase];
            if (
                phase === "learn" &&
                (facts.learnRunOpen ||
                    facts.learnCorrectionInFlight ||
                    facts.summaryDueAt ||
                    actions.some(
                        (action) =>
                            action.type === "markPhase" &&
                            action.phase === "learn",
                    ))
            )
                continue;
            if (current?.state === "outdated") {
                if (
                    phase !== "summary" ||
                    current.reason !== "learn_changed" ||
                    facts.summary.stale ||
                    facts.summary.jobActive
                )
                    continue;
            } else if (
                (phase !== "learn" || current?.state !== "running") &&
                placementPreservesStartedPhase(facts, current)
            )
                continue;
            if (phase === "learn" && current?.state === "done") continue;
            if (
                current?.state === "skipped" &&
                current.reason === "manual_only" &&
                (minimumGeneration === undefined ||
                    current.generation >= minimumGeneration)
            ) {
                continue;
            }
            actions.push(markManualOnlyPhase(facts, phase));
        }
        actions.push(...taskReviewActions(facts, true));
        planShare(facts, actions);
        return { actions };
    }
    if (facts.item.kind === "audio" && facts.profile?.trim) {
        const trimInput = facts.trimContent ?? input;
        const trim = facts.phases.trim;
        const evaluationGeneration =
            categorize?.reason === "process_again"
                ? categorize.generation
                : undefined;
        const enabled = facts.profile.trim.automatic;
        if (!enabled && trimHolds(trim)) {
            actions.push({ type: "resolveTrim", reason: "profile_off" });
            return { actions };
        }
        if (enabled) {
            if (facts.transcription?.jobActive || facts.share?.cutJobActive)
                return { actions };
            if (
                trim?.state === "waiting" &&
                trim.waitingFor?.kind === "trimReview"
            ) {
                if (trim.waitingFor.until && trim.waitingFor.until <= facts.at)
                    actions.push({ type: "resolveTrim", reason: "timed_out" });
                return { actions };
            }
            if (trim?.jobId) return { actions };
            const settled =
                trim &&
                ["done", "skipped", "failed"].includes(trim.state) &&
                trim.reason !== "content_changed" &&
                sameInput(trim, trimInput) &&
                (evaluationGeneration === undefined ||
                    trim.generation >= evaluationGeneration ||
                    trim.reason === "cut_applied");
            const completedBeforeTrim =
                !trim &&
                evaluationGeneration === undefined &&
                (["learn", "summary", "taskReview"] as const).some((phase) =>
                    sameInput(facts.phases[phase], trimInput),
                );
            if (!settled && !completedBeforeTrim) {
                actions.push({ type: "queueTrim", input: trimInput });
                return { actions };
            }
        }
    }
    const timedOut = !facts.summaryDueAt && learnReviewTimedOut(learn, input);
    if (
        learn?.jobId &&
        learn.reason !== "correcting" &&
        !timedOut &&
        !facts.learnRunOpen &&
        !facts.learnCorrectionInFlight
    )
        return { actions };
    const planSummary = () => {
        if (
            facts.summary.edited &&
            !stepRequested(
                facts.phases.summary,
                "summary",
                input,
                summaryMinimumGeneration,
            )
        ) {
            actions.push(
                skippedSummaryStepMarker(
                    facts,
                    input,
                    "summary",
                    { ...facts.phases.summary?.steps },
                    "hand_edited",
                ),
            );
        }
        if (facts.item.kind === "mail") {
            actions.push(...planMail(facts, input, summaryMinimumGeneration));
        } else if (learnHoldReleased(learn) && sameInput(learn, input)) {
            actions.push(
                ...planReleasedAudio(
                    facts,
                    input,
                    learn.generation,
                    keepStoredTopics,
                    summaryMinimumGeneration,
                ),
            );
        } else {
            actions.push(
                ...planTranscriptAudio(
                    facts,
                    content,
                    keepStoredTopics,
                    summaryMinimumGeneration,
                ),
            );
        }
        const summarySettled =
            facts.phases.summary?.state === "done" ||
            facts.phases.summary?.state === "skipped" ||
            actions.some(
                (action) =>
                    action.type === "markPhase" &&
                    action.phase === "summary" &&
                    (action.record.state === "done" ||
                        action.record.state === "skipped"),
            );
        const plaudTasksApplied = actions.some(
            (action) => action.type === "applyPlaudTasks",
        );
        if (plaudTasksApplied) {
            return;
        }
        actions.push(...taskReviewActions(facts, summarySettled));
        planShare(facts, actions);
    };

    if (learn?.state === "failed" && !facts.learnCorrectionInFlight) {
        planSummary();
        return { actions };
    }

    if (timedOut) {
        if (learn?.reason === "review_pending_timeout" && !facts.learnRunOpen) {
            actions.push(
                markPhase(
                    facts,
                    "learn",
                    "done",
                    "review_finished_after_timeout",
                    input,
                ),
            );
        }
        planSummary();
        return { actions };
    }

    if (
        facts.summaryDueAt &&
        Date.parse(facts.summaryDueAt) < Date.parse(facts.at)
    ) {
        actions.push({ type: "releaseLearnTimeout" });
        return { actions };
    }

    if (
        facts.learnCorrectionInFlight &&
        (!facts.summaryDueAt || !facts.learnRunOpen)
    ) {
        if (
            !phaseMatches(
                learn,
                "running",
                "correcting",
                minimumGeneration,
                input,
            )
        )
            actions.push(
                markPhase(facts, "learn", "running", "correcting", input),
            );
        return { actions };
    }

    if (learn?.reason === "scope_changed" && !facts.learnRunOpen) {
        const skip = learnSkipReason(facts, content);
        if (skip) {
            actions.push(markPhase(facts, "learn", "skipped", skip, input));
        } else {
            actions.push({
                type: "startAutoLearn",
                input,
                source: autoLearnSource(facts, content),
            });
        }
        return { actions };
    }

    if (facts.summaryDueAt) {
        if (facts.learnRunReadyForReview) {
            if (
                !phaseMatches(
                    learn,
                    "waiting",
                    "review_pending",
                    minimumGeneration,
                    input,
                )
            ) {
                actions.push(
                    markPhase(
                        facts,
                        "learn",
                        "waiting",
                        "review_pending",
                        input,
                    ),
                );
            }
            return { actions };
        }
        if (facts.learnRunInFlight) {
            if (
                !phaseMatches(
                    learn,
                    "running",
                    "started",
                    minimumGeneration,
                    input,
                )
            ) {
                actions.push(
                    markPhase(facts, "learn", "running", "started", input),
                );
            }
            return { actions };
        }
        actions.push({ type: "releaseLearnHold" });
        return { actions };
    }

    if (facts.learnRunReadyForReview) {
        if (
            !phaseMatches(
                learn,
                "waiting",
                "manual_review_pending",
                minimumGeneration,
                input,
            )
        ) {
            actions.push(
                markPhase(
                    facts,
                    "learn",
                    "waiting",
                    "manual_review_pending",
                    input,
                ),
            );
        }
        planSummary();
        return { actions };
    }

    if (
        facts.learnRunInFlight ??
        (facts.learnRunOpen && !facts.learnRunReadyForReview)
    ) {
        if (
            !phaseMatches(learn, "running", "manual", minimumGeneration, input)
        ) {
            actions.push(markPhase(facts, "learn", "running", "manual", input));
        }
        planSummary();
        return { actions };
    }

    if (
        (latestRun?.input &&
            (latestRun.status === "finished" ||
                latestRun.status === "failed") &&
            ((learn?.state === "running" && learn.reason === "manual") ||
                (learn?.state === "waiting" &&
                    learn.reason === "manual_review_pending")) &&
            sameInput(learn, input) &&
            (minimumGeneration === undefined ||
                learn.generation >= minimumGeneration)) ||
        (jobSettledDone &&
            (learnSkipReason(facts, content) !== null ||
                facts.preferredLearnFinished) &&
            (minimumGeneration === undefined ||
                learnBeforeOutdating.generation >= minimumGeneration))
    ) {
        actions.push(
            markPhase(facts, "learn", "done", "manual_finished", input),
        );
        planSummary();
        return { actions };
    }

    if (
        (learn?.state === "done" || learnHoldReleased(learn)) &&
        sameInput(learn, input) &&
        (minimumGeneration === undefined ||
            learn.generation >= minimumGeneration)
    ) {
        planSummary();
        return { actions };
    }

    if (
        learn?.state === "skipped" &&
        learn.reason === "owner_skipped" &&
        sameInput(learn, input)
    ) {
        planSummary();
        return { actions };
    }

    if (learn?.reason === "correcting" && sameInput(learn, input)) {
        if (!learn.jobId)
            actions.push(
                markPhase(facts, "learn", "done", "correction_finished", input),
            );
        planSummary();
        return { actions };
    }

    if (
        facts.preferredLearnFinished &&
        learn?.inputs?.contentId !== input.contentId &&
        (learn?.reason === "correcting" || learn?.reason === "content_changed")
    ) {
        planSummary();
        return { actions };
    }

    const skipReason = learnSkipReason(facts, content);
    if (skipReason) {
        if (
            learn?.state !== "outdated" &&
            !learnSkipMatches(learn, skipReason, minimumGeneration, input)
        ) {
            actions.push(
                markPhase(facts, "learn", "skipped", skipReason, input),
            );
        }
        planSummary();
        return { actions };
    }
    if (
        learn !== undefined &&
        learn.state === "skipped" &&
        ["erased", "gone", "start_failed"].includes(learn.reason ?? "") &&
        sameInput(learn, input) &&
        (minimumGeneration === undefined ||
            learn.generation >= minimumGeneration)
    ) {
        planSummary();
        return { actions };
    }

    actions.push({
        type: "startAutoLearn",
        input,
        source: autoLearnSource(facts, content),
    });
    return { actions };
}
