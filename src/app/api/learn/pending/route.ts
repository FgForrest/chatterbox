import { NextResponse } from "next/server";
import { requireApiSession } from "@/lib/auth-server";
import { apiHandler } from "@/lib/errors";
import { changedFactCount } from "@/lib/knowledge/evidence-review";
import { pendingReviewCount } from "@/lib/learn/pending";
import { taskViewer } from "@/lib/tasks/access";
import { recordingsAwaitingTaskReview } from "@/lib/tasks/tasks";

/**
 * How many reviews wait for the caller: the Almanac badge. Learn reviews,
 * items with proposed tasks or follow-up changes, and facts whose evidence
 * changed, all on the caller's own items.
 */
export const GET = apiHandler(async (request) => {
    const session = await requireApiSession(request);
    const [tasks, learn, facts] = await Promise.all([
        taskViewer(session.user).then(recordingsAwaitingTaskReview),
        pendingReviewCount(session.user.id),
        changedFactCount(session.user.id),
    ]);
    return NextResponse.json({ count: learn + tasks.length + facts });
});
