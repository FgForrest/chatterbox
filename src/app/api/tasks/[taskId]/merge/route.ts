import { NextResponse } from "next/server";
import { apiHandler } from "@/lib/errors";
import { readEventOrigin } from "@/lib/events/origin";
import { searchAssignedMergeCandidates } from "@/lib/tasks/proposals";
import {
    enforceTaskMergeSearchRateLimit,
    enforceTaskWriteRateLimit,
    invalid,
    readTaskBody,
    readVersion,
    requireTaskViewer,
} from "@/lib/tasks/route-helpers";
import { mergeTaskIntoTask, previewTaskMerge } from "@/lib/tasks/tasks";

type TaskContext = { params: Promise<{ taskId: string }> };

/** Merge this task into `{targetTaskId}` under the task merge rights. */
export const POST = apiHandler<TaskContext>(async (request, context) => {
    const { taskId } = await (context as TaskContext).params;
    const viewer = await requireTaskViewer(request);
    await enforceTaskWriteRateLimit(viewer);
    const body = await readTaskBody(request);
    if (typeof body.targetTaskId !== "string") {
        throw invalid("targetTaskId is required", "targetTaskId");
    }
    return NextResponse.json(
        await mergeTaskIntoTask(
            viewer,
            taskId,
            body.targetTaskId,
            {
                sourceVersion: readVersion(body.sourceVersion),
                targetVersion: readVersion(body.targetVersion),
                confirmPrivateToShared: body.confirmPrivateToShared === true,
            },
            readEventOrigin(request.headers),
        ),
    );
});

/** Search candidates, or preview a selected merge without changing either task. */
export const GET = apiHandler<TaskContext>(async (request, context) => {
    const { taskId } = await (context as TaskContext).params;
    const viewer = await requireTaskViewer(request);
    const params = new URL(request.url).searchParams;
    const similar = params.get("similar") === "1";
    await enforceTaskMergeSearchRateLimit(viewer, similar);
    const target = params.get("target");
    if (target)
        return NextResponse.json(
            await previewTaskMerge(viewer, taskId, target),
        );
    const query = {
        text: params.get("q") ?? "",
        offset: Math.max(0, Number(params.get("offset")) || 0),
        limit: 20,
        afterId: params.get("after") ?? undefined,
        similar,
        pageIds: params.has("id")
            ? params.getAll("id").slice(0, 20)
            : undefined,
        signal: request.signal,
    };
    const page = await searchAssignedMergeCandidates(viewer, taskId, query);
    if (!page) throw invalid("Task cannot be merged");
    return NextResponse.json(page);
});
