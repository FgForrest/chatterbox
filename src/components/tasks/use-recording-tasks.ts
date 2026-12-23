"use client";

import { useExtracted } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { useItemPartVersion } from "@/components/items/item-detail-store";
import { announceLearnReviewsChanged } from "@/components/learn/review-events";
import {
    type EarlierTaskAnswer,
    type EarlierTaskCard,
    earlierTaskCards,
    mergeCardReview,
} from "@/components/tasks/earlier-task-cards";
import {
    acceptTaskReview,
    addRecordingTask,
    announceTasksChanged,
    answerEarlierTask,
    changeTask,
    fetchRecordingTasks,
    mergeProposalIntoTarget,
    mergeTaskProposals,
    skipTaskReview,
    type TaskMergeOptions,
    TaskRequestError,
    touchTaskReview,
    undoTaskMatch,
} from "@/components/tasks/task-api";
import { useDeferredReviewCommit } from "@/hooks/use-deferred-review-commit";
import { useItemPartReadRevision } from "@/hooks/use-item-part-fetch";
import type { EarlierTaskAnswerInput } from "@/lib/tasks/review-answers";
import type { RecordingTasks, TaskChange, TaskView } from "@/lib/tasks/tasks";

/** A change to one task: what is sent, and what the row shows meanwhile. */
export type TaskRowChange = (
    change: Omit<TaskChange, "version">,
    optimistic: Partial<TaskView>,
) => void;

function waitingDecisions(data: RecordingTasks): number {
    const followUps = new Set(
        data.updates
            .filter((update) => !update.earlierMention)
            .map((update) => update.task.id),
    );
    const earlierMentions = new Set(
        data.updates
            .filter((update) => update.earlierMention)
            .map((update) => update.task.id),
    );
    const matchOnly = new Set(
        data.matches
            .filter(
                (match) =>
                    !followUps.has(match.candidate.id) &&
                    !earlierMentions.has(match.candidate.id),
            )
            .map((match) => match.candidate.id),
    );
    const proposals = new Set(data.proposals.map((proposal) => proposal.id));
    return proposals.size + matchOnly.size + followUps.size;
}

/** The same earlier task can be asked about on two recordings. */
function answerKey(recordingId: string, cardKey: string): string {
    return `${recordingId}:${cardKey}`;
}

/** One recording's tasks and the writes on them, shared by its views. */
export interface RecordingTasksState {
    itemId: string;
    data: RecordingTasks | null;
    failed: boolean;
    refresh?: () => Promise<void>;
    /** The reviewer has proposals or follow-ups to decide on. */
    reviewing: boolean;
    /** How many wait: proposals and follow-ups. */
    waiting: number;
    accepting: boolean;
    skip?: () => void;
    touch?: () => void;
    update: (
        task: TaskView,
        change: Omit<TaskChange, "version">,
        optimistic: Partial<TaskView>,
    ) => void;
    add: (status: "proposed" | "open") => Promise<TaskView | null>;
    merge: (ids: readonly string[]) => Promise<boolean>;
    /** The questions about earlier tasks, with what is chosen on each. */
    cards: readonly EarlierTaskCard[];
    /** Choose on a card; `change` is the one field set by hand. */
    answer: (
        card: EarlierTaskCard,
        chosen: EarlierTaskAnswer,
        change?: Pick<EarlierTaskAnswerInput, "dueDate" | "assigneePersonId">,
    ) => void;
    mergeInto: (
        sourceTaskId: string,
        targetTaskId: string,
        options?: TaskMergeOptions,
    ) => Promise<boolean>;
    undoMatch: (task: TaskView) => Promise<void>;
    /** Accept what is ticked; true when the review is done. */
    accept: () => Promise<boolean>;
}

/**
 * A recording's tasks, read again when `reloadKey` changes (a summary was
 * made). Writes to one row go one after another, each with the version the
 * last one returned; accept and merge wait for them.
 */
