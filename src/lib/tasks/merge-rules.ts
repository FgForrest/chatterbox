import { and, eq, exists, isNotNull, isNull, not, or, sql } from "drizzle-orm";
import type { db } from "@/db";
import { outgoingItemShareCondition } from "@/db/queries/item-shares";
import {
    chatterItems,
    recordingFolderAssignments,
    recordingFolders,
    recordingTasks,
} from "@/db/schema";
import { AppError, ErrorCode } from "@/lib/errors";
import { assertOrgScopeWritable } from "@/lib/org/config";
import {
    ANY_TASK_ITEM,
    assignedToViewer,
    mayMergeTaskOwners,
    type TaskViewer,
    taskEditable,
    taskMergeOwnerChecks,
    taskReceived,
    taskRecordingShared,
} from "@/lib/tasks/access";
import type { TaskStatus } from "@/lib/tasks/tasks";

export const MAX_TASK_TEXT = 2000;

export interface MergeTaskInput {
    id: string;
    itemId: string | null;
    ownerUserId: string;
    status: TaskStatus;
    source: (typeof recordingTasks.$inferSelect)["source"];
    version: number;
    dueDate: string | null;
    text: string;
    note: string | null;
    assigned: boolean;
    visible: boolean;
    shared: boolean;
    received: boolean;
}

export type TaskMergeLoss =
    | { kind: "person"; name: string }
    | { kind: "itemShares" | "restrictedFolders" };

export interface TaskMergePreview {
    keepId: string;
    mergeId: string;
    keepVersion: number;
    mergeVersion: number;
    text: string;
    note: string | null;
    dueDate: string | null;
    privateToShared: boolean;
    losses?: TaskMergeLoss[];
    audience?:
        | { kind: "organization" | "item" }
        | { kind: "person"; name: string };
}

export function mergeRule(
    message: string,
    field?: "confirmPrivateToShared" | "confirmProposalDisclosure",
): AppError {
    return new AppError(
        ErrorCode.FORBIDDEN,
        `Merge rule: ${message}`,
        403,
        field ? { field } : undefined,
    );
}

export function cleanText(text: string): string {
    const trimmed = text.trim();
    if (trimmed.length > MAX_TASK_TEXT)
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Task text must be at most 2000 characters",
            400,
            { field: "text" },
        );
    if (!trimmed) {
        throw new AppError(
            ErrorCode.MISSING_REQUIRED_FIELD,
            "A task needs a text",
            400,
            { field: "text" },
        );
    }
    return trimmed;
}

export interface MergeTaskOptions {
    reviewItemId?: string;
    sourceVersion?: number;
    targetVersion?: number;
    confirmPrivateToShared?: boolean;
    confirmProposalDisclosure?: boolean;
}

/** Prefilter open targets by the same survivor and ownership rules as the merge. */
export function mergeTargetPermission(
    viewer: TaskViewer,
    source: MergeTaskInput,
) {
    if (source.status === "proposed") return undefined;
    if (source.received) return sql`false`;
    const sourceOwned = source.ownerUserId === viewer.userId;
    const targetOwned = eq(recordingTasks.userId, viewer.userId);
    const targetAssigned = assignedToViewer(viewer);
    const targetShared = taskRecordingShared(viewer, ANY_TASK_ITEM);
    const targetIsItem = isNotNull(recordingTasks.itemId);
    const targetIsDirect = eq(recordingTasks.source, "direct");
    const sameOwner = eq(recordingTasks.userId, source.ownerUserId);
    const bothAssigned = source.assigned ? targetAssigned : undefined;
    const sourceKeeps = source.shared
        ? not(targetShared)
        : source.source === "direct"
          ? sql`(not (${targetShared}) and not (${targetIsDirect}))`
          : sql`false`;
    const sourceMayChange =
        sourceOwned || source.assigned || (source.shared && viewer.isCurator);
    const targetMayChange = or(
        targetOwned,
        targetAssigned,
        and(targetIsItem, taskEditable(viewer, ANY_TASK_ITEM)),
    );
    const sourceMayDisappear = source.itemId
        ? and(
              or(
                  ...taskMergeOwnerChecks(
                      viewer,
                      sql`${sourceOwned}`,
                      targetOwned,
                      sameOwner,
                  ),
                  bothAssigned,
              ),
              or(not(targetIsDirect), targetMayChange),
          )
        : and(sql`${sourceOwned}`, targetMayChange);
    const targetMayDisappear = or(
        and(
            targetIsItem,
            sql`${source.source !== "direct" || sourceMayChange}`,
            or(
                ...taskMergeOwnerChecks(
                    viewer,
                    targetOwned,
                    sql`${sourceOwned}`,
                    sameOwner,
                ),
                bothAssigned,
            ),
        ),
        and(
            isNull(recordingTasks.itemId),
            targetOwned,
            sql`${sourceMayChange}`,
        ),
    );
    return and(
        not(taskReceived(viewer, ANY_TASK_ITEM)),
        or(
            and(sourceKeeps, targetMayDisappear),
            and(not(sourceKeeps), sourceMayDisappear),
        ),
    );
}

