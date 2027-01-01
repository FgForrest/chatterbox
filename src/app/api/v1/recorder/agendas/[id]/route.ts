import { agendaSinceInput } from "@/lib/meetings/model";
import { meetingRoute } from "@/lib/meetings/route";
import { getMeeting } from "@/lib/meetings/service";
export const GET = meetingRoute(async ({ userId, params, url }) => {
    const detail = await getMeeting(
        userId,
        params.id,
        url.searchParams.has("since")
            ? agendaSinceInput.parse(url.searchParams.get("since"))
            : undefined,
    );
    if (detail.unchanged) return detail;
    const {
        outcomeUnplanned: _unplanned,
        outcomeSummaryId: _summaryId,
        taskSourceItemId: _taskSourceId,
        noTaskSource: _noTaskSource,
        taskGroupOrder: _taskGroupOrder,
        snapshotSourceItemId: _snapshotSourceId,
        taskSource: _taskSource,
        redirectTo: _redirect,
        points,
        pointTree: _pointTree,
        tasks,
        taskGroups,
        suggestions,
        ...agenda
    } = detail;
    function taskWithoutPlacement<
        T extends { blockPointId: unknown; blockPosition: unknown },
    >({
        blockPointId: _blockPointId,
        blockPosition: _blockPosition,
        ...task
    }: T) {
        return task;
    }
    return {
        ...agenda,
        own: detail.userId === userId,
        points: points.map(
            ({
                groupKey: _groupKey,
                summaryOutcome: _outcome,
                inHiddenBlock: _inHiddenBlock,
                ...point
            }) => ({
                ...point,
                canEditText:
                    detail.state !== "live" &&
                    detail.permissions.edit &&
                    (detail.permissions.manage ||
                        point.authorUserId === userId),
            }),
        ),
        tasks: tasks.map(taskWithoutPlacement),
        taskGroups: taskGroups.map((group) => ({
            ...group,
            tasks: group.tasks.map(taskWithoutPlacement),
        })),
        suggestions: suggestions
            .filter((suggestion) => suggestion.kind !== "block")
            .map(({ block: _block, ...suggestion }) => suggestion),
    };
}, true);
