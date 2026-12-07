import { and, eq, isNull, ne, not, or, type SQL } from "drizzle-orm";
import { db } from "@/db";
import {
    ANY_TASK_ITEM,
    assignedToViewer,
    authoredItemlessTask,
    directTaskAssignee,
    personalTask,
    RECORDING_TASK_ITEM,
    type TaskItemColumns,
    type TaskViewer,
    taskFollowed,
    taskReceived,
    taskRecordingShared,
    taskVisible,
} from "@/db/queries/task-visibility";
import { chatterItems, recordingTasks, users } from "@/db/schema";
import {
    actsForOrganization,
    userCuratesOrganizationNow,
} from "@/lib/authz/curator";
import type { ActorContext } from "@/lib/authz/model";
import { lookupHash } from "@/lib/knowledge/lookup-hash";
import { getOrgUserId } from "@/lib/org/config";

export {
    ANY_TASK_ITEM,
    RECORDING_TASK_ITEM,
    personalTask,
    taskRecordingShared,
    taskVisible,
    assignedToViewer,
    taskFollowed,
    taskReceived,
};
export type { TaskItemColumns, TaskViewer };

/** The viewer for a signed-in user. */
export async function taskViewer(
    user: {
        id: string;
        email: string;
    },
    actor?: ActorContext,
): Promise<TaskViewer> {
    const orgUserId = await getOrgUserId();
    const isCurator = actor
        ? await actsForOrganization(actor)
        : await userCuratesOrganizationNow(user.id);
    return {
        userId: user.id,
        emailHash: lookupHash(user.email),
        isOrg: orgUserId !== null && orgUserId === user.id,
        isCurator,
        orgUserId,
        includeReceived: true,
    };
}

/** The viewer for a user known by id, as a background run sees its owner. */
export async function taskViewerById(userId: string): Promise<TaskViewer> {
    const [user] = await db
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
    return {
        ...(await taskViewer(user ?? { id: userId, email: "" })),
        includeReceived: false,
    };
}

/**
 * SQL: the task is in one of the viewer's lists, as the Tasks page shows
 * them (`recordings` joined): their home tasks, shared tasks assigned to
 * them, and every shared task when they are a curator.
 */
export function taskListed(
    viewer: TaskViewer,
    item: TaskItemColumns = RECORDING_TASK_ITEM,
): SQL {
    return or(
        taskClosable(viewer, item, true),
        taskFollowed(viewer, item),
    ) as SQL;
}

/** SQL: the viewer may mark the task done or open again (`recordings` joined, or `item`). */
export function taskClosable(
    viewer: TaskViewer,
    item: TaskItemColumns = RECORDING_TASK_ITEM,
    includePersonal = false,
): SQL {
    const own = ownedByViewer(viewer, item, includePersonal);
    const shared = and(
        taskRecordingShared(viewer, item),
        not(taskReceived(viewer, item)),
    );
    const received = and(taskReceived(viewer, item), assignedToViewer(viewer));
    const direct = includePersonal ? directTaskAssignee(viewer) : undefined;
    return or(
        own,
        viewer.isCurator ? shared : and(shared, assignedToViewer(viewer)),
        received,
        direct,
    ) as SQL;
}

/** SQL: the viewer may change the task (`recordings` joined, or `item`). */
export function taskEditable(
    viewer: TaskViewer,
    item: TaskItemColumns = RECORDING_TASK_ITEM,
    includePersonal = false,
): SQL {
    const own = ownedByViewer(viewer, item, includePersonal);
    const shared = taskRecordingShared(viewer, item);
    return viewer.isCurator ? (or(own, shared) as SQL) : own;
}

function ownedByViewer(
    viewer: TaskViewer,
    item: TaskItemColumns,
    includePersonal: boolean,
): SQL {
    return or(
        eq(item.userId, viewer.userId),
        includePersonal ? authoredItemlessTask(viewer) : undefined,
    ) as SQL;
}

/** Content writes retain Organization editor rights and refuse receiver-only access. */
export function taskContentEditable(
    viewer: TaskViewer,
    item: TaskItemColumns = RECORDING_TASK_ITEM,
    includePersonal = false,
): SQL {
    return and(
        taskEditable(viewer, item, includePersonal),
        not(taskReceived(viewer, item)),
    ) as SQL;
}

/** Whether the viewer may remove `sourceOwnerUserId`'s task into the target. */
export function mayMergeTaskOwners(
    viewer: TaskViewer,
    sourceOwnerUserId: string,
    targetOwnerUserId: string,
): boolean {
    return taskMergeOwnerChecks(
        viewer,
        sourceOwnerUserId === viewer.userId,
        targetOwnerUserId === viewer.userId,
        sourceOwnerUserId === targetOwnerUserId,
    ).some(Boolean);
}

/** The alternative ownership checks for a merge, expressed as booleans or SQL predicates. */
export function taskMergeOwnerChecks<T>(
    viewer: TaskViewer,
    ownsSource: T,
    ownsTarget: T,
    sameOwner: T,
): T[] {
    return viewer.isCurator
        ? [ownsSource, ownsTarget, sameOwner]
        : [ownsSource];
}

/** SQL: a task may be merged by its editor or assignee. */
export function taskMergeable(
    viewer: TaskViewer,
    item: TaskItemColumns = ANY_TASK_ITEM,
): SQL {
    return and(
        taskVisible(viewer, item, true),
        not(taskReceived(viewer, item)),
        or(
            taskEditable(viewer, item, true),
            and(ne(recordingTasks.source, "direct"), assignedToViewer(viewer)),
        ),
    ) as SQL;
}

/** Lock only the visible accepted task to serialize personal follow changes. */
export async function lockFollowableTask(
    executor: Pick<typeof db, "select">,
    viewer: TaskViewer,
    taskId: string,
): Promise<boolean> {
    const [task] = await executor
        .select({ id: recordingTasks.id })
        .from(recordingTasks)
        .leftJoin(chatterItems, eq(chatterItems.id, recordingTasks.itemId))
        .where(
            and(
                eq(recordingTasks.id, taskId),
                ne(recordingTasks.status, "proposed"),
                isNull(chatterItems.deletedAt),
                taskVisible(viewer, ANY_TASK_ITEM, true),
            ),
        )
        .for("no key update", { of: recordingTasks })
        .limit(1);
    return Boolean(task);
}
