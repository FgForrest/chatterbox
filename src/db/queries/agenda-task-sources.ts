import { and, inArray, sql } from "drizzle-orm";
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

/** Missing historical references do not hide a point. Existing sources must be visible. */
export function agendaPointTaskSourcesVisible(
    viewer: TaskViewer,
    publishedOrgId?: string,
) {
    return sql`not exists (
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
    )`;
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
    const affected = new Map<string, { id: string; userId: string }>();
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
    for (const id of [...affected.keys()].sort()) {
        const agenda = affected.get(id);
        if (agenda) await bumpAgendaIfPresentInTx(tx, agenda);
    }
}
