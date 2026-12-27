import {
    and,
    asc,
    desc,
    eq,
    exists,
    gt,
    gte,
    inArray,
    isNotNull,
    isNull,
    lt,
    lte,
    ne,
    not,
    notExists,
    or,
    type SQL,
    sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/db";
import {
    AgendaTaskSourcesChanged,
    agendaTaskLinkReferences,
    agendaTaskReferences,
    assertTaskSourceAgendasLocked,
    readTaskSourceAgendas,
} from "@/db/queries/agenda-source-locks";
import { moveAgendaTaskSourcesInTx } from "@/db/queries/agenda-task-sources";
import { queryItemFolderAudience } from "@/db/queries/item-folder-audience";
import { receivedItemSinceCondition } from "@/db/queries/item-shares";
import { lockPipelineTargetsInTx } from "@/db/queries/pipeline-jobs";
import { activeShareRecipientCondition } from "@/db/queries/share-recipients";
import { taskTabConditions } from "@/db/queries/task-list";
import {
    authoredItemlessTask,
    directTaskAssignee,
    directTaskAuthor,
    taskAutomaticallyFollowed,
    taskNoteHasMailSource,
} from "@/db/queries/task-visibility";
import { reviewableTaskTargetCondition } from "@/db/queries/tasks";
import {
    chatterItems,
    type EvidenceProvenance,
    itemShares,
    people,
    recordingFolderAssignments,
    recordingFolders,
    recordings,
    recordingTaskRejections,
    recordingTasks,
    restrictedFolderMembers,
    type TaskUpdateProposalKind,
    taskFollowers,
    taskMentions,
    taskUnfollows,
    taskUpdateProposals,
    userSettings,
    users,
} from "@/db/schema";
import { contentKindColumn, hasContentKind } from "@/lib/content/item-kinds";
import { type Keyset, keysetBefore, keysetOrder } from "@/lib/db/keyset";
import { retryOnDeadlock } from "@/lib/deadlock-retry";
import { decryptText, encryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import {
    exportRecordingSidecarsIfEnabled,
    refreshExistingRecordingSidecars,
} from "@/lib/export/document-sidecars";
import { folderRecordingCondition } from "@/lib/folders/condition";
import { listRecordingFolderTrees } from "@/lib/folders/folders";
import { descendantFolderIds } from "@/lib/folders/hierarchy";
import { privateTreeFolders } from "@/lib/folders/private-tree";
import { nudge } from "@/lib/jobs/nudge";
import { lookupHash } from "@/lib/knowledge/lookup-hash";
import {
    lockOrgPeopleShared,
    recordingSharedCondition,
} from "@/lib/knowledge/org-people";
import { assertOrgScopeWritable } from "@/lib/org/config";
import { requestAdvanceInTx } from "@/lib/pipeline/trigger";
import { hasAudio } from "@/lib/recordings/audio-availability";
import { notifyItemChanged } from "@/lib/sharing/notify";
import { sharedItemCondition } from "@/lib/sharing/shared";
import {
    ANY_TASK_ITEM,
    assignedToViewer,
    lockFollowableTask,
    personalTask,
    type TaskItemColumns,
    type TaskViewer,
    taskClosable,
    taskContentEditable,
    taskEditable,
    taskFollowed,
    taskListed,
    taskMergeable,
    taskReceived,
    taskRecordingShared,
    taskVisible,
} from "@/lib/tasks/access";
import { taskAssigneeAccounts } from "@/lib/tasks/assignee-accounts";
import { fieldProposalIsLater } from "@/lib/tasks/chronology";
import { evidenceKey, hasEvidence } from "@/lib/tasks/evidence-key";
import {
    loadTaskFolders,
    lockTaskFolderTrees,
    requireTaskFolder,
    type TaskFolder,
} from "@/lib/tasks/folders";
import {
    type LoadedTaskMentions,
    loadVisibleTaskMentions,
    lockItemTaskGraphInTx,
} from "@/lib/tasks/mentions";
import {
    cleanText,
    MAX_TASK_TEXT,
    type MergeTaskInput,
    type MergeTaskOptions,
    mergeRule,
    prepareTaskMerge,
    privateProposalMayDisclose,
    type TaskMergeLoss,
    type TaskMergePreview,
} from "@/lib/tasks/merge-rules";
import { taskFingerprint } from "@/lib/tasks/proposals";
import {
    clearTaskReviewInTx,
    markTaskReviewInTx,
    taskReviewNotSkipped,
    taskReviewState,
} from "@/lib/tasks/review-state";
import {
    countRoutedTaskProposals,
    createRoutedMergeProposalsInTx,
    movePendingTaskProposalsInTx,
    type RoutedMergeDifference,
    settleEarlierTaskProposalsInTx,
    settleSourceTaskUpdatesInTx,
} from "@/lib/tasks/routing";
import { logTaskStatusInTx } from "@/lib/tasks/status-transitions";
import { isoDateOrNull } from "@/lib/tasks/summary-items";
import {
    intendedSharesReviewingTask,
    waitingTaskDecisions,
} from "@/lib/tasks/waiting-review";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type { TaskMergePreview } from "@/lib/tasks/merge-rules";

export type TaskStatus = "proposed" | "open" | "done" | "dropped";

const LIST_LIMIT = 200;

/** A task or proposal as the client gets it. */
export interface TaskView {
    id: string;
    recordingId: string | null;
    evidenceItemId: string | null;
    evidenceItemKind: "audio" | "mail";
    evidenceAudioAvailable: boolean;
    status: TaskStatus;
    text: string;
    assignee: { personId: string; name: string } | null;
    assigneeHasEmail: boolean;
    assigneeHint: string | null;
    assigneeCheck: boolean;
    dueDate: string | null;
    duePhrase: string | null;
    quote: string | null;
    evidenceStartMs: number | null;
    /** Where in a mail the quote is: a range of one segment's text. */
    evidenceText: {
        segmentIndex: number;
        charStart: number;
        charEnd: number;
    } | null;
    /**
     * The quote is from a quoted part, from an unverified sender, or was
     * not found in a mail with quoted parts.
     */
    evidenceProvenance: EvidenceProvenance | null;
    source: (typeof recordingTasks.$inferSelect)["source"];
    own: boolean;
    folder?: TaskFolder | null;
    note: string | null;
    noteUpdatedAt: string | null;
    noteBy: { id: string; name: string | null } | null;
    following: boolean;
    automaticFollow: boolean;
    canFollow: boolean;
    canMerge: boolean;
    ticked: boolean;
    version: number;
    createdAt: string;
    acceptedAt: string | null;
    statusChangedAt: string | null;
    /** The viewer may change it (text, assignee, due, drop). */
    canEdit: boolean;
    /** The viewer may mark it done or open again. */
    canClose: boolean;
    /** This row is linked from the current item and that link may be undone. */
    canUndoMatch: boolean;
    receivedOwnerName?: string;
    assignedBy?: string;
}

/** What the reviewer may do with an earlier task from this item. */
export interface EarlierTaskRights {
    /** On an Organization item: only its people can be assigned. */
    shared: boolean;
    /** Changes wait until the viewer shares this item, because the task is shared. */
    heldUntilShared: boolean;
    /** The viewer may change it; otherwise a change goes to someone who may. */
    canEdit: boolean;
    canClose: boolean;
}

/** A follow-up heard on a recording, about a task of another. */
export interface TaskUpdateView {
    id: string;
    kind: TaskUpdateProposalKind;
    dueDate: string | null;
    duePhrase: string | null;
    proposedAssignee: { personId: string; name: string } | null;
    proposedAssigneeHint: string | null;
    proposedAssigneeCheck: boolean;
    quote: string | null;
    evidenceStartMs: number | null;
    evidenceText: {
        segmentIndex: number;
        charStart: number;
        charEnd: number;
    } | null;
    /** As on a task proposal of a mail. */
    evidenceProvenance: EvidenceProvenance | null;
    /** Informational only: a newer statement already set this field. */
    earlierMention: boolean;
    /** The reviewer's own choice, not something the summary suggested. */
    reviewerChoice: boolean;
    ticked: boolean;
    version: number;
    task: EarlierTaskRights & {
        id: string;
        recordingId: string | null;
        recordingTitle: string | null;
        text: string;
        dueDate: string | null;
        duePhrase: string | null;
        assignee: { personId: string; name: string } | null;
    };
}

/** An undecided identity match shown in an item's task review. */
export interface TaskMatchView {
    id: string;
    ticked: boolean;
    version: number;
    ambiguous: boolean;
    quote: string | null;
    evidenceStartMs: number | null;
    evidenceText: {
        segmentIndex: number;
        charStart: number;
        charEnd: number;
    } | null;
    evidenceProvenance: EvidenceProvenance | null;
    candidate: EarlierTaskRights & {
        id: string;
        status: TaskStatus;
        text: string;
        assignee: { personId: string; name: string } | null;
        dueDate: string | null;
        duePhrase: string | null;
        homeItem: {
            id: string;
            kind: "audio" | "mail";
            title: string;
            audioAvailable: boolean;
        } | null;
        quote: string | null;
        evidenceStartMs: number | null;
        evidenceText: {
            segmentIndex: number;
            charStart: number;
            charEnd: number;
        } | null;
    };
}

export interface RecordingTasks {
    /** The viewer can edit accepted tasks on this item. */
    canEdit: boolean;
    /**
     * Suppress the summary's action-item fallback after review or when
     * this viewer cannot see proposals awaiting someone else's review.
     */
    reviewed: boolean;
    taskReviewSkipped?: boolean;
    taskReviewChanged?: boolean;
    tasks: TaskView[];
    /** Waiting for review; only its reviewer sees them. */
    proposals: TaskView[];
    /** Proposals the summary offers as the alternative to suggested matches. */
    alternatives?: string[];
    updates: TaskUpdateView[];
    matches: TaskMatchView[];
}

function notFound(): AppError {
    return new AppError(ErrorCode.NOT_FOUND, "Task not found", 404);
}

function forbidden(): AppError {
    return new AppError(
        ErrorCode.FORBIDDEN,
        "You may not change this task",
        403,
    );
}

export function versionConflict(): AppError {
    return new AppError(
        ErrorCode.CONFLICT,
        "The task changed meanwhile; reload it",
        409,
    );
}

function decryptOptional(value: string | null | undefined): string | null {
    return value ? decryptText(value) : null;
}

/**
 * After a task changed: tell the Organization's open tabs, and bring the
 * recording's Markdown exports (which list its tasks) up to date.
 */
async function tasksChanged(
    ownerUserId: string,
    recordingId: string | null,
    origin?: string,
): Promise<void> {
    if (!recordingId) return;
    await notifyItemChanged(recordingId, origin);
    await refreshExistingRecordingSidecars(ownerUserId, recordingId);
    await exportRecordingSidecarsIfEnabled(ownerUserId, recordingId, "summary");
}

function iso(value: Date | null): string | null {
    return value ? value.toISOString() : null;
}

const taskAudio = alias(recordings, "task_audio");
const taskNoteAuthor = alias(users, "task_note_author");

const taskColumns = {
    homeAudioId: taskAudio.id,
    homeAudioReapedAt: taskAudio.audioReapedAt,
    homeAudioDeletedAt: taskAudio.deletedAt,
    id: recordingTasks.id,
    recordingId: recordingTasks.itemId,
    folderId: recordingTasks.folderId,
    status: recordingTasks.status,
    text: recordingTasks.text,
    note: recordingTasks.note,
    noteUpdatedAt: recordingTasks.noteUpdatedAt,
    noteUpdatedByUserId: recordingTasks.noteUpdatedByUserId,
    noteAuthorName: taskNoteAuthor.name,
    assigneePersonId: recordingTasks.assigneePersonId,
    assigneeName: people.displayName,
    assigneeEmailHash: people.primaryEmailHash,
    assigneeHint: recordingTasks.assigneeHint,
    assigneeCheck: recordingTasks.assigneeCheck,
    dueDate: recordingTasks.dueDate,
    duePhrase: recordingTasks.duePhrase,
    quote: recordingTasks.quote,
    evidenceStartMs: recordingTasks.evidenceStartMs,
    evidenceSegmentIndex: recordingTasks.evidenceSegmentIndex,
    evidenceCharStart: recordingTasks.evidenceCharStart,
    evidenceCharEnd: recordingTasks.evidenceCharEnd,
    evidenceProvenance: recordingTasks.evidenceProvenance,
    homeItemKind: contentKindColumn(chatterItems.kind),
    source: recordingTasks.source,
    ticked: recordingTasks.ticked,
    version: recordingTasks.version,
    createdAt: recordingTasks.createdAt,
    acceptedAt: recordingTasks.acceptedAt,
    statusChangedAt: recordingTasks.statusChangedAt,
};

type TaskSelect = {
    [K in keyof typeof taskColumns]: (typeof taskColumns)[K] extends {
        _: { data: infer D };
    }
        ? D | null
        : (typeof taskColumns)[K] extends SQL<infer D>
          ? D | null
          : never;
};

function toView(
    row: TaskSelect & {
        canEdit: boolean;
        canClose: boolean;
        following: boolean;
        automaticFollow: boolean;
        canMerge: boolean;
        canFollow: boolean;
        received?: boolean;
        ownerName?: string | null;
    },
    mentions?: LoadedTaskMentions,
    undoableTaskIds: ReadonlySet<string> = new Set(),
    folders: ReadonlyMap<string, TaskFolder> = new Map(),
): TaskView {
    const taskId = row.id as string;
    const mention = mentions?.latest.get(taskId);
    const legacy =
        row.recordingId === null
            ? row.canEdit && !mention
            : !mentions?.taskIdsWithMentions.has(taskId);
    return {
        id: taskId,
        recordingId: row.recordingId,
        evidenceItemId: mention?.itemId ?? row.recordingId,
        evidenceItemKind: mention?.kind ?? row.homeItemKind ?? "audio",
        evidenceAudioAvailable:
            mention?.audioAvailable ??
            hasAudio({
                kind: row.homeItemKind,
                audioId: row.homeAudioId,
                audioReapedAt: row.homeAudioReapedAt,
                audioDeletedAt: row.homeAudioDeletedAt,
            }),
        status: row.status as TaskStatus,
        text: decryptText(row.text as string),
        assignee:
            row.assigneePersonId && row.assigneeName
                ? {
                      personId: row.received ? "" : row.assigneePersonId,
                      name: decryptText(row.assigneeName),
                  }
                : null,
        assigneeHasEmail: row.assigneeEmailHash !== null,
        assigneeHint: decryptOptional(row.assigneeHint),
        assigneeCheck: row.assigneeCheck === true,
        dueDate: row.dueDate,
        duePhrase:
            row.recordingId !== null || row.canEdit
                ? decryptOptional(row.duePhrase)
                : null,
        quote: mention?.quote ?? (legacy ? decryptOptional(row.quote) : null),
        evidenceStartMs:
            mention?.evidenceStartMs ?? (legacy ? row.evidenceStartMs : null),
        evidenceText:
            (mention?.evidenceSegmentIndex ??
                (legacy ? row.evidenceSegmentIndex : null)) !== null &&
            (mention?.evidenceCharStart ??
                (legacy ? row.evidenceCharStart : null)) !== null &&
            (mention?.evidenceCharEnd ??
                (legacy ? row.evidenceCharEnd : null)) !== null
                ? {
                      segmentIndex: (mention?.evidenceSegmentIndex ??
                          row.evidenceSegmentIndex) as number,
                      charStart: (mention?.evidenceCharStart ??
                          row.evidenceCharStart) as number,
                      charEnd: (mention?.evidenceCharEnd ??
                          row.evidenceCharEnd) as number,
                  }
                : null,
        evidenceProvenance:
            mention?.provenance ??
            (legacy ? (row.evidenceProvenance ?? null) : null),
        source: row.source as TaskView["source"],
        own: row.source === "personal",
        folder:
            row.recordingId === null && row.folderId
                ? (folders.get(row.folderId) ?? null)
                : null,
        note: decryptOptional(row.note),
        noteUpdatedAt: iso(row.noteUpdatedAt),
        noteBy: row.noteUpdatedByUserId
            ? { id: row.noteUpdatedByUserId, name: row.noteAuthorName }
            : null,
        following: row.following,
        automaticFollow: row.automaticFollow,
        canFollow: row.canFollow,
        canMerge: row.canMerge && row.status === "open",
        ticked: row.ticked === true,
        version: row.version ?? 0,
        createdAt: (row.createdAt as Date).toISOString(),
        acceptedAt: iso(row.acceptedAt),
        statusChangedAt: iso(row.statusChangedAt),
        ...(row.received ? { receivedOwnerName: row.ownerName ?? "" } : {}),
        ...(row.source === "direct" ? { assignedBy: row.ownerName ?? "" } : {}),
        canEdit: row.canEdit,
        canClose: row.canClose,
        canUndoMatch: undoableTaskIds.has(taskId),
    };
}

/** The assignee's name, from a person of the owner's or the Organization's. */
function assigneeJoin() {
    return eq(people.id, recordingTasks.assigneePersonId);
}

function noteAuthorJoin() {
    return eq(taskNoteAuthor.id, recordingTasks.noteUpdatedByUserId);
}

function taskViewerColumns(viewer: TaskViewer) {
    return {
        canEdit: sql<boolean>`coalesce(${taskContentEditable(viewer, ANY_TASK_ITEM, true)}, false)`,
        canClose: sql<boolean>`${taskClosable(viewer, ANY_TASK_ITEM, true)}`,
        following: sql<boolean>`coalesce(${taskFollowed(viewer)}, false)`,
        automaticFollow: sql<boolean>`coalesce(${taskAutomaticallyFollowed(viewer)}, false)`,
        canMerge: sql<boolean>`coalesce(${taskMergeable(viewer)}, false)`,
        canFollow: sql<boolean>`${!viewer.isOrg}`,
        received: sql<boolean>`${taskReceived(viewer, ANY_TASK_ITEM)}`,
        ownerName: sql<string>`coalesce(nullif(${users.name}, ''), ${users.email})`,
    };
}

/**
 * A recording's tasks as `viewer` sees them: everyone who sees the
 * recording sees its tasks; its reviewer also the proposals waiting.
 * Null when the viewer may not see the recording.
 */
export async function listRecordingTasks(
    viewer: TaskViewer,
    recordingId: string,
): Promise<RecordingTasks | null> {
    const [recording] = await db
        .select({
            hasProposals: sql<boolean>`${exists(
                db
                    .select({ id: recordingTasks.id })
                    .from(recordingTasks)
                    .where(
                        and(
                            eq(recordingTasks.itemId, chatterItems.id),
                            eq(recordingTasks.userId, chatterItems.userId),
                            eq(recordingTasks.status, "proposed"),
                        ),
                    ),
            )}`,
            id: chatterItems.id,
            ownerUserId: chatterItems.userId,
            kind: contentKindColumn(chatterItems.kind),
            title: chatterItems.title,
            audioId: recordings.id,
            audioReapedAt: recordings.audioReapedAt,
            audioDeletedAt: recordings.deletedAt,
            occurredAt: chatterItems.occurredAt,
            canEdit: sql<boolean>`${taskContentEditable(viewer, ANY_TASK_ITEM)}`,
            shared: sql<boolean>`${taskRecordingShared(viewer, ANY_TASK_ITEM)}`,
            received: sql<boolean>`${taskReceived(viewer, ANY_TASK_ITEM)}`,
        })
        .from(chatterItems)
        .leftJoin(
            recordings,
            and(
                eq(recordings.id, chatterItems.id),
                eq(recordings.userId, chatterItems.userId),
            ),
        )
        .where(
            and(
                eq(chatterItems.id, recordingId),
                isNull(chatterItems.deletedAt),
                sql`(${chatterItems.id} is null or ${chatterItems.kind} in ('audio', 'mail'))`,
                taskVisible(viewer, ANY_TASK_ITEM),
            ),
        )
        .limit(1);
    if (!recording || !hasContentKind(recording, "kind")) return null;

    const canReview = recording.ownerUserId === viewer.userId;
    const linkedMentions = await db
        .select({
            id: taskMentions.id,
            taskId: taskMentions.taskId,
            itemId: taskMentions.itemId,
            quote: taskMentions.quote,
            evidenceStartMs: taskMentions.evidenceStartMs,
            evidenceSegmentIndex: taskMentions.evidenceSegmentIndex,
            evidenceCharStart: taskMentions.evidenceCharStart,
            evidenceCharEnd: taskMentions.evidenceCharEnd,
            provenance: taskMentions.provenance,
            statementAt: taskMentions.statementAt,
        })
        .from(taskMentions)
        .where(
            and(
                eq(taskMentions.itemId, recordingId),
                eq(taskMentions.userId, recording.ownerUserId),
                eq(taskMentions.matchDecision, "accepted"),
                eq(taskMentions.view, recording.shared ? "org" : "private"),
            ),
        );
    const linkedTaskIds = linkedMentions.map((mention) => mention.taskId);

    const rows = await db
        .select({ ...taskColumns, ...taskViewerColumns(viewer) })
        .from(recordingTasks)
        .leftJoin(chatterItems, eq(chatterItems.id, recordingTasks.itemId))
        .leftJoin(
            taskAudio,
            and(
                eq(taskAudio.id, chatterItems.id),
                eq(taskAudio.userId, chatterItems.userId),
            ),
        )
        .innerJoin(users, eq(users.id, recordingTasks.userId))
        .leftJoin(people, assigneeJoin())
        .leftJoin(taskNoteAuthor, noteAuthorJoin())
        .where(
            and(
                or(
                    eq(recordingTasks.itemId, recordingId),
                    linkedTaskIds.length > 0
                        ? inArray(recordingTasks.id, linkedTaskIds)
                        : undefined,
                ),
                // Again here: the recording may be withdrawn meanwhile.
                taskVisible(viewer, ANY_TASK_ITEM, true),
                or(
                    ne(recordingTasks.status, "proposed"),
                    eq(recordingTasks.userId, viewer.userId),
                ),
            ),
        )
        .orderBy(asc(recordingTasks.position), asc(recordingTasks.createdAt));
    const mentions = await loadVisibleTaskMentions(
        viewer,
        rows.map((row) => row.id),
    );
    for (const mention of linkedMentions) {
        mentions.latest.set(mention.taskId, {
            ...mention,
            kind: recording.kind,
            audioAvailable: hasAudio(recording),
            title: decryptText(recording.title),
            occurredAt: recording.occurredAt,
            ownerUserId: recording.ownerUserId,
            received: recording.received,
            quote: decryptOptional(mention.quote),
        });
    }
    const undoableTaskIds = canReview
        ? new Set(linkedTaskIds)
        : new Set<string>();
    const views = rows.map((row) => toView(row, mentions, undoableTaskIds));
    const [rejection] = await db
        .select({ id: recordingTaskRejections.id })
        .from(recordingTaskRejections)
        .where(
            and(
                eq(recordingTaskRejections.itemId, recordingId),
                eq(recordingTaskRejections.userId, recording.ownerUserId),
            ),
        )
        .limit(1);

    const [updates, matches, reviewState, alternatives] = await Promise.all([
        canReview
            ? listUpdateProposals(
                  viewer,
                  recordingId,
                  recording.ownerUserId,
                  recording.shared,
              )
            : [],
        canReview
            ? listSuggestedMatches(
                  viewer,
                  recordingId,
                  recording.ownerUserId,
                  recording.shared ? "org" : "private",
                  views.filter((task) => task.status === "proposed"),
              )
            : [],
        canReview
            ? taskReviewState(db, {
                  itemId: recordingId,
                  userId: recording.ownerUserId,
                  view: recording.shared ? "org" : "private",
              })
            : { skipped: false, changed: false },
        canReview
            ? db
                  .select({ taskId: taskMentions.taskId })
                  .from(taskMentions)
                  .where(
                      and(
                          eq(taskMentions.itemId, recordingId),
                          eq(taskMentions.userId, recording.ownerUserId),
                          eq(taskMentions.matchDecision, "home"),
                          taskMentions.ticked,
                      ),
                  )
            : [],
    ]);
    return {
        taskReviewSkipped: reviewState.skipped,
        taskReviewChanged: reviewState.changed,
        canEdit: recording.canEdit,
        reviewed:
            reviewState.skipped ||
            (!canReview && recording.hasProposals) ||
            rejection !== undefined ||
            views.some((task) => task.status !== "proposed"),
        tasks: views.filter((task) => task.status !== "proposed"),
        proposals: views.filter((task) => task.status === "proposed"),
        alternatives: alternatives.map((row) => row.taskId),
        updates,
        matches,
    };
}

/** Undo an accepted match without reverting task fields already applied. */
export async function undoTaskMatch(
    viewer: TaskViewer,
    itemId: string,
    taskId: string,
): Promise<void> {
    const [item] = await db
        .select({ ownerUserId: chatterItems.userId })
        .from(chatterItems)
        .where(
            and(
                eq(chatterItems.id, itemId),
                eq(chatterItems.userId, viewer.userId),
                isNull(chatterItems.deletedAt),
                sql`(${chatterItems.id} is null or ${chatterItems.kind} in ('audio', 'mail'))`,
                taskVisible(viewer, ANY_TASK_ITEM),
            ),
        )
        .limit(1);
    if (!item) throw notFound();

    await retryOnDeadlock(() =>
        db.transaction(async (tx) => {
            await lockItemTaskGraphInTx(tx, {
                itemId,
                ownerUserId: item.ownerUserId,
            });
            const [mention] = await tx
                .select({
                    id: taskMentions.id,
                    decision: taskMentions.matchDecision,
                })
                .from(taskMentions)
                .innerJoin(
                    recordingTasks,
                    eq(recordingTasks.id, taskMentions.taskId),
                )
                .innerJoin(
                    chatterItems,
                    eq(chatterItems.id, recordingTasks.itemId),
                )
                .where(
                    and(
                        eq(taskMentions.itemId, itemId),
                        eq(taskMentions.userId, item.ownerUserId),
                        eq(taskMentions.taskId, taskId),
                        inArray(taskMentions.matchDecision, [
                            "home",
                            "accepted",
                        ]),
                        taskVisible(viewer, ANY_TASK_ITEM),
                    ),
                )
                .limit(1);
            if (!mention) throw notFound();
            if (mention.decision === "home") {
                throw new AppError(
                    ErrorCode.CONFLICT,
                    "A task's home mention cannot be undone; merge or drop the task instead",
                    409,
                );
            }
            const changed = await tx
                .update(taskMentions)
                .set({
                    matchDecision: "undone",
                    ticked: false,
                    decidedByUserId: viewer.userId,
                    decidedAt: new Date(),
                    updatedAt: new Date(),
                })
                .where(
                    and(
                        eq(taskMentions.id, mention.id),
                        eq(taskMentions.itemId, itemId),
                        eq(taskMentions.userId, item.ownerUserId),
                        eq(taskMentions.matchDecision, "accepted"),
                    ),
                )
                .returning({ id: taskMentions.id });
            if (changed.length === 0) throw versionConflict();
        }),
    );
    await refreshExistingRecordingSidecars(item.ownerUserId, itemId);
    await exportRecordingSidecarsIfEnabled(item.ownerUserId, itemId, "summary");
}

const matchCandidateHome = alias(chatterItems, "match_candidate_home");
const proposedUpdateAssignee = alias(people, "proposed_update_assignee");

const matchCandidateItem = {
    id: matchCandidateHome.id,
    userId: matchCandidateHome.userId,
};

function earlierTaskRightsColumns(viewer: TaskViewer, item: TaskItemColumns) {
    return {
        targetShared: sql<boolean>`coalesce(${taskRecordingShared(viewer, item)}, false)`,
        targetCanEdit: sql<boolean>`coalesce(${taskEditable(viewer, item, true)}, false)`,
        targetCanClose: sql<boolean>`coalesce(${taskClosable(viewer, item, true)}, false)`,
    };
}

function earlierTaskRights(
    row: {
        targetShared: boolean;
        targetCanEdit: boolean;
        targetCanClose: boolean;
    },
    sourceShared: boolean,
): EarlierTaskRights {
    return {
        shared: row.targetShared,
        heldUntilShared: row.targetShared && !sourceShared,
        canEdit: row.targetCanEdit,
        canClose: row.targetCanClose,
    };
}

async function listSuggestedMatches(
    viewer: TaskViewer,
    itemId: string,
    ownerUserId: string,
    view: "private" | "org",
    proposals: readonly TaskView[],
): Promise<TaskMatchView[]> {
    const rows = await db
        .select({
            id: taskMentions.id,
            ticked: taskMentions.ticked,
            quote: taskMentions.quote,
            evidenceStartMs: taskMentions.evidenceStartMs,
            evidenceSegmentIndex: taskMentions.evidenceSegmentIndex,
            evidenceCharStart: taskMentions.evidenceCharStart,
            evidenceCharEnd: taskMentions.evidenceCharEnd,
            evidenceProvenance: taskMentions.provenance,
            taskId: recordingTasks.id,
            taskStatus: recordingTasks.status,
            taskText: recordingTasks.text,
            taskVersion: recordingTasks.version,
            dueDate: recordingTasks.dueDate,
            duePhrase: recordingTasks.duePhrase,
            assigneePersonId: recordingTasks.assigneePersonId,
            assigneeName: people.displayName,
            ...earlierTaskRightsColumns(viewer, matchCandidateItem),
            homeItemId: matchCandidateHome.id,
            homeItemKind: contentKindColumn(matchCandidateHome.kind),
            homeItemTitle: matchCandidateHome.title,
            homeAudioId: taskAudio.id,
            homeAudioReapedAt: taskAudio.audioReapedAt,
            homeAudioDeletedAt: taskAudio.deletedAt,
            candidateQuote: recordingTasks.quote,
            candidateStartMs: recordingTasks.evidenceStartMs,
            candidateSegmentIndex: recordingTasks.evidenceSegmentIndex,
            candidateCharStart: recordingTasks.evidenceCharStart,
            candidateCharEnd: recordingTasks.evidenceCharEnd,
        })
        .from(taskMentions)
        .innerJoin(recordingTasks, eq(recordingTasks.id, taskMentions.taskId))
        .leftJoin(
            matchCandidateHome,
            eq(matchCandidateHome.id, recordingTasks.itemId),
        )
        .leftJoin(
            taskAudio,
            and(
                eq(taskAudio.id, matchCandidateHome.id),
                eq(taskAudio.userId, matchCandidateHome.userId),
            ),
        )
        .leftJoin(people, eq(people.id, recordingTasks.assigneePersonId))
        .where(
            and(
                eq(taskMentions.itemId, itemId),
                eq(taskMentions.userId, ownerUserId),
                or(eq(taskMentions.view, view), isNull(recordingTasks.itemId)),
                eq(taskMentions.matchDecision, "suggested"),
                or(
                    isNull(recordingTasks.itemId),
                    inArray(matchCandidateHome.kind, ["audio", "mail"]),
                ),
                reviewableTaskTargetCondition(
                    taskMentions.taskId,
                    viewer.userId,
                    viewer.isOrg,
                    viewer,
                ),
            ),
        )
        .orderBy(asc(taskMentions.createdAt));
    const matches = rows.map(
        (row): TaskMatchView => ({
            id: row.id,
            ticked: row.ticked,
            version: row.taskVersion,
            ambiguous: false,
            quote: decryptOptional(row.quote),
            evidenceStartMs: row.evidenceStartMs,
            evidenceText:
                row.evidenceSegmentIndex !== null &&
                row.evidenceCharStart !== null &&
                row.evidenceCharEnd !== null
                    ? {
                          segmentIndex: row.evidenceSegmentIndex,
                          charStart: row.evidenceCharStart,
                          charEnd: row.evidenceCharEnd,
                      }
                    : null,
            evidenceProvenance: row.evidenceProvenance ?? null,
            candidate: {
                ...earlierTaskRights(row, view === "org"),
                id: row.taskId,
                status: row.taskStatus,
                text: decryptText(row.taskText),
                assignee:
                    row.assigneePersonId && row.assigneeName
                        ? {
                              personId: row.assigneePersonId,
                              name: decryptText(row.assigneeName),
                          }
                        : null,
                dueDate: row.dueDate,
                duePhrase: row.homeItemId
                    ? decryptOptional(row.duePhrase)
                    : null,
                homeItem:
                    row.homeItemId &&
                    row.homeItemKind &&
                    row.homeItemTitle !== null
                        ? {
                              id: row.homeItemId,
                              kind: row.homeItemKind,
                              title: decryptText(row.homeItemTitle),
                              audioAvailable: hasAudio({
                                  kind: row.homeItemKind,
                                  audioId: row.homeAudioId,
                                  audioReapedAt: row.homeAudioReapedAt,
                                  audioDeletedAt: row.homeAudioDeletedAt,
                              }),
                          }
                        : null,
                quote: row.homeItemId
                    ? decryptOptional(row.candidateQuote)
                    : null,
                evidenceStartMs: row.homeItemId ? row.candidateStartMs : null,
                evidenceText:
                    row.homeItemId &&
                    row.candidateSegmentIndex !== null &&
                    row.candidateCharStart !== null &&
                    row.candidateCharEnd !== null
                        ? {
                              segmentIndex: row.candidateSegmentIndex,
                              charStart: row.candidateCharStart,
                              charEnd: row.candidateCharEnd,
                          }
                        : null,
            },
        }),
    );
    const counts = new Map<string, number>();
    for (const match of matches) {
        const key = evidenceKey(match);
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const keepAsNew = new Set(proposals.map(evidenceKey));
    return matches.map((match) => {
        const key = evidenceKey(match);
        return {
            ...match,
            ambiguous:
                hasEvidence(key) &&
                ((counts.get(key) ?? 0) > 1 || keepAsNew.has(key)),
        };
    });
}

/**
 * The follow-ups heard on a recording, about tasks the viewer can still
 * see: a task's recording withdrawn from the Organization since is no
 * longer the Organization's to read.
 */
async function listUpdateProposals(
    viewer: TaskViewer,
    recordingId: string,
    ownerUserId: string,
    shared: boolean,
): Promise<TaskUpdateView[]> {
    const rows = await db
        .select({
            id: taskUpdateProposals.id,
            kind: taskUpdateProposals.kind,
            dueDate: taskUpdateProposals.dueDate,
            duePhrase: taskUpdateProposals.duePhrase,
            proposedAssigneePersonId:
                taskUpdateProposals.proposedAssigneePersonId,
            proposedAssigneeName: proposedUpdateAssignee.displayName,
            proposedAssigneeHint: taskUpdateProposals.proposedAssigneeHint,
            proposedAssigneeCheck: taskUpdateProposals.proposedAssigneeCheck,
            quote: taskUpdateProposals.quote,
            evidenceStartMs: taskUpdateProposals.evidenceStartMs,
            evidenceSegmentIndex: taskUpdateProposals.evidenceSegmentIndex,
            evidenceCharStart: taskUpdateProposals.evidenceCharStart,
            evidenceCharEnd: taskUpdateProposals.evidenceCharEnd,
            evidenceProvenance: taskUpdateProposals.evidenceProvenance,
            statementAt: taskUpdateProposals.statementAt,
            state: taskUpdateProposals.state,
            obsoleteReason: taskUpdateProposals.obsoleteReason,
            decidedByUserId: taskUpdateProposals.decidedByUserId,
            ticked: taskUpdateProposals.ticked,
            version: taskUpdateProposals.version,
            taskId: recordingTasks.id,
            taskRecordingId: chatterItems.id,
            taskText: recordingTasks.text,
            taskDueDate: recordingTasks.dueDate,
            taskDuePhrase: recordingTasks.duePhrase,
            taskStatus: recordingTasks.status,
            taskStatusEffectiveAt: recordingTasks.statusEffectiveAt,
            taskDueEffectiveAt: recordingTasks.dueEffectiveAt,
            taskAssigneeEffectiveAt: recordingTasks.assigneeEffectiveAt,
            recordingTitle: chatterItems.title,
            assigneePersonId: recordingTasks.assigneePersonId,
            assigneeName: people.displayName,
            ...earlierTaskRightsColumns(viewer, ANY_TASK_ITEM),
        })
        .from(taskUpdateProposals)
        .innerJoin(
            recordingTasks,
            eq(recordingTasks.id, taskUpdateProposals.taskId),
        )
        .leftJoin(chatterItems, eq(chatterItems.id, recordingTasks.itemId))
        .innerJoin(users, eq(users.id, recordingTasks.userId))
        .leftJoin(people, assigneeJoin())
        .leftJoin(
            proposedUpdateAssignee,
            eq(
                proposedUpdateAssignee.id,
                taskUpdateProposals.proposedAssigneePersonId,
            ),
        )
        .where(
            and(
                eq(taskUpdateProposals.itemId, recordingId),
                eq(taskUpdateProposals.userId, ownerUserId),
                or(
                    eq(taskUpdateProposals.state, "awaiting_source_review"),
                    and(
                        eq(taskUpdateProposals.state, "obsolete"),
                        eq(
                            taskUpdateProposals.obsoleteReason,
                            "earlier_statement",
                        ),
                        isNull(taskUpdateProposals.decidedByUserId),
                    ),
                ),
                reviewableTaskTargetCondition(
                    taskUpdateProposals.taskId,
                    viewer.userId,
                    viewer.isOrg,
                    viewer,
                ),
            ),
        )
        .orderBy(asc(taskUpdateProposals.createdAt));
    return rows.map((row) => {
        const earlierMention =
            row.state === "obsolete" ||
            !fieldProposalIsLater(
                row.statementAt,
                row.kind === "done" || row.kind === "drop"
                    ? row.taskStatusEffectiveAt
                    : row.kind === "assignee"
                      ? row.taskAssigneeEffectiveAt
                      : row.taskDueEffectiveAt,
            );
        return {
            id: row.id,
            kind: row.kind,
            dueDate: row.dueDate,
            duePhrase: decryptOptional(row.duePhrase),
            proposedAssignee:
                row.proposedAssigneePersonId && row.proposedAssigneeName
                    ? {
                          personId: row.proposedAssigneePersonId,
                          name: decryptText(row.proposedAssigneeName),
                      }
                    : null,
            proposedAssigneeHint: decryptOptional(row.proposedAssigneeHint),
            proposedAssigneeCheck: row.proposedAssigneeCheck,
            quote: decryptOptional(row.quote),
            evidenceStartMs: row.evidenceStartMs,
            evidenceText:
                row.evidenceSegmentIndex !== null &&
                row.evidenceCharStart !== null &&
                row.evidenceCharEnd !== null
                    ? {
                          segmentIndex: row.evidenceSegmentIndex,
                          charStart: row.evidenceCharStart,
                          charEnd: row.evidenceCharEnd,
                      }
                    : null,
            evidenceProvenance: row.evidenceProvenance ?? null,
            earlierMention,
            reviewerChoice: !earlierMention && row.decidedByUserId !== null,
            ticked: earlierMention ? false : row.ticked,
            version: row.version,
            task: {
                ...earlierTaskRights(row, shared),
                id: row.taskId,
                recordingId: row.taskRecordingId,
                recordingTitle: decryptOptional(row.recordingTitle),
                text: decryptText(row.taskText),
                dueDate: row.taskDueDate,
                duePhrase: row.taskRecordingId
                    ? decryptOptional(row.taskDuePhrase)
                    : null,
                assignee:
                    row.assigneePersonId && row.assigneeName
                        ? {
                              personId: row.assigneePersonId,
                              name: decryptText(row.assigneeName),
                          }
                        : null,
            },
        };
    });
}

interface LockedTask {
    id: string;
    recordingId: string | null;
    ownerUserId: string;
    status: TaskStatus;
    text: string;
    version: number;
    canEdit: boolean;
    canClose: boolean;
    shared: boolean;
}

/**
 * Read a task for a change, its recording locked (sharing and withdrawal
 * take the same lock, so who may change it cannot move underneath).
 */
async function lockTask(
    tx: Tx,
    viewer: TaskViewer,
    taskId: string,
    lockAgendas?: () => Promise<void>,
): Promise<LockedTask> {
    const itemlessQuery = tx
        .select({
            id: recordingTasks.id,
            userId: recordingTasks.userId,
            status: recordingTasks.status,
            text: recordingTasks.text,
            version: recordingTasks.version,
        })
        .from(recordingTasks)
        .where(
            and(
                eq(recordingTasks.id, taskId),
                or(authoredItemlessTask(viewer), directTaskAssignee(viewer)),
            ),
        )
        .limit(1);
    if (lockAgendas && (await itemlessQuery).length) await lockAgendas();
    const [itemless] = await itemlessQuery.for("update");
    if (itemless)
        return {
            id: itemless.id,
            recordingId: null,
            ownerUserId: itemless.userId,
            status: itemless.status,
            text: decryptText(itemless.text),
            version: itemless.version,
            canEdit: itemless.userId === viewer.userId,
            canClose: true,
            shared: false,
        };
    if ((await taskItemKind(tx, taskId)) === "mail") {
        const task = await lockMailTask(tx, viewer, taskId);
        await lockAgendas?.();
        return task;
    }
    const [row] = await tx
        .select({
            id: recordingTasks.id,
            recordingId: recordingTasks.itemId,
            ownerUserId: recordings.userId,
            status: recordingTasks.status,
            text: recordingTasks.text,
            version: recordingTasks.version,
            visible: sql<boolean>`${taskVisible(viewer)}`,
            canEdit: sql<boolean>`${taskContentEditable(viewer)}`,
            canClose: sql<boolean>`${taskClosable(viewer)}`,
            shared: sql<boolean>`${taskRecordingShared(viewer)}`,
        })
        .from(recordingTasks)
        .innerJoin(recordings, eq(recordings.id, recordingTasks.itemId))
        .where(and(eq(recordingTasks.id, taskId), isNull(recordings.deletedAt)))
        .for("update", { of: recordings })
        .limit(1);
    if (!row?.visible) throw notFound();
    if (row.shared && viewer.isCurator) assertOrgScopeWritable();
    // A proposal is its reviewer's alone.
    if (row.status === "proposed" && row.ownerUserId !== viewer.userId)
        throw notFound();
    await lockAgendas?.();
    return { ...row, text: decryptText(row.text) };
}

/** What kind of item a task is on. */
async function taskItemKind(
    tx: Tx,
    taskId: string,
): Promise<"audio" | "mail" | null> {
    const [row] = await tx
        .select({ kind: contentKindColumn(chatterItems.kind) })
        .from(recordingTasks)
        .innerJoin(chatterItems, eq(chatterItems.id, recordingTasks.itemId))
        .where(
            and(
                eq(recordingTasks.id, taskId),
                inArray(chatterItems.kind, ["audio", "mail"]),
            ),
        )
        .limit(1);
    return row?.kind ?? null;
}

/**
 * `lockTask` for a task on a mail: a mail has no recording row, so its item
 * row is the one locked, as sharing and withdrawal lock it.
 */
async function lockMailTask(
    tx: Tx,
    viewer: TaskViewer,
    taskId: string,
): Promise<LockedTask> {
    const [row] = await tx
        .select({
            id: recordingTasks.id,
            recordingId: recordingTasks.itemId,
            ownerUserId: chatterItems.userId,
            status: recordingTasks.status,
            text: recordingTasks.text,
            version: recordingTasks.version,
            visible: sql<boolean>`${taskVisible(viewer, ANY_TASK_ITEM)}`,
            canEdit: sql<boolean>`${taskContentEditable(viewer, ANY_TASK_ITEM)}`,
            canClose: sql<boolean>`${taskClosable(viewer, ANY_TASK_ITEM)}`,
            shared: sql<boolean>`${taskRecordingShared(viewer, ANY_TASK_ITEM)}`,
        })
        .from(recordingTasks)
        .innerJoin(chatterItems, eq(chatterItems.id, recordingTasks.itemId))
        .where(
            and(eq(recordingTasks.id, taskId), isNull(chatterItems.deletedAt)),
        )
        .for("update", { of: chatterItems })
        .limit(1);
    if (!row?.visible) throw notFound();
    if (row.shared && viewer.isCurator) assertOrgScopeWritable();
    if (row.status === "proposed" && row.ownerUserId !== viewer.userId)
        throw notFound();
    return { ...row, text: decryptText(row.text) };
}

/** Lock an item and recheck the requested task permissions. */
export async function lockRecordingForEdit(
    tx: Tx,
    viewer: TaskViewer,
    recordingId: string,
    action: "review" | "addAccepted",
): Promise<{ ownerUserId: string; shared: boolean; occurredAt: Date }> {
    const [recordingRow] = await tx
        .select({
            ownerUserId: recordings.userId,
            occurredAt: chatterItems.occurredAt,
            visible: sql<boolean>`${taskVisible(viewer)}`,
            canEdit: sql<boolean>`${taskContentEditable(viewer)}`,
            shared: sql<boolean>`${taskRecordingShared(viewer)}`,
        })
        .from(recordings)
        .innerJoin(chatterItems, eq(chatterItems.id, recordings.id))
        .where(
            and(eq(recordings.id, recordingId), isNull(recordings.deletedAt)),
        )
        .for("update", { of: recordings })
        .limit(1);
    // A mail has no recording row: its item row is locked instead.
    const [row] = recordingRow
        ? [recordingRow]
        : await tx
              .select({
                  ownerUserId: chatterItems.userId,
                  occurredAt: chatterItems.occurredAt,
                  visible: sql<boolean>`${taskVisible(viewer, ANY_TASK_ITEM)}`,
                  canEdit: sql<boolean>`${taskContentEditable(viewer, ANY_TASK_ITEM)}`,
                  shared: sql<boolean>`${taskRecordingShared(viewer, ANY_TASK_ITEM)}`,
              })
              .from(chatterItems)
              .where(
                  and(
                      eq(chatterItems.id, recordingId),
                      eq(chatterItems.kind, "mail"),
                      isNull(chatterItems.deletedAt),
                      sql`(${chatterItems.id} is null or ${chatterItems.kind} in ('audio', 'mail'))`,
                  ),
              )
              .for("update")
              .limit(1);
    if (!row?.visible) {
        throw new AppError(
            ErrorCode.RECORDING_NOT_FOUND,
            "Recording not found",
            404,
        );
    }
    if (row.shared && viewer.isCurator) assertOrgScopeWritable();
    if (
        !row.canEdit ||
        (action === "review" && row.ownerUserId !== viewer.userId)
    )
        throw forbidden();
    return row;
}

/**
 * The person a task may be assigned to on a recording, as stored: the
 * survivor of a merge, of the owner's Almanac or the Organization's (on a
 * shared recording the Organization's only, so nothing private surfaces).
 */
async function findAssignmentPerson(
    tx: Tx,
    personId: string,
    { ownerUserId, shared }: { ownerUserId: string; shared: boolean },
    orgUserId: string | null,
    lock = false,
): Promise<{ id: string; emailHash: string | null } | null> {
    const query = tx
        .select({
            id: people.id,
            userId: people.userId,
            mergedIntoId: people.mergedIntoId,
            emailHash: people.primaryEmailHash,
        })
        .from(people)
        .where(
            and(
                eq(people.id, personId),
                or(
                    eq(people.userId, ownerUserId),
                    orgUserId ? eq(people.userId, orgUserId) : undefined,
                ),
            ),
        )
        .limit(1);
    const [row] = await (lock ? query.for("share") : query);
    if (row?.mergedIntoId)
        return findAssignmentPerson(
            tx,
            row.mergedIntoId,
            { ownerUserId, shared },
            orgUserId,
            lock,
        );
    if (!row || (shared && row.userId !== orgUserId)) return null;
    return row;
}

function invalidAssignee(): AppError {
    return new AppError(
        ErrorCode.INVALID_INPUT,
        "That person cannot be assigned here",
        400,
        { field: "assigneePersonId" },
    );
}

export async function assignablePerson(
    tx: Tx,
    personId: string,
    scope: { ownerUserId: string; shared: boolean },
    orgUserId: string | null,
): Promise<string> {
    const person = await findAssignmentPerson(tx, personId, scope, orgUserId);
    if (!person) throw invalidAssignee();
    return person.id;
}

/** Resolve and lock a current Organization assignee, following merged identities. */
export async function findDirectAssigneeInTx(
    tx: Tx,
    viewer: TaskViewer,
    personId: string,
): Promise<{ id: string; emailHash: string | null } | null> {
    if (!viewer.orgUserId || viewer.isOrg) return null;
    return findAssignmentPerson(
        tx,
        personId,
        { ownerUserId: viewer.userId, shared: true },
        viewer.orgUserId,
        true,
    );
}

async function directAssignee(
    tx: Tx,
    viewer: TaskViewer,
    personId: string | null | undefined,
): Promise<string | null> {
    if (personId == null) return null;
    const person = await findDirectAssigneeInTx(tx, viewer, personId);
    if (!person) throw invalidAssignee();
    return person.emailHash === viewer.emailHash ? null : person.id;
}

export function cleanDue(value: string | null): string | null {
    if (value === null) return null;
    const date = isoDateOrNull(value);
    if (!date) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "A due date is a day, YYYY-MM-DD",
            400,
            { field: "dueDate" },
        );
    }
    return date;
}

export interface NewTask {
    text: string;
    assigneePersonId?: string | null;
    dueDate?: string | null;
    /** `proposed` adds a row to the review; `open` a task at once. */
    status: "proposed" | "open";
}

/** Add a task by hand to a recording the viewer reviews. */
export async function addTask(
    viewer: TaskViewer,
    recordingId: string,
    input: NewTask,
    origin?: string,
): Promise<TaskView> {
    const text = cleanText(input.text);
    const dueDate = cleanDue(input.dueDate ?? null);
    const id = await db.transaction(async (tx) => {
        const recording = await lockRecordingForEdit(
            tx,
            viewer,
            recordingId,
            input.status === "open" ? "addAccepted" : "review",
        );
        const assigneePersonId = input.assigneePersonId
            ? await assignablePerson(
                  tx,
                  input.assigneePersonId,
                  recording,
                  viewer.orgUserId,
              )
            : null;
        const [last] = await tx
            .select({
                position: sql<number | null>`max(${recordingTasks.position})`,
            })
            .from(recordingTasks)
            .where(eq(recordingTasks.itemId, recordingId));
        const now = new Date();
        const open = input.status === "open";
        if (!open)
            await markTaskReviewInTx(
                tx,
                {
                    itemId: recordingId,
                    userId: recording.ownerUserId,
                    view: recording.shared ? "org" : "private",
                },
                "changed",
            );
        const [row] = await tx
            .insert(recordingTasks)
            .values({
                itemId: recordingId,
                userId: recording.ownerUserId,
                status: input.status,
                text: encryptText(text),
                assigneePersonId,
                dueDate,
                source: "manual",
                ticked: true,
                position: (last?.position ?? -1) + 1,
                createdByUserId: viewer.userId,
                acceptedAt: open ? now : null,
                assignedAt: open && assigneePersonId ? now : null,
                acceptedByUserId: open ? viewer.userId : null,
                statusEffectiveAt: open ? recording.occurredAt : null,
                dueEffectiveAt: open ? recording.occurredAt : null,
                assigneeEffectiveAt: open ? recording.occurredAt : null,
                updatedByUserId: viewer.userId,
                originItemId: recordingId,
            })
            .returning({ id: recordingTasks.id });
        if (row) {
            await logTaskStatusInTx(
                tx,
                row.id,
                viewer.userId,
                null,
                input.status,
                now,
            );
            await tx.insert(taskMentions).values({
                taskId: row.id,
                itemId: recordingId,
                userId: recording.ownerUserId,
                view: recording.shared ? "org" : "private",
                statementAt: recording.occurredAt,
                matchDecision: "home",
            });
        }
        return { id: row?.id ?? "", ownerUserId: recording.ownerUserId };
    });
    await tasksChanged(id.ownerUserId, recordingId, origin);
    return requireTaskView(viewer, id.id);
}

export interface TaskChange {
    version: number;
    text?: string;
    note?: string | null;
    folderId?: string | null;
    assigneePersonId?: string | null;
    dueDate?: string | null;
    /** A proposal's draft tick. */
    ticked?: boolean;
    /** Move an accepted task between open, done and dropped. */
    status?: "open" | "done" | "dropped";
}

/**
 * Change a task or a proposal. Closing and reopening need `canClose`;
 * everything else, dropping included, needs `canEdit`. Refused with 409
 * when someone changed it since `version` was read.
 */
export async function updateTask(
    viewer: TaskViewer,
    taskId: string,
    change: TaskChange,
    origin?: string,
): Promise<TaskView> {
    const { task, advanced } = await retryOnDeadlock(
        () =>
            db.transaction(async (tx) => {
                if (change.folderId !== undefined)
                    await lockTaskFolderTrees(tx, viewer);
                if (viewer.orgUserId && change.assigneePersonId != null)
                    await lockOrgPeopleShared(tx);
                const condition = agendaTaskLinkReferences(tx, [taskId]);
                let statusAgendas: Awaited<
                    ReturnType<typeof readTaskSourceAgendas>
                > = [];
                const task = await lockTask(
                    tx,
                    viewer,
                    taskId,
                    change.status === undefined
                        ? undefined
                        : async () => {
                              statusAgendas = await readTaskSourceAgendas(
                                  tx,
                                  condition,
                                  true,
                              );
                          },
                );
                if (task.version !== change.version) throw versionConflict();

                if (change.folderId !== undefined && task.recordingId)
                    throw forbidden();

                if (change.note !== undefined && !task.canClose)
                    throw forbidden();
                if (change.note && change.note.trim().length > MAX_TASK_TEXT)
                    throw new AppError(
                        ErrorCode.INVALID_INPUT,
                        "Note must be at most 2000 characters",
                        400,
                        { field: "note" },
                    );
                const editing =
                    change.text !== undefined ||
                    change.folderId !== undefined ||
                    change.assigneePersonId !== undefined ||
                    change.dueDate !== undefined ||
                    change.ticked !== undefined ||
                    change.status === "dropped" ||
                    (change.status !== undefined && task.status === "dropped");
                if (editing && !task.canEdit) throw forbidden();
                if (change.status !== undefined) {
                    if (task.status === "proposed") {
                        throw new AppError(
                            ErrorCode.INVALID_INPUT,
                            "Accept the review first",
                            400,
                            { field: "status" },
                        );
                    }
                    if (!task.canEdit && !task.canClose) throw forbidden();
                }
                if (change.ticked !== undefined && task.status !== "proposed") {
                    throw new AppError(
                        ErrorCode.INVALID_INPUT,
                        "Only a proposal is ticked",
                        400,
                        { field: "ticked" },
                    );
                }

                if (task.status === "proposed" && task.recordingId)
                    await markTaskReviewInTx(
                        tx,
                        {
                            itemId: task.recordingId,
                            userId: task.ownerUserId,
                            view: task.shared ? "org" : "private",
                        },
                        "changed",
                    );
                const nextStatus =
                    change.status !== task.status ? change.status : undefined;
                const affectedShares =
                    task.status === "open" &&
                    task.recordingId &&
                    (nextStatus ||
                        change.dueDate !== undefined ||
                        change.assigneePersonId !== undefined)
                        ? await intendedSharesReviewingTask(
                              tx,
                              taskId,
                              task.ownerUserId,
                          )
                        : [];
                await lockPipelineTargetsInTx(tx, affectedShares, true);
                const now = new Date();
                const set: Partial<typeof recordingTasks.$inferInsert> = {
                    version: task.version + 1,
                    updatedAt: now,
                    updatedByUserId: viewer.userId,
                };
                if (change.folderId !== undefined) {
                    set.folderId =
                        change.folderId === null
                            ? null
                            : await requireTaskFolder(
                                  viewer,
                                  change.folderId,
                                  tx,
                              );
                }
                if (change.note !== undefined) {
                    set.note = change.note?.trim()
                        ? encryptText(change.note.trim())
                        : null;
                    set.noteUpdatedAt = now;
                    set.noteUpdatedByUserId = viewer.userId;
                }
                if (change.text !== undefined) {
                    const text = cleanText(change.text);
                    set.text = encryptText(text);
                    // The summary would say it in its old words again.
                    if (text !== task.text) {
                        await rejectInTx(tx, task, [task.text]);
                    }
                }
                if (change.assigneePersonId !== undefined) {
                    if (task.recordingId) {
                        set.assigneePersonId = change.assigneePersonId
                            ? await assignablePerson(
                                  tx,
                                  change.assigneePersonId,
                                  task,
                                  viewer.orgUserId,
                              )
                            : null;
                    } else {
                        set.assigneePersonId = await directAssignee(
                            tx,
                            viewer,
                            change.assigneePersonId,
                        );
                        set.source = set.assigneePersonId
                            ? "direct"
                            : "personal";
                        if (!set.assigneePersonId) set.assignedAt = null;
                    }
                    set.assigneeHint = null;
                    set.assigneeCheck = false;
                    set.assigneeEffectiveAt = now;
                    // A task, not a proposal: news for whoever it names now.
                    if (task.status !== "proposed" && set.assigneePersonId) {
                        set.assignedAt = now;
                    }
                }
                if (change.dueDate !== undefined) {
                    set.dueDate = cleanDue(change.dueDate);
                    set.dueEffectiveAt = now;
                }
                if (change.ticked !== undefined) set.ticked = change.ticked;
                if (nextStatus) {
                    set.status = nextStatus;
                    set.statusChangedAt = now;
                    set.statusChangedByUserId = viewer.userId;
                    set.statusEffectiveAt = now;
                }
                if (nextStatus && task.recordingId)
                    await tx
                        .select({ id: recordingTasks.id })
                        .from(recordingTasks)
                        .where(
                            and(
                                eq(recordingTasks.id, taskId),
                                eq(recordingTasks.userId, task.ownerUserId),
                            ),
                        )
                        .for("update");
                const updated = await tx
                    .update(recordingTasks)
                    .set(set)
                    .where(
                        and(
                            eq(recordingTasks.id, taskId),
                            eq(recordingTasks.userId, task.ownerUserId),
                            eq(recordingTasks.version, change.version),
                        ),
                    )
                    .returning({ id: recordingTasks.id });
                if (!updated.length) throw versionConflict();
                if (nextStatus) {
                    assertTaskSourceAgendasLocked(
                        await readTaskSourceAgendas(tx, condition, false),
                        statusAgendas,
                    );
                    await logTaskStatusInTx(
                        tx,
                        taskId,
                        viewer.userId,
                        task.status,
                        nextStatus,
                        now,
                    );
                    await settleEarlierTaskProposalsInTx(tx, {
                        taskId,
                        ownerUserId: task.ownerUserId,
                        kinds: ["done", "drop"],
                        effectiveAt: now,
                    });
                }
                if (change.dueDate !== undefined) {
                    await settleEarlierTaskProposalsInTx(tx, {
                        taskId,
                        ownerUserId: task.ownerUserId,
                        kinds: ["due", "due_phrase"],
                        effectiveAt: now,
                    });
                }
                if (change.assigneePersonId !== undefined) {
                    await settleEarlierTaskProposalsInTx(tx, {
                        taskId,
                        ownerUserId: task.ownerUserId,
                        kinds: ["assignee"],
                        effectiveAt: now,
                    });
                }
                let advanced = false;
                const waiting = await Promise.all(
                    affectedShares.map(({ itemId, userId }) =>
                        waitingTaskDecisions(tx, itemId, userId, "private"),
                    ),
                );
                for (const [
                    index,
                    { itemId, userId },
                ] of affectedShares.entries()) {
                    if (waiting[index].total) continue;
                    const request = await requestAdvanceInTx(tx, {
                        itemId,
                        userId,
                        view: "private",
                        reason: "task-review",
                    });
                    if (request) advanced = true;
                }
                return { task, advanced };
            }),
        { retrySerialization: true },
    );
    if (advanced) nudge();
    await tasksChanged(task.ownerUserId, task.recordingId, origin);
    return requireTaskView(viewer, taskId);
}

async function rejectInTx(
    tx: Tx,
    {
        recordingId,
        ownerUserId,
    }: { recordingId: string | null; ownerUserId: string },
    texts: readonly string[],
): Promise<void> {
    if (texts.length === 0 || !recordingId) return;
    await tx
        .insert(recordingTaskRejections)
        .values(
            texts.map((text) => ({
                userId: ownerUserId,
                itemId: recordingId,
                fingerprintHmac: taskFingerprint(text),
            })),
        )
        .onConflictDoNothing();
}

interface MergeTaskRow extends MergeTaskInput {
    assigneePersonId: string | null;
    duePhrase: string | null;
    statusEffectiveAt: Date | null;
    dueEffectiveAt: Date | null;
    occurredAt: Date;
    noteUpdatedAt: Date | null;
    noteUpdatedByUserId: string | null;
}

interface MergeMentionRow {
    id: string;
    taskId: string;
    itemId: string;
    userId: string;
    view: "private" | "org";
    quote: string | null;
    evidenceStartMs: number | null;
    evidenceSegmentIndex: number | null;
    evidenceCharStart: number | null;
    evidenceCharEnd: number | null;
    evidenceProvenance: EvidenceProvenance | null;
    statementAt: Date;
    matchDecision:
        | "home"
        | "suggested"
        | "accepted"
        | "rejected"
        | "undone"
        | "kept_new";
    ticked: boolean;
    shared: boolean;
}

async function lockMergeTasks(
    tx: Tx,
    viewer: TaskViewer,
    sourceTaskId: string,
    targetTaskId: string,
) {
    const ids = [sourceTaskId, targetTaskId].sort();
    const taskRefs = await tx
        .select({
            taskId: recordingTasks.id,
            itemId: recordingTasks.itemId,
            kind: contentKindColumn(chatterItems.kind),
        })
        .from(recordingTasks)
        .leftJoin(chatterItems, eq(chatterItems.id, recordingTasks.itemId))
        .where(
            and(
                inArray(recordingTasks.id, ids),
                or(
                    isNull(recordingTasks.itemId),
                    inArray(chatterItems.kind, ["audio", "mail"]),
                ),
            ),
        );
    if (taskRefs.length !== 2) throw notFound();
    const [mentionRefs, proposalRefs] = await Promise.all([
        tx
            .select({ itemId: taskMentions.itemId })
            .from(taskMentions)
            .where(inArray(taskMentions.taskId, ids)),
        tx
            .select({ itemId: taskUpdateProposals.itemId })
            .from(taskUpdateProposals)
            .where(inArray(taskUpdateProposals.taskId, ids)),
    ]);
    const graphItemIds = [
        ...new Set(
            [...taskRefs, ...mentionRefs, ...proposalRefs]
                .map((row) => row.itemId)
                .filter((id): id is string => id !== null),
        ),
    ];
    const refs = await tx
        .select({
            itemId: chatterItems.id,
            kind: contentKindColumn(chatterItems.kind),
        })
        .from(chatterItems)
        .where(
            and(
                inArray(chatterItems.id, graphItemIds),
                inArray(chatterItems.kind, ["audio", "mail"]),
            ),
        );
    const itemRefs: { itemId: string; kind: "audio" | "mail" }[] = [
        ...new Map(
            refs
                .filter((row) => hasContentKind(row, "kind"))
                .map((row) => [row.itemId, row]),
        ).values(),
    ].sort((left, right) => left.itemId.localeCompare(right.itemId));
    for (const ref of itemRefs) {
        if (ref.kind === "audio") {
            await tx
                .select({ id: recordings.id })
                .from(recordings)
                .where(eq(recordings.id, ref.itemId))
                .for("update");
        } else {
            await tx
                .select({ id: chatterItems.id })
                .from(chatterItems)
                .where(eq(chatterItems.id, ref.itemId))
                .for("update");
        }
    }
    const agendaCondition = agendaTaskReferences(tx, ids);
    const agendas = await readTaskSourceAgendas(tx, agendaCondition, true);
    const rows = await readMergeTaskRows(tx, viewer, ids, true);
    if (rows.length !== 2) throw notFound();
    const lockedItemIds = new Set(itemRefs.map((ref) => ref.itemId));
    if (
        rows.some(
            (row) => row.itemId !== null && !lockedItemIds.has(row.itemId),
        )
    )
        throw new AgendaTaskSourcesChanged();
    assertTaskSourceAgendasLocked(
        await readTaskSourceAgendas(tx, agendaCondition, false),
        agendas,
    );
    return { pair: mergeTaskPair(rows, sourceTaskId, targetTaskId), agendas };
}

async function readMergeTaskRows(
    executor: Pick<typeof db, "select">,
    viewer: TaskViewer,
    ids: string[],
    lock = false,
) {
    const query = executor
        .select({
            id: recordingTasks.id,
            itemId: recordingTasks.itemId,
            ownerUserId: recordingTasks.userId,
            assigneePersonId: recordingTasks.assigneePersonId,
            status: recordingTasks.status,
            source: recordingTasks.source,
            text: recordingTasks.text,
            note: recordingTasks.note,
            noteUpdatedAt: recordingTasks.noteUpdatedAt,
            noteUpdatedByUserId: recordingTasks.noteUpdatedByUserId,
            assigned: sql<boolean>`${assignedToViewer(viewer)}`,
            version: recordingTasks.version,
            dueDate: recordingTasks.dueDate,
            duePhrase: recordingTasks.duePhrase,
            statusEffectiveAt: recordingTasks.statusEffectiveAt,
            dueEffectiveAt: recordingTasks.dueEffectiveAt,
            occurredAt:
                sql<Date>`coalesce(${chatterItems.occurredAt}, ${recordingTasks.createdAt})`.mapWith(
                    chatterItems.occurredAt,
                ),
            visible: sql<boolean>`${taskVisible(viewer, ANY_TASK_ITEM, true)}`,
            shared: sql<boolean>`${taskRecordingShared(viewer, ANY_TASK_ITEM)}`,
            received: sql<boolean>`${taskReceived(viewer, ANY_TASK_ITEM)}`,
        })
        .from(recordingTasks)
        .leftJoin(chatterItems, eq(chatterItems.id, recordingTasks.itemId))
        .where(
            and(
                inArray(recordingTasks.id, ids),
                isNull(chatterItems.deletedAt),
                sql`(${chatterItems.id} is null or ${chatterItems.kind} in ('audio', 'mail'))`,
                taskVisible(viewer, ANY_TASK_ITEM, true),
                or(
                    ne(recordingTasks.status, "proposed"),
                    eq(recordingTasks.userId, viewer.userId),
                ),
            ),
        )
        .orderBy(asc(recordingTasks.id));
    return lock ? query.for("update", { of: recordingTasks }) : query;
}

function mergeTaskPair(
    rows: Awaited<ReturnType<typeof readMergeTaskRows>>,
    sourceTaskId: string,
    targetTaskId: string,
): { source: MergeTaskRow; target: MergeTaskRow } {
    const normalized = rows.map((row) => ({
        ...row,
        duePhrase: decryptOptional(row.duePhrase),
        text: decryptText(row.text),
        note: decryptOptional(row.note),
    }));
    const source = normalized.find((row) => row.id === sourceTaskId);
    const target = normalized.find((row) => row.id === targetTaskId);
    if (!source || !target) throw notFound();
    return { source, target };
}

function linkedMention(mention: MergeMentionRow): boolean {
    return (
        mention.matchDecision === "home" || mention.matchDecision === "accepted"
    );
}

async function collapseMergedMentions(
    tx: Tx,
    input: {
        sourceTaskId: string;
        targetTaskId: string;
        viewerUserId: string;
        mentions: readonly MergeMentionRow[];
        now: Date;
    },
): Promise<void> {
    const groups = new Map<string, MergeMentionRow[]>();
    for (const mention of input.mentions) {
        const key = `${mention.itemId}\0${mention.view}`;
        groups.set(key, [...(groups.get(key) ?? []), mention]);
    }
    for (const mentions of groups.values()) {
        const ordered = [...mentions].sort((left, right) => {
            const priority = (mention: MergeMentionRow) => {
                const onTarget = mention.taskId === input.targetTaskId;
                if (linkedMention(mention)) return onTarget ? 0 : 1;
                if (mention.matchDecision === "suggested") {
                    return onTarget ? 2 : 3;
                }
                return onTarget ? 4 : 5;
            };
            return priority(left) - priority(right);
        });
        const winner = ordered[0];
        if (!winner) continue;
        const losers = ordered.slice(1).map((mention) => mention.id);
        if (losers.length > 0) {
            await tx
                .delete(taskMentions)
                .where(inArray(taskMentions.id, losers));
        }
        const moved = winner.taskId === input.sourceTaskId;
        const acceptedHome = moved && winner.matchDecision === "home";
        const ticked =
            winner.matchDecision === "suggested"
                ? mentions.some(
                      (mention) =>
                          mention.matchDecision === "suggested" &&
                          mention.ticked,
                  )
                : winner.ticked;
        await tx
            .update(taskMentions)
            .set({
                taskId: moved ? input.targetTaskId : winner.taskId,
                matchDecision: acceptedHome ? "accepted" : winner.matchDecision,
                ticked,
                decidedByUserId: acceptedHome ? input.viewerUserId : undefined,
                decidedAt: acceptedHome ? input.now : undefined,
                updatedAt: input.now,
            })
            .where(eq(taskMentions.id, winner.id));
    }
}

function mentionAt(
    mentions: readonly MergeMentionRow[],
    effectiveAt: Date | null,
    fallback: MergeMentionRow,
): MergeMentionRow {
    if (!effectiveAt) return fallback;
    return (
        mentions.find(
            (mention) =>
                mention.statementAt.getTime() === effectiveAt.getTime(),
        ) ?? fallback
    );
}

function mergeDifferences(
    source: MergeTaskRow,
    target: MergeTaskRow,
    mentions: readonly MergeMentionRow[],
): RoutedMergeDifference[] {
    const eligible = mentions.filter(
        (mention) =>
            linkedMention(mention) && mention.view === "org" && mention.shared,
    );
    const home =
        eligible.find((mention) => mention.itemId === source.itemId) ??
        eligible[0] ??
        null;
    const sourceRef = source.itemId
        ? { itemId: source.itemId, userId: source.ownerUserId }
        : target.itemId
          ? { itemId: target.itemId, userId: target.ownerUserId }
          : home && { itemId: home.itemId, userId: home.userId };
    if (!sourceRef) return [];
    const baseStatementAt =
        source.statusEffectiveAt ??
        source.dueEffectiveAt ??
        home?.statementAt ??
        source.occurredAt;
    const differences: RoutedMergeDifference[] = [
        {
            kind: "attach_merge",
            source: sourceRef,
            mention: home,
            statementAt: baseStatementAt,
        },
    ];
    if (
        source.status === "done" &&
        target.status === "open" &&
        fieldProposalIsLater(
            source.statusEffectiveAt ?? home?.statementAt ?? source.occurredAt,
            target.statusEffectiveAt,
        )
    ) {
        differences.push({
            kind: "done",
            source: sourceRef,
            mention: home
                ? mentionAt(eligible, source.statusEffectiveAt, home)
                : null,
            statementAt:
                source.statusEffectiveAt ??
                home?.statementAt ??
                source.occurredAt,
        });
    }
    if (
        source.status === "proposed" &&
        (source.dueDate !== target.dueDate ||
            source.duePhrase !== target.duePhrase) &&
        fieldProposalIsLater(
            source.dueEffectiveAt ?? home?.statementAt ?? source.occurredAt,
            target.dueEffectiveAt,
        )
    ) {
        if (source.dueDate) {
            differences.push({
                kind: "due",
                dueDate: source.dueDate,
                duePhrase: encryptText(source.duePhrase),
                source: sourceRef,
                mention: home
                    ? mentionAt(eligible, source.dueEffectiveAt, home)
                    : null,
                statementAt:
                    source.dueEffectiveAt ??
                    home?.statementAt ??
                    source.occurredAt,
            });
        } else if (source.duePhrase) {
            differences.push({
                kind: "due_phrase",
                dueDate: null,
                duePhrase: encryptText(source.duePhrase),
                source: sourceRef,
                mention: home
                    ? mentionAt(eligible, source.dueEffectiveAt, home)
                    : null,
                statementAt:
                    source.dueEffectiveAt ??
                    home?.statementAt ??
                    source.occurredAt,
            });
        }
    }
    return differences;
}

function mergedNoteAuthorship(
    source: MergeTaskRow,
    target: MergeTaskRow,
    resultNote: string | null,
    viewerUserId: string,
    now: Date,
): { noteUpdatedAt: Date | null; noteUpdatedByUserId: string | null } {
    if (!resultNote) return { noteUpdatedAt: null, noteUpdatedByUserId: null };
    if (target.note && source.note) {
        return { noteUpdatedAt: now, noteUpdatedByUserId: viewerUserId };
    }
    const author = target.note ? target : source;
    return {
        noteUpdatedAt: author.noteUpdatedAt,
        noteUpdatedByUserId: author.noteUpdatedByUserId,
    };
}

async function mergeTaskAudience(
    executor: Pick<typeof db, "select" | "execute">,
    viewer: TaskViewer,
    task: MergeTaskRow,
) {
    const assigneeOwners =
        task.source === "direct"
            ? viewer.orgUserId
                ? [viewer.orgUserId]
                : []
            : [
                  task.ownerUserId,
                  ...(viewer.orgUserId ? [viewer.orgUserId] : []),
              ];
    const assignees = taskAssigneeAccounts(
        executor,
        task.assigneePersonId,
        assigneeOwners,
    );
    const itemId = task.itemId;
    if (!itemId || task.shared) {
        const people = await assignees;
        return {
            assignees: people,
            personShares: [],
            restricted: [],
            viewers: new Set([task.ownerUserId, ...people.map(({ id }) => id)]),
        };
    }
    const [accounts, direct, folders, restricted] = await Promise.all([
        assignees,
        executor
            .select({ userId: itemShares.receiverUserId })
            .from(itemShares)
            .innerJoin(users, eq(users.id, itemShares.receiverUserId))
            .where(
                and(
                    eq(itemShares.itemId, itemId),
                    eq(itemShares.userId, task.ownerUserId),
                    eq(itemShares.state, "accepted"),
                    activeShareRecipientCondition(),
                ),
            ),
        queryItemFolderAudience(executor, task.ownerUserId, itemId),
        viewer.orgUserId
            ? executor
                  .select({ userId: restrictedFolderMembers.userId })
                  .from(recordingFolderAssignments)
                  .innerJoin(
                      recordingFolders,
                      eq(
                          recordingFolders.id,
                          recordingFolderAssignments.folderId,
                      ),
                  )
                  .innerJoin(
                      restrictedFolderMembers,
                      eq(restrictedFolderMembers.folderId, recordingFolders.id),
                  )
                  .innerJoin(
                      users,
                      eq(users.id, restrictedFolderMembers.userId),
                  )
                  .where(
                      and(
                          eq(recordingFolderAssignments.itemId, itemId),
                          eq(
                              recordingFolderAssignments.userId,
                              task.ownerUserId,
                          ),
                          eq(recordingFolders.userId, viewer.orgUserId),
                          or(
                              eq(recordingFolderAssignments.withheld, true),
                              isNotNull(recordingFolders.restrictedAt),
                          ),
                          activeShareRecipientCondition(),
                      ),
                  )
            : [],
    ]);
    const personShares = [
        ...direct.map(({ userId }) => userId),
        ...folders
            .filter((row) => row.state === "accepted")
            .map((row) => row.receiver_user_id),
    ];
    const restrictedMembers = restricted.map(({ userId }) => userId);
    const viewers = new Set([
        task.ownerUserId,
        ...personShares,
        ...restrictedMembers,
    ]);
    return {
        assignees: accounts.filter(({ id }) => viewers.has(id)),
        personShares,
        restricted: restrictedMembers,
        viewers,
    };
}

async function mergeDisclosure(
    executor: Pick<typeof db, "select" | "execute">,
    viewer: TaskViewer,
    source: MergeTaskRow,
    target: MergeTaskRow,
): Promise<{
    audience?: TaskMergePreview["audience"];
    losses: TaskMergeLoss[];
}> {
    if (source.shared && target.shared) return { losses: [] };
    const [before, after] = await Promise.all([
        mergeTaskAudience(executor, viewer, source),
        mergeTaskAudience(executor, viewer, target),
    ]);
    const losses: TaskMergeLoss[] = [];
    if (!target.shared) {
        for (const { id, name } of before.assignees)
            if (!after.viewers.has(id)) losses.push({ kind: "person", name });
        if (before.personShares.some((id) => !after.viewers.has(id)))
            losses.push({ kind: "itemShares" });
        if (before.restricted.some((id) => !after.viewers.has(id)))
            losses.push({ kind: "restrictedFolders" });
        if (
            !after.viewers.has(source.ownerUserId) &&
            !before.assignees.some(({ id }) => id === source.ownerUserId)
        ) {
            const owner = await mergeAudienceOwner(
                executor,
                source.ownerUserId,
            );
            if (owner) losses.push({ kind: "person", name: owner.name });
        }
    }
    let audience: TaskMergePreview["audience"];
    if (target.shared) audience = { kind: "organization" };
    else if (
        target.itemId &&
        [...after.viewers].some((id) => !before.viewers.has(id))
    )
        audience = { kind: "item" };
    else if (!before.viewers.has(target.ownerUserId)) {
        const owner = await mergeAudienceOwner(executor, target.ownerUserId);
        if (owner) audience = { kind: "person", name: owner.name };
    } else {
        const assignee = after.assignees.find(
            ({ id }) => !before.viewers.has(id),
        );
        if (assignee) audience = { kind: "person", name: assignee.name };
    }
    return { audience, losses };
}

async function mergeAudienceOwner(
    executor: Pick<typeof db, "select">,
    userId: string,
) {
    const [owner] = await executor
        .select({
            name: sql<string>`coalesce(nullif(${users.name}, ''), ${users.email})`,
        })
        .from(users)
        .where(eq(users.id, userId));
    return owner;
}

/** Compute a merge preview from visible rows without locks or writes. */
export async function previewTaskMerge(
    viewer: TaskViewer,
    sourceTaskId: string,
    targetTaskId: string,
): Promise<TaskMergePreview> {
    if (sourceTaskId === targetTaskId)
        throw mergeRule("a task cannot be merged into itself");
    const rows = await readMergeTaskRows(db, viewer, [
        sourceTaskId,
        targetTaskId,
    ]);
    if (rows.length !== 2 || rows.some((row) => !row.visible)) throw notFound();
    const { source, target, proposal, preview } = prepareTaskMerge(
        viewer,
        mergeTaskPair(rows, sourceTaskId, targetTaskId),
    );
    const { audience, losses } = proposal
        ? { audience: undefined, losses: [] }
        : await mergeDisclosure(db, viewer, source, target);
    return { ...preview, privateToShared: Boolean(audience), audience, losses };
}

/** Merge one task or reviewed proposal into an open target task. */
export async function mergeTaskIntoTask(
    viewer: TaskViewer,
    sourceTaskId: string,
    targetTaskId: string,
    options: MergeTaskOptions = {},
    origin?: string,
): Promise<TaskView & { mergeOwnerNotified: boolean }> {
    if (sourceTaskId === targetTaskId) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "A task cannot be merged into itself",
            400,
            { field: "targetTaskId" },
        );
    }
    const visible = await db
        .select({
            id: recordingTasks.id,
            visible: sql<boolean>`${taskVisible(viewer, ANY_TASK_ITEM, true)}`,
        })
        .from(recordingTasks)
        .leftJoin(chatterItems, eq(chatterItems.id, recordingTasks.itemId))
        .where(inArray(recordingTasks.id, [sourceTaskId, targetTaskId]));
    if (visible.length !== 2 || visible.some((task) => !task.visible)) {
        throw notFound();
    }
    const changed = await retryOnDeadlock(
        () =>
            db.transaction(async (tx) => {
                if (viewer.orgUserId) await lockOrgPeopleShared(tx);
                const { pair, agendas } = await lockMergeTasks(
                    tx,
                    viewer,
                    sourceTaskId,
                    targetTaskId,
                );
                const { source, target, proposal, preview } = prepareTaskMerge(
                    viewer,
                    pair,
                    options,
                );
                const { text: resultText, note: resultNote } = preview;
                if (!proposal && !options.confirmPrivateToShared) {
                    const { audience, losses } = await mergeDisclosure(
                        tx,
                        viewer,
                        source,
                        target,
                    );
                    if (audience || losses.length)
                        throw mergeRule(
                            audience?.kind === "organization"
                                ? "confirm that private text becomes visible to the Organization"
                                : "confirm the change in who can see the task",
                            "confirmPrivateToShared",
                        );
                }
                if (
                    proposal &&
                    source.itemId &&
                    !source.shared &&
                    target.shared &&
                    !options.confirmProposalDisclosure &&
                    (await privateProposalMayDisclose(
                        tx,
                        source.itemId,
                        source.ownerUserId,
                    ))
                ) {
                    throw mergeRule(
                        "confirm that the private proposal's source may become visible",
                        "confirmProposalDisclosure",
                    );
                }
                const mentions = await tx
                    .select({
                        id: taskMentions.id,
                        taskId: taskMentions.taskId,
                        itemId: taskMentions.itemId,
                        userId: taskMentions.userId,
                        view: taskMentions.view,
                        quote: taskMentions.quote,
                        evidenceStartMs: taskMentions.evidenceStartMs,
                        evidenceSegmentIndex: taskMentions.evidenceSegmentIndex,
                        evidenceCharStart: taskMentions.evidenceCharStart,
                        evidenceCharEnd: taskMentions.evidenceCharEnd,
                        evidenceProvenance: taskMentions.provenance,
                        statementAt: taskMentions.statementAt,
                        matchDecision: taskMentions.matchDecision,
                        ticked: taskMentions.ticked,
                        shared: sql<boolean>`${recordingSharedCondition(
                            taskMentions.itemId,
                        )}`,
                    })
                    .from(taskMentions)
                    .where(inArray(taskMentions.taskId, [source.id, target.id]))
                    .orderBy(
                        desc(taskMentions.statementAt),
                        asc(taskMentions.id),
                    );
                const sourceMentions = mentions.filter(
                    (mention) => mention.taskId === source.id,
                );
                const now = new Date();
                if (!proposal)
                    await tx
                        .update(recordingTasks)
                        .set({ version: target.version + 1 })
                        .where(
                            and(
                                eq(recordingTasks.id, target.id),
                                eq(recordingTasks.userId, target.ownerUserId),
                            ),
                        );
                await movePendingTaskProposalsInTx(tx, {
                    viewer,
                    sourceTaskId: source.id,
                    targetTaskId: target.id,
                });
                const differences =
                    source.ownerUserId === target.ownerUserId
                        ? []
                        : mergeDifferences(source, target, sourceMentions);
                await createRoutedMergeProposalsInTx(tx, {
                    viewer,
                    targetTaskId: target.id,
                    differences,
                });
                await collapseMergedMentions(tx, {
                    sourceTaskId: source.id,
                    targetTaskId: target.id,
                    viewerUserId: viewer.userId,
                    mentions,
                    now,
                });
                if (!proposal) {
                    await tx
                        .update(recordingTasks)
                        .set({
                            text: encryptText(resultText),
                            note: resultNote ? encryptText(resultNote) : null,
                            ...mergedNoteAuthorship(
                                source,
                                target,
                                resultNote,
                                viewer.userId,
                                now,
                            ),
                            dueDate: preview.dueDate,
                            dueEffectiveAt:
                                source.dueDate &&
                                (!target.dueDate ||
                                    source.dueDate < target.dueDate)
                                    ? source.dueEffectiveAt
                                    : target.dueEffectiveAt,
                            updatedAt: now,
                            updatedByUserId: viewer.userId,
                            version: target.version + 1,
                        })
                        .where(
                            and(
                                eq(recordingTasks.id, target.id),
                                eq(recordingTasks.userId, target.ownerUserId),
                            ),
                        );
                }
                const followers = await tx
                    .select({ userId: taskFollowers.userId })
                    .from(taskFollowers)
                    .where(eq(taskFollowers.taskId, source.id));
                if (source.ownerUserId !== viewer.orgUserId) {
                    const [owner] = await tx
                        .select({ email: users.email })
                        .from(users)
                        .where(eq(users.id, source.ownerUserId));
                    if (owner) {
                        const [follow] = await tx
                            .select({
                                following: sql<boolean>`${taskFollowed({
                                    ...viewer,
                                    userId: source.ownerUserId,
                                    emailHash: lookupHash(owner.email),
                                    isOrg: false,
                                    isCurator: false,
                                })}`,
                            })
                            .from(recordingTasks)
                            .leftJoin(
                                chatterItems,
                                eq(chatterItems.id, recordingTasks.itemId),
                            )
                            .where(
                                and(
                                    eq(recordingTasks.id, source.id),
                                    eq(
                                        recordingTasks.userId,
                                        source.ownerUserId,
                                    ),
                                ),
                            );
                        if (
                            follow?.following &&
                            !followers.some(
                                (f) => f.userId === source.ownerUserId,
                            )
                        )
                            followers.push({ userId: source.ownerUserId });
                    }
                }
                if (followers.length) {
                    await tx
                        .insert(taskFollowers)
                        .values(
                            followers.map(({ userId }) => ({
                                taskId: target.id,
                                userId,
                            })),
                        )
                        .onConflictDoNothing();
                    await tx.delete(taskUnfollows).where(
                        and(
                            eq(taskUnfollows.taskId, target.id),
                            inArray(
                                taskUnfollows.userId,
                                followers.map((f) => f.userId),
                            ),
                        ),
                    );
                }
                if (!proposal)
                    await moveAgendaTaskSourcesInTx(
                        tx,
                        source.id,
                        target.id,
                        agendas,
                    );
                await tx
                    .delete(recordingTasks)
                    .where(
                        and(
                            eq(recordingTasks.id, source.id),
                            eq(recordingTasks.userId, source.ownerUserId),
                        ),
                    );
                if (proposal && options.reviewItemId) {
                    await markTaskReviewInTx(
                        tx,
                        {
                            itemId: options.reviewItemId,
                            userId: source.ownerUserId,
                            view: source.shared ? "org" : "private",
                        },
                        "changed",
                    );
                    await requestAdvanceInTx(tx, {
                        itemId: options.reviewItemId,
                        userId: source.ownerUserId,
                        view: source.shared ? "org" : "private",
                        reason: "task-review",
                    });
                }
                return {
                    sourceItemId: source.itemId,
                    sourceOwnerUserId: source.ownerUserId,
                    targetItemId: target.itemId,
                    targetOwnerUserId: target.ownerUserId,
                    keepId: target.id,
                    mergeOwnerNotified: differences.length > 0,
                };
            }),
        { retrySerialization: true },
    );
    if (options.reviewItemId) nudge();
    await tasksChanged(changed.sourceOwnerUserId, changed.sourceItemId, origin);
    if (
        changed.targetItemId !== changed.sourceItemId ||
        changed.targetOwnerUserId !== changed.sourceOwnerUserId
    ) {
        await tasksChanged(
            changed.targetOwnerUserId,
            changed.targetItemId,
            origin,
        );
    }
    return {
        ...(await requireTaskView(viewer, changed.keepId)),
        mergeOwnerNotified: changed.mergeOwnerNotified,
    };
}

