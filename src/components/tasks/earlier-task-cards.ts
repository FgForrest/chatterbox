import {
    evidenceKey,
    isCardProposal,
    newTaskWords,
} from "@/lib/tasks/evidence-key";
import type { EarlierTaskAnswerKind } from "@/lib/tasks/review-answers";
import type {
    EarlierTaskRights,
    RecordingTasks,
    TaskMatchView,
    TaskUpdateView,
    TaskView,
} from "@/lib/tasks/tasks";

type Assignee = { personId: string; name: string } | null;

/** An earlier task a card offers, with what the summary heard about it. */
export interface EarlierTaskCandidate extends EarlierTaskRights {
    id: string;
    text: string;
    assignee: Assignee;
    dueDate: string | null;
    duePhrase: string | null;
    /** Null for a task made without a recording or mail. */
    homeTitle: string | null;
    homeQuote: string | null;
    match: TaskMatchView | null;
    updates: TaskUpdateView[];
}

/** What a card has chosen, with the field values its chips show. */
export interface EarlierTaskAnswer {
    taskId: string | null;
    answer: EarlierTaskAnswerKind | null;
    dueDate: string | null;
    duePhrase: string | null;
    assignee: Assignee;
    dueChanged: boolean;
    assigneeChanged: boolean;
}

/** One question of the review: what about the earlier task just mentioned. */
export interface EarlierTaskCard {
    /** Stays the same whatever is chosen. */
    key: string;
    candidates: EarlierTaskCandidate[];
    /**
     * What a new task would be made from. Null without a quote, and when
     * another card is about the same words: it could not tell whose it is.
     */
    words: TaskMatchView | TaskUpdateView | null;
    /** The new task said with the same words, whether kept or not. */
    proposal: TaskView | null;
    answer: EarlierTaskAnswer;
}

function fieldUpdates(candidate: EarlierTaskCandidate) {
    return {
        due: candidate.updates.filter(
            (row) => row.kind === "due" || row.kind === "due_phrase",
        ),
        assignee: candidate.updates.filter((row) => row.kind === "assignee"),
    };
}

/** A name heard for the task that no Almanac person surely carries. */
export function unresolvedAssignee(
    candidate: EarlierTaskCandidate,
): string | null {
    const row = candidate.updates.find(
        (update) =>
            update.kind === "assignee" &&
            (update.proposedAssigneeHint !== null ||
                update.proposedAssigneeCheck),
    );
    return row
        ? (row.proposedAssigneeHint ?? row.proposedAssignee?.name ?? null)
        : null;
}

function openAnswer(
    candidate: EarlierTaskCandidate,
    selected: (row: TaskUpdateView) => boolean,
): EarlierTaskAnswer {
    const { due, assignee } = fieldUpdates(candidate);
    const newDue = due.find(selected);
    const newAssignee = assignee.find(selected);
    return {
        taskId: candidate.id,
        answer: "open",
        dueDate: newDue ? newDue.dueDate : candidate.dueDate,
        duePhrase: newDue ? newDue.duePhrase : candidate.duePhrase,
        assignee: newAssignee
            ? newAssignee.proposedAssignee
            : candidate.assignee,
        dueChanged: newDue !== undefined,
        assigneeChanged: newAssignee !== undefined,
    };
}

/** An answer that changes no field of the task. */
export function plainAnswer(
    candidate: EarlierTaskCandidate | undefined,
    answer: EarlierTaskAnswerKind | null,
): EarlierTaskAnswer {
    return {
        taskId: candidate?.id ?? null,
        answer,
        dueDate: candidate?.dueDate ?? null,
        duePhrase: candidate?.duePhrase ?? null,
        assignee: candidate?.assignee ?? null,
        dueChanged: false,
        assigneeChanged: false,
    };
}

/** "Keep open" as first chosen: with the new values the summary suggests. */
export function suggestedOpenAnswer(
    candidate: EarlierTaskCandidate,
): EarlierTaskAnswer {
    return openAnswer(
        candidate,
        (row) =>
            row.kind !== "assignee" ||
            (row.proposedAssigneeHint === null && !row.proposedAssigneeCheck),
    );
}

/** What the summary suggests for a task, never the reviewer's own choice. */
export function suggestion(
    candidate: EarlierTaskCandidate,
): TaskUpdateView | null {
    const suggested = candidate.updates.filter((row) => !row.reviewerChoice);
    return (
        suggested.find((row) => row.kind === "done" || row.kind === "drop") ??
        suggested.find((row) => row.kind !== "attach_merge") ??
        null
    );
}

function savedAnswer(
    candidates: readonly EarlierTaskCandidate[],
    proposal: TaskView | null,
): EarlierTaskAnswer {
    const only = candidates.length === 1 ? candidates[0] : undefined;
    for (const candidate of candidates) {
        const status = candidate.updates.find(
            (row) => row.ticked && (row.kind === "done" || row.kind === "drop"),
        );
        if (status)
            return plainAnswer(
                candidate,
                status.kind === "done" ? "done" : "drop",
            );
        if (
            candidate.match?.ticked ||
            candidate.updates.some((row) => row.ticked)
        )
            return openAnswer(candidate, (row) => row.ticked);
    }
    return plainAnswer(only, proposal?.ticked ? "new" : null);
}

