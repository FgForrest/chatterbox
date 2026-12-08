import { and, eq, exists, isNull, ne, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { db } from "@/db";
import { reviewableTaskTargetCondition } from "@/db/queries/tasks";
import {
    chatterItems,
    mailPendingShares,
    people,
    recordingTasks,
    taskMentions,
    taskUpdateProposals,
    users,
} from "@/db/schema";
import { lookupHash } from "@/lib/knowledge/lookup-hash";
import { isOrgScopeVisible } from "@/lib/org/config";
import { taskReviewState } from "@/lib/tasks/review-state";

type Executor = Pick<typeof db, "select">;

/** Distinct review decisions split for pipeline presentation. */
export interface WaitingTaskDecisions {
    proposals: number;
    followUps: number;
    total: number;
}

/** Find private audio shares whose owner is reviewing this authorized target. */
export async function intendedSharesReviewingTask(
    executor: Executor & Pick<typeof db, "selectDistinct">,
    taskId: string,
    targetOwnerUserId: string,
): Promise<{ itemId: string; userId: string }[]> {
    const sources = await executor
        .selectDistinct({
            itemId: mailPendingShares.itemId,
            userId: mailPendingShares.userId,
        })
        .from(mailPendingShares)
        .innerJoin(
            chatterItems,
            and(
                eq(chatterItems.id, mailPendingShares.itemId),
                eq(chatterItems.userId, mailPendingShares.userId),
            ),
        )
        .innerJoin(
            recordingTasks,
            and(
                eq(recordingTasks.id, taskId),
                eq(recordingTasks.userId, targetOwnerUserId),
            ),
        )
        .where(
            and(
                eq(chatterItems.kind, "audio"),
                isNull(chatterItems.deletedAt),
                reviewableTaskTargetCondition(taskId, mailPendingShares.userId),
                or(
                    exists(
                        executor
                            .select({ id: taskUpdateProposals.id })
                            .from(taskUpdateProposals)
                            .where(
                                and(
                                    eq(taskUpdateProposals.taskId, taskId),
                                    eq(
                                        taskUpdateProposals.itemId,
                                        mailPendingShares.itemId,
                                    ),
                                    eq(
                                        taskUpdateProposals.userId,
                                        mailPendingShares.userId,
                                    ),
                                    eq(
                                        taskUpdateProposals.state,
                                        "awaiting_source_review",
                                    ),
                                ),
                            ),
                    ),
                    exists(
                        executor
                            .select({ id: taskMentions.id })
                            .from(taskMentions)
                            .where(
                                and(
                                    eq(taskMentions.taskId, taskId),
                                    eq(
                                        taskMentions.itemId,
                                        mailPendingShares.itemId,
                                    ),
                                    eq(
                                        taskMentions.userId,
                                        mailPendingShares.userId,
                                    ),
                                    eq(taskMentions.matchDecision, "suggested"),
                                    eq(taskMentions.view, "private"),
                                ),
                            ),
                    ),
                ),
            ),
        )
        .orderBy(mailPendingShares.itemId, mailPendingShares.userId);
    const waiting = await Promise.all(
        sources.map(
            async ({ itemId, userId }) =>
                (
                    await waitingTaskDecisions(
                        executor,
                        itemId,
                        userId,
                        "private",
                    )
                ).total,
        ),
    );
    return sources.filter((_, index) => waiting[index] > 0);
}

/** Counts distinct source-review decisions for one owner-scoped item. */
export async function waitingTaskDecisions(
    executor: Executor,
    itemId: string,
    ownerUserId: string,
    view?: "private" | "org",
    includeSkipped = false,
    reviewView: "private" | "org" = view ?? "private",
): Promise<WaitingTaskDecisions> {
    if (
        !includeSkipped &&
        (
            await taskReviewState(executor, {
                itemId,
                userId: ownerUserId,
                view: reviewView,
            })
        ).skipped
    ) {
        return { proposals: 0, followUps: 0, total: 0 };
    }
    const includeDirectAssignees = view !== "org" && isOrgScopeVisible();
    const assignee = alias(people, "review_assignee");
    const organization = alias(users, "review_organization");
    const reviewer = alias(users, "review_owner");
    const direct = includeDirectAssignees
        ? and(
              eq(recordingTasks.source, "direct"),
              eq(recordingTasks.status, "open"),
              ne(recordingTasks.userId, ownerUserId),
              eq(organization.role, "org"),
              eq(reviewer.role, "user"),
          )
        : sql`false`;
    function decisionRows(
        table: typeof taskUpdateProposals | typeof taskMentions,
    ) {
        const visible = reviewableTaskTargetCondition(
            table.taskId,
            ownerUserId,
            view === "org",
        );
        return executor
            .select({
                taskId: table.taskId,
                visible: sql<boolean>`coalesce(${visible}, false)`,
                reviewerEmail: reviewer.email,
                assigneeHash: assignee.primaryEmailHash,
            })
            .from(table)
            .innerJoin(recordingTasks, eq(recordingTasks.id, table.taskId))
            .leftJoin(
                assignee,
                and(
                    eq(assignee.id, recordingTasks.assigneePersonId),
                    eq(recordingTasks.source, "direct"),
                ),
            )
            .leftJoin(
                organization,
                and(
                    eq(organization.id, assignee.userId),
                    eq(organization.role, "org"),
                ),
            )
            .leftJoin(
                reviewer,
                and(eq(reviewer.id, ownerUserId), eq(organization.role, "org")),
            );
    }
    function visibleDecision(
        row: Awaited<ReturnType<typeof decisionRows>>[number],
    ) {
        return (
            row.visible ||
            Boolean(
                row.reviewerEmail &&
                    row.assigneeHash === lookupHash(row.reviewerEmail),
            )
        );
    }
    const [newTasks, followUps, matches] = await Promise.all([
        executor
            .select({ taskId: recordingTasks.id })
            .from(recordingTasks)
            .where(
                and(
                    eq(recordingTasks.itemId, itemId),
                    eq(recordingTasks.userId, ownerUserId),
                    eq(recordingTasks.status, "proposed"),
                ),
            ),
        decisionRows(taskUpdateProposals).where(
            and(
                eq(taskUpdateProposals.itemId, itemId),
                eq(taskUpdateProposals.userId, ownerUserId),
                eq(taskUpdateProposals.state, "awaiting_source_review"),
                or(
                    reviewableTaskTargetCondition(
                        taskUpdateProposals.taskId,
                        ownerUserId,
                        view === "org",
                    ),
                    direct,
                ),
            ),
        ),
        decisionRows(taskMentions).where(
            and(
                eq(taskMentions.itemId, itemId),
                eq(taskMentions.userId, ownerUserId),
                eq(taskMentions.matchDecision, "suggested"),
                view ? eq(taskMentions.view, view) : undefined,
                or(
                    reviewableTaskTargetCondition(
                        taskMentions.taskId,
                        ownerUserId,
                        view === "org",
                    ),
                    direct,
                ),
                notExists(
                    executor
                        .select({ id: taskUpdateProposals.id })
                        .from(taskUpdateProposals)
                        .where(
                            and(
                                eq(taskUpdateProposals.itemId, itemId),
                                eq(taskUpdateProposals.userId, ownerUserId),
                                eq(
                                    taskUpdateProposals.taskId,
                                    taskMentions.taskId,
                                ),
                                eq(taskUpdateProposals.state, "obsolete"),
                                eq(
                                    taskUpdateProposals.obsoleteReason,
                                    "earlier_statement",
                                ),
                                isNull(taskUpdateProposals.decidedByUserId),
                            ),
                        ),
                ),
            ),
        ),
    ]);
    const followUpTaskIds = new Set(
        followUps.filter(visibleDecision).map((row) => row.taskId),
    );
    const matchOnlyTaskIds = new Set(
        matches
            .filter(visibleDecision)
            .map((row) => row.taskId)
            .filter((taskId) => !followUpTaskIds.has(taskId)),
    );
    const proposedTaskIds = new Set(newTasks.map((row) => row.taskId));

    return {
        proposals: proposedTaskIds.size + matchOnlyTaskIds.size,
        followUps: followUpTaskIds.size,
        total:
            proposedTaskIds.size + followUpTaskIds.size + matchOnlyTaskIds.size,
    };
}