/**
 * Fold several proposals of a recording into the first: their texts joined,
 * the first assignee that has one, the earliest due date, the first quote.
 * The others go. Every text merged is remembered as rejected, so the next
 * summary does not split them out again.
 */
export async function mergeProposals(
    viewer: TaskViewer,
    recordingId: string,
    taskIds: readonly string[],
    origin?: string,
): Promise<TaskView> {
    const ids = [...new Set(taskIds)];
    if (ids.length < 2) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Merge needs two proposals or more",
            400,
            { field: "taskIds" },
        );
    }
    const merged = await db.transaction(async (tx) => {
        const recording = await lockRecordingForEdit(
            tx,
            viewer,
            recordingId,
            "review",
        );
        const rows = await tx
            .select()
            .from(recordingTasks)
            .where(
                and(
                    eq(recordingTasks.itemId, recordingId),
                    eq(recordingTasks.status, "proposed"),
                    inArray(recordingTasks.id, ids),
                ),
            );
        if (rows.length !== ids.length) throw notFound();
        await markTaskReviewInTx(
            tx,
            {
                itemId: recordingId,
                userId: recording.ownerUserId,
                view: recording.shared ? "org" : "private",
            },
            "changed",
        );
        const ordered = ids.map((id) => rows.find((row) => row.id === id));
        const [first, ...rest] = ordered;
        if (!first) throw notFound();
        const texts = ordered.map((row) => decryptText(row?.text ?? ""));
        const assigned = ordered.find((row) => row?.assigneePersonId);
        const hinted = ordered.find((row) => row?.assigneeHint);
        const dues = ordered
            .filter((row) => row?.dueDate)
            .sort((a, b) => (a?.dueDate ?? "").localeCompare(b?.dueDate ?? ""));
        const due = dues[0];
        const quoted = ordered.find((row) => row?.quote);
        const evidence = quoted ?? first;
        await tx
            .update(recordingTasks)
            .set({
                text: encryptText(cleanText(texts.join("; "))),
                assigneePersonId: assigned?.assigneePersonId ?? null,
                assigneeCheck: assigned?.assigneeCheck ?? false,
                assigneeHint: assigned ? null : (hinted?.assigneeHint ?? null),
                dueDate: due?.dueDate ?? null,
                duePhrase: due?.duePhrase ?? null,
                quote: evidence.quote,
                evidenceStartMs: evidence.evidenceStartMs,
                evidenceSegmentIndex: evidence.evidenceSegmentIndex,
                evidenceCharStart: evidence.evidenceCharStart,
                evidenceCharEnd: evidence.evidenceCharEnd,
                evidenceProvenance: evidence.evidenceProvenance,
                ticked: true,
                source: first.source,
                version: first.version + 1,
                updatedAt: new Date(),
                updatedByUserId: viewer.userId,
            })
            .where(eq(recordingTasks.id, first.id));
        await tx
            .update(taskMentions)
            .set({
                quote: evidence.quote,
                evidenceStartMs: evidence.evidenceStartMs,
                evidenceSegmentIndex: evidence.evidenceSegmentIndex,
                evidenceCharStart: evidence.evidenceCharStart,
                evidenceCharEnd: evidence.evidenceCharEnd,
                provenance: evidence.evidenceProvenance,
                // Holds other tasks now, so it is nobody's alternative.
                ticked: false,
                updatedAt: new Date(),
            })
            .where(
                and(
                    eq(taskMentions.taskId, first.id),
                    eq(taskMentions.itemId, recordingId),
                    eq(taskMentions.matchDecision, "home"),
                ),
            );
        await rejectInTx(
            tx,
            { recordingId, ownerUserId: recording.ownerUserId },
            texts,
        );
        await tx.delete(recordingTasks).where(
            inArray(
                recordingTasks.id,
                rest.map((row) => row?.id ?? ""),
            ),
        );
        await requestAdvanceInTx(tx, {
            itemId: recordingId,
            userId: recording.ownerUserId,
            view: recording.shared ? "org" : "private",
            reason: "task-review",
        });
        return { keepId: first.id, ownerUserId: recording.ownerUserId };
    });
    nudge();
    await tasksChanged(merged.ownerUserId, recordingId, origin);
    return requireTaskView(viewer, merged.keepId);
}

