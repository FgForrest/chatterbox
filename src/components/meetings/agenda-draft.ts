import type { MeetingDetail, MeetingPoint, MeetingTask } from "./types";

type Suggestion = MeetingDetail["suggestions"][number];
type DraftBlock = Suggestion & { block: NonNullable<Suggestion["block"]> };
type SuggestedTask = NonNullable<MeetingDetail["suggestionTasks"]>[number];

export type DraftSelection = { id: string; lineKeys: string[] };

/** Return visible open blocks in the order saved by the draft job. */
export function openDraftBlocks(detail: MeetingDetail) {
    return detail.suggestions
        .filter(
            (entry): entry is DraftBlock =>
                entry.kind === "block" &&
                entry.state === "open" &&
                Boolean(entry.block),
        )
        .sort(
            (a, b) => a.block.order - b.block.order || a.id.localeCompare(b.id),
        );
}

/** Build a provisional agenda point while the matching write is pending. */
export function pendingAgendaPoint(
    detail: MeetingDetail,
    actor: string | undefined,
    at: string,
    point: Pick<
        MeetingPoint,
        "id" | "text" | "parentId" | "position" | "origin" | "groupKey"
    >,
): MeetingPoint {
    return {
        ...point,
        agendaId: detail.id,
        userId: detail.userId,
        authorUserId: actor ?? null,
        originPointId: null,
        discussedAt: null,
        discussedByUserId: null,
        note: null,
        noteAt: null,
        updatedByUserId: actor ?? null,
        summaryOutcome: null,
        version: 0,
        createdAt: at,
        updatedAt: at,
    };
}

function pendingTask(
    task: SuggestedTask,
    at: string,
    position: number,
): MeetingTask {
    return {
        id: task.id,
        text: task.text,
        status: task.status ?? "open",
        assignee: task.assignee ?? null,
        assigneeHint: task.assigneeHint ?? null,
        dueDate: task.dueDate ?? null,
        position,
        agendaOrigin: "draft",
        agendaNote: null,
        removedAt: null,
        source: "manual",
        createdAt: at,
        acceptedAt: null,
        statusChangedAt: null,
        recordingId: null,
        recording: null,
        evidence: null,
        evidenceItemId: null,
        evidenceItemKind: "audio",
        evidenceAudioAvailable: false,
        evidenceStartMs: null,
        evidenceText: null,
        evidenceProvenance: null,
        visibleMentionQuotes: [],
        duePhrase: null,
        quote: null,
        note: null,
        noteUpdatedAt: null,
        noteBy: null,
        own: false,
        following: false,
        automaticFollow: false,
        assigneeHasEmail: false,
        assigneeCheck: false,
        canFollow: false,
        canMerge: false,
        canEdit: false,
        canClose: false,
        canUndoMatch: false,
        ticked: false,
        version: 0,
    };
}

/** Show accepted blocks immediately and preserve existing task memberships and notes. */
export function applyAgendaDraft(
    detail: MeetingDetail,
    selections: DraftSelection[],
    userId: string | undefined,
    at: string,
): MeetingDetail {
    const selected = new Map(
        selections.map(({ id, lineKeys }) => [id, new Set(lineKeys)]),
    );
    const points = [...detail.points];
    const tasks = new Map(detail.tasks.map((task) => [task.id, task]));
    const suggestedTasks = new Map(
        detail.suggestionTasks?.map((task) => [task.id, task]),
    );
    const added = new Set<string>();
    let taskPosition =
        detail.tasks.reduce((max, task) => Math.max(max, task.position), -1) +
        1;
    let rootPosition =
        points.reduce(
            (max, point) =>
                point.parentId === null ? Math.max(max, point.position) : max,
            -1,
        ) + 1;
    for (const suggestion of openDraftBlocks(detail)) {
        const keys = selected.get(suggestion.id);
        if (!keys) continue;
        const id = `pending-draft-${suggestion.id}`;
        added.add(suggestion.id);
        points.push(
            pendingAgendaPoint(detail, userId, at, {
                id,
                text: suggestion.text,
                parentId: null,
                position: rootPosition++,
                origin: "ai",
            }),
        );
        let blockPosition = 0;
        let pointPosition = 0;
        for (const line of suggestion.block.lines) {
            if (!keys.has(line.key)) continue;
            if (line.kind === "point") {
                points.push(
                    pendingAgendaPoint(detail, userId, at, {
                        id: `${id}-${line.key}`,
                        text: line.text,
                        parentId: id,
                        position: pointPosition++,
                        origin: "ai",
                        groupKey: line.group,
                    }),
                );
            } else {
                const summary = suggestedTasks.get(line.taskId);
                const task =
                    tasks.get(line.taskId) ??
                    (summary && pendingTask(summary, at, taskPosition++));
                if (task)
                    tasks.set(task.id, {
                        ...task,
                        removedAt: null,
                        blockPointId: id,
                        blockPosition: blockPosition++,
                    });
            }
        }
    }
    return {
        ...detail,
        points,
        tasks: [...tasks.values()],
        suggestions: detail.suggestions.map((suggestion) =>
            added.has(suggestion.id)
                ? { ...suggestion, state: "added" }
                : suggestion,
        ),
    };
}
