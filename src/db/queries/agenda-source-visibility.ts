import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { db } from "@/db";
import {
    meetingVisibility,
    originalMeetingVisibility,
} from "@/db/queries/meetings";
import { agendaInputItemCondition } from "@/db/queries/restricted-agenda-sources";
import {
    ANY_TASK_ITEM,
    type TaskViewer,
    taskVisible,
} from "@/db/queries/task-visibility";
import {
    type agendaPoints,
    chatterItems,
    meetingAgendas,
    recordingTasks,
} from "@/db/schema";

type AgendaSources = typeof agendaPoints.$inferSelect.sources;
type VisibleIds = Pick<ReadonlySet<string>, "has">;

/** Derived agenda text is visible only while every recorded source is visible. */
export function hasVisibleAgendaSources(
    sources: AgendaSources,
    visibleItems: VisibleIds,
    visibleTasks: VisibleIds,
) {
    return (
        (sources?.itemIds ?? []).every((id) => visibleItems.has(id)) &&
        (sources?.taskIds ?? []).every((id) => visibleTasks.has(id))
    );
}

/** A prior agenda remains a source when the caller can still read its absorbed plan. */
export function agendaSourceItemVisibility(
    userId: string,
    orgUserId: string | null,
    isCurator: boolean,
    organizationOnly = false,
) {
    return or(
        meetingVisibility(
            userId,
            orgUserId,
            chatterItems,
            isCurator,
            organizationOnly,
        ),
        and(
            eq(chatterItems.kind, "meeting"),
            originalMeetingVisibility(
                userId,
                orgUserId,
                isCurator,
                organizationOnly,
            ),
            sql`exists (
                select 1 from ${meetingAgendas}
                where ${meetingAgendas.meetingItemId} = ${chatterItems.id}
                    and ${meetingAgendas.userId} = ${chatterItems.userId}
                    and ${isNotNull(meetingAgendas.absorbedAt)}
                    and ${isNotNull(meetingAgendas.recordingItemId)}
            )`,
        ),
    );
}

/** Check all agenda context provenance in one query, without loading source text. */
export async function loadAgendaSourceVisibility(
    viewer: TaskViewer,
    sources: readonly AgendaSources[],
    agendaItemId?: string,
    executor: Pick<typeof db, "select"> = db,
) {
    const itemIds = [...new Set(sources.flatMap((row) => row?.itemIds ?? []))];
    const taskIds = [...new Set(sources.flatMap((row) => row?.taskIds ?? []))];
    const rows =
        itemIds.length || taskIds.length
            ? await executor
                  .select({ kind: sql<string>`'item'`, id: chatterItems.id })
                  .from(chatterItems)
                  .where(
                      and(
                          inArray(chatterItems.id, itemIds),
                          agendaSourceItemVisibility(
                              viewer.userId,
                              viewer.orgUserId,
                              viewer.isCurator,
                          ),
                          agendaItemId
                              ? agendaInputItemCondition(agendaItemId)
                              : undefined,
                      ),
                  )
                  .unionAll(
                      executor
                          .select({
                              kind: sql<string>`'task'`,
                              id: recordingTasks.id,
                          })
                          .from(recordingTasks)
                          .leftJoin(
                              chatterItems,
                              eq(chatterItems.id, recordingTasks.itemId),
                          )
                          .where(
                              and(
                                  inArray(recordingTasks.id, taskIds),
                                  ne(recordingTasks.status, "proposed"),
                                  isNull(chatterItems.deletedAt),
                                  sql`(${chatterItems.id} is null or ${chatterItems.kind} in ('audio', 'mail'))`,
                                  taskVisible(viewer, ANY_TASK_ITEM, true),
                                  agendaItemId
                                      ? agendaInputItemCondition(agendaItemId)
                                      : undefined,
                              ),
                          ),
                  )
            : [];
    const items = new Set(
        rows.filter((row) => row.kind === "item").map((row) => row.id),
    );
    const tasks = new Set(
        rows.filter((row) => row.kind === "task").map((row) => row.id),
    );
    return (source: AgendaSources) =>
        hasVisibleAgendaSources(source, items, tasks);
}
