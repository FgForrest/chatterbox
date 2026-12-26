import { and, eq, inArray, isNull } from "drizzle-orm";
import type { db } from "@/db";
import {
    chatterItems,
    folderDefaultProfiles,
    folderExportConfigurations,
    folderShares,
    itemShares,
    receivedFolderAttachments,
    recordingFolderAssignments,
    recordingFolders,
    recordingSessions,
    recordings,
    recordingTasks,
} from "@/db/schema";

/** What would go or lose its place with a folder. */
export interface PrivateFolderUse {
    /** Items of any kind filed directly in it. */
    items: string[];
    /** Folders directly in it, of the owner's own. */
    subfolders: string[];
    /** Anything else that points at it: tasks, an export, a share, settings of its own, a running recording, what others shared. */
    other: boolean;
}

/**
 * What each of a person's private folders holds or is used for, by folder.
 * Its mail address is not counted: every folder has one. Deleted items are
 * not either. The caller has checked whose the folders are.
 */
export async function privateFolderUse(
    executor: Pick<typeof db, "select">,
    userId: string,
    folderIds: readonly string[],
): Promise<Map<string, PrivateFolderUse>> {
    const use = new Map<string, PrivateFolderUse>(
        folderIds.map((id) => [
            id,
            { items: [], subfolders: [], other: false },
        ]),
    );
    if (use.size === 0) return use;
    const ids = [...use.keys()];
    const [items, subfolders, ...others] = await Promise.all([
        executor
            .select({
                folderId: recordingFolderAssignments.folderId,
                id: recordingFolderAssignments.itemId,
            })
            .from(recordingFolderAssignments)
            .innerJoin(
                chatterItems,
                eq(chatterItems.id, recordingFolderAssignments.itemId),
            )
            .leftJoin(
                recordings,
                eq(recordings.id, recordingFolderAssignments.itemId),
            )
            .where(
                and(
                    inArray(recordingFolderAssignments.folderId, ids),
                    isNull(chatterItems.deletedAt),
                    isNull(recordings.deletedAt),
                ),
            ),
        executor
            .select({
                folderId: recordingFolders.parentId,
                id: recordingFolders.id,
            })
            .from(recordingFolders)
            .where(
                and(
                    eq(recordingFolders.userId, userId),
                    inArray(recordingFolders.parentId, ids),
                ),
            ),
        executor
            .select({ folderId: recordingTasks.folderId })
            .from(recordingTasks)
            .where(inArray(recordingTasks.folderId, ids)),
        executor
            .select({ folderId: folderExportConfigurations.folderId })
            .from(folderExportConfigurations)
            .where(inArray(folderExportConfigurations.folderId, ids)),
        executor
            .select({ folderId: folderShares.folderId })
            .from(folderShares)
            .where(
                and(
                    inArray(folderShares.folderId, ids),
                    inArray(folderShares.state, ["pending", "accepted"]),
                ),
            ),
        executor
            .select({ folderId: folderDefaultProfiles.folderId })
            .from(folderDefaultProfiles)
            .where(inArray(folderDefaultProfiles.folderId, ids)),
        executor
            .select({ folderId: recordingSessions.folderId })
            .from(recordingSessions)
            .where(
                and(
                    inArray(recordingSessions.folderId, ids),
                    inArray(recordingSessions.status, ["open", "completing"]),
                ),
            ),
        executor
            .select({ folderId: itemShares.filingFolderId })
            .from(itemShares)
            .where(inArray(itemShares.filingFolderId, ids)),
        executor
            .select({ folderId: receivedFolderAttachments.parentId })
            .from(receivedFolderAttachments)
            .where(inArray(receivedFolderAttachments.parentId, ids)),
    ]);
    for (const { folderId, id } of items) use.get(folderId)?.items.push(id);
    for (const { folderId, id } of subfolders) {
        if (folderId) use.get(folderId)?.subfolders.push(id);
    }
    for (const { folderId } of others.flat()) {
        const folder = folderId ? use.get(folderId) : undefined;
        if (folder) folder.other = true;
    }
    return use;
}

/** Whether nothing would go or lose its place with the folder. */
export function isUnusedFolder(use: PrivateFolderUse | undefined): boolean {
    return (
        use !== undefined &&
        use.items.length === 0 &&
        use.subfolders.length === 0 &&
        !use.other
    );
}