/** Tick or untick a field proposal or suggested match in the item review. */
export async function tickUpdateProposal(
    viewer: TaskViewer,
    recordingId: string,
    updateId: string,
    ticked: boolean,
    version: number,
): Promise<void> {
    await retryOnDeadlock(() =>
        tickUpdateProposalOnce(viewer, recordingId, updateId, ticked, version),
    );
}

function tickUpdateProposalOnce(
    viewer: TaskViewer,
    recordingId: string,
    updateId: string,
    ticked: boolean,
    version: number,
): Promise<void> {
    return db.transaction(async (tx) => {
        const recording = await lockRecordingForEdit(
            tx,
            viewer,
            recordingId,
            "review",
        );
        await markTaskReviewInTx(
            tx,
            {
                itemId: recordingId,
                userId: recording.ownerUserId,
                view: recording.shared ? "org" : "private",
            },
            "changed",
        );
        const updated = await tx
            .update(taskUpdateProposals)
            .set({ ticked, updatedAt: new Date() })
            .where(
                and(
                    eq(taskUpdateProposals.id, updateId),
                    eq(taskUpdateProposals.itemId, recordingId),
                    eq(taskUpdateProposals.userId, recording.ownerUserId),
                    eq(taskUpdateProposals.state, "awaiting_source_review"),
                    eq(taskUpdateProposals.version, version),
                ),
            )
            .returning({ id: taskUpdateProposals.id });
        if (updated.length > 0) return;
        const [mention] = await tx
            .select({
                id: taskMentions.id,
                targetVersion: recordingTasks.version,
                targetStatus: recordingTasks.status,
                visible: sql<boolean>`${taskVisible(
                    viewer,
                    {
                        id: matchCandidateHome.id,
                        userId: matchCandidateHome.userId,
                    },
                    true,
                )}`,
            })
            .from(taskMentions)
            .innerJoin(
                recordingTasks,
                eq(recordingTasks.id, taskMentions.taskId),
            )
            .leftJoin(
                matchCandidateHome,
                eq(matchCandidateHome.id, recordingTasks.itemId),
            )
            .where(
                and(
                    eq(taskMentions.id, updateId),
                    eq(taskMentions.itemId, recordingId),
                    eq(taskMentions.userId, recording.ownerUserId),
                    or(
                        eq(
                            taskMentions.view,
                            recording.shared ? "org" : "private",
                        ),
                        isNull(recordingTasks.itemId),
                    ),
                    eq(taskMentions.matchDecision, "suggested"),
                    isNull(matchCandidateHome.deletedAt),
                ),
            )
            .limit(1);
        if (
            !mention?.visible ||
            mention.targetStatus !== "open" ||
            mention.targetVersion !== version
        ) {
            throw versionConflict();
        }
        const changed = await tx
            .update(taskMentions)
            .set({ ticked, updatedAt: new Date() })
            .where(
                and(
                    eq(taskMentions.id, mention.id),
                    eq(taskMentions.itemId, recordingId),
                    eq(taskMentions.userId, recording.ownerUserId),
                    eq(taskMentions.matchDecision, "suggested"),
                ),
            )
            .returning({ id: taskMentions.id });
        if (changed.length === 0) throw versionConflict();
    });
}