/** Validate the pair and determine which task survives. */
export function prepareTaskMerge<T extends MergeTaskInput>(
    viewer: TaskViewer,
    pair: { source: T; target: T },
    options: MergeTaskOptions = {},
) {
    let { source, target } = pair;
    if (source.received || target.received)
        throw new AppError(
            ErrorCode.FORBIDDEN,
            "You may not change this task",
            403,
        );
    if (
        (options.sourceVersion !== undefined &&
            source.version !== options.sourceVersion) ||
        (options.targetVersion !== undefined &&
            target.version !== options.targetVersion)
    )
        throw new AppError(
            ErrorCode.CONFLICT,
            "The task changed meanwhile; reload it",
            409,
        );
    const rank = (task: MergeTaskInput) =>
        task.shared ? 2 : task.source === "direct" ? 1 : 0;
    if (source.status !== "proposed" && rank(source) > rank(target))
        [source, target] = [target, source];
    if (source.status === "proposed" && source.shared && !target.shared)
        throw mergeRule("a shared proposal needs a shared task");
    if (!source.visible || !target.visible) {
        throw mergeRule("both tasks must be visible to the person merging");
    }
    if (target.status !== "open") {
        throw mergeRule("the target must be an open task");
    }
    const proposal = source.status === "proposed";
    if (!proposal && source.status !== "open")
        throw mergeRule("both tasks must be open");
    if (proposal) {
        if (options.reviewItemId !== source.itemId) {
            throw mergeRule(
                "a proposal may be merged only from its item's review",
            );
        }
        if (source.ownerUserId !== viewer.userId) {
            throw mergeRule("only the item's owner may accept its match");
        }
    } else if (!source.itemId) {
        if (viewer.isOrg || source.ownerUserId !== viewer.userId)
            throw mergeRule("only the task's author may merge it away");
        const mayChangeSurvivor =
            target.ownerUserId === viewer.userId ||
            (target.itemId
                ? (target.shared && viewer.isCurator) || target.assigned
                : target.source === "direct" && target.assigned);
        if (!mayChangeSurvivor)
            throw mergeRule("you may not change the remaining task");
    } else if (
        !(source.assigned && target.assigned) &&
        !mayMergeTaskOwners(viewer, source.ownerUserId, target.ownerUserId)
    ) {
        if (target.ownerUserId === viewer.userId) {
            throw mergeRule(
                "merging someone else's task into your own requires a curator",
            );
        }
        if (source.ownerUserId === target.ownerUserId) {
            throw mergeRule(
                "only the home owner or a curator may merge that owner's tasks",
            );
        }
        throw mergeRule(
            "only the merged task's home owner may attach it to someone else's task",
        );
    }
    if (
        target.source === "direct" &&
        target.ownerUserId !== viewer.userId &&
        !target.assigned
    )
        throw mergeRule(
            "only the author or assignee may change the remaining direct task",
        );
    if (viewer.isCurator && (source.shared || target.shared)) {
        assertOrgScopeWritable();
    }
    const resultText = proposal
        ? target.text
        : cleanText(`${target.text}\n${source.text}`);
    const resultNote = proposal
        ? target.note
        : [target.note, source.note].filter(Boolean).join("\n") || null;
    if (resultNote && resultNote.length > MAX_TASK_TEXT)
        throw mergeRule("the merged note exceeds 2000 characters");

    const preview: Omit<TaskMergePreview, "privateToShared" | "audience"> = {
        keepId: target.id,
        mergeId: source.id,
        keepVersion: target.version,
        mergeVersion: source.version,
        text: resultText,
        note: resultNote,
        dueDate: proposal
            ? target.dueDate
            : ([target.dueDate, source.dueDate]
                  .filter((date): date is string => date !== null)
                  .sort()[0] ?? null),
    };
    return { source, target, proposal, preview };
}

/** A private proposal may still expose received evidence or change mail-source attribution. */
export async function privateProposalMayDisclose(
    executor: Pick<typeof db, "select">,
    itemId: string,
    ownerUserId: string,
): Promise<boolean> {
    const [item] = await executor
        .select({ id: chatterItems.id })
        .from(chatterItems)
        .where(
            and(
                eq(chatterItems.id, itemId),
                eq(chatterItems.userId, ownerUserId),
                or(
                    eq(chatterItems.kind, "mail"),
                    outgoingItemShareCondition(ownerUserId),
                    exists(
                        executor
                            .select({
                                itemId: recordingFolderAssignments.itemId,
                            })
                            .from(recordingFolderAssignments)
                            .innerJoin(
                                recordingFolders,
                                eq(
                                    recordingFolders.id,
                                    recordingFolderAssignments.folderId,
                                ),
                            )
                            .where(
                                and(
                                    eq(
                                        recordingFolderAssignments.itemId,
                                        itemId,
                                    ),
                                    eq(
                                        recordingFolderAssignments.userId,
                                        ownerUserId,
                                    ),
                                    or(
                                        eq(
                                            recordingFolderAssignments.withheld,
                                            true,
                                        ),
                                        isNotNull(
                                            recordingFolders.restrictedAt,
                                        ),
                                    ),
                                ),
                            ),
                    ),
                ),
            ),
        )
        .limit(1);
    return Boolean(item);
}
