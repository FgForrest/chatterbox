import {
    type AnyColumn,
    and,
    eq,
    isNotNull,
    isNull,
    or,
    type SQL,
    sql,
} from "drizzle-orm";
import { db } from "@/db";
import { personalNotification } from "@/db/queries/events";
import { folderParticipantCondition } from "@/db/queries/folder-participants";
import { ownerItemFolderAudienceRows } from "@/db/queries/item-folder-audience";
import {
    notifyRestrictedAudienceInTx,
    restrictedItemCondition,
    restrictedItemSinceCondition,
} from "@/db/queries/restricted-folders";
import { activeShareRecipientCondition } from "@/db/queries/share-recipients";

export {
    activeShareRecipientCondition,
    activeShareRecipientExistsCondition,
} from "@/db/queries/share-recipients";

import {
    chatterItems,
    folderShares,
    itemShares,
    receivedFolderAttachments,
    recordingFolderAssignments,
    recordingFolders,
    users,
} from "@/db/schema";
import { isOrgScopeVisible } from "@/lib/org/config";

/** SQL predicate for accepted person shares, independent of Organization publication. */
export function receivedItemCondition(
    receiverUserId: string,
    itemId: AnyColumn = chatterItems.id,
    isCurator = false,
) {
    if (!isOrgScopeVisible()) return sql`false`;
    return sql`(${restrictedItemCondition({ userId: receiverUserId, isCurator }, itemId)} or ${itemId} in (
        select ${itemShares.itemId} from ${itemShares}
        inner join chatter_items direct_item on direct_item.id = ${itemShares.itemId}
            and direct_item.user_id = ${itemShares.userId} and direct_item.kind in ('audio', 'mail')
        inner join ${users} on ${users.id} = ${itemShares.receiverUserId}
        where ${itemShares.receiverUserId} = ${receiverUserId}
          and ${itemShares.state} = 'accepted'
          and ${activeShareRecipientCondition()}
        union all
        ${receivedFolderItemIds(receiverUserId)}
    ))`;
}

/**
 * SQL predicate: particular people can open the owner's item or are invited
 * to, because it is shared with them or lies in a folder that is. What every
 * member sees in the Organization does not count.
 */
export function itemSharedWithPeopleCondition(
    ownerUserId: string,
    orgUserId: string | null,
    itemId: AnyColumn,
) {
    return sql`(exists (
        select 1 from ${itemShares}
        where ${itemShares.itemId} = ${itemId}
          and ${itemShares.state} in ('pending', 'accepted')
    ) or exists (
        select 1 from ${recordingFolderAssignments}
        inner join ${recordingFolders} on ${recordingFolders.id} = ${recordingFolderAssignments.folderId}
        where ${recordingFolderAssignments.itemId} = ${itemId}
          and not ${recordingFolderAssignments.withheld}
          and (${recordingFolders.restrictedAt} is not null
            or ${recordingFolders.userId} not in (${ownerUserId}, ${orgUserId ?? ownerUserId})
            or exists (
                select 1 from ${folderShares}
                where ${folderShares.folderId} = ${recordingFolders.id}
                  and ${folderShares.state} in ('pending', 'accepted')
            ))
    ))`;
}

/** Whether the caller has an accepted invitation for this item. */
export async function isItemReceived(
    receiverUserId: string,
    itemId: string,
    isCurator = false,
): Promise<boolean> {
    if (!isOrgScopeVisible()) return false;
    const rows = await db
        .select({ id: chatterItems.id })
        .from(chatterItems)
        .where(
            and(
                eq(chatterItems.id, itemId),
                receivedItemCondition(
                    receiverUserId,
                    chatterItems.id,
                    isCurator,
                ),
            ),
        )
        .limit(1);
    return rows.length > 0;
}

/** SQL predicate for an accepted invitation that arrived since the receiver saw their task list. */
export function receivedItemSinceCondition(
    receiverUserId: string,
    seen: Date,
    itemId: AnyColumn = chatterItems.id,
) {
    if (!isOrgScopeVisible()) return sql`false`;
    return sql`(exists (select 1 from ${itemShares} where ${itemShares.itemId} = ${itemId}
        and ${itemShares.receiverUserId} = ${receiverUserId} and ${itemShares.state} = 'accepted'
        and ${itemShares.respondedAt} > ${seen.toISOString()}::timestamp) or ${receivedThroughFolderCondition(receiverUserId, itemId, undefined, seen)} or ${restrictedItemSinceCondition(receiverUserId, seen, itemId)})`;
}

/** Live direct membership of an accepted private folder share; never its descendants. */
export function receivedThroughFolderCondition(
    receiverUserId: string,
    itemId: AnyColumn = chatterItems.id,
    attachmentId?: string,
    since?: Date,
) {
    if (!isOrgScopeVisible()) return sql`false`;
    return sql`${itemId} in (${receivedFolderItemIds(receiverUserId, attachmentId, since)})`;
}