export interface AcceptResult {
    accepted: number;
    rejected: number;
    /** Follow-ups applied, and those skipped (the task moved on, or the viewer may not). */
    updatesApplied: number;
    updatesSkipped: number;
}

/**
 * Finish a recording's review in one transaction: ticked proposals become
 * open tasks, unticked ones are rejected (and remembered), ticked
 * follow-ups apply to their tasks where the viewer may and the task is
 * still open, and every follow-up of the recording goes.
 */
export async function acceptReview(
    viewer: TaskViewer,
    recordingId: string,
    shown?: {
        proposals: readonly string[];
        updates: readonly string[];
        matches?: readonly string[];
    },
    origin?: string,
): Promise<AcceptResult> {
    const [authorizedSource] = await db
        .select({
            ownerUserId: chatterItems.userId,
        })
        .from(chatterItems)
        .where(
            and(
                eq(chatterItems.id, recordingId),
                isNull(chatterItems.deletedAt),
                sql`(${chatterItems.id} is null or ${chatterItems.kind} in ('audio', 'mail'))`,
                eq(chatterItems.userId, viewer.userId),
            ),
        )
        .limit(1);
    if (!authorizedSource) throw notFound();
    const result = await retryOnDeadlock(() =>
        db.transaction(async (tx) => {
            if (viewer.orgUserId) await lockOrgPeopleShared(tx);
            await lockItemTaskGraphInTx(tx, {
                itemId: recordingId,
                ownerUserId: authorizedSource.ownerUserId,
            });
            const recording = await lockRecordingForEdit(
                tx,
                viewer,
                recordingId,
                "review",
            );
            const proposals = await tx
                .select({
                    id: recordingTasks.id,
                    text: recordingTasks.text,
                    ticked: recordingTasks.ticked,
                    version: recordingTasks.version,
                    assigneeCheck: recordingTasks.assigneeCheck,
                })
                .from(recordingTasks)
                .where(
                    and(
                        eq(recordingTasks.itemId, recordingId),
                        eq(recordingTasks.status, "proposed"),
                    ),
                );
            const updateRows = await tx
                .select({
                    id: taskUpdateProposals.id,
                    taskId: taskUpdateProposals.taskId,
                    kind: taskUpdateProposals.kind,
                    dueDate: taskUpdateProposals.dueDate,
                    duePhrase: taskUpdateProposals.duePhrase,
                    proposedAssigneePersonId:
                        taskUpdateProposals.proposedAssigneePersonId,
                    proposedAssigneeHint:
                        taskUpdateProposals.proposedAssigneeHint,
                    proposedAssigneeCheck:
                        taskUpdateProposals.proposedAssigneeCheck,
                    ticked: taskUpdateProposals.ticked,
                    version: taskUpdateProposals.version,
                    state: taskUpdateProposals.state,
                    obsoleteReason: taskUpdateProposals.obsoleteReason,
                    decidedByUserId: taskUpdateProposals.decidedByUserId,
                    statementAt: taskUpdateProposals.statementAt,
                    reviewable: sql<boolean>`${reviewableTaskTargetCondition(
                        taskUpdateProposals.taskId,
                        viewer.userId,
                        viewer.isOrg,
                        viewer,
                    )}`,
                })
                .from(taskUpdateProposals)
                .where(
                    and(
                        eq(taskUpdateProposals.itemId, recordingId),
                        eq(taskUpdateProposals.userId, recording.ownerUserId),
                        or(
                            eq(
                                taskUpdateProposals.state,
                                "awaiting_source_review",
                            ),
                            and(
                                eq(taskUpdateProposals.state, "obsolete"),
                                eq(
                                    taskUpdateProposals.obsoleteReason,
                                    "earlier_statement",
                                ),
                                isNull(taskUpdateProposals.decidedByUserId),
                            ),
                        ),
                    ),
                );
            const now = new Date();
            const invisibleUpdateIds = updateRows
                .filter(
                    (row) =>
                        row.state === "awaiting_source_review" &&
                        !row.reviewable,
                )
                .map((row) => row.id);
            if (invisibleUpdateIds.length > 0) {
                await tx
                    .update(taskUpdateProposals)
                    .set({
                        state: "obsolete",
                        obsoleteReason: "task_invisible",
                        routedTo: null,
                        decidedByUserId: null,
                        decidedAt: now,
                        updatedAt: now,
                    })
                    .where(
                        and(
                            inArray(taskUpdateProposals.id, invisibleUpdateIds),
                            eq(taskUpdateProposals.itemId, recordingId),
                            eq(
                                taskUpdateProposals.userId,
                                recording.ownerUserId,
                            ),
                            eq(
                                taskUpdateProposals.state,
                                "awaiting_source_review",
                            ),
                        ),
                    );
            }
            const systemUpdateIds = new Set(
                updateRows
                    .filter(
                        (row) =>
                            row.state === "obsolete" &&
                            row.obsoleteReason === "earlier_statement" &&
                            row.decidedByUserId === null,
                    )
                    .map((row) => row.id),
            );
            const updates = updateRows.filter(
                (row) =>
                    row.state === "awaiting_source_review" && row.reviewable,
            );
            const invisibleUpdateIdSet = new Set(invisibleUpdateIds);
            const suggestedMatchRows = await tx
                .select({
                    id: taskMentions.id,
                    taskId: taskMentions.taskId,
                    statementAt: taskMentions.statementAt,
                    ticked: taskMentions.ticked,
                    reviewable: sql<boolean>`${reviewableTaskTargetCondition(
                        taskMentions.taskId,
                        viewer.userId,
                        viewer.isOrg,
                        viewer,
                    )}`,
                })
                .from(taskMentions)
                .innerJoin(
                    recordingTasks,
                    eq(recordingTasks.id, taskMentions.taskId),
                )
                .where(
                    and(
                        eq(taskMentions.itemId, recordingId),
                        eq(taskMentions.userId, recording.ownerUserId),
                        or(
                            eq(
                                taskMentions.view,
                                recording.shared ? "org" : "private",
                            ),
                            isNull(recordingTasks.itemId),
                        ),
                        eq(taskMentions.matchDecision, "suggested"),
                    ),
                );
            const invisibleMatchIds = suggestedMatchRows
                .filter((row) => !row.reviewable)
                .map((row) => row.id);
            if (invisibleMatchIds.length > 0) {
                await tx
                    .update(taskMentions)
                    .set({
                        matchDecision: "rejected",
                        decidedByUserId: null,
                        decidedAt: now,
                        updatedAt: now,
                    })
                    .where(
                        and(
                            inArray(taskMentions.id, invisibleMatchIds),
                            eq(taskMentions.itemId, recordingId),
                            eq(taskMentions.userId, recording.ownerUserId),
                            eq(taskMentions.matchDecision, "suggested"),
                        ),
                    );
            }
            const suggestedMatches = suggestedMatchRows.filter(
                (row) => row.reviewable,
            );
            const invisibleMatchIdSet = new Set(invisibleMatchIds);
            // Accept what the reviewer saw: a summary made meanwhile replaced
            // the proposals.
            if (
                shown &&
                (!sameIds(
                    shown.proposals,
                    proposals.map((row) => row.id),
                ) ||
                    !sameIds(
                        shown.updates.filter(
                            (id) =>
                                !systemUpdateIds.has(id) &&
                                !invisibleUpdateIdSet.has(id),
                        ),
                        updates.map((row) => row.id),
                    ) ||
                    (shown.matches !== undefined &&
                        !sameIds(
                            shown.matches.filter(
                                (id) => !invisibleMatchIdSet.has(id),
                            ),
                            suggestedMatches.map((row) => row.id),
                        )))
            ) {
                throw new AppError(
                    ErrorCode.CONFLICT,
                    "The proposals changed meanwhile; review them again",
                    409,
                );
            }
            const selectedStatusKinds = new Map<string, Set<string>>();
            for (const update of updates) {
                if (
                    !update.ticked ||
                    (update.kind !== "done" && update.kind !== "drop")
                ) {
                    continue;
                }
                const kinds =
                    selectedStatusKinds.get(update.taskId) ?? new Set();
                kinds.add(update.kind);
                selectedStatusKinds.set(update.taskId, kinds);
            }
            if (
                [...selectedStatusKinds.values()].some(
                    (kinds) => kinds.has("done") && kinds.has("drop"),
                )
            ) {
                throw new AppError(
                    ErrorCode.INVALID_INPUT,
                    "Choose either completion or no longer needed for the same task, not both",
                    400,
                );
            }
            const accepted = proposals.filter((row) => row.ticked);
            const rejected = proposals.filter((row) => !row.ticked);
            // Unticked only because the assignee wanted a look, and never looked
            // at: dropped, but not remembered as a "no".
            const unseen = rejected.filter(
                (row) => row.version === 0 && row.assigneeCheck,
            );
            if (accepted.length > 0) {
                const homeMentions = new Map(
                    (
                        await tx
                            .select({
                                taskId: taskMentions.taskId,
                                statementAt: taskMentions.statementAt,
                            })
                            .from(taskMentions)
                            .where(
                                and(
                                    inArray(
                                        taskMentions.taskId,
                                        accepted.map((row) => row.id),
                                    ),
                                    eq(taskMentions.itemId, recordingId),
                                    eq(
                                        taskMentions.userId,
                                        recording.ownerUserId,
                                    ),
                                    eq(taskMentions.matchDecision, "home"),
                                ),
                            )
                    ).map((row) => [row.taskId, row.statementAt] as const),
                );
                for (const proposal of accepted) {
                    const effectiveAt =
                        homeMentions.get(proposal.id) ?? recording.occurredAt;
                    await tx
                        .update(recordingTasks)
                        .set({
                            status: "open",
                            acceptedAt: now,
                            assignedAt: sql`case when ${recordingTasks.assigneePersonId} is null then null else ${now.toISOString()}::timestamp end`,
                            acceptedByUserId: viewer.userId,
                            statusEffectiveAt: effectiveAt,
                            dueEffectiveAt: effectiveAt,
                            assigneeEffectiveAt: effectiveAt,
                            updatedAt: now,
                            updatedByUserId: viewer.userId,
                            version: sql`${recordingTasks.version} + 1`,
                        })
                        .where(eq(recordingTasks.id, proposal.id));
                    await logTaskStatusInTx(
                        tx,
                        proposal.id,
                        viewer.userId,
                        "proposed",
                        "open",
                        now,
                    );
                }
            }
            if (rejected.length > 0) {
                await rejectInTx(
                    tx,
                    { recordingId, ownerUserId: recording.ownerUserId },
                    rejected
                        .filter((row) => !unseen.includes(row))
                        .map((row) => decryptText(row.text)),
                );
                await tx.delete(recordingTasks).where(
                    inArray(
                        recordingTasks.id,
                        rejected.map((row) => row.id),
                    ),
                );
            }

            let updatesApplied = 0;
            let updatesSkipped =
                invisibleUpdateIds.length + invisibleMatchIds.length;
            let touched = new Map<string, string>();
            const selectedMatchTaskIds = new Set<string>();
            for (const match of suggestedMatches.filter((row) => row.ticked)) {
                const [target] = await tx
                    .select({
                        status: recordingTasks.status,
                        visible: sql<boolean>`${taskVisible(
                            viewer,
                            ANY_TASK_ITEM,
                            true,
                        )}`,
                    })
                    .from(recordingTasks)
                    .leftJoin(
                        chatterItems,
                        eq(chatterItems.id, recordingTasks.itemId),
                    )
                    .where(
                        and(
                            eq(recordingTasks.id, match.taskId),
                            isNull(chatterItems.deletedAt),
                            sql`(${chatterItems.id} is null or ${chatterItems.kind} in ('audio', 'mail'))`,
                        ),
                    )
                    .limit(1);
                if (target?.status === "open" && target.visible) {
                    selectedMatchTaskIds.add(match.taskId);
                } else {
                    updatesSkipped += 1;
                }
            }
            const updateResult = await settleSourceTaskUpdatesInTx(tx, {
                viewer,
                sourceItemId: recordingId,
                sourceOwnerUserId: recording.ownerUserId,
                sourceShared: recording.shared,
                updates,
            });
            updatesApplied = updateResult.applied;
            updatesSkipped += updateResult.skipped;
            touched = updateResult.touched;
            const acceptedMentionIds = suggestedMatches
                .filter(
                    (mention) =>
                        selectedMatchTaskIds.has(mention.taskId) ||
                        updateResult.acceptedTaskIds.has(mention.taskId),
                )
                .map((mention) => mention.id);
            if (acceptedMentionIds.length > 0) {
                await tx
                    .update(taskMentions)
                    .set({
                        matchDecision: "accepted",
                        decidedByUserId: viewer.userId,
                        decidedAt: now,
                        updatedAt: now,
                    })
                    .where(
                        and(
                            inArray(taskMentions.id, acceptedMentionIds),
                            eq(taskMentions.itemId, recordingId),
                            eq(taskMentions.userId, recording.ownerUserId),
                            eq(taskMentions.matchDecision, "suggested"),
                        ),
                    );
            }
            const acceptedMentionIdSet = new Set(acceptedMentionIds);
            const rejectedMentionIds = suggestedMatches
                .filter((mention) => !acceptedMentionIdSet.has(mention.id))
                .map((mention) => mention.id);
            if (rejectedMentionIds.length > 0) {
                await tx
                    .update(taskMentions)
                    .set({
                        matchDecision: "rejected",
                        decidedByUserId: viewer.userId,
                        decidedAt: now,
                        updatedAt: now,
                    })
                    .where(
                        and(
                            inArray(taskMentions.id, rejectedMentionIds),
                            eq(taskMentions.itemId, recordingId),
                            eq(taskMentions.userId, recording.ownerUserId),
                            eq(taskMentions.matchDecision, "suggested"),
                        ),
                    );
            }
            await clearTaskReviewInTx(tx, {
                itemId: recordingId,
                userId: recording.ownerUserId,
                view: recording.shared ? "org" : "private",
            });
            await requestAdvanceInTx(tx, {
                itemId: recordingId,
                userId: recording.ownerUserId,
                view: recording.shared ? "org" : "private",
                reason: "task-review",
            });
            return {
                accepted: accepted.length,
                rejected: rejected.length,
                updatesApplied,
                updatesSkipped,
                touched,
                ownerUserId: recording.ownerUserId,
            };
        }),
    );
    nudge();
    await tasksChanged(result.ownerUserId, recordingId, origin);
    for (const [other, owner] of result.touched) {
        await tasksChanged(owner, other, origin);
    }
    return {
        accepted: result.accepted,
        rejected: result.rejected,
        updatesApplied: result.updatesApplied,
        updatesSkipped: result.updatesSkipped,
    };
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
    const set = new Set(a);
    return set.size === b.length && b.every((id) => set.has(id));
}

