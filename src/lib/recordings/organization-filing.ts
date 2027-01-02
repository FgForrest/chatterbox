/**
 * What a proposal to file a person's own recording into a folder of the
 * Organization is checked against, and who can open the recording once it is
 * applied (`change-proposals.ts` proposes and applies it).
 */
import { and, asc, eq, inArray, ne } from "drizzle-orm";
import { db } from "@/db";
import { retentionPolicyOf } from "@/db/queries/retention";
import { activeShareRecipientCondition } from "@/db/queries/share-recipients";
import {
    folderExportConfigurations,
    mailPendingShares,
    recordingFolderAssignments,
    recordingFolders,
    restrictedFolderMembers,
    userSettings,
    users,
} from "@/db/schema";
import { holderAccess } from "@/lib/authz/access-state";
import { AppError } from "@/lib/errors";
import {
    createFolderCategorizationCheck,
    listOrganizationFolders,
} from "@/lib/folders/folders";
import { applicableExportConfigurationIds } from "@/lib/folders/hierarchy";
import { isIdpAuthorization } from "@/lib/identity/factory";
import { getOrgUserId } from "@/lib/org/config";
import type { OwnRecordingDetail } from "@/lib/recordings/care";
import type {
    RecordingChange,
    StaleReason,
    StoredChange,
} from "@/lib/recordings/change-proposal-store";
import { loadShareGate } from "@/lib/sharing/load-share-gate";
import type { ShareGateProblem } from "@/lib/sharing/share-gate";

type Executor = Pick<typeof db, "select">;

/** Filing a recording into a folder of the Organization, or from one to another. */
export type OrganizationFiling = Extract<
    RecordingChange,
    { op: "file_in_organization" }
>;

/** A folder of the Organization, as it matters for filing. */
export interface OrganizationFolder {
    id: string;
    parentId: string | null;
    name: string;
    root: boolean;
    /** Only its members and the curators can open what is filed there. */
    restricted: boolean;
    /** The person may file their own recordings there. */
    canFile: boolean;
    exported: boolean;
}

/** The Organization's folders as a person sees them; none where there is no Organization. */
export async function organizationFolders(
    userId: string,
): Promise<OrganizationFolder[]> {
    const folders = await listOrganizationFolders(userId);
    if (folders.length === 0) return [];
    const configurations = await db
        .select({
            id: folderExportConfigurations.id,
            folderId: folderExportConfigurations.folderId,
        })
        .from(folderExportConfigurations)
        .where(
            inArray(
                folderExportConfigurations.folderId,
                folders.map(({ id }) => id),
            ),
        );
    const check = createFolderCategorizationCheck(userId);
    return Promise.all(
        folders.map(async (folder): Promise<OrganizationFolder> => {
            const restricted = folder.restricted === true;
            return {
                id: folder.id,
                parentId: folder.parentId,
                name: folder.name,
                root: folder.parentId === null,
                restricted,
                canFile:
                    // While it is being restricted, who will read it is not settled.
                    !folder.restricting &&
                    (await check(folder).then(
                        () => true,
                        (error: unknown) => {
                            if (
                                error instanceof AppError &&
                                error.statusCode < 500
                            ) {
                                return false;
                            }
                            throw error;
                        },
                    )),
                exported:
                    !restricted &&
                    applicableExportConfigurationIds(
                        folders,
                        folder.id,
                        configurations,
                    ).length > 0,
            };
        }),
    );
}

/** Whether a folder lies below another: filed into both, a recording stays only in the deeper one. */
export function isBelow(
    folders: ReadonlyMap<string, Pick<OrganizationFolder, "parentId">>,
    id: string,
    ancestor: string,
): boolean {
    const seen = new Set<string>();
    let current = folders.get(id)?.parentId;
    while (current && !seen.has(current)) {
        if (current === ancestor) return true;
        seen.add(current);
        current = folders.get(current)?.parentId;
    }
    return false;
}