function receivedFolderItemIds(
    receiverUserId: string,
    attachmentId?: string,
    since?: Date,
) {
    return sql`select placement.item_id from (${receivedFolderPlacements(receiverUserId, attachmentId, since)}) placement`;
}

function receivedFolderPlacements(
    receiverUserId: string,
    attachmentId?: string,
    since?: Date,
) {
    return sql`select ${recordingFolderAssignments.itemId} as item_id, ${recordingFolders.id} as source_folder_id from (
        select ${recordingFolders.id} from ${recordingFolders}
        where ${recordingFolders.userId} = ${receiverUserId}
            and ${recordingFolders.kind} = 'custom'
        union
        select ${recordingFolders.id} from ${folderShares}
        inner join ${recordingFolders} on ${recordingFolders.id} = ${folderShares.folderId}
            and ${recordingFolders.userId} = ${folderShares.userId}
        inner join ${users} on ${users.id} = ${folderShares.receiverUserId}
        where ${folderShares.receiverUserId} = ${receiverUserId}
            and ${folderShares.state} = 'accepted'
            and ${activeShareRecipientCondition()}
            and ${recordingFolders.kind} = 'custom'
    ) eligible_folders
        inner join ${recordingFolderAssignments} on ${recordingFolderAssignments.folderId} = eligible_folders.id
        inner join ${recordingFolders} on ${recordingFolders.id} = eligible_folders.id
        inner join ${chatterItems} on ${chatterItems.id} = ${recordingFolderAssignments.itemId}
            and ${chatterItems.userId} = ${recordingFolderAssignments.userId}
        where ${folderParticipantCondition(recordingFolders.userId, chatterItems.userId, recordingFolders.id)}
            and ${chatterItems.userId} <> ${receiverUserId}
            and ${recordingFolders.kind} = 'custom'
            ${
                attachmentId
                    ? sql`and exists (select 1 from ${receivedFolderAttachments}
                inner join ${folderShares} on ${folderShares.id} = ${receivedFolderAttachments.shareId}
                where ${receivedFolderAttachments.id} = ${attachmentId}
                  and ${receivedFolderAttachments.userId} = ${receiverUserId}
                  and ${folderShares.receiverUserId} = ${receiverUserId}
                  and ${folderShares.folderId} = ${recordingFolders.id}
                  and ${folderShares.state} = 'accepted')`
                    : sql``
            }
            ${
                since
                    ? sql`and (${recordingFolderAssignments.createdAt} > ${since.toISOString()}::timestamp
                or exists (select 1 from ${folderShares} where ${folderShares.folderId} = ${recordingFolders.id}
                    and ${folderShares.receiverUserId} = ${receiverUserId} and ${folderShares.state} = 'accepted'
                    and ${folderShares.respondedAt} > ${since.toISOString()}::timestamp))`
                    : sql``
            }`;
}

/** Only folders through which this receiver currently reads the requested items. */
export async function queryVisibleItemFolders(
    executor: Pick<typeof db, "execute">,
    receiverUserId: string,
    itemIds: string[],
) {
    if (!isOrgScopeVisible() || !itemIds.length) return [];
    const rows = await executor.execute<{
        item_id: string;
        id: string;
        name: string;
    }>(sql`select placement.item_id,
        case when ${recordingFolders.userId} = ${receiverUserId}
            then ${recordingFolders.id} else ${receivedFolderAttachments.id} end as id,
        case when ${recordingFolders.userId} = ${receiverUserId}
            then ${recordingFolders.name} else ${receivedFolderAttachments.name} end as name
        from (${receivedFolderPlacements(receiverUserId)}) placement
        inner join ${recordingFolders} on ${recordingFolders.id} = placement.source_folder_id
        left join ${folderShares} on ${folderShares.folderId} = placement.source_folder_id
            and ${folderShares.userId} = ${recordingFolders.userId}
            and ${folderShares.receiverUserId} = ${receiverUserId} and ${folderShares.state} = 'accepted'
        left join ${receivedFolderAttachments} on ${receivedFolderAttachments.shareId} = ${folderShares.id}
            and ${receivedFolderAttachments.userId} = ${receiverUserId}
        where placement.item_id in (${sql.join(
            itemIds.map((id) => sql`${id}`),
            sql`, `,
        )})
            and (${recordingFolders.userId} = ${receiverUserId} or ${receivedFolderAttachments.id} is not null)
        order by id`);
    return [...rows];
}

/** Whether an owner's item has a current direct or direct-folder person invitation. */
export function outgoingItemShareCondition(ownerUserId: string) {
    if (!isOrgScopeVisible()) return sql<boolean>`false`;
    return sql<boolean>`${chatterItems.id} in (
        select ${itemShares.itemId} from ${itemShares}
        where ${itemShares.userId} = ${ownerUserId}
            and ${itemShares.state} in ('pending', 'accepted')
        union all
        select audience.item_id from (${ownerItemFolderAudienceRows(ownerUserId)}) audience
    )`;
}

