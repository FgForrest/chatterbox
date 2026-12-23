import { NextResponse } from "next/server";
import { requireApiSession } from "@/lib/auth-server";
import { apiHandler } from "@/lib/errors";
import { changedFactCount } from "@/lib/knowledge/evidence-review";
import { organizationTwinCount } from "@/lib/knowledge/organization-twins";
import { pendingReviewCount } from "@/lib/learn/pending";
import { taskViewer } from "@/lib/tasks/access";
import { recordingsAwaitingTaskReview } from "@/lib/tasks/tasks";

/**
 * How many reviews wait for the caller: the Almanac badge. Learn reviews,
 * items with proposed tasks or follow-up changes, facts whose evidence
 * changed, all on the caller's own items, and the caller's own records the
 * Organization has too.
 */
export const GET = apiHandler(async (request) => {
    const session = await requireApiSession(request);
    const [tasks, learn, facts, twins] = await Promise.all([
        taskViewer(session.user).then(recordingsAwaitingTaskReview),
        pendingReviewCount(session.user.id),
        changedFactCount(session.user.id),
        organizationTwinCount(session.user.id),
    ]);
    return NextResponse.json({ count: learn + tasks.length + facts + twins });
});
