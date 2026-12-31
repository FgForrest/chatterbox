import { and, eq, inArray, not, or, sql } from "drizzle-orm";
import type { db } from "@/db";
import { bumpAgendaIfPresentInTx } from "@/db/queries/agenda-events";
import {
    agendaTaskReferences,
    assertTaskSourceAgendasLocked,
    readTaskSourceAgendas,
} from "@/db/queries/agenda-source-locks";
import { publishedToOrganization } from "@/db/queries/agenda-task-sources";
import {
    agendaPoints,
    agendaSuggestions,
    agendaTasks,
    agendaTextDocs,
    meetingAgendas,
    recordingTasks,
} from "@/db/schema";
import { pointSiblings } from "@/lib/meetings/point-order";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Point = Pick<
    typeof agendaPoints.$inferSelect,
    "id" | "parentId" | "position" | "groupKey" | "sources"
>;

/**
 * Before an account deletion cascades to its tasks, remove what other people's
 * agendas derived from the tasks the whole Organization did not see, including
 * points only this account still saw after an earlier deletion.
 */
export async function removeAccountAgendaTaskSourcesInTx(
    tx: Tx,
    userId: string,
    orgUserId: string | null,
) {
    const ownedDeletedTask = sql`${agendaPoints.sources}->'deletedTaskOwnerIds' ? ${userId}`;
    const ownTasks = tx
        .select({ id: recordingTasks.id })
        .from(recordingTasks)
        .where(
            and(
                eq(recordingTasks.userId, userId),
                not(publishedToOrganization(orgUserId, recordingTasks.itemId)),
            ),
        )
        .orderBy(recordingTasks.id);
    const initialIds = (await ownTasks).map(({ id }) => id);
    const agendaCondition = (ids: string[]) =>
        or(
            eq(meetingAgendas.userId, userId),
            ids.length ? agendaTaskReferences(tx, ids) : undefined,
            inArray(
                meetingAgendas.id,
                tx
                    .select({ id: agendaPoints.agendaId })
                    .from(agendaPoints)
                    .where(ownedDeletedTask),
            ),
        );
    const locked = await readTaskSourceAgendas(
        tx,
        agendaCondition(initialIds),
        true,
    );
    const taskIds = (await ownTasks.for("update")).map(({ id }) => id);
    const current = await readTaskSourceAgendas(
        tx,
        agendaCondition(taskIds),
        false,
    );
    assertTaskSourceAgendasLocked(current, locked);
    const removedTasks = new Set(taskIds);
    for (const agenda of current) {
        if (agenda.userId === userId) continue;
        const pointScope = and(
            eq(agendaPoints.agendaId, agenda.id),
            eq(agendaPoints.userId, agenda.userId),
        );
        const points: Point[] = await tx
            .select({
                id: agendaPoints.id,
                parentId: agendaPoints.parentId,
                position: agendaPoints.position,
                groupKey: agendaPoints.groupKey,
                sources: agendaPoints.sources,
            })
            .from(agendaPoints)
            .where(pointScope);
        const removed = points.filter(
            ({ sources }) =>
                sources?.taskIds.some((id) => removedTasks.has(id)) ||
                sources?.deletedTaskOwnerIds?.includes(userId),
        );
        const removedIds = removed.map(({ id }) => id);
        if (removedIds.length) {
            for (const point of promotedSiblings(points, removed)) {
                await tx
                    .update(agendaPoints)
                    .set({
                        parentId: point.parentId,
                        position: point.position,
                        groupKey: point.groupKey,
                        version: sql`${agendaPoints.version} + 1`,
                        updatedAt: new Date(),
                    })
                    .where(and(pointScope, eq(agendaPoints.id, point.id)));
            }
            await tx.delete(agendaTextDocs).where(
                and(
                    eq(agendaTextDocs.agendaId, agenda.id),
                    eq(agendaTextDocs.userId, agenda.userId),
                    inArray(
                        agendaTextDocs.field,
                        removedIds.flatMap((id) => [
                            `point:${id}:text`,
                            `point:${id}:note`,
                        ]),
                    ),
                ),
            );
            await tx
                .delete(agendaPoints)
                .where(and(pointScope, inArray(agendaPoints.id, removedIds)));
        }
        const suggestions = await tx
            .delete(agendaSuggestions)
            .where(
                and(
                    eq(agendaSuggestions.agendaId, agenda.id),
                    eq(agendaSuggestions.userId, agenda.userId),
                    sql`${agendaSuggestions.sources}->'taskIds' ?| ${sql.param(taskIds)}::text[]`,
                ),
            )
            .returning({ id: agendaSuggestions.id });
        const [linked] = await tx
            .select({ id: agendaTasks.taskId })
            .from(agendaTasks)
            .where(
                and(
                    eq(agendaTasks.agendaId, agenda.id),
                    eq(agendaTasks.userId, agenda.userId),
                    inArray(agendaTasks.taskId, taskIds),
                ),
            )
            .limit(1);
        if (removedIds.length || suggestions.length || linked)
            await bumpAgendaIfPresentInTx(tx, agenda);
    }
}

function promotedSiblings(points: Point[], removed: Point[]) {
    const removedIds = new Set(removed.map(({ id }) => id));
    const parents = new Set(
        removed
            .map(({ parentId }) => parentId)
            .filter((id) => id === null || !removedIds.has(id)),
    );
    const expand = (parentId: string | null): Point[] =>
        pointSiblings(points, parentId).flatMap((point) =>
            removedIds.has(point.id) ? expand(point.id) : [point],
        );
    return [...parents].flatMap((parentId) =>
        expand(parentId).flatMap((point, position) => {
            if (point.parentId === parentId && point.position === position)
                return [];
            return [
                {
                    ...point,
                    parentId,
                    position,
                    groupKey:
                        point.parentId === parentId ? point.groupKey : null,
                },
            ];
        }),
    );
}
