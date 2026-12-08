import type { ContentRevisionInput, PhaseRecord } from "@/lib/pipeline/types";

/** Review timeouts recorded for each transcript source, including legacy phase markers. */
export function learnReviewTimeouts(phase: PhaseRecord | undefined) {
    const input = phase?.inputs;
    if (
        input &&
        (phase.reason === "review_pending_timeout" ||
            phase.reason === "review_finished_after_timeout")
    ) {
        return {
            [input.contentSourceId]: input,
            ...phase.reviewTimeouts,
        };
    }
    return phase?.reviewTimeouts;
}

/** A timed-out review exempts only the same content and revision. */
export function learnReviewTimedOut(
    phase: PhaseRecord | undefined,
    input: ContentRevisionInput,
): boolean {
    const timeout = learnReviewTimeouts(phase)?.[input.contentSourceId];
    return (
        timeout?.contentId === input.contentId &&
        timeout.contentRevision === input.contentRevision
    );
}
