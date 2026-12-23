import { NextResponse } from "next/server";
import { requireApiSession } from "@/lib/auth-server";
import { apiHandler } from "@/lib/errors";
import { openChangeCount } from "@/lib/knowledge/change-proposals";
import { changedFactCount } from "@/lib/knowledge/evidence-review";
import { pendingReviewCount } from "@/lib/learn/pending";
import { taskViewer } from "@/lib/tasks/access";
import { recordingsAwaitingTaskReview } from "@/lib/tasks/tasks";

/**
 * How many reviews wait for the caller: the Almanac badge. Learn reviews,
 * items with proposed tasks or follow-up changes, facts whose evidence
 * changed, all on the caller's own items, and the changes their agent proposed
 * to their own Almanac.
 */
export const GET = apiHandler(async (request) => {
    const session = await requireApiSession(request);
    const [tasks, learn, facts, changes] = await Promise.all([
        taskViewer(session.user).then(recordingsAwaitingTaskReview),
        pendingReviewCount(session.user.id),
        changedFactCount(session.user.id),
        openChangeCount(session.user.id, session.user.id),
    ]);
    return NextResponse.json({ count: learn + tasks.length + facts + changes });
});