/** The words a new task would be made from. */
function wordsForNewTask(candidates: readonly EarlierTaskCandidate[]) {
    return newTaskWords<TaskMatchView | TaskUpdateView>(
        candidates.flatMap((candidate) => candidate.match ?? []),
        candidates.flatMap((candidate) => candidate.updates),
    );
}

function closes(rows: readonly TaskUpdateView[] | undefined): boolean {
    return Boolean(
        rows?.some(
            (row) =>
                !row.reviewerChoice &&
                (row.kind === "done" || row.kind === "drop"),
        ),
    );
}

/** The cards of a review, from what the server holds. */
export function earlierTaskCards(data: RecordingTasks): EarlierTaskCard[] {
    const updates = new Map<string, TaskUpdateView[]>();
    const informational = new Set<string>();
    for (const row of data.updates) {
        if (row.earlierMention) {
            informational.add(row.task.id);
            continue;
        }
        updates.set(row.task.id, [...(updates.get(row.task.id) ?? []), row]);
    }
    // Several tasks one sentence closes are several questions, not a choice.
    const closedBy = new Map<string, number>();
    for (const match of data.matches)
        if (closes(updates.get(match.candidate.id))) {
            const key = evidenceKey(match);
            closedBy.set(key, (closedBy.get(key) ?? 0) + 1);
        }
    const alternatives = new Set(data.alternatives);
    const groups = new Map<string, EarlierTaskCandidate[]>();
    const matched = new Set<string>();
    for (const match of data.matches) {
        const { candidate } = match;
        matched.add(candidate.id);
        const heard = updates.get(candidate.id) ?? [];
        // Newer information already settled all that was said of it.
        if (
            !match.ambiguous &&
            heard.length === 0 &&
            informational.has(candidate.id)
        )
            continue;
        const words = evidenceKey(match);
        const ownCard =
            !match.ambiguous ||
            (closes(heard) && (closedBy.get(words) ?? 0) > 1);
        const group = ownCard ? match.id : words;
        groups.set(group, [
            ...(groups.get(group) ?? []),
            {
                id: candidate.id,
                text: candidate.text,
                assignee: candidate.assignee,
                dueDate: candidate.dueDate,
                duePhrase: candidate.duePhrase,
                shared: candidate.shared,
                heldUntilShared: candidate.heldUntilShared,
                canEdit: candidate.canEdit,
                canClose: candidate.canClose,
                homeTitle: candidate.homeItem?.title ?? null,
                homeQuote: candidate.quote,
                match,
                updates: heard,
            },
        ]);
    }
    for (const [taskId, heard] of updates) {
        const task = heard[0]?.task;
        if (!task || matched.has(taskId)) continue;
        groups.set(`task:${taskId}`, [
            {
                id: task.id,
                text: task.text,
                assignee: task.assignee,
                dueDate: task.dueDate,
                duePhrase: task.duePhrase,
                shared: task.shared,
                heldUntilShared: task.heldUntilShared,
                canEdit: task.canEdit,
                canClose: task.canClose,
                homeTitle: task.recordingTitle,
                homeQuote: null,
                match: null,
                updates: heard,
            },
        ]);
    }
    const cards = [...groups.values()].map((candidates) => ({
        candidates,
        heard: wordsForNewTask(candidates),
    }));
    return cards.map(({ candidates, heard }) => {
        const shared = cards.some(
            (other) =>
                other.candidates !== candidates &&
                other.heard &&
                heard &&
                evidenceKey(other.heard) === evidenceKey(heard),
        );
        const words = shared ? null : heard;
        const wordsKey = words ? evidenceKey(words) : null;
        const proposal =
            data.proposals.find((row) =>
                isCardProposal(
                    {
                        key: evidenceKey(row),
                        alternative: alternatives.has(row.id),
                    },
                    wordsKey,
                ),
            ) ?? null;
        return {
            key: candidates
                .map((candidate) => candidate.id)
                .sort()
                .join(" "),
            candidates,
            words,
            proposal,
            answer: savedAnswer(candidates, proposal),
        };
    });
}

/** Put one card's freshly stored rows into the data the reviewer sees. */
export function mergeCardReview(
    current: RecordingTasks,
    fresh: RecordingTasks,
    card: EarlierTaskCard,
): RecordingTasks {
    const taskIds = new Set(card.candidates.map((candidate) => candidate.id));
    const freshCard = earlierTaskCards(fresh).find(
        (row) => row.key === card.key,
    );
    const paired = freshCard?.proposal ?? null;
    const before =
        earlierTaskCards(current).find((row) => row.key === card.key)
            ?.proposal ?? null;
    const proposals = current.proposals.flatMap((row) => {
        if (row.id === paired?.id)
            return [{ ...row, ticked: paired.ticked, version: paired.version }];
        return row.id === before?.id ? [] : [row];
    });
    if (paired && !proposals.some((row) => row.id === paired.id))
        proposals.push(paired);
    return {
        ...current,
        taskReviewChanged: true,
        alternatives: fresh.alternatives,
        proposals,
        matches: current.matches.map(
            (row) =>
                (taskIds.has(row.candidate.id) &&
                    fresh.matches.find((other) => other.id === row.id)) ||
                row,
        ),
        updates: [
            ...current.updates.filter((row) => !taskIds.has(row.task.id)),
            ...fresh.updates.filter((row) => taskIds.has(row.task.id)),
        ],
    };
}