async function requireTaskView(
    viewer: TaskViewer,
    taskId: string,
): Promise<TaskView> {
    const [row] = await db
        .select({ ...taskColumns, ...taskViewerColumns(viewer) })
        .from(recordingTasks)
        .leftJoin(chatterItems, eq(chatterItems.id, recordingTasks.itemId))
        .leftJoin(
            taskAudio,
            and(
                eq(taskAudio.id, chatterItems.id),
                eq(taskAudio.userId, chatterItems.userId),
            ),
        )
        .innerJoin(users, eq(users.id, recordingTasks.userId))
        .leftJoin(people, assigneeJoin())
        .leftJoin(taskNoteAuthor, noteAuthorJoin())
        .where(
            and(
                eq(recordingTasks.id, taskId),
                or(
                    isNull(recordingTasks.itemId),
                    inArray(chatterItems.kind, ["audio", "mail"]),
                ),
                taskVisible(viewer, ANY_TASK_ITEM, true),
            ),
        )
        .limit(1);
    if (!row) throw notFound();
    const [mentions, folders] = await Promise.all([
        loadVisibleTaskMentions(viewer, [taskId]),
        row.recordingId === null && row.folderId
            ? loadTaskFolders(viewer)
            : new Map<string, TaskFolder>(),
    ]);
    return toView(row, mentions, undefined, folders);
}

