import { and, eq, or } from "drizzle-orm";
import { db } from "@/db";
import { lockOrgTree } from "@/db/queries/organization-tree";
import { lockPrivateFolderTree } from "@/db/queries/private-folder-tree";
import { restrictedFolderVisibleCondition } from "@/db/queries/restricted-folders";
import { recordingFolders } from "@/db/schema";
import { decryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import {
    createFolderCategorizationCheck,
    requireOrganizationPlacementFolder,
} from "@/lib/folders/folders";
import { folderDisplayPath } from "@/lib/folders/labels";
import { privateTreeFolders } from "@/lib/folders/private-tree";
import type { TaskViewer } from "@/lib/tasks/access";
import type { RecordingFolder } from "@/types/folder";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface TaskFolder {
    id: string;
    name: string;
    path: string;
    scope?: RecordingFolder["scope"];
    restricted?: true;
}

/** Serialize item-less task filing with folder moves, deletion and restrictions. */
export async function lockTaskFolderTrees(tx: Tx, viewer: TaskViewer) {
    if (viewer.orgUserId) await lockOrgTree(tx);
    await lockPrivateFolderTree(tx, viewer.userId);
}

/** Read the viewer's Private tree and the Organization folders they can see. */
export async function loadTaskFolders(
    viewer: TaskViewer,
    executor: Pick<typeof db, "select"> = db,
): Promise<Map<string, TaskFolder>> {
    const rows = await executor
        .select()
        .from(recordingFolders)
        .where(
            or(
                eq(recordingFolders.userId, viewer.userId),
                viewer.orgUserId
                    ? and(
                          eq(recordingFolders.userId, viewer.orgUserId),
                          restrictedFolderVisibleCondition(viewer),
                      )
                    : undefined,
            ),
        );
    const privateFolders = privateTreeFolders(
        rows
            .filter((row) => row.userId === viewer.userId)
            .map((row) => ({ ...row, scope: "personal" })),
    );
    const folders = [
        ...privateFolders,
        ...rows.filter((row) => row.userId === viewer.orgUserId),
    ].map((row) => ({ ...row, name: decryptText(row.name) }));
    const byId = new Map(folders.map((folder) => [folder.id, folder]));
    return new Map(
        folders
            .filter((folder) => folder.kind !== "private")
            .map((folder) => [
                folder.id,
                {
                    id: folder.id,
                    name: folder.name,
                    scope:
                        folder.userId === viewer.orgUserId ? "org" : "personal",
                    ...(folder.restrictedAt || folder.restrictingAt
                        ? { restricted: true as const }
                        : {}),
                    path: folderDisplayPath(
                        folder,
                        byId,
                        (entry) => entry.name,
                    ),
                },
            ]),
    );
}

/** Validate a filing while the caller holds the tree locks. */
export async function requireTaskFolder(
    viewer: TaskViewer,
    folderId: string,
    executor: Pick<typeof db, "select">,
): Promise<string> {
    const [folder] = await executor
        .select({ userId: recordingFolders.userId })
        .from(recordingFolders)
        .where(
            and(
                eq(recordingFolders.id, folderId),
                or(
                    eq(recordingFolders.userId, viewer.userId),
                    viewer.orgUserId
                        ? eq(recordingFolders.userId, viewer.orgUserId)
                        : undefined,
                ),
            ),
        );
    if (folder && folder.userId === viewer.orgUserId) {
        const target = await requireOrganizationPlacementFolder(
            executor,
            viewer.userId,
            folderId,
            folder.userId,
            viewer.isCurator,
        );
        await createFolderCategorizationCheck(
            viewer.userId,
            undefined,
            executor,
        )({ parentId: target.parentId, scope: "org" }, true);
        return folderId;
    }
    if (!folder || !(await loadTaskFolders(viewer, executor)).has(folderId))
        throw new AppError(ErrorCode.NOT_FOUND, "Folder not found", 404);
    return folderId;
}
