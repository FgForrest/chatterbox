import { type AnyColumn, and, eq, isNull, type SQL, sql } from "drizzle-orm";
import { db } from "@/db";
import {
    chatterItems,
    recordingFolderAssignments,
    recordingFolders,
    recordings,
} from "@/db/schema";

type Executor = Pick<typeof db, "select">;

/** SQL predicate on a joined assignment and folder for Organization publication. */
export function organizationPublicationPlacement(
    orgUserId: string,
    excludeRestricting = false,
) {
    return and(
        eq(recordingFolders.userId, orgUserId),
        sql`not ${recordingFolderAssignments.withheld}`,
        isNull(recordingFolders.restrictedAt),
        excludeRestricting ? isNull(recordingFolders.restrictingAt) : undefined,
    );
}

/**
 * SQL predicate: the item `itemId` names (a `chatter_items` row by
 * default) has at least one Organization folder assignment.
 */
export function sharedItemCondition(
    orgUserId: string,
    itemId: AnyColumn | SQL = chatterItems.id,
    excludeRestricting = false,
) {
    return sql`exists (
        select 1
        from ${recordingFolderAssignments}
        inner join ${recordingFolders}
            on ${recordingFolders.id} = ${recordingFolderAssignments.folderId}
        where ${recordingFolderAssignments.itemId} = ${itemId}
            and ${organizationPublicationPlacement(orgUserId, excludeRestricting)}
    )`;
}

/** SQL predicate: the recording has at least one Organization folder assignment. */
export function sharedRecordingCondition(orgUserId: string) {
    return sharedItemCondition(orgUserId, recordings.id);
}

/** Whether a recording is currently filed anywhere in the Organization tree. */
export async function isRecordingShared(
    recordingId: string,
    orgUserId: string,
    executor: Executor = db,
): Promise<boolean> {
    const rows = await executor
        .select({ recordingId: recordingFolderAssignments.itemId })
        .from(recordingFolderAssignments)
        .innerJoin(
            recordingFolders,
            eq(recordingFolders.id, recordingFolderAssignments.folderId),
        )
        .where(
            and(
                eq(recordingFolderAssignments.itemId, recordingId),
                eq(recordingFolders.userId, orgUserId),
                eq(recordingFolderAssignments.withheld, false),
                sql`${recordingFolders.restrictedAt} is null`,
            ),
        )
        .limit(1);
    return rows.length > 0;
}
