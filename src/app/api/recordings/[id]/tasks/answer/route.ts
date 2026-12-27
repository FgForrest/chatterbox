import { NextResponse } from "next/server";
import { apiHandler } from "@/lib/errors";
import {
    answerEarlierTask,
    EARLIER_TASK_ANSWERS,
} from "@/lib/tasks/review-answers";
import {
    invalid,
    optionalNullableString,
    readTaskBody,
    requireTaskViewer,
} from "@/lib/tasks/route-helpers";

type IdContext = { params: Promise<{ id: string }> };

/** More tasks than a card ever offers. */
const MAX_TASK_IDS = 40;

/**
 * Answer what to do with an earlier task heard on this item: `{taskIds,
 * taskId, answer}`, with `open` also one of `dueDate` and
 * `assigneePersonId`. Returns the review as it now stands.
 */
export const PUT = apiHandler<IdContext>(async (request, context) => {
    const { id } = await (context as IdContext).params;
    const viewer = await requireTaskViewer(request);
    const body = await readTaskBody(request);
    const answer = EARLIER_TASK_ANSWERS.find((kind) => kind === body.answer);
    if (!answer) throw invalid("answer is not known", "answer");
    const { taskIds } = body;
    if (
        !Array.isArray(taskIds) ||
        taskIds.length > MAX_TASK_IDS ||
        !taskIds.every((taskId) => typeof taskId === "string")
    )
        throw invalid("taskIds must be a list of task ids", "taskIds");
    return NextResponse.json(
        await answerEarlierTask(viewer, id, {
            taskIds,
            taskId: optionalNullableString(body, "taskId") ?? null,
            answer,
            dueDate: optionalNullableString(body, "dueDate"),
            assigneePersonId: optionalNullableString(body, "assigneePersonId"),
        }),
    );
});