export function useRecordingTasks(
    recordingId: string,
    reloadKey: string | number,
): RecordingTasksState {
    const i18n = useExtracted();
    const deferred = useDeferredReviewCommit();
    const version = useItemPartVersion("tasks");
    const revision = useItemPartReadRevision(
        null,
        recordingId,
        version,
        reloadKey,
    );
    const [loaded, setLoaded] = useState<{
        recordingId: string;
        data: RecordingTasks | null;
    }>();
    const data = loaded?.recordingId === recordingId ? loaded.data : null;
    const currentId = useRef(recordingId);
    currentId.current = recordingId;
    const setData = useCallback(
        (
            change:
                | RecordingTasks
                | null
                | ((previous: RecordingTasks | null) => RecordingTasks | null),
        ) => {
            if (currentId.current !== recordingId) return;
            setLoaded((current) => {
                if (typeof change !== "function")
                    return { recordingId, data: change };
                const previous =
                    current?.recordingId === recordingId ? current.data : null;
                return { recordingId, data: change(previous) };
            });
        },
        [recordingId],
    );
    const [failed, setFailed] = useState(false);
    const [accepting, setAccepting] = useState(false);
    // Answers on their way, and those the stored review cannot tell from none.
    const [answers, setAnswers] = useState<
        ReadonlyMap<string, EarlierTaskAnswer>
    >(new Map());
    const latestAnswer = useRef(new Map<string, EarlierTaskAnswer>());
    const dataRef = useRef<RecordingTasks | null>(null);
    dataRef.current = data;
    // Per row: the version the server last returned, and the write in flight.
    const versions = useRef(new Map<string, number>());
    const pending = useRef(new Map<string, Promise<boolean>>());

    const latestRead = useRef(0);
    const writeEpoch = useRef(0);
    const reload = useCallback(
        async (signal?: AbortSignal) => {
            const read = ++latestRead.current;
            const current = () =>
                !signal?.aborted &&
                latestRead.current === read &&
                currentId.current === recordingId;
            try {
                while (current()) {
                    if (signal && pending.current.size > 0) {
                        await Promise.allSettled([...pending.current.values()]);
                        continue;
                    }
                    const epoch = writeEpoch.current;
                    const loaded = await fetchRecordingTasks(
                        recordingId,
                        signal,
                    );
                    if (!current()) return;
                    if (signal && epoch !== writeEpoch.current) continue;
                    const rows = [
                        ...[...loaded.tasks, ...loaded.proposals].map(
                            (row) => [row.id, row.version] as const,
                        ),
                    ];
                    versions.current = new Map(rows);
                    setData(loaded);
                    // An answer stored since, in another tab, replaces "none".
                    const undecided = new Set(
                        earlierTaskCards(loaded)
                            .filter(
                                (card) =>
                                    card.answer.answer === null ||
                                    pending.current.has(`card:${card.key}`),
                            )
                            .map((card) => answerKey(recordingId, card.key)),
                    );
                    setAnswers(
                        (current) =>
                            new Map(
                                [...current].filter(
                                    ([key]) =>
                                        !key.startsWith(
                                            answerKey(recordingId, ""),
                                        ) || undecided.has(key),
                                ),
                            ),
                    );
                    setFailed(false);
                    return;
                }
            } catch {
                if (current()) setFailed(true);
            }
        },
        [recordingId, setData],
    );

    useEffect(() => {
        void revision;
        const controller = new AbortController();
        void reload(controller.signal);
        return () => controller.abort();
    }, [reload, revision]);

    const markChanged = () =>
        setData((current) =>
            current ? { ...current, taskReviewChanged: true } : current,
        );
    const patchRow = (id: string, patch: Partial<TaskView>) =>
        setData((current) =>
            current
                ? {
                      ...current,
                      tasks: current.tasks.map((row) =>
                          row.id === id ? { ...row, ...patch } : row,
                      ),
                      proposals: current.proposals.map((row) =>
                          row.id === id ? { ...row, ...patch } : row,
                      ),
                  }
                : current,
        );

    const failure = async (error: unknown) => {
        if (error instanceof TaskRequestError && error.conflict) {
            toast.error(i18n("Someone changed this meanwhile. Reloaded."));
        } else {
            toast.error(
                error instanceof Error && error.message
                    ? error.message
                    : i18n("Could not save the task"),
            );
        }
        await reload();
    };

    /** Queue a write on one row behind the writes before it. */
    const enqueue = (key: string, write: () => Promise<void>) => {
        const run: Promise<boolean> = (
            pending.current.get(key) ?? Promise.resolve(true)
        )
            .then(async (earlier) => {
                await write();
                return earlier;
            })
            .catch(async (error: unknown) => {
                await failure(error);
                return false;
            })
            .finally(() => {
                if (pending.current.get(key) === run) {
                    pending.current.delete(key);
                }
            });
        writeEpoch.current++;
        pending.current.set(key, run);
        return run;
    };

    const update: RecordingTasksState["update"] = (
        task,
        change,
        optimistic,
    ) => {
        if (task.status === "proposed") markChanged();
        patchRow(task.id, optimistic);
        void enqueue(task.id, async () => {
            const saved = await changeTask(task.id, {
                ...change,
                version: versions.current.get(task.id) ?? task.version,
            });
            versions.current.set(task.id, saved.version);
            // Later writes queued meanwhile keep their optimistic values.
            const { text, assignee, dueDate, ticked, status, ...rest } = saved;
            patchRow(task.id, {
                ...rest,
                ...(change.text !== undefined && { text }),
                ...(change.assigneePersonId !== undefined && { assignee }),
                ...(change.dueDate !== undefined && { dueDate }),
                ...(change.ticked !== undefined && { ticked }),
                ...(change.status !== undefined && { status }),
            });
            if (change.status) announceTasksChanged();
        });
    };

    const add = async (status: "proposed" | "open") => {
        if (status === "proposed") markChanged();
        try {
            const task = await addRecordingTask(recordingId, {
                text: i18n("New task"),
                status,
            });
            versions.current.set(task.id, task.version);
            setData((current) => {
                if (!current) return current;
                if (status === "proposed") {
                    return {
                        ...current,
                        proposals: [...current.proposals, task],
                    };
                }
                return { ...current, tasks: [...current.tasks, task] };
            });
            return task;
        } catch (error) {
            await failure(error);
            return null;
        }
    };

    const merge = async (ids: readonly string[]) => {
        if (ids.length < 2) return false;
        markChanged();
        try {
            await Promise.all(pending.current.values());
            const kept = await mergeTaskProposals(recordingId, [...ids]);
            versions.current.set(kept.id, kept.version);
            setData((current) =>
                current
                    ? {
                          ...current,
                          alternatives: current.alternatives?.filter(
                              (id) => id !== kept.id,
                          ),
                          proposals: current.proposals
                              .filter(
                                  (row) =>
                                      row.id === kept.id ||
                                      !ids.includes(row.id),
                              )
                              .map((row) => (row.id === kept.id ? kept : row)),
                      }
                    : current,
            );
            announceTasksChanged();
            return true;
        } catch (error) {
            await failure(error);
            return false;
        }
    };

    const answer: RecordingTasksState["answer"] = (card, chosen, change) => {
        markChanged();
        const { key } = card;
        const stored = answerKey(recordingId, key);
        setAnswers((current) => new Map(current).set(stored, chosen));
        latestAnswer.current.set(stored, chosen);
        void enqueue(`card:${key}`, async () => {
            // What they last wrote into its new task decides if it may go.
            if (card.proposal) await pending.current.get(card.proposal.id);
            const { taskId, answer: kind } = chosen;
            const forget = () =>
                setAnswers((current) => {
                    const next = new Map(current);
                    next.delete(stored);
                    return next;
                });
            const fresh = await answerEarlierTask(recordingId, {
                taskIds: card.candidates.map((candidate) => candidate.id),
                taskId,
                // Only the candidate is picked: nothing is decided yet.
                answer: kind ?? "none",
                ...change,
            }).catch((error: unknown) => {
                if (latestAnswer.current.get(stored) === chosen) forget();
                throw error;
            });
            // A later answer is on its way; its result replaces this one.
            if (latestAnswer.current.get(stored) !== chosen) return;
            const merge = (current: RecordingTasks) =>
                mergeCardReview(current, fresh, card);
            const paired = earlierTaskCards(fresh).find(
                (row) => row.key === key,
            );
            if (paired?.proposal)
                versions.current.set(
                    paired.proposal.id,
                    paired.proposal.version,
                );
            // Finishing the review reads this before the next render.
            if (dataRef.current && currentId.current === recordingId)
                dataRef.current = merge(dataRef.current);
            setData((current) => (current ? merge(current) : current));
            // What the server cannot tell from no answer stays shown here.
            if (paired?.answer.answer === kind) forget();
        });
    };

    const mergeInto: RecordingTasksState["mergeInto"] = async (
        sourceTaskId,
        targetTaskId,
        options,
    ) => {
        markChanged();
        try {
            await Promise.all(pending.current.values());
            await mergeProposalIntoTarget(
                recordingId,
                sourceTaskId,
                targetTaskId,
                options,
            );
            setData((current) =>
                current
                    ? {
                          ...current,
                          proposals: current.proposals.filter(
                              (row) => row.id !== sourceTaskId,
                          ),
                          matches: current.matches.filter(
                              (row) => row.candidate.id !== targetTaskId,
                          ),
                      }
                    : current,
            );
            announceTasksChanged();
            return true;
        } catch (error) {
            if (
                error instanceof TaskRequestError &&
                error.requiredMergeConfirmation
            )
                throw error;
            await failure(error);
            return false;
        }
    };

    const accept = async () => {
        setAccepting(true);
        try {
            // What the reviewer did last is part of what they accept.
            const stored = await Promise.all(pending.current.values());
            // One was not stored: the review below is not what they chose.
            if (stored.includes(false)) return false;
            const shown = dataRef.current;
            const result = await acceptTaskReview(recordingId, {
                proposals: shown?.proposals.map((row) => row.id) ?? [],
                updates: shown?.updates.map((row) => row.id) ?? [],
                matches: shown?.matches.map((row) => row.id) ?? [],
            });
            const applied = result.accepted + result.updatesApplied;
            toast.success(
                applied > 0
                    ? i18n(
                          "{count, plural, one {# task change applied} other {# task changes applied}}",
                          { count: applied },
                      )
                    : i18n("Task review finished"),
            );
            if (result.updatesSkipped > 0) {
                toast.info(
                    i18n(
                        "{count, plural, one {# earlier task was} other {# earlier tasks were}} left as they were: closed meanwhile, or not yours to change.",
                        { count: result.updatesSkipped },
                    ),
                );
            }
            announceTasksChanged();
            announceLearnReviewsChanged();
            await reload();
            return true;
        } catch (error) {
            if (error instanceof TaskRequestError && error.conflict) {
                toast.error(
                    i18n(
                        "The proposals changed meanwhile. Look them over again.",
                    ),
                );
                setAnswers(new Map());
                await reload();
            } else {
                await failure(error);
            }
            return false;
        } finally {
            setAccepting(false);
        }
    };

    const undoMatch = async (task: TaskView) => {
        await undoTaskMatch(recordingId, task.id);
        setData((current) =>
            current
                ? {
                      ...current,
                      tasks: current.tasks.filter((row) => row.id !== task.id),
                  }
                : current,
        );
        announceTasksChanged();
        toast.success(i18n("Task match undone"));
    };

    const cards = useMemo(
        () =>
            (data ? earlierTaskCards(data) : []).map((card) => ({
                ...card,
                answer:
                    answers.get(answerKey(recordingId, card.key)) ??
                    card.answer,
            })),
        [data, answers, recordingId],
    );
    const waiting = data ? waitingDecisions(data) : 0;
    return {
        itemId: recordingId,
        data,
        failed,
        refresh: reload,
        reviewing:
            Boolean(data?.canEdit) &&
            waiting > 0 &&
            !data?.taskReviewSkipped &&
            !deferred.hidden,
        skip: () =>
            deferred.defer(
                i18n("Task review skipped"),
                i18n("Undo"),
                async (keepalive) => {
                    try {
                        await skipTaskReview(recordingId, keepalive);
                        announceTasksChanged();
                        announceLearnReviewsChanged();
                        await reload();
                    } catch (error) {
                        await failure(error);
                        throw error;
                    }
                },
            ),
        waiting,
        accepting,
        touch: () => {
            if (dataRef.current?.taskReviewChanged) return;
            markChanged();
            void enqueue("review", () => touchTaskReview(recordingId));
        },
        update,
        add,
        merge,
        cards,
        answer,
        mergeInto,
        undoMatch,
        accept,
    };
}
