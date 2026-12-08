import { automaticTitleStepSettled } from "@/lib/pipeline/title-step";
import type {
    ContentRevisionInput,
    PhaseName,
    PhaseRecord,
    PipelinePhases,
    SummaryStepName,
} from "@/lib/pipeline/types";
import { trimHolds } from "@/lib/recordings/trim-proposal";

export type OutdatedReason =
    | "content_changed"
    | "learn_changed"
    | "profile_changed";

const PROFILE_DOWNSTREAM_PHASES = [
    "transcribe",
    "learn",
    "summary",
    "taskReview",
] as const satisfies readonly PhaseName[];

function sameInput(
    stored: ContentRevisionInput | undefined,
    current: ContentRevisionInput,
): boolean {
    return (
        stored?.contentId === current.contentId &&
        stored.contentSourceId === current.contentSourceId &&
        stored.contentRevision === current.contentRevision
    );
}

function outdatedSteps(
    steps: PhaseRecord["steps"],
    generation: number,
    reason: OutdatedReason,
    staleFingerprint?: string,
): PhaseRecord["steps"] {
    if (!steps) return steps;
    return Object.fromEntries(
        Object.entries(steps).map(([name, step]) => {
            if (name === "title" && automaticTitleStepSettled(step)) {
                return [name as SummaryStepName, step];
            }
            if (
                reason === "learn_changed" &&
                staleFingerprint !== undefined &&
                step.inputFingerprint === staleFingerprint &&
                step.state === "done"
            ) {
                return [name as SummaryStepName, step];
            }
            return [
                name as SummaryStepName,
                {
                    ...step,
                    state: "outdated" as const,
                    reason,
                    generation,
                },
            ];
        }),
    );
}

function outdatedRecord(
    record: PhaseRecord,
    generation: number,
    at: string,
    reason: OutdatedReason,
    staleFingerprint?: string,
): PhaseRecord {
    return {
        ...record,
        state: "outdated",
        reason,
        generation,
        at,
        ...(record.steps
            ? {
                  steps: outdatedSteps(
                      record.steps,
                      generation,
                      reason,
                      staleFingerprint,
                  ),
              }
            : {}),
    };
}

/** Mark every already-started phase affected by assigning another profile. */
export function markPhasesOutdatedForProfileChange(
    phases: PipelinePhases,
    generation: number,
    at: string,
): PipelinePhases {
    const next = { ...phases };
    if (trimHolds(phases.trim) && phases.trim)
        next.trim = {
            ...outdatedRecord(phases.trim, generation, at, "profile_changed"),
            jobId: undefined,
        };
    for (const phase of PROFILE_DOWNSTREAM_PHASES) {
        const record = phases[phase];
        if (record) {
            next[phase] = outdatedRecord(
                record,
                generation,
                at,
                "profile_changed",
            );
        }
    }
    return next;
}

/** Whether re-categorization is waiting for an explicit Process again. */
export function processAgainPending(phases: PipelinePhases): boolean {
    const categorizedGeneration = phases.categorize?.generation ?? -1;
    return PROFILE_DOWNSTREAM_PHASES.some((phase) => {
        const record = phases[phase];
        return (
            record?.state === "outdated" &&
            record.reason === "profile_changed" &&
            record.generation >= categorizedGeneration
        );
    });
}

export interface InputOutdatedResult {
    phases: PipelinePhases;
    changed: PhaseName[];
}

/** Mark outputs made from older content or from the pre-Learn rendering. */
export function markPhasesOutdatedForInputs(
    phases: PipelinePhases,
    input: ContentRevisionInput,
    generation: number,
    at: string,
    summaryStale: boolean,
    staleFingerprint = "stale",
    preserveTopics = false,
): InputOutdatedResult {
    const next = { ...phases };
    const changed: PhaseName[] = [];
    const learn = phases.learn;
    if (
        learn?.inputs &&
        !(learn.jobId && learn.reason === "correcting") &&
        !sameInput(learn.inputs, input) &&
        !(learn.state === "outdated" && learn.reason === "content_changed")
    ) {
        next.learn = outdatedRecord(learn, generation, at, "content_changed");
        changed.push("learn");
    }

    const summary = phases.summary;
    const summaryReason =
        summary?.inputs && !sameInput(summary.inputs, input)
            ? "content_changed"
            : summaryStale &&
                (summary?.staleFingerprint !== staleFingerprint ||
                    (summary.steps?.summary?.state === "done" &&
                        summary.steps.summary.inputFingerprint !==
                            staleFingerprint))
              ? "learn_changed"
              : null;
    if (
        summary &&
        summaryReason &&
        !(
            summary.state === "outdated" &&
            summary.reason === summaryReason &&
            (summaryReason !== "learn_changed" ||
                summary.staleFingerprint === staleFingerprint)
        )
    ) {
        next.summary = outdatedRecord(
            summary,
            generation,
            at,
            summaryReason,
            staleFingerprint,
        );
        if (summaryReason === "learn_changed") {
            next.summary.staleFingerprint = staleFingerprint;
            if (preserveTopics && summary.steps?.topics && next.summary.steps)
                next.summary.steps.topics = summary.steps.topics;
        } else {
            delete next.summary.staleFingerprint;
        }
        changed.push("summary");
        if (phases.taskReview) {
            next.taskReview = outdatedRecord(
                phases.taskReview,
                generation,
                at,
                summaryReason,
            );
            changed.push("taskReview");
        }
    }
    return { phases: next, changed };
}