/** What is wrong with a proposed filing; null when nothing is. */
export function organizationFilingProblem(
    { folder: folderId, from }: OrganizationFiling,
    { organizationPlacements: placements }: OwnRecordingDetail,
    folders: ReadonlyMap<string, OrganizationFolder>,
    waitsToBeShared: boolean,
) {
    const folder = folders.get(folderId);
    if (!folder) {
        return {
            reason: "folder_not_found",
            message: `${folderId} is not a folder of the Organization`,
        } as const;
    }
    if (folder.root) {
        return {
            reason: "root_folder",
            message: "Name a folder in the Organization, not its root",
        } as const;
    }
    if (!folder.canFile) {
        return {
            reason: "folder_not_open",
            message: `The person may not file into ${folderId}`,
        } as const;
    }
    if (from === null) {
        if (placements.length > 0) {
            return {
                reason: "already_shared",
                message: `It is in ${placements.map((place) => place.folderId).join(", ")} of the Organization; name the one it leaves`,
            } as const;
        }
        return waitsToBeShared
            ? ({
                  reason: "already_shared",
                  message:
                      "It already waits to be shared with the Organization; the person sees where in the app",
              } as const)
            : null;
    }
    const place = placements.find((each) => each.folderId === from);
    if (!place) {
        return {
            reason: "not_in_folder",
            message: `It is not directly in ${from}`,
        } as const;
    }
    if (placements.some((each) => each.folderId === folderId)) {
        return {
            reason: "already_there",
            message: "It is in that folder already",
        } as const;
    }
    // Filing would keep it only in the deeper folder.
    const below = placements.find(
        (each) =>
            each.folderId !== from &&
            !each.withheld &&
            isBelow(folders, each.folderId, folderId),
    );
    if (below) {
        return {
            reason: "already_there",
            message: `It is in ${below.folderId} already, which is below that folder`,
        } as const;
    }
    const source = folders.get(from);
    return place.withheld || !source || source.restricted || folder.restricted
        ? ({
              reason: "restricted_folder",
              message:
                  "Moving a recording into or out of a restricted folder takes it from people who can open it or shows it to everyone; the person does that in the app",
          } as const)
        : null;
}

/** Why a filing no longer fits what it was proposed on; null when it does. Access to a restricted folder is checked by the function that files. */
export async function organizationFilingStaleness(
    executor: Executor,
    userId: string,
    { folder: folderId, from, recording }: OrganizationFiling,
    organization: StoredChange["organization"],
): Promise<StaleReason | null> {
    const orgUserId = await getOrgUserId(executor);
    if (!orgUserId || !organization) return "conflict";
    const rows = await executor
        .select({
            id: recordingFolders.id,
            parentId: recordingFolders.parentId,
            restrictedAt: recordingFolders.restrictedAt,
            restrictingAt: recordingFolders.restrictingAt,
        })
        .from(recordingFolders)
        .where(
            and(
                inArray(
                    recordingFolders.id,
                    from === null ? [folderId] : [folderId, from],
                ),
                eq(recordingFolders.userId, orgUserId),
            ),
        );
    const folder = rows.find(({ id }) => id === folderId);
    if (!folder?.parentId || folder.restrictingAt) return "conflict";
    // Others would read it than the person was told.
    if ((folder.restrictedAt !== null) !== organization.restricted) {
        return "changed";
    }
    const placements = await executor
        .select({
            folderId: recordingFolderAssignments.folderId,
            withheld: recordingFolderAssignments.withheld,
        })
        .from(recordingFolderAssignments)
        .innerJoin(
            recordingFolders,
            eq(recordingFolders.id, recordingFolderAssignments.folderId),
        )
        .where(
            and(
                eq(recordingFolderAssignments.itemId, recording),
                eq(recordingFolderAssignments.userId, userId),
                eq(recordingFolders.userId, orgUserId),
            ),
        );
    if (from === null) {
        if (placements.length > 0) return "changed";
        const [waiting] = await executor
            .select({ folderId: mailPendingShares.folderId })
            .from(mailPendingShares)
            .where(
                and(
                    eq(mailPendingShares.itemId, recording),
                    eq(mailPendingShares.userId, userId),
                ),
            )
            .limit(1);
        return waiting ? "changed" : null;
    }
    const source = rows.find(({ id }) => id === from);
    const place = placements.find((each) => each.folderId === from);
    if (
        !source ||
        source.restrictedAt ||
        source.restrictingAt ||
        !place ||
        place.withheld ||
        placements.some((each) => each.folderId === folderId)
    ) {
        return "changed";
    }
    const others = placements.filter(
        (each) => each.folderId !== from && !each.withheld,
    );
    if (others.length === 0) return null;
    const tree = await executor
        .select({
            id: recordingFolders.id,
            parentId: recordingFolders.parentId,
        })
        .from(recordingFolders)
        .where(eq(recordingFolders.userId, orgUserId));
    const parents = new Map(tree.map((each) => [each.id, each]));
    return others.some((each) => isBelow(parents, each.folderId, folderId))
        ? "changed"
        : null;
}

