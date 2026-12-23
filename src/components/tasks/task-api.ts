"use client";

import { parseApiError } from "@/lib/api-errors";
import { EVENT_ORIGIN_HEADER } from "@/lib/events/origin";
import { tabEventOrigin } from "@/lib/events/tab-origin";
import { invalidateItemProcessing } from "@/lib/pipeline/item-processing-events";
import type { EarlierTaskAnswerInput } from "@/lib/tasks/review-answers";
import type {
    AcceptResult,
    RecordingTasks,
    TaskChange,
    TaskListItem,
    TaskMergePreview,
    TaskView,
} from "@/lib/tasks/tasks";

type MergeConfirmation = "confirmPrivateToShared" | "confirmProposalDisclosure";

/** A refused task request: its message, and whether it lost a race. */
export class TaskRequestError extends Error {
    constructor(
        message: string,
        readonly conflict: boolean,
        readonly status: number,
        readonly requiredMergeConfirmation?: MergeConfirmation,
    ) {
        super(message);
    }
}

async function send<T>(
    url: string,
    init: RequestInit & { json?: unknown } = {},
): Promise<T> {
    const { json, ...rest } = init;
    const headers = new Headers(rest.headers);
    if (json !== undefined) headers.set("content-type", "application/json");
    if (rest.method && rest.method !== "GET")
        headers.set(EVENT_ORIGIN_HEADER, tabEventOrigin());
    const response = await fetch(url, {
        ...rest,
        headers,
        body: json === undefined ? rest.body : JSON.stringify(json),
    });
    if (!response.ok) {
        const body = await parseApiError(response);
        throw new TaskRequestError(
            body.error,
            response.status === 409,
            response.status,
            response.status === 403 &&
                (body.details?.field === "confirmPrivateToShared" ||
                    body.details?.field === "confirmProposalDisclosure")
                ? body.details.field
                : undefined,
        );
    }
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
}

/** Tasks belong to the recording, whichever view shows it. */
function recordingUrl(recordingId: string, path = "") {
    return `/api/recordings/${encodeURIComponent(recordingId)}/tasks${path}`;
}

export function fetchRecordingTasks(
    recordingId: string,
    signal?: AbortSignal,
): Promise<RecordingTasks> {
    return send(recordingUrl(recordingId), { signal });
}

export function changeTask(
    taskId: string,
    change: TaskChange,
): Promise<TaskView> {
    return send(`/api/tasks/${encodeURIComponent(taskId)}`, {
        method: "PATCH",
        json: change,
    });
}

export function addRecordingTask(
    recordingId: string,
    task: {
        text: string;
        assigneePersonId?: string | null;
        dueDate?: string | null;
        status: "proposed" | "open";
    },
): Promise<TaskView> {
    return send(recordingUrl(recordingId), { method: "POST", json: task });
}

export function mergeTaskProposals(
    recordingId: string,
    taskIds: string[],
): Promise<TaskView> {
    return send(recordingUrl(recordingId, "/merge"), {
        method: "POST",
        json: { taskIds },
    });
}

/** Accept the review the reviewer saw: its proposals' and follow-ups' ids. */
export async function acceptTaskReview(
    recordingId: string,
    shown: { proposals: string[]; updates: string[]; matches: string[] },
): Promise<AcceptResult> {
    const result = await send<AcceptResult>(
        recordingUrl(recordingId, "/accept"),
        {
            method: "POST",
            json: shown,
        },
    );
    invalidateItemProcessing(recordingId);
    return result;
}

/** Store one card's answer about an earlier task; returns the whole review. */
export function answerEarlierTask(
    recordingId: string,
    answer: EarlierTaskAnswerInput,
): Promise<RecordingTasks> {
    return send(recordingUrl(recordingId, "/answer"), {
        method: "PUT",
        json: answer,
    });
}

export function mergeTaskIntoTarget(
    sourceTaskId: string,
    targetTaskId: string,
    options?: TaskMergeOptions,
): Promise<TaskView & { mergeOwnerNotified?: boolean }> {
    return send(`/api/tasks/${encodeURIComponent(sourceTaskId)}/merge`, {
        method: "POST",
        json: { targetTaskId, ...options },
    });
}

export function mergeProposalIntoTarget(
    recordingId: string,
    sourceTaskId: string,
    targetTaskId: string,
    options?: TaskMergeOptions,
): Promise<TaskView & { mergeOwnerNotified?: boolean }> {
    return send(recordingUrl(recordingId, "/merge"), {
        method: "POST",
        json: { sourceTaskId, targetTaskId, ...options },
    });
}

export function undoTaskMatch(
    recordingId: string,
    taskId: string,
): Promise<void> {
    return send(
        recordingUrl(recordingId, `/${encodeURIComponent(taskId)}/match`),
        { method: "DELETE" },
    );
}

/** Tell whatever counts tasks (the nav badges) to count again. */
const TASKS_CHANGED = "riffado:tasks-changed";

export function announceTasksChanged(): void {
    window.dispatchEvent(new Event(TASKS_CHANGED));
}

export function onTasksChanged(listener: () => void): () => void {
    window.addEventListener(TASKS_CHANGED, listener);
    return () => window.removeEventListener(TASKS_CHANGED, listener);
}

export interface TaskMergeOptions {
    sourceVersion?: number;
    targetVersion?: number;
    confirmPrivateToShared?: boolean;
    confirmProposalDisclosure?: boolean;
}

export function previewTaskMerge(
    sourceTaskId: string,
    targetTaskId: string,
): Promise<TaskMergePreview> {
    return send(
        `/api/tasks/${encodeURIComponent(sourceTaskId)}/merge?target=${encodeURIComponent(targetTaskId)}`,
    );
}

export function setTaskFollow(
    taskId: string,
    follow: boolean,
): Promise<TaskView> {
    return send(`/api/tasks/${encodeURIComponent(taskId)}/follow`, {
        method: "POST",
        json: { follow },
    });
}

export function addItemlessTask(
    text: string,
    dueDate: string | null,
    folderId: string | null = null,
    assigneePersonId?: string,
): Promise<TaskListItem> {
    return send("/api/tasks", {
        method: "POST",
        json: { text, dueDate, folderId, assigneePersonId },
    }).then((task) => ({
        ...(task as TaskView),
        recording: null,
        evidence: null,
        visibleMentionQuotes: [],
    }));
}

/** Skip without recording rejection memory, including when navigating away. */
export async function skipTaskReview(
    recordingId: string,
    keepalive: boolean,
): Promise<void> {
    await send(recordingUrl(recordingId, "/skip"), {
        method: "POST",
        keepalive,
    });
    invalidateItemProcessing(recordingId);
}

/** Persist the first edit even before an in-place text field is saved. */
export function touchTaskReview(recordingId: string): Promise<void> {
    return send(recordingUrl(recordingId, "/skip"), { method: "PATCH" });
}