/** Items with active outgoing invitations, for the owner's library markers. */
export async function listOutgoingSharedItemIds(ownerUserId: string) {
    if (!isOrgScopeVisible()) return new Set<string>();
    const rows = await db
        .select({ id: chatterItems.id })
        .from(chatterItems)
        .where(
            and(
                eq(chatterItems.userId, ownerUserId),
                isNull(chatterItems.deletedAt),
                outgoingItemShareCondition(ownerUserId),
            ),
        );
    return new Set(rows.map((row) => row.id));
}

/** Commit a content-free refresh for accepted folder receivers after placement changes. */
export async function notifyFolderReceiversInTx(
    tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
    ownerUserId: string,
    itemId: string,
    folderId?: string,
): Promise<void> {
    await notifyReceiversInTx(
        tx,
        ownerUserId,
        sql`select ${itemId}::text as id`,
        folderId,
        false,
    );
}

/** Invalidate received panes for one changed item or the selected items in an account cascade. */
export async function notifyItemReceiversInTx(
    tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
    ownerUserId: string,
    items: SQL | string,
) {
    await notifyReceiversInTx(
        tx,
        ownerUserId,
        typeof items === "string" ? sql`select ${items}::text as id` : items,
        undefined,
        true,
    );
}

/**
 * Tell the owner and everybody who reads an unpublished item that its content changed. Only for people
 * who keep their access: a former reader may not learn the id.
 */
export async function notifyItemReaders(
    itemId: string,
    origin?: string,
): Promise<void> {
    const event = {
        type: "item",
        recordingId: itemId,
        ...(origin ? { origin } : {}),
    };
    await db.transaction(async (tx) => {
        const [item] = await tx
            .select({ userId: chatterItems.userId })
            .from(chatterItems)
            .where(
                and(
                    eq(chatterItems.id, itemId),
                    isNull(chatterItems.deletedAt),
                ),
            )
            .limit(1);
        if (!item) return;
        await tx.execute(
            sql`select ${personalNotification(event, sql`${item.userId}::text`)}`,
        );
        await notifyReceiversInTx(
            tx,
            item.userId,
            sql`select ${itemId}::text as id`,
            undefined,
            true,
            event,
        );
    });
}

async function notifyReceiversInTx(
    tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
    ownerUserId: string,
    items: SQL,
    folderId: string | undefined,
    includeDirect: boolean,
    event: object = { type: "share" },
) {
    if (!isOrgScopeVisible()) return;
    const restricted = await tx
        .selectDistinct({ folderId: recordingFolderAssignments.folderId })
        .from(recordingFolderAssignments)
        .innerJoin(
            recordingFolders,
            eq(recordingFolders.id, recordingFolderAssignments.folderId),
        )
        .where(
            and(
                sql`${recordingFolderAssignments.itemId} in (${items})`,
                eq(recordingFolderAssignments.userId, ownerUserId),
                or(
                    eq(recordingFolderAssignments.withheld, true),
                    isNotNull(recordingFolders.restrictedAt),
                ),
                folderId
                    ? eq(recordingFolderAssignments.folderId, folderId)
                    : undefined,
            ),
        );
    await notifyRestrictedAudienceInTx(
        tx,
        restricted.map(({ folderId }) => folderId),
        event,
    );
    await tx.execute(sql`with affected_items as (${items}), eligible_folders as (
        select ${recordingFolders.id}, ${recordingFolders.userId} from ${recordingFolderAssignments}
        inner join ${recordingFolders} on ${recordingFolders.id} = ${recordingFolderAssignments.folderId}
        inner join ${chatterItems} on ${chatterItems.id} = ${recordingFolderAssignments.itemId}
            and ${chatterItems.userId} = ${recordingFolderAssignments.userId}
        where ${recordingFolderAssignments.userId} = ${ownerUserId}
          and ${recordingFolderAssignments.itemId} in (select id from affected_items)
          and ${folderParticipantCondition(recordingFolders.userId, recordingFolderAssignments.userId, recordingFolders.id)}
          and ${recordingFolders.kind} = 'custom'
          ${folderId ? sql`and ${recordingFolders.id} = ${folderId}` : sql``}
    ), recipients as (
        select user_id as id from eligible_folders
        union
        select ${folderShares.receiverUserId} as id from eligible_folders
        inner join ${folderShares} on ${folderShares.folderId} = eligible_folders.id
            and ${folderShares.userId} = eligible_folders.user_id
        inner join ${users} on ${users.id} = ${folderShares.receiverUserId}
        where ${folderShares.state} = 'accepted' and ${activeShareRecipientCondition()}
        ${
            includeDirect
                ? sql`union
        select ${itemShares.receiverUserId} as id from ${itemShares}
        inner join ${users} on ${users.id} = ${itemShares.receiverUserId}
        where ${itemShares.userId} = ${ownerUserId}
          and ${itemShares.itemId} in (select id from affected_items)
          and ${itemShares.state} = 'accepted' and ${activeShareRecipientCondition()}`
                : sql``
        }
    )
    select ${personalNotification(event, sql`recipients.id`)}
    from recipients where recipients.id <> ${ownerUserId}`);
}