/** The other people who can open what is filed in restricted folders, besides curators. For folders the person may file into: whoever may, may list them. */
export async function restrictedFolderReaders(
    userId: string,
    folderIds: readonly string[],
): Promise<Map<string, string[]>> {
    const readers = new Map<string, string[]>();
    if (folderIds.length === 0) return readers;
    const rows = await db
        .select({
            folderId: restrictedFolderMembers.folderId,
            name: users.name,
            email: users.email,
        })
        .from(restrictedFolderMembers)
        .innerJoin(users, eq(users.id, restrictedFolderMembers.userId))
        .where(
            and(
                inArray(restrictedFolderMembers.folderId, [...folderIds]),
                ne(users.id, userId),
                activeShareRecipientCondition(),
            ),
        )
        .orderBy(asc(users.name), asc(users.id));
    for (const { folderId, name, email } of rows) {
        readers.set(folderId, [
            ...(readers.get(folderId) ?? []),
            name || email,
        ]);
    }
    return readers;
}

/** Gates read at once. */
const READ_TOGETHER = 5;

/** What each of the user's own recordings still needs before it can be shared with the Organization. */
export async function shareProblems(
    userId: string,
    recordingIds: readonly string[],
): Promise<Map<string, ShareGateProblem[]>> {
    const ids = [...new Set(recordingIds)];
    const problems = new Map<string, ShareGateProblem[]>();
    for (let start = 0; start < ids.length; start += READ_TOGETHER) {
        await Promise.all(
            ids.slice(start, start + READ_TOGETHER).map(async (id) => {
                problems.set(id, await loadShareGate(db, id, userId));
            }),
        );
    }
    return problems;
}

/**
 * Whether a restricted folder may have refused the person only because the
 * identity provider could not say what they may do: it still cannot, or now
 * says that they curate, whom no such folder refuses.
 */
export async function refusalMayBeTransient(userId: string): Promise<boolean> {
    if (!isIdpAuthorization()) return false;
    const access = await holderAccess(userId, { readOnly: true });
    if (access.ok) return access.capabilities.has("org.curate");
    return access.reason === "unavailable" || access.reason === "unverifiable";
}

/** Whether the Organization deletes audio, transcripts or summaries of what is shared with it after some time. */
export async function organizationDeletesInTime(): Promise<boolean> {
    const orgUserId = await getOrgUserId();
    if (!orgUserId) return false;
    const [settings] = await db
        .select()
        .from(userSettings)
        .where(eq(userSettings.userId, orgUserId))
        .limit(1);
    const policy = settings ? retentionPolicyOf(settings) : null;
    return (
        policy !== null &&
        [policy.audioDays, policy.transcriptDays, policy.summaryDays].some(
            (days) => days !== null,
        )
    );
}
