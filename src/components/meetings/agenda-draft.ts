import {
    arrangeAgendaPoints,
    type BlockArrangement,
} from "@/lib/meetings/agenda-arrange";
import { appendPointPosition, pointSiblings } from "@/lib/meetings/point-order";
import type { MeetingDetail, MeetingPoint, MeetingTask } from "./types";

type Suggestion = MeetingDetail["suggestions"][number];
type DraftBlock = Suggestion & { block: NonNullable<Suggestion["block"]> };
type SuggestedTask = NonNullable<MeetingDetail["suggestionTasks"]>[number];

export type DraftSelection = {
    id: string;
    lineKeys: string[];
    /** Existing points to move under the block; none unless they are arranged. */
    pointIds?: string[];
};

/** Only the author and those who manage the agenda may move a point. */
export function canMovePoint(
    detail: MeetingDetail,
    point: Pick<MeetingPoint, "authorUserId"> | undefined,
    userId: string | undefined,
) {
    return (
        point !== undefined &&
        (detail.permissions.manage ||
            (userId !== undefined && point.authorUserId === userId))
    );
}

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
    /** Put the existing points that act as blocks into the draft's order. */
    placeRoots = false,
): MeetingDetail {
    const selected = new Map(
        selections.map(({ id, lineKeys, pointIds = [] }) => [
            id,
            { keys: new Set(lineKeys), pointIds },
        ]),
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
    const arrangements: BlockArrangement[] = [];
    for (const suggestion of openDraftBlocks(detail)) {
        const choice = selected.get(suggestion.id);
        if (!choice) continue;
        const { keys, pointIds } = choice;
        added.add(suggestion.id);
        const anchor = detail.points.find(
            (point) => point.id === suggestion.block.rootPointId,
        );
        const pendingId = `pending-draft-${suggestion.id}`;
        const id = anchor?.id ?? pendingId;
        if (!anchor)
            points.push(
                pendingAgendaPoint(detail, userId, at, {
                    id,
                    text: suggestion.text,
                    parentId: null,
                    position: 0,
                    origin: "ai",
                }),
            );
        arrangements.push({
            rootId: id,
            placeRoot: anchor
                ? placeRoots && canMovePoint(detail, anchor, userId)
                : true,
            pointIds,
        });
        let blockPosition = anchor
            ? detail.tasks.reduce(
                  (max, task) =>
                      task.blockPointId === id
                          ? Math.max(max, task.blockPosition ?? 0)
                          : max,
                  -1,
              ) + 1
            : 0;
        let pointPosition = appendPointPosition(
            pointSiblings(detail.points, id),
        );
        for (const line of suggestion.block.lines) {
            if (!keys.has(line.key)) continue;
            if (line.kind === "point") {
                points.push(
                    pendingAgendaPoint(detail, userId, at, {
                        id: `${pendingId}-${line.key}`,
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
    const arranged = new Map(
        arrangeAgendaPoints(points, arrangements).map((point) => [
            point.id,
            point,
        ]),
    );
    return {
        ...detail,
        points: points.map((point) => arranged.get(point.id) ?? point),
        tasks: [...tasks.values()],
        suggestions: detail.suggestions.map((suggestion) =>
            added.has(suggestion.id)
                ? { ...suggestion, state: "added" }
                : suggestion,
        ),
    };
}