/**
 * Recordings with proposals or follow-ups waiting for the viewer's review,
 * newest first, with how many.
 */
export async function recordingsAwaitingTaskReview(viewer: TaskViewer): Promise<
    {
        recordingId: string;
        kind: "audio" | "mail";
        title: string;
        proposals: number;
    }[]
> {
    const [proposals, followUps, matches] = await Promise.all([
        db
            .select({
                recordingId: recordingTasks.itemId,
                taskId: recordingTasks.id,
            })
            .from(recordingTasks)
            .where(
                and(
                    eq(recordingTasks.status, "proposed"),
                    eq(recordingTasks.userId, viewer.userId),
                ),
            ),
        db
            .select({
                recordingId: taskUpdateProposals.itemId,
                taskId: taskUpdateProposals.taskId,
            })
            .from(taskUpdateProposals)
            .where(
                and(
                    eq(taskUpdateProposals.state, "awaiting_source_review"),
                    eq(taskUpdateProposals.userId, viewer.userId),
                    reviewableTaskTargetCondition(
                        taskUpdateProposals.taskId,
                        viewer.userId,
                        viewer.isOrg,
                        viewer,
                    ),
                ),
            ),
        db
            .select({
                recordingId: taskMentions.itemId,
                taskId: taskMentions.taskId,
            })
            .from(taskMentions)
            .where(
                and(
                    eq(taskMentions.matchDecision, "suggested"),
                    eq(
                        taskMentions.view,
                        taskReviewView(taskMentions.itemId, viewer.orgUserId),
                    ),
                    eq(taskMentions.userId, viewer.userId),
                    reviewableTaskTargetCondition(
                        taskMentions.taskId,
                        viewer.userId,
                        viewer.isOrg,
                        viewer,
                    ),
                    notExists(
                        db
                            .select({ id: taskUpdateProposals.id })
                            .from(taskUpdateProposals)
                            .where(
                                and(
                                    eq(
                                        taskUpdateProposals.itemId,
                                        taskMentions.itemId,
                                    ),
                                    eq(
                                        taskUpdateProposals.userId,
                                        taskMentions.userId,
                                    ),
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
    const waiting = new Map<string, Set<string>>();
    for (const proposal of proposals) {
        if (!proposal.recordingId) continue;
        const decisions =
            waiting.get(proposal.recordingId) ?? new Set<string>();
        decisions.add(`new:${proposal.taskId}`);
        waiting.set(proposal.recordingId, decisions);
    }
    for (const proposal of [...followUps, ...matches]) {
        const decisions =
            waiting.get(proposal.recordingId) ?? new Set<string>();
        decisions.add(`existing:${proposal.taskId}`);
        waiting.set(proposal.recordingId, decisions);
    }
    if (waiting.size === 0) return [];
    const rows = await db
        .select({
            recordingId: chatterItems.id,
            kind: contentKindColumn(chatterItems.kind),
            title: chatterItems.title,
        })
        .from(chatterItems)
        .where(
            and(
                inArray(chatterItems.id, [...waiting.keys()]),
                isNull(chatterItems.deletedAt),
                sql`(${chatterItems.id} is null or ${chatterItems.kind} in ('audio', 'mail'))`,
                eq(chatterItems.userId, viewer.userId),
                taskReviewNotSkipped(
                    chatterItems.id,
                    chatterItems.userId,
                    taskReviewView(chatterItems.id, viewer.orgUserId),
                ),
            ),
        )
        .orderBy(desc(chatterItems.occurredAt));
    return rows
        .filter((row) => hasContentKind(row, "kind"))
        .map((row) => ({
            recordingId: row.recordingId,
            kind: row.kind,
            title: decryptText(row.title),
            proposals: waiting.get(row.recordingId)?.size ?? 0,
        }));
}

function taskReviewView(
    itemId: typeof chatterItems.id | typeof taskMentions.itemId,
    orgUserId: string | null,
) {
    return orgUserId
        ? sql`case when ${sharedItemCondition(orgUserId, itemId)} then 'org' else 'private' end`
        : sql`'private'`;
}

export type TaskTab = "mine" | "followed" | "tracked" | "all";
export type TaskStateFilter = "open" | "done" | "dropped" | "all";
export type TaskDueFilter = "overdue" | "week" | "none" | null;
export type TaskSort = "created" | "due";

export interface TaskListQuery {
    tab: TaskTab;
    organization?: boolean;
    state: TaskStateFilter;
    folderId: string | null;
    /** Followed and All: a person id, or `none` for unassigned tasks. */
    assignee?: string | null;
    due: TaskDueFilter;
    /** The viewer's today, `YYYY-MM-DD`, for the due filters. */
    today: string | null;
    sort: TaskSort;
}

export interface TaskListItem extends TaskView {
    /** Notes attached to any mail source remain subject to MCP mail redaction. */
    noteMailSourced?: boolean;
    /** Visible mention quotes used by MCP's encrypted-text scan. */
    visibleMentionQuotes: { text: string; kind: "audio" | "mail" }[];
    recording: {
        id: string;
        title: string;
        startTime: string;
        /** The view the viewer opens it in. */
        view: "private" | "org" | "received";
        /** What the item is: a recording or a mail. */
        kind: "audio" | "mail";
    } | null;
    evidence: {
        audioAvailable: boolean;
        id: string;
        title: string;
        startTime: string;
        view: "private" | "org" | "received";
        kind: "audio" | "mail";
    } | null;
}

function addDays(day: string, days: number): string {
    const date = new Date(`${day}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
}

/** A person a task is assigned to. */
export type TaskAssignee = NonNullable<TaskView["assignee"]> & {
    self?: boolean;
};

/** Distinct assignees of the viewer's task tab and folder, without a list limit. */
export async function listTrackedAssignees(
    viewer: TaskViewer,
    organization = false,
    tab: "followed" | "all" = "followed",
    folderId?: string | null,
): Promise<(TaskAssignee & { self: boolean })[]> {
    const conditions = taskTabConditions(viewer, tab, organization);
    conditions.push(not(taskReceived(viewer, ANY_TASK_ITEM)));
    if (folderId) {
        conditions.push(
            await taskFolderCondition(viewer, folderId, tab === "all"),
        );
    }
    const rows = await db
        .selectDistinct({
            personId: people.id,
            name: people.displayName,
            self: sql<boolean>`coalesce(${people.primaryEmailHash} = ${viewer.emailHash}, false)`,
        })
        .from(recordingTasks)
        .leftJoin(chatterItems, eq(chatterItems.id, recordingTasks.itemId))
        .innerJoin(people, assigneeJoin())
        .where(and(...conditions));
    return rows.map((row) => ({ ...row, name: decryptText(row.name) }));
}

/**
 * The viewer's task list. Mine: assigned to them, on their recordings or
 * shared ones. Tracked: everything else on recordings they answer for
 * (their own; for the organization account, the shared ones).
 */
export async function listTasks(
    viewer: TaskViewer,
    query: TaskListQuery,
): Promise<TaskListItem[]> {
    if (query.tab === "mine" && viewer.isOrg) return [];
    const conditions: (SQL | undefined)[] = taskTabConditions(
        viewer,
        query.tab,
        query.organization,
    );
    if (query.tab !== "mine" && query.assignee) {
        conditions.push(
            query.assignee === "none"
                ? isNull(recordingTasks.assigneePersonId)
                : eq(recordingTasks.assigneePersonId, query.assignee),
        );
    }
    if (query.state !== "all") {
        conditions.push(eq(recordingTasks.status, query.state));
    }
    if (query.folderId) {
        conditions.push(
            await taskFolderCondition(
                viewer,
                query.folderId,
                query.tab === "mine" || query.tab === "all",
            ),
        );
    }
    if (query.due === "none") {
        conditions.push(isNull(recordingTasks.dueDate));
    } else if (query.due && query.today) {
        conditions.push(
            query.due === "overdue"
                ? lt(recordingTasks.dueDate, query.today)
                : and(
                      gte(recordingTasks.dueDate, query.today),
                      lte(recordingTasks.dueDate, addDays(query.today, 7)),
                  ),
        );
    }

    return loadTaskListItems(
        viewer,
        conditions,
        [
            ...(query.sort === "due"
                ? [
                      sql`${recordingTasks.dueDate} asc nulls last`,
                      desc(recordingTasks.createdAt),
                  ]
                : [desc(recordingTasks.createdAt)]),
            asc(recordingTasks.id),
        ],
        LIST_LIMIT,
    );
}

/** A query of {@link listCallerTasks}. */
export interface CallerTaskQuery {
    status: TaskStateFilter;
    list?: "mine" | "followed";
    folderId?: string | null;
    assigneePersonId: string | null;
    recordingId: string | null;
    /** `YYYY-MM-DD`: due strictly before this day; undated tasks drop out. */
    dueBefore: string | null;
    /**
     * SQL over `recordings` the task's recording must also pass: a task on
     * a mail then drops out.
     */
    recordingCondition: SQL | null;
    /** Continue after this position of the newest-first order. */
    after: Keyset | null;
    limit: number;
}

// A task on a mail is listed like one on a recording (D8: tasks learned
// from mail stay visible under their own role; callers redact the mail).
function callerTaskConditions(viewer: TaskViewer): SQL[] {
    return [
        ne(recordingTasks.status, "proposed"),
        isNull(chatterItems.deletedAt),
        sql`(${chatterItems.id} is null or ${chatterItems.kind} in ('audio', 'mail'))`,
        taskListed(viewer, ANY_TASK_ITEM),
    ];
}

/**
 * Every task in the viewer's lists (the Tasks page's tabs together; never
 * a proposal, never on a deleted recording or mail) that passes the query,
 * newest first (`createdAt`, then `id`), `limit` at most after `after`.
 */
export async function listCallerTasks(
    viewer: TaskViewer,
    query: CallerTaskQuery,
): Promise<TaskListItem[]> {
    const conditions = query.list
        ? taskTabConditions(viewer, query.list)
        : callerTaskConditions(viewer);
    if (query.status !== "all") {
        conditions.push(eq(recordingTasks.status, query.status));
    }
    if (query.assigneePersonId) {
        conditions.push(
            eq(recordingTasks.assigneePersonId, query.assigneePersonId),
        );
    }
    if (query.recordingId) {
        conditions.push(eq(recordingTasks.itemId, query.recordingId));
    }
    if (query.dueBefore) {
        conditions.push(lt(recordingTasks.dueDate, query.dueBefore));
    }
    if (query.recordingCondition) conditions.push(query.recordingCondition);
    if (query.folderId)
        conditions.push(
            await taskFolderCondition(
                viewer,
                query.folderId,
                query.list !== "followed",
            ),
        );
    if (query.after) {
        conditions.push(
            keysetBefore(
                recordingTasks.createdAt,
                recordingTasks.id,
                query.after,
            ),
        );
    }
    return loadTaskListItems(
        viewer,
        conditions,
        keysetOrder(recordingTasks.createdAt, recordingTasks.id),
        query.limit,
    );
}

/** One task of the viewer's lists (see {@link listCallerTasks}), or null. */
export async function getCallerTask(
    viewer: TaskViewer,
    taskId: string,
): Promise<TaskListItem | null> {
    const [item] = await loadTaskListItems(
        viewer,
        [...callerTaskConditions(viewer), eq(recordingTasks.id, taskId)],
        [],
        1,
    );
    return item ?? null;
}

/** One currently visible accepted task, including tasks outside the viewer's lists. */
export async function getVisibleTask(
    viewer: TaskViewer,
    taskId: string,
): Promise<TaskListItem | null> {
    const [task] = await loadTaskListItems(
        viewer,
        [
            ne(recordingTasks.status, "proposed"),
            isNull(chatterItems.deletedAt),
            sql`(${chatterItems.id} is null or ${chatterItems.kind} in ('audio', 'mail'))`,
            taskVisible(viewer, ANY_TASK_ITEM, true),
            eq(recordingTasks.id, taskId),
        ],
        [],
        1,
    );
    return task ?? null;
}

/** Read an explicitly requested set of currently visible accepted tasks in one batch. */
export async function getVisibleTasks(
    viewer: TaskViewer,
    taskIds: readonly string[],
    includePersonal = true,
): Promise<TaskListItem[]> {
    if (!taskIds.length) return [];
    return loadTaskListItems(
        viewer,
        [
            ne(recordingTasks.status, "proposed"),
            isNull(chatterItems.deletedAt),
            sql`(${chatterItems.id} is null or ${chatterItems.kind} in ('audio', 'mail'))`,
            taskVisible(viewer, ANY_TASK_ITEM, includePersonal),
            inArray(recordingTasks.id, [...new Set(taskIds)]),
        ],
        [],
        taskIds.length,
    );
}

async function loadTaskListItems(
    viewer: TaskViewer,
    conditions: readonly (SQL | undefined)[],
    order: readonly SQL[],
    limit: number,
): Promise<TaskListItem[]> {
    const rows = await db
        .select({
            ...taskColumns,
            ...taskViewerColumns(viewer),
            noteMailSourced: sql<boolean>`${taskNoteHasMailSource()}`,
            recordingOwner: chatterItems.userId,
            recordingTitle: chatterItems.title,
            recordingStart: chatterItems.occurredAt,
            recordingKind: contentKindColumn(chatterItems.kind),
        })
        .from(recordingTasks)
        .leftJoin(chatterItems, eq(chatterItems.id, recordingTasks.itemId))
        .leftJoin(
            taskAudio,
            and(
                eq(taskAudio.id, chatterItems.id),
                eq(taskAudio.userId, chatterItems.userId),
            ),
        )
        // Conditions over `recordings` (the MCP tools') keep to recordings.
        .leftJoin(recordings, eq(recordings.id, recordingTasks.itemId))
        .innerJoin(users, eq(users.id, recordingTasks.userId))
        .leftJoin(people, assigneeJoin())
        .leftJoin(taskNoteAuthor, noteAuthorJoin())
        .where(
            and(
                ...conditions,
                or(
                    isNull(recordingTasks.itemId),
                    inArray(chatterItems.kind, ["audio", "mail"]),
                ),
            ),
        )
        .orderBy(...order)
        .limit(limit);

    const [mentions, folders] = await Promise.all([
        loadVisibleTaskMentions(
            viewer,
            rows.map((row) => row.id),
        ),
        rows.some((row) => row.recordingId === null && row.folderId)
            ? loadTaskFolders(viewer)
            : new Map<string, TaskFolder>(),
    ]);
    return rows.map((row) => {
        const evidence = mentions.latest.get(row.id);
        return {
            ...toView(row, mentions, undefined, folders),
            noteMailSourced: row.noteMailSourced,
            visibleMentionQuotes:
                mentions.quotes.get(row.id) ??
                ((row.recordingId === null && !row.canEdit) ||
                mentions.taskIdsWithMentions.has(row.id)
                    ? []
                    : [decryptOptional(row.quote)]
                          .filter((quote): quote is string => quote !== null)
                          .map((text) => ({
                              text,
                              kind: row.recordingKind ?? "audio",
                          }))),
            recording:
                row.recordingId &&
                row.recordingTitle &&
                row.recordingStart &&
                row.recordingKind
                    ? {
                          id: row.recordingId,
                          title: decryptText(row.recordingTitle),
                          startTime: row.recordingStart.toISOString(),
                          view:
                              row.recordingOwner === viewer.userId
                                  ? "private"
                                  : row.received
                                    ? "received"
                                    : "org",
                          kind: row.recordingKind,
                      }
                    : null,
            evidence:
                row.recordingId &&
                row.recordingKind &&
                row.recordingStart &&
                row.recordingTitle
                    ? {
                          audioAvailable:
                              evidence?.audioAvailable ??
                              hasAudio({
                                  kind: row.recordingKind,
                                  audioId: row.homeAudioId,
                                  audioReapedAt: row.homeAudioReapedAt,
                                  audioDeletedAt: row.homeAudioDeletedAt,
                              }),
                          id: evidence?.itemId ?? (row.recordingId as string),
                          title:
                              evidence?.title ??
                              decryptText(row.recordingTitle),
                          startTime: (
                              evidence?.occurredAt ?? row.recordingStart
                          ).toISOString(),
                          view:
                              (evidence?.ownerUserId ?? row.recordingOwner) ===
                              viewer.userId
                                  ? "private"
                                  : (evidence?.received ?? row.received)
                                    ? "received"
                                    : "org",
                          kind: evidence?.kind ?? row.recordingKind,
                      }
                    : null,
        };
    });
}

/** Open tasks assigned to the viewer since they last opened the list. */
export async function countNewTasks(viewer: TaskViewer): Promise<number> {
    const [settings] = await db
        .select({ seen: userSettings.tasksSeenAt })
        .from(userSettings)
        .where(eq(userSettings.userId, viewer.userId))
        .limit(1);
    const [assigned, routed] = await Promise.all([
        viewer.isOrg
            ? Promise.resolve(0)
            : db
                  .select({ count: sql<number>`count(*)::int` })
                  .from(recordingTasks)
                  .leftJoin(
                      chatterItems,
                      eq(chatterItems.id, recordingTasks.itemId),
                  )
                  .where(
                      and(
                          eq(recordingTasks.status, "open"),
                          isNull(chatterItems.deletedAt),
                          sql`(${chatterItems.id} is null or ${chatterItems.kind} in ('audio', 'mail'))`,
                          assignedToViewer(viewer),
                          or(
                              and(
                                  directTaskAssignee(viewer),
                                  isNotNull(recordingTasks.assignedAt),
                              ),
                              and(
                                  taskVisible(viewer, ANY_TASK_ITEM),
                                  ne(chatterItems.userId, viewer.userId),
                              ),
                          ),
                          settings?.seen
                              ? or(
                                    gt(
                                        recordingTasks.assignedAt,
                                        settings.seen,
                                    ),
                                    and(
                                        taskReceived(viewer, ANY_TASK_ITEM),
                                        receivedItemSinceCondition(
                                            viewer.userId,
                                            settings.seen,
                                        ),
                                    ),
                                )
                              : undefined,
                      ),
                  )
                  .then(([row]) => row?.count ?? 0),
        countRoutedTaskProposals(viewer),
    ]);
    return assigned + routed;
}

/** The viewer opened their task list: the badge starts again from now. */
export async function markTasksSeen(viewer: TaskViewer): Promise<void> {
    const now = new Date();
    // Not everyone has saved settings yet.
    await db
        .insert(userSettings)
        .values({ userId: viewer.userId, tasksSeenAt: now })
        .onConflictDoUpdate({
            target: userSettings.userId,
            set: { tasksSeenAt: now },
        });
}

/** Create an own task or assign a direct task to an Organization person. */
export async function createPersonalTask(
    viewer: TaskViewer,
    input: {
        text: string;
        dueDate?: string | null;
        folderId?: string | null;
        assigneePersonId?: string | null;
    },
): Promise<TaskView> {
    if (viewer.isOrg) throw forbidden();
    const text = cleanText(input.text);
    const dueDate = cleanDue(input.dueDate ?? null);
    const now = new Date();
    const row = await retryOnDeadlock(() =>
        db.transaction(async (tx) => {
            if (input.folderId != null) await lockTaskFolderTrees(tx, viewer);
            if (viewer.orgUserId && input.assigneePersonId != null)
                await lockOrgPeopleShared(tx);
            const folderId =
                input.folderId == null
                    ? null
                    : await requireTaskFolder(viewer, input.folderId, tx);
            const assigneePersonId = await directAssignee(
                tx,
                viewer,
                input.assigneePersonId,
            );
            const [created] = await tx
                .insert(recordingTasks)
                .values({
                    itemId: null,
                    folderId,
                    userId: viewer.userId,
                    status: "open",
                    source: assigneePersonId ? "direct" : "personal",
                    assigneePersonId,
                    assignedAt: assigneePersonId ? now : null,
                    text: encryptText(text),
                    dueDate,
                    createdByUserId: viewer.userId,
                    acceptedAt: now,
                    acceptedByUserId: viewer.userId,
                    updatedByUserId: viewer.userId,
                })
                .returning({ id: recordingTasks.id });
            await logTaskStatusInTx(
                tx,
                created.id,
                viewer.userId,
                null,
                "open",
                now,
            );
            return created;
        }),
    );
    return requireTaskView(viewer, row.id);
}

async function taskFolderCondition(
    viewer: TaskViewer,
    folderId: string,
    includeOwn: boolean,
): Promise<SQL> {
    const folders = await listRecordingFolderTrees(viewer.userId);
    const items = folderRecordingCondition(
        { folders, assignments: [] },
        viewer.userId,
        folderId,
        ANY_TASK_ITEM,
        viewer.isCurator,
    );
    const privateFolders = privateTreeFolders(folders);
    const folder = privateFolders.find((entry) => entry.id === folderId);
    const orgFolders = folders.filter(
        (entry) => entry.scope === "org" && entry.access !== false,
    );
    const organization = orgFolders.some((entry) => entry.id === folderId);
    const own =
        folder && !viewer.isOrg
            ? and(
                  or(
                      includeOwn ? personalTask(viewer) : undefined,
                      directTaskAuthor(viewer),
                  ),
                  folder.kind === "private"
                      ? or(
                            isNull(recordingTasks.folderId),
                            inArray(
                                recordingTasks.folderId,
                                privateFolders.map((entry) => entry.id),
                            ),
                        )
                      : inArray(recordingTasks.folderId, [
                            ...descendantFolderIds(folders, folderId),
                        ]),
              )
            : undefined;
    return (
        or(
            items ?? sql`false`,
            own,
            organization && !viewer.isOrg
                ? inArray(recordingTasks.folderId, [
                      ...descendantFolderIds(orgFolders, folderId),
                  ])
                : undefined,
        ) ?? sql`false`
    );
}

/** Set an explicit follow or an unfollow override without changing task versions. */
export async function followTask(
    viewer: TaskViewer,
    taskId: string,
    follow: boolean,
): Promise<TaskView> {
    if (viewer.isOrg) throw forbidden();
    await db.transaction(async (tx) => {
        if (!(await setTaskFollowInTx(tx, viewer, taskId, follow))) {
            throw notFound();
        }
    });
    return requireTaskView(viewer, taskId);
}

/** Lock a followable task and store the viewer's follow or unfollow; false when the task is not followable. */
export async function setTaskFollowInTx(
    tx: Tx,
    viewer: TaskViewer,
    taskId: string,
    follow: boolean,
    createdAt?: Date,
): Promise<boolean> {
    if (!(await lockFollowableTask(tx, viewer, taskId))) return false;
    const remove = follow ? taskUnfollows : taskFollowers;
    const add = follow ? taskFollowers : taskUnfollows;
    await tx
        .delete(remove)
        .where(
            and(eq(remove.taskId, taskId), eq(remove.userId, viewer.userId)),
        );
    await tx
        .insert(add)
        .values({ taskId, userId: viewer.userId, createdAt })
        .onConflictDoNothing();
    return true;
}

/** Skip all current review decisions without rejecting them; a late duplicate after Finish is a no-op. */
export async function skipTaskReview(
    viewer: TaskViewer,
    itemId: string,
): Promise<void> {
    await retryOnDeadlock(() =>
        db.transaction(async (tx) => {
            const item = await lockRecordingForEdit(
                tx,
                viewer,
                itemId,
                "review",
            );
            const view = item.shared ? "org" : "private";
            const scope = { itemId, userId: item.ownerUserId, view } as const;
            if (
                (
                    await waitingTaskDecisions(
                        tx,
                        itemId,
                        item.ownerUserId,
                        view,
                        true,
                    )
                ).total === 0
            )
                return;
            if (!(await taskReviewState(tx, scope)).skipped)
                await markTaskReviewInTx(tx, scope, "skipped");
            await requestAdvanceInTx(tx, { ...scope, reason: "task-review" });
        }),
    );
    nudge();
    await notifyItemChanged(itemId);
}

/** Remember an edit begun in the review before its field loses focus. */
export async function touchTaskReview(
    viewer: TaskViewer,
    itemId: string,
): Promise<void> {
    await retryOnDeadlock(() =>
        db.transaction(async (tx) => {
            const item = await lockRecordingForEdit(
                tx,
                viewer,
                itemId,
                "review",
            );
            await markTaskReviewInTx(
                tx,
                {
                    itemId,
                    userId: item.ownerUserId,
                    view: item.shared ? "org" : "private",
                },
                "changed",
            );
        }),
    );
}
