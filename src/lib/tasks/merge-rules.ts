import { and, eq, exists, isNotNull, not, or, sql } from "drizzle-orm";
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
    taskMergeOwnerChecks,
    taskRecordingShared,
} from "@/lib/tasks/access";
import type { TaskStatus } from "@/lib/tasks/tasks";

export const MAX_TASK_TEXT = 2000;

export interface MergeTaskInput {
    id: string;
    itemId: string | null;
    ownerUserId: string;
    status: TaskStatus;
    version: number;
    dueDate: string | null;
    text: string;
    note: string | null;
    assigned: boolean;
    visible: boolean;
    shared: boolean;
    received: boolean;
}

export interface TaskMergePreview {
    keepId: string;
    mergeId: string;
    keepVersion: number;
    mergeVersion: number;
    text: string;
    note: string | null;
    dueDate: string | null;
    privateToShared: boolean;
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

/** Prefilter open targets by the same ownership alternatives as the merge, before limiting the query. */
export function mergeTargetPermission(
    viewer: TaskViewer,
    source: MergeTaskInput,
) {
    if (source.status === "proposed") return undefined;
    const ownsSource = sql`${source.ownerUserId === viewer.userId}`;
    const ownsTarget = eq(recordingTasks.userId, viewer.userId);
    const sameOwner = eq(recordingTasks.userId, source.ownerUserId);
    const forward = or(
        ...taskMergeOwnerChecks(viewer, ownsSource, ownsTarget, sameOwner),
    );
    const targetShared = taskRecordingShared(viewer, ANY_TASK_ITEM);
    const byOwner = source.shared
        ? or(
              and(targetShared, forward),
              and(
                  not(targetShared),
                  or(
                      ...taskMergeOwnerChecks(
                          viewer,
                          ownsTarget,
                          ownsSource,
                          sameOwner,
                      ),
                  ),
              ),
          )
        : forward;
    return or(byOwner, source.assigned ? assignedToViewer(viewer) : undefined);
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
    if (source.shared && !target.shared) [source, target] = [target, source];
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
    if (viewer.isCurator && (source.shared || target.shared)) {
        assertOrgScopeWritable();
    }
    const privateToShared = !proposal && !source.shared && target.shared;
    const resultText = proposal
        ? target.text
        : cleanText(`${target.text}\n${source.text}`);
    const resultNote = proposal
        ? target.note
        : [target.note, source.note].filter(Boolean).join("\n") || null;
    if (resultNote && resultNote.length > MAX_TASK_TEXT)
        throw mergeRule("the merged note exceeds 2000 characters");

    const preview: TaskMergePreview = {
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
        privateToShared,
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
