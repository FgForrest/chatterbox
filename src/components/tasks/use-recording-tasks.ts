"use client";

import { useExtracted } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useItemPartVersion } from "@/components/items/item-detail-store";
import { announceLearnReviewsChanged } from "@/components/learn/review-events";
import {
    acceptTaskReview,
    addRecordingTask,
    announceTasksChanged,
    changeTask,
    fetchRecordingTasks,
    mergeProposalIntoTarget,
    mergeTaskProposals,
    skipTaskReview,
    type TaskMergeOptions,
    TaskRequestError,
    tickTaskUpdate,
    touchTaskReview,
    undoTaskMatch,
} from "@/components/tasks/task-api";
import { useDeferredReviewCommit } from "@/hooks/use-deferred-review-commit";
import { useItemPartReadRevision } from "@/hooks/use-item-part-fetch";
import type {
    RecordingTasks,
    TaskChange,
    TaskMatchView,
    TaskUpdateView,
    TaskView,
} from "@/lib/tasks/tasks";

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
    tickUpdate: (update: TaskUpdateView, ticked: boolean) => void;
    tickMatch: (match: TaskMatchView, ticked: boolean) => void;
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
    const dataRef = useRef<RecordingTasks | null>(null);
    dataRef.current = data;
    // Per row: the version the server last returned, and the write in flight.
    const versions = useRef(new Map<string, number>());
    const pending = useRef(new Map<string, Promise<unknown>>());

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
                        ...loaded.updates.map(
                            (row) => [`update:${row.id}`, row.version] as const,
                        ),
                        ...loaded.matches.map(
                            (row) => [`match:${row.id}`, row.version] as const,
                        ),
                    ];
                    versions.current = new Map(rows);
                    setData(loaded);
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
        const run = (pending.current.get(key) ?? Promise.resolve())
            .then(write)
            .catch(failure)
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

    const tickUpdate = (update: TaskUpdateView, ticked: boolean) => {
        markChanged();
        const key = `update:${update.id}`;
        setData((current) =>
            current
                ? {
                      ...current,
                      updates: current.updates.map((row) =>
                          row.id === update.id ? { ...row, ticked } : row,
                      ),
                  }
                : current,
        );
        void enqueue(key, async () => {
            const version = versions.current.get(key) ?? update.version;
            await tickTaskUpdate(recordingId, update.id, ticked, version);
        });
    };

    const tickMatch = (match: TaskMatchView, ticked: boolean) => {
        markChanged();
        const key = `match:${match.id}`;
        setData((current) =>
            current
                ? {
                      ...current,
                      matches: current.matches.map((row) =>
                          row.id === match.id ? { ...row, ticked } : row,
                      ),
                  }
                : current,
        );
        void enqueue(key, async () => {
            await tickTaskUpdate(
                recordingId,
                match.id,
                ticked,
                versions.current.get(key) ?? match.version,
            );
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
            await Promise.all(pending.current.values());
            const shown = dataRef.current;
            const result = await acceptTaskReview(recordingId, {
                proposals: shown?.proposals.map((row) => row.id) ?? [],
                updates: shown?.updates.map((row) => row.id) ?? [],
                matches: shown?.matches.map((row) => row.id) ?? [],
            });
            toast.success(
                i18n(
                    "{count, plural, one {# task change applied} other {# task changes applied}}",
                    { count: result.accepted },
                ),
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
        tickUpdate,
        tickMatch,
        mergeInto,
        undoMatch,
        accept,
    };
}
