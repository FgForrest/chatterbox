import { and, eq, isNull, or } from "drizzle-orm";
import { db } from "@/db";
import { recordingItemJoin } from "@/db/items";
import { receivedItemCondition } from "@/db/queries/item-shares";
import { restrictedFolderVisibleCondition } from "@/db/queries/restricted-folders";
import { chatterItems, recordingFolders, recordings } from "@/db/schema";
import { userCuratesOrganizationNow } from "@/lib/authz/curator";
import type { PersonalEvent } from "@/lib/events/personal";
import { getOrgUserId } from "@/lib/org/config";
import type { OrgEvent } from "@/lib/org/events";
import {
    recordingReadCondition,
    resolveRecordingAccess,
} from "@/lib/sharing/access";
import { sharedItemCondition } from "@/lib/sharing/shared";

/**
 * Recheck a personal event that names an item right before it leaves the stream: access can end after
 * the event was sent. Everybody but the owner goes through the same check as Organization events.
 */
export async function mayReceivePersonalEvent(
    event: PersonalEvent,
): Promise<boolean> {
    if (!("recordingId" in event)) return true;
    const [own] = await db
        .select({ id: chatterItems.id })
        .from(chatterItems)
        .where(
            and(
                eq(chatterItems.id, event.recordingId),
                eq(chatterItems.userId, event.userId),
                isNull(chatterItems.deletedAt),
            ),
        )
        .limit(1);
    if (own) return true;
    return (
        event.type === "item" &&
        mayReceiveOrganizationEvent(event.userId, {
            type: "recording",
            recordingId: event.recordingId,
        })
    );
}

/** Recheck event ids against current visibility before they leave a session's stream. */
export async function mayReceiveOrganizationEvent(
    userId: string,
    event: OrgEvent,
) {
    if (event.type === "tree" && (!event.folderId || event.structural))
        return true;
    if (event.type === "recording" && event.screenshots) {
        const access = await resolveRecordingAccess(userId, event.recordingId, {
            includeCuratorReceived: true,
        });
        if (!access || access.role === "owner") return false;
        const [live] = await db
            .select({ id: recordings.id })
            .from(recordings)
            .innerJoin(
                chatterItems,
                and(
                    recordingItemJoin,
                    eq(chatterItems.userId, recordings.userId),
                    eq(chatterItems.kind, "audio"),
                    isNull(chatterItems.deletedAt),
                ),
            )
            .where(recordingReadCondition(userId, access));
        return live !== undefined;
    }
    const orgUserId = await getOrgUserId();
    const isCurator = await userCuratesOrganizationNow(userId);
    if (event.type === "tree") {
        if (isCurator) return true;
        if (!orgUserId || !event.folderId) return false;
        const [folder] = await db
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(
                and(
                    eq(recordingFolders.id, event.folderId),
                    eq(recordingFolders.userId, orgUserId),
                    restrictedFolderVisibleCondition({ userId, isCurator }),
                ),
            );
        return !!folder;
    }
    const [item] = await db
        .select({ id: chatterItems.id })
        .from(chatterItems)
        .where(
            and(
                eq(chatterItems.id, event.recordingId),
                isNull(chatterItems.deletedAt),
                or(
                    eq(chatterItems.userId, userId),
                    receivedItemCondition(userId, chatterItems.id, isCurator),
                    orgUserId ? sharedItemCondition(orgUserId) : undefined,
                ),
            ),
        )
        .limit(1);
    return !!item;
}
