import { type AnyColumn, and, inArray, not, sql } from "drizzle-orm";
import type { db } from "@/db";
import { bumpAgendaIfPresentInTx } from "@/db/queries/agenda-events";
import type { AgendaRef } from "@/db/queries/agenda-source-locks";
import {
    ANY_TASK_ITEM,
    type TaskViewer,
    taskVisible,
} from "@/db/queries/task-visibility";
import {
    agendaPoints,
    agendaSuggestions,
    chatterItems,
    recordingTasks,
} from "@/db/schema";
import { sharedItemCondition } from "@/lib/sharing/shared";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const deletedTaskOwnerIds = sql`coalesce(${agendaPoints.sources}->'deletedTaskOwnerIds', '[]'::jsonb)`;

/**
 * Existing sources must be visible. A deleted source hides the point from
 * everyone but its owner when it was recorded as private on deletion
 * (`withholdDeletedTaskPointsInTx`); other missing references do not hide it.
 */
export function agendaPointTaskSourcesVisible(
    viewer: TaskViewer,
    publishedOrgId?: string,
) {
    const ownerIds = publishedOrgId || viewer.isOrg ? [] : [viewer.userId];
    return sql`(${deletedTaskOwnerIds} <@ ${JSON.stringify(ownerIds)}::jsonb and not exists (
        select 1 from jsonb_array_elements_text(${agendaPoints.sources}->'taskIds') source(task_id)
        inner join ${recordingTasks} on ${recordingTasks.id} = source.task_id
        left join ${chatterItems} on ${chatterItems.id} = ${recordingTasks.itemId}
        where (${recordingTasks.status} <> 'proposed'
            and ${chatterItems.deletedAt} is null
            and (${chatterItems.id} is null or ${chatterItems.kind} in ('audio', 'mail'))
            and ${
                publishedOrgId
                    ? sharedItemCondition(publishedOrgId, chatterItems.id, true)
                    : taskVisible(viewer, ANY_TASK_ITEM, true)
            }) is not true
    ))`;
}

/** Existing source items must be published. Missing historical references do not hide a point. */
export function agendaPointItemSourcesPublished(orgUserId: string) {
    return sql`not exists (
        select 1 from jsonb_array_elements_text(${agendaPoints.sources}->'itemIds') source(item_id)
        inner join ${chatterItems} on ${chatterItems.id} = source.item_id
        where (${chatterItems.deletedAt} is null
            and ${sharedItemCondition(orgUserId, chatterItems.id, true)}) is not true
    )`;
}

/** Preserve a merged task's provenance in points and suggestion metadata. */
export async function moveAgendaTaskSourcesInTx(
    tx: Tx,
    sourceId: string,
    targetId: string,
    locked: readonly AgendaRef[],
) {
    if (!locked.length) return;
    const agendaIds = locked.map(({ id }) => id);
    const affected = new Map<string, AgendaRef>();
    for (const table of [agendaPoints, agendaSuggestions]) {
        const rows = await tx.execute<{
            agenda_id: string;
            user_id: string;
        }>(sql`
            update ${table}
            set sources = jsonb_set(${table.sources}, '{taskIds}', (
                select jsonb_agg(task_id order by first_position) from (
                    select case when task_id = ${sourceId} then ${targetId} else task_id end as task_id,
                        min(position) as first_position
                    from jsonb_array_elements_text(${table.sources}->'taskIds') with ordinality source(task_id, position)
                    group by 1
                ) rewritten
            ))
            where ${and(inArray(table.agendaId, agendaIds), sql`${table.sources}->'taskIds' ? ${sourceId}`)}
            returning ${table.agendaId}, ${table.userId}
        `);
        for (const row of rows)
            affected.set(row.agenda_id, {
                id: row.agenda_id,
                userId: row.user_id,
            });
    }
    await bumpAgendasInTx(tx, affected);
}

/** SQL: the whole Organization sees the item's tasks, so deleting them hides nothing. */
export function publishedToOrganization(
    orgUserId: string | null,
    itemId: AnyColumn,
) {
    return orgUserId
        ? sharedItemCondition(orgUserId, itemId, true)
        : sql`false`;
}

/**
 * Keep points citing just deleted tasks hidden from people who could not see
 * those tasks. Call while the tasks' items and folder placements still exist,
 * with the citing agendas locked before the tasks were.
 */
export async function withholdDeletedTaskPointsInTx(
    tx: Tx,
    orgUserId: string | null,
    tasks: readonly { id: string; userId: string; itemId: string | null }[],
) {
    if (!tasks.length) return;
    const itemIds = [
        ...new Set(tasks.flatMap(({ itemId }) => (itemId ? [itemId] : []))),
    ];
    const published = new Set(
        itemIds.length
            ? (
                  await tx
                      .select({ id: chatterItems.id })
                      .from(chatterItems)
                      .where(
                          and(
                              inArray(chatterItems.id, itemIds),
                              publishedToOrganization(
                                  orgUserId,
                                  chatterItems.id,
                              ),
                          ),
                      )
              ).map(({ id }) => id)
            : [],
    );
    const idsByOwner = new Map<string, string[]>();
    for (const task of tasks) {
        if (task.itemId && published.has(task.itemId)) continue;
        const ids = idsByOwner.get(task.userId) ?? [];
        ids.push(task.id);
        idsByOwner.set(task.userId, ids);
    }
    const affected = new Map<string, AgendaRef>();
    for (const [ownerId, taskIds] of idsByOwner) {
        const rows = await tx
            .update(agendaPoints)
            .set({
                sources: sql`jsonb_set(${agendaPoints.sources}, '{deletedTaskOwnerIds}', ${deletedTaskOwnerIds} || ${JSON.stringify([ownerId])}::jsonb)`,
            })
            .where(
                and(
                    sql`${agendaPoints.sources}->'taskIds' ?| ${sql.param(taskIds)}::text[]`,
                    not(sql`${deletedTaskOwnerIds} ? ${ownerId}`),
                ),
            )
            .returning({
                id: agendaPoints.agendaId,
                userId: agendaPoints.userId,
            });
        for (const row of rows) affected.set(row.id, row);
    }
    await bumpAgendasInTx(tx, affected);
}

async function bumpAgendasInTx(
    tx: Tx,
    affected: ReadonlyMap<string, AgendaRef>,
) {
    for (const [, agenda] of [...affected].sort(([a], [b]) => (a < b ? -1 : 1)))
        await bumpAgendaIfPresentInTx(tx, agenda);
}
