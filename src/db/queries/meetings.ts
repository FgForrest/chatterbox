import {
    type AnyColumn,
    and,
    asc,
    eq,
    inArray,
    isNotNull,
    isNull,
    or,
    type SQL,
    sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/db";
import { agendaPointTaskSourcesVisible } from "@/db/queries/agenda-task-sources";
import {
    receivedItemCondition,
    receivedThroughFolderCondition,
} from "@/db/queries/item-shares";
import { meetingFolderVisibility } from "@/db/queries/meeting-folder-visibility";
import { receivedMeetingCondition } from "@/db/queries/meeting-shares";
import {
    placementVisibleCondition,
    restrictedItemCondition,
} from "@/db/queries/restricted-folders";
import { taskVisible } from "@/db/queries/task-visibility";
import {
    agendaPoints,
    agendaTasks,
    chatterItems,
    folderShares,
    itemShares,
    meetingAgendas,
    receivedFolderAttachments,
    recordingFolderAssignments,
    recordingFolders,
    recordingTasks,
    users,
} from "@/db/schema";
import { userCuratesOrganizationNow } from "@/lib/authz/curator";
import { lookupHash } from "@/lib/knowledge/lookup-hash";
import { sharedItemCondition } from "@/lib/sharing/shared";

export { meetingFolders } from "@/db/queries/meeting-folders";

export type MeetingTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type MeetingExecutor = Pick<
    typeof db,
    "select" | "update" | "insert" | "delete" | "execute"
>;

function publishedItemCondition(
    orgUserId: string | null,
    itemId: AnyColumn = chatterItems.id,
) {
    return orgUserId ? sharedItemCondition(orgUserId, itemId) : sql`false`;
}

/** Visibility of an agenda retained after its recording became the primary item. */
export function originalMeetingVisibility(
    userId: string,
    orgUserId: string | null,
    isCurator: boolean,
    organizationOnly: boolean | undefined,
    item: Record<"id" | "userId", AnyColumn> = chatterItems,
) {
    if (organizationOnly) return publishedItemCondition(orgUserId, item.id);
    return or(
        eq(item.userId, userId),
        receivedThroughFolderCondition(userId, item.id),
        restrictedItemCondition({ userId, isCurator }, item.id),
        receivedMeetingCondition(userId, item.id),
        orgUserId ? sharedItemCondition(orgUserId, item.id) : undefined,
    );
}

/** Item visibility for both standalone meetings and agendas absorbed by recordings. */
export function meetingVisibility(
    userId: string,
    orgUserId: string | null,
    item: Record<
        "id" | "userId" | "kind" | "deletedAt",
        AnyColumn
    > = chatterItems,
    isCurator = false,
    organizationOnly = false,
): SQL {
    if (organizationOnly)
        return and(
            isNull(item.deletedAt),
            publishedItemCondition(orgUserId, item.id),
        ) as SQL;
    return and(
        isNull(item.deletedAt),
        or(
            eq(item.userId, userId),
            restrictedItemCondition({ userId, isCurator }, item.id),
            or(
                and(
                    eq(item.kind, "meeting"),
                    or(
                        receivedThroughFolderCondition(userId, item.id),
                        receivedMeetingCondition(userId, item.id),
                    ),
                ),
                and(
                    inArray(item.kind, ["audio", "mail"]),
                    receivedItemCondition(userId, item.id, isCurator),
                ),
            ),
            orgUserId ? sharedItemCondition(orgUserId, item.id) : undefined,
        ),
    ) as SQL;
}

/** Read an agenda only through the caller's currently visible item. */
export async function findMeeting(
    userId: string,
    orgUserId: string | null,
    id: string,
    ...[
        executor = db,
        lock = false,
        isCurator = false,
        organizationOnly = false,
    ]:
        | [
              executor?: undefined,
              lock?: boolean,
              isCurator?: boolean,
              organizationOnly?: boolean,
          ]
        | [
              executor: MeetingExecutor,
              lock: boolean | undefined,
              isCurator: boolean,
              organizationOnly?: boolean,
          ]
) {
    const query = executor
        .select({ agenda: meetingAgendas, item: chatterItems })
        .from(meetingAgendas)
        .innerJoin(
            chatterItems,
            eq(
                chatterItems.id,
                sql`coalesce(${meetingAgendas.recordingItemId}, ${meetingAgendas.meetingItemId})`,
            ),
        )
        .where(
            and(
                or(
                    eq(meetingAgendas.id, id),
                    eq(meetingAgendas.meetingItemId, id),
                    eq(meetingAgendas.recordingItemId, id),
                ),
                meetingVisibility(
                    userId,
                    orgUserId,
                    chatterItems,
                    isCurator,
                    organizationOnly,
                ),
            ),
        )
        .limit(1);
    const [row] = await (lock
        ? query.for("update", { of: meetingAgendas })
        : query);
    if (row) return { ...row, recordingVisible: !!row.agenda.recordingItemId };
    const fallback = executor
        .select({ agenda: meetingAgendas, item: chatterItems })
        .from(meetingAgendas)
        .innerJoin(
            chatterItems,
            eq(chatterItems.id, meetingAgendas.meetingItemId),
        )
        .where(
            and(
                or(
                    eq(meetingAgendas.id, id),
                    eq(meetingAgendas.meetingItemId, id),
                ),
                isNotNull(meetingAgendas.recordingItemId),
                eq(chatterItems.kind, "meeting"),
                originalMeetingVisibility(
                    userId,
                    orgUserId,
                    isCurator,
                    organizationOnly,
                ),
            ),
        )
        .limit(1);
    const [original] = await (lock
        ? fallback.for("update", { of: meetingAgendas })
        : fallback);
    return original ? { ...original, recordingVisible: false } : null;
}

interface MeetingListInput {
    emailHash?: string;
    includeCounts?: boolean;
    ids?: string[];
    folderId?: string;
    overlapWith?: { start: Date; end: Date };
    from?: Date;
    to?: Date;
    calendarEventId?: string;
    includePast?: boolean;
    includeAbsorbed?: boolean;
    excludeAbsorbed?: boolean;
    limit?: number;
    isCurator?: boolean;
    organizationOnly?: boolean;
    includeCalendarSnapshot?: boolean;
    includeCalendarIds?: boolean;
}

/** Visible standalone agendas, bounded for polling, calendar annotation and recorder reminders. */
export async function listMeetingRows(
    userId: string,
    orgUserId: string | null,
    ...[input = {}, executor = db]:
        | [input?: MeetingListInput, executor?: undefined]
        | [
              input: MeetingListInput & { isCurator: boolean },
              executor: MeetingExecutor,
          ]
) {
    const isCurator =
        input.isCurator ?? (await userCuratesOrganizationNow(userId));
    function visibility(
        item: Parameters<typeof meetingVisibility>[2] = chatterItems,
    ) {
        return meetingVisibility(
            userId,
            orgUserId,
            item,
            isCurator,
            input.organizationOnly,
        );
    }
    const taskItem = alias(chatterItems, "agenda_task_item");
    const attachedItem = alias(chatterItems, "list_attached_item");
    const recordingVisible = sql`exists (select 1 from ${chatterItems} list_attached_item
        where ${attachedItem.id} = ${meetingAgendas.recordingItemId}
          and ${visibility(attachedItem)})`;
    const visibleOriginalAbsorbed = and(
        isNotNull(meetingAgendas.recordingItemId),
        eq(chatterItems.kind, "meeting"),
        originalMeetingVisibility(
            userId,
            orgUserId,
            isCurator,
            input.organizationOnly,
        ),
        sql`not (${recordingVisible})`,
    );
    let absorbedFilter: SQL | undefined;
    if (input.excludeAbsorbed)
        absorbedFilter = isNull(meetingAgendas.recordingItemId);
    else if (!input.includeAbsorbed)
        absorbedFilter = or(
            isNull(meetingAgendas.recordingItemId),
            visibleOriginalAbsorbed,
        );
    const [taskAccount] =
        input.emailHash !== undefined ||
        input.includeCounts === false ||
        input.organizationOnly ||
        !orgUserId ||
        userId === orgUserId
            ? []
            : await executor
                  .select({ email: users.email })
                  .from(users)
                  .where(eq(users.id, userId));
    const taskViewer = {
        userId,
        orgUserId,
        isOrg: userId === orgUserId,
        isCurator,
        emailHash:
            input.emailHash ??
            (taskAccount ? lookupHash(taskAccount.email) : ""),
        includeReceived: true,
    };
    const includeCalendarIds = input.includeCalendarIds !== false;
    const taskPublicationFilter = input.organizationOnly
        ? publishedItemCondition(orgUserId, taskItem.id)
        : sql`true`;
    return executor
        .select({
            agenda: {
                id: meetingAgendas.id,
                userId: meetingAgendas.userId,
                meetingItemId: meetingAgendas.meetingItemId,
                recordingItemId: meetingAgendas.recordingItemId,
                plannedStart: meetingAgendas.plannedStart,
                plannedEnd: meetingAgendas.plannedEnd,
                timeSet: meetingAgendas.timeSet,
                createdAt: meetingAgendas.createdAt,
                state: meetingAgendas.state,
                liveStartedAt: meetingAgendas.liveStartedAt,
                calendarEventId: includeCalendarIds
                    ? meetingAgendas.calendarEventId
                    : sql<null>`null`,
                calendarSeriesId: includeCalendarIds
                    ? meetingAgendas.calendarSeriesId
                    : sql<null>`null`,
                calendarSnapshot: input.includeCalendarSnapshot
                    ? meetingAgendas.calendarSnapshot
                    : sql<null>`null`,
                calendarRefreshedAt: input.includeCalendarSnapshot
                    ? meetingAgendas.calendarRefreshedAt
                    : sql<null>`null`,
                version: meetingAgendas.version,
            },
            item: { title: chatterItems.title },
            authorName: users.name,
            counts: {
                points:
                    input.includeCounts === false
                        ? sql<number>`0`
                        : sql<number>`(select count(*)::int from ${agendaPoints} where ${agendaPoints.agendaId} = ${meetingAgendas.id} and ${agendaPoints.userId} = ${meetingAgendas.userId} and ${agendaPoints.parentId} is null and ${agendaPointTaskSourcesVisible(input.organizationOnly ? { ...taskViewer, isOrg: true, includeReceived: false } : taskViewer)})`,
                tasks:
                    input.includeCounts === false
                        ? sql<number>`0`
                        : sql<number>`(select count(*)::int from ${agendaTasks}
                    inner join ${recordingTasks} on ${recordingTasks.id} = ${agendaTasks.taskId}
                    left join ${chatterItems} as agenda_task_item on ${taskItem.id} = ${recordingTasks.itemId}
                    where ${agendaTasks.agendaId} = ${meetingAgendas.id} and ${agendaTasks.userId} = ${meetingAgendas.userId}
                      and ${agendaTasks.removedAt} is null and ${recordingTasks.status} <> 'proposed'
                      and ${taskItem.deletedAt} is null and (${taskItem.id} is null or ${taskItem.kind} in ('audio', 'mail'))
                      and ${taskVisible(taskViewer, taskItem, true)} and ${taskPublicationFilter})`,
            },
        })
        .from(meetingAgendas)
        .innerJoin(users, eq(users.id, meetingAgendas.userId))
        .innerJoin(
            chatterItems,
            eq(
                chatterItems.id,
                input.includeAbsorbed
                    ? sql`case when ${recordingVisible} then ${meetingAgendas.recordingItemId} else ${meetingAgendas.meetingItemId} end`
                    : meetingAgendas.meetingItemId,
            ),
        )
        .where(
            and(
                or(visibility(), visibleOriginalAbsorbed),
                absorbedFilter,
                input.ids ? inArray(meetingAgendas.id, input.ids) : undefined,
                input.folderId
                    ? sql`(exists (select 1 from ${recordingFolderAssignments}
                        inner join ${recordingFolders} on ${recordingFolders.id} = ${recordingFolderAssignments.folderId}
                        where ${recordingFolderAssignments.itemId} = ${chatterItems.id}
                        and ${
                            input.organizationOnly
                                ? and(
                                      orgUserId
                                          ? eq(
                                                recordingFolders.userId,
                                                orgUserId,
                                            )
                                          : sql`false`,
                                      isNull(recordingFolders.restrictedAt),
                                      eq(
                                          recordingFolderAssignments.withheld,
                                          false,
                                      ),
                                  )
                                : and(
                                      meetingFolderVisibility(
                                          userId,
                                          orgUserId,
                                          isCurator,
                                      ),
                                      placementVisibleCondition({
                                          userId,
                                          isCurator,
                                      }),
                                  )
                        } and (${recordingFolderAssignments.folderId} = ${input.folderId}
                        or ${recordingFolderAssignments.folderId} in (select ${folderShares.folderId} from ${receivedFolderAttachments}
                            inner join ${folderShares} on ${folderShares.id} = ${receivedFolderAttachments.shareId}
                            where ${receivedFolderAttachments.id} = ${input.folderId} and ${receivedFolderAttachments.userId} = ${userId}
                              and ${folderShares.receiverUserId} = ${userId} and ${folderShares.state} = 'accepted')))
                        or (${input.organizationOnly ? sql`false` : receivedMeetingCondition(userId)} and exists (select 1 from ${itemShares} filing
                            where filing.item_id = ${chatterItems.id} and filing.receiver_user_id = ${userId}
                            and filing.state = 'accepted' and filing.filing_folder_id = ${input.folderId})))`
                    : undefined,
                input.overlapWith
                    ? sql`${meetingAgendas.plannedStart} < ${input.overlapWith.end.toISOString()}::timestamp and coalesce(${meetingAgendas.plannedEnd}, ${meetingAgendas.plannedStart} + interval '2 hours') > ${input.overlapWith.start.toISOString()}::timestamp`
                    : undefined,
                input.from
                    ? sql`${meetingAgendas.plannedStart} >= ${input.from.toISOString()}::timestamp`
                    : undefined,
                input.to
                    ? sql`${meetingAgendas.plannedStart} < ${input.to.toISOString()}::timestamp`
                    : undefined,
                input.calendarEventId
                    ? eq(meetingAgendas.calendarEventId, input.calendarEventId)
                    : undefined,
                input.includePast
                    ? undefined
                    : or(
                          eq(meetingAgendas.state, "held"),
                          sql`${meetingAgendas.plannedStart} >= now()`,
                          eq(meetingAgendas.timeSet, false),
                      ),
            ),
        )
        .orderBy(
            sql`case when ${meetingAgendas.userId} = ${userId} then 0 else 1 end`,
            sql`case when ${meetingAgendas.plannedStart} >= now() or not ${meetingAgendas.timeSet} then 0 else 1 end`,
            sql`case when ${meetingAgendas.plannedStart} >= now() then ${meetingAgendas.plannedStart} end asc`,
            sql`case when ${meetingAgendas.plannedStart} < now() then ${meetingAgendas.plannedStart} end desc`,
            asc(meetingAgendas.id),
        )
        .limit(input.limit ?? 500);
}

/** Serialize event creation across processes before checking visible duplicates. */
export async function lockMeetingEvent(tx: MeetingTx, eventId: string) {
    await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`meeting-event:${eventId}`}, 0))`,
    );
}

/** Atomically mark overdue meetings held, claiming bounded batches across processes. */
export async function holdOverdueMeetings(
    limit: number,
    at = new Date(),
): Promise<number> {
    const rows = await db.execute(sql`
        with due as (
            select a.id from meeting_agendas a
            inner join chatter_items i on i.id = a.meeting_item_id and i.user_id = a.user_id
            where a.recording_item_id is null and a.state <> 'held' and a.time_set
              and i.deleted_at is null
              and coalesce(a.planned_end, a.planned_start + interval '2 hours') < ${at.toISOString()}::timestamp - interval '12 hours'
            order by a.planned_start, a.id limit ${limit} for update of a skip locked
        )
        update meeting_agendas a set state = 'held', live_ended_at = coalesce(a.live_ended_at, ${at.toISOString()}::timestamp),
            version = a.version + 1, updated_at = ${at.toISOString()}::timestamp
        from due where a.id = due.id returning a.id
    `);
    return rows.length;
}
