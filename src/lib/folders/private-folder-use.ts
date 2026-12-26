import { and, eq, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { db } from "@/db";
import {
    chatterItems,
    folderDefaultProfiles,
    folderExportConfigurations,
    folderShares,
    itemShares,
    mailAddresses,
    meetingAgendas,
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
    /** Anything else that points at it: tasks, an export, a share, settings of its own, a mail address someone uses or set up, a running recording, what others shared. */
    other: boolean;
}

/**
 * What each of a person's private folders holds or is used for, by folder.
 * The mail address every folder is given counts only once mail came to it, it
 * was changed or a secret one extends it. Deleted items do not count, nor does
 * the placement a meeting keeps after it was joined to a recording
 * ({@link keepJoinedMeetingPlacementsInTx}). The caller has checked whose the folders are.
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
    const secret = alias(mailAddresses, "secret");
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
        executor
            .select({ folderId: mailAddresses.folderId })
            .from(mailAddresses)
            .leftJoin(
                secret,
                and(
                    eq(secret.baseAddressId, mailAddresses.id),
                    ne(secret.status, "blocked"),
                ),
            )
            .where(
                and(
                    inArray(mailAddresses.folderId, ids),
                    ne(mailAddresses.status, "blocked"),
                    or(
                        eq(mailAddresses.primary, false),
                        isNotNull(mailAddresses.lastReceivedAt),
                        isNotNull(secret.id),
                    ),
                ),
            ),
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

/**
 * Before a folder goes: a meeting joined to a recording keeps its own
 * placement for when it is separated again, so put it where the recording is
 * by now, in the person's private folders.
 */
export async function keepJoinedMeetingPlacementsInTx(
    tx: Pick<typeof db, "select" | "insert">,
    userId: string,
    folderId: string,
): Promise<void> {
    const own = alias(recordingFolderAssignments, "own");
    const placements = await tx
        .select({
            itemId: own.itemId,
            folderId: recordingFolders.id,
        })
        .from(own)
        .innerJoin(meetingAgendas, eq(meetingAgendas.meetingItemId, own.itemId))
        .innerJoin(
            recordingFolderAssignments,
            eq(
                recordingFolderAssignments.itemId,
                meetingAgendas.recordingItemId,
            ),
        )
        .innerJoin(
            recordingFolders,
            eq(recordingFolders.id, recordingFolderAssignments.folderId),
        )
        .where(
            and(
                eq(own.folderId, folderId),
                eq(own.userId, userId),
                eq(recordingFolders.userId, userId),
                ne(recordingFolders.id, folderId),
            ),
        );
    if (placements.length === 0) return;
    await tx
        .insert(recordingFolderAssignments)
        .values(placements.map((placement) => ({ ...placement, userId })))
        .onConflictDoNothing();
}
