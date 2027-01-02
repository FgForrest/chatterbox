import { and, asc, eq, isNotNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import {
    agendaPointItemSourcesPublished,
    agendaPointTaskSourcesVisible,
} from "@/db/queries/agenda-task-sources";
import {
    agendaPoints,
    agendaTasks,
    chatterItems,
    meetingAgendas,
    people,
    recordingFolderAssignments,
    recordingFolders,
    recordingTasks,
} from "@/db/schema";
import { decryptJsonField, decryptText } from "@/lib/encryption/fields";
import {
    type ArchiveScope,
    archivedItemCondition,
    archiveIdsCondition,
    isPublishedArchive,
    publishedArchivePlacementCondition,
    scopeUserId,
} from "@/lib/export/archive-scope";
import { agendaPointGroupSchema } from "@/lib/meetings/block-draft";
import { taskGroupOrderInput } from "@/lib/meetings/model";
import { projectAgendaTaskGroupOrder } from "@/lib/meetings/task-groups";
import { taskViewerById } from "@/lib/tasks/access";
import { archivedTaskCondition } from "@/lib/tasks/archive";

const id = z.string().min(1).max(255);
const date = z.iso.datetime({ offset: true });
const pointArchive = z.object({
    id,
    parentId: id.nullable(),
    groupKey: agendaPointGroupSchema.nullable().default(null),
    position: z.number().int().nonnegative(),
    text: z.string().max(2000),
    authorUserId: id.nullable(),
    discussedAt: date.nullable(),
    discussedByUserId: id.nullable(),
    note: z.string().max(2000).nullable(),
    noteAt: date.nullable(),
    summaryOutcome: z.enum(["covered", "not_covered"]).nullable(),
    origin: z.enum(["manual", "carry_over", "ai", "live"]),
    originPointId: id.nullable(),
    sources: z
        .object({
            itemIds: z.array(id),
            taskIds: z.array(id),
            deletedTaskOwnerIds: z.array(id).optional(),
        })
        .nullable()
        .default(null),
    version: z.number().int().nonnegative(),
    createdAt: date,
    updatedAt: date,
});
export const archivedMeetingSchema = z.object({
    id,
    title: z.string().max(2000),
    meetingItemId: id.nullable(),
    recordingItemId: id.nullable(),
    userId: id,
    calendarEventId: id.nullable(),
    calendarSeriesId: id.nullable(),
    plannedStart: date.nullable(),
    plannedEnd: date.nullable(),
    timeSet: z.boolean(),
    state: z.enum(["planned", "live", "held"]),
    liveStartedAt: date.nullable(),
    liveEndedAt: date.nullable(),
    absorbedAt: date.nullable(),
    taskSourceItemId: id.nullable(),
    noTaskSource: z.boolean().default(false),
    taskGroupOrder: taskGroupOrderInput.default([]),
    snapshotSourceItemId: id.nullable().default(null),
    outcomeUnplanned: z.array(z.string().max(2000)).max(100),
    outcomeSummaryId: id.nullable(),
    version: z.number().int().nonnegative(),
    createdAt: date,
    updatedAt: date,
    folderIds: z.array(id).max(100),
    folderPlacements: z
        .array(
            z.object({
                folderId: id,
                withheld: z.boolean(),
                releasedAt: date.nullable().default(null),
            }),
        )
        .default([]),
    points: z.array(pointArchive).max(5000),
    tasks: z
        .array(
            z.object({
                taskId: id,
                origin: z.enum(["last_meeting", "older", "draft"]),
                removedAt: date.nullable(),
                position: z.number().int(),
                blockPointId: id.nullable().default(null),
                blockPosition: z
                    .number()
                    .int()
                    .min(0)
                    .max(2147483647)
                    .default(0),
                note: z.string().max(2000).nullable(),
            }),
        )
        .max(5000),
});
type RestorableMeeting = z.infer<typeof archivedMeetingSchema>;
type ArchivedPoint = Omit<RestorableMeeting["points"][number], "sources"> & {
    sources?: RestorableMeeting["points"][number]["sources"];
};

export type ArchivedMeeting = Omit<
    RestorableMeeting,
    "points" | "folderPlacements"
> & {
    points: ArchivedPoint[];
    folderPlacements: {
        folderId: string;
        withheld: boolean;
        releasedAt?: string | null;
    }[];
};

/** Archive meetings in the item's scope, including read-only absorbed agendas with recordings. */
export async function collectArchivedMeetings(
    scope: ArchiveScope,
    executor: Pick<typeof db, "select"> = db,
): Promise<ArchivedMeeting[]> {
    const ownerId = scopeUserId(scope);
    const publishedOnly = isPublishedArchive(scope);
    const rows = await executor
        .select({
            agenda: meetingAgendas,
            anchorOwnerId: chatterItems.userId,
            anchorIncluded: sql<boolean>`${archivedItemCondition(scope)}`,
        })
        .from(meetingAgendas)
        .innerJoin(
            chatterItems,
            eq(
                chatterItems.id,
                sql`coalesce(${meetingAgendas.recordingItemId}, ${meetingAgendas.meetingItemId})`,
            ),
        )
        .where(
            or(
                archivedItemCondition(scope),
                publishedOnly
                    ? undefined
                    : and(
                          eq(meetingAgendas.userId, ownerId),
                          isNotNull(meetingAgendas.recordingItemId),
                          ne(chatterItems.userId, ownerId),
                      ),
            ),
        );
    if (rows.length === 0) return [];
    const viewer =
        scope.kind === "organization"
            ? {
                  userId: ownerId,
                  orgUserId: scope.orgUserId,
                  emailHash: "",
                  isOrg: true,
                  isCurator: false,
              }
            : { ...(await taskViewerById(ownerId)), includeReceived: true };
    const result: ArchivedMeeting[] = [];
    for (const { agenda, anchorOwnerId, anchorIncluded } of rows) {
        const includesRecording =
            !agenda.recordingItemId ||
            anchorOwnerId === ownerId ||
            anchorIncluded;
        const [[item], points, tasks, folders, sources] = await Promise.all([
            agenda.meetingItemId
                ? executor
                      .select({ title: chatterItems.title })
                      .from(chatterItems)
                      .where(
                          and(
                              eq(chatterItems.id, agenda.meetingItemId),
                              eq(chatterItems.userId, agenda.userId),
                              publishedOnly
                                  ? archivedItemCondition(scope)
                                  : undefined,
                          ),
                      )
                : [],
            executor
                .select()
                .from(agendaPoints)
                .where(
                    and(
                        eq(agendaPoints.agendaId, agenda.id),
                        eq(agendaPoints.userId, agenda.userId),
                        agendaPointTaskSourcesVisible(
                            viewer,
                            publishedOnly ? ownerId : undefined,
                        ),
                        publishedOnly
                            ? agendaPointItemSourcesPublished(ownerId)
                            : undefined,
                    ),
                )
                .orderBy(asc(agendaPoints.position), asc(agendaPoints.id)),
            executor
                .select({
                    task: agendaTasks,
                    assigneeName: people.displayName,
                    assigneeHint: recordingTasks.assigneeHint,
                })
                .from(agendaTasks)
                .innerJoin(
                    recordingTasks,
                    eq(recordingTasks.id, agendaTasks.taskId),
                )
                .leftJoin(
                    people,
                    eq(people.id, recordingTasks.assigneePersonId),
                )
                .innerJoin(
                    chatterItems,
                    and(
                        eq(chatterItems.id, recordingTasks.itemId),
                        eq(chatterItems.userId, recordingTasks.userId),
                    ),
                )
                .where(
                    and(
                        eq(agendaTasks.agendaId, agenda.id),
                        eq(agendaTasks.userId, agenda.userId),
                        archivedItemCondition(scope),
                        archivedTaskCondition(scope),
                    ),
                )
                .orderBy(asc(agendaTasks.position)),
            agenda.meetingItemId
                ? executor
                      .select({
                          id: recordingFolderAssignments.folderId,
                          withheld: recordingFolderAssignments.withheld,
                          releasedAt: recordingFolderAssignments.releasedAt,
                      })
                      .from(recordingFolderAssignments)
                      .innerJoin(
                          recordingFolders,
                          eq(
                              recordingFolders.id,
                              recordingFolderAssignments.folderId,
                          ),
                      )
                      .where(
                          and(
                              eq(
                                  recordingFolderAssignments.itemId,
                                  agenda.meetingItemId,
                              ),
                              eq(
                                  recordingFolderAssignments.userId,
                                  agenda.userId,
                              ),
                              publishedOnly
                                  ? publishedArchivePlacementCondition(ownerId)
                                  : scope.kind === "organization" &&
                                      agenda.userId !== scope.orgUserId
                                    ? eq(
                                          recordingFolderAssignments.withheld,
                                          false,
                                      )
                                    : undefined,
                              eq(
                                  recordingFolders.userId,
                                  scope.kind === "personal"
                                      ? scope.userId
                                      : scope.orgUserId,
                              ),
                          ),
                      )
                : [],
            executor
                .select({ id: chatterItems.id })
                .from(chatterItems)
                .where(
                    and(
                        archiveIdsCondition(
                            chatterItems.id,
                            [
                                agenda.taskSourceItemId,
                                agenda.snapshotSourceItemId,
                            ].filter((id): id is string => id !== null),
                            publishedOnly,
                        ),
                        archivedItemCondition(scope),
                    ),
                ),
        ]);
        const {
            calendarSnapshot: _snapshot,
            calendarRefreshedAt: _refreshedAt,
            ...archivedAgenda
        } = agenda;
        const visiblePointIds = new Set(points.map((point) => point.id));
        const visibleBlockIds = new Set(
            points
                .filter((point) => point.parentId === null)
                .map((point) => point.id),
        );
        result.push({
            ...archivedAgenda,
            taskGroupOrder: projectAgendaTaskGroupOrder(
                decryptJsonField<string[]>(agenda.taskGroupOrder) ?? [],
                tasks.map(({ assigneeName, assigneeHint }) => ({
                    name:
                        (assigneeName ? decryptText(assigneeName) : null) ??
                        (assigneeHint ? decryptText(assigneeHint) : null),
                })),
            ),
            meetingItemId: publishedOnly && !item ? null : agenda.meetingItemId,
            recordingItemId: includesRecording ? agenda.recordingItemId : null,
            outcomeSummaryId: includesRecording
                ? agenda.outcomeSummaryId
                : null,
            taskSourceItemId: sources.some(
                (source) => source.id === agenda.taskSourceItemId,
            )
                ? agenda.taskSourceItemId
                : null,
            snapshotSourceItemId: sources.some(
                (source) => source.id === agenda.snapshotSourceItemId,
            )
                ? agenda.snapshotSourceItemId
                : null,
            title: item ? decryptText(item.title) : "Meeting",
            folderIds: folders.map((folder) => folder.id),
            folderPlacements: folders.map((folder) => ({
                folderId: folder.id,
                withheld: folder.withheld,
                ...(!publishedOnly
                    ? { releasedAt: folder.releasedAt?.toISOString() ?? null }
                    : {}),
            })),
            plannedStart: agenda.plannedStart?.toISOString() ?? null,
            plannedEnd: agenda.plannedEnd?.toISOString() ?? null,
            liveStartedAt: agenda.liveStartedAt?.toISOString() ?? null,
            liveEndedAt: agenda.liveEndedAt?.toISOString() ?? null,
            absorbedAt: includesRecording
                ? (agenda.absorbedAt?.toISOString() ?? null)
                : null,
            createdAt: agenda.createdAt.toISOString(),
            updatedAt: agenda.updatedAt.toISOString(),
            outcomeUnplanned: includesRecording
                ? (decryptJsonField<string[]>(agenda.outcomeUnplanned) ?? [])
                : [],
            points: points.map(({ sources, ...point }) => ({
                ...point,
                ...(!publishedOnly ? { sources } : {}),
                parentId:
                    point.parentId && visiblePointIds.has(point.parentId)
                        ? point.parentId
                        : null,
                summaryOutcome: includesRecording ? point.summaryOutcome : null,
                text: decryptText(point.text),
                note: point.note ? decryptText(point.note) : null,
                discussedAt: point.discussedAt?.toISOString() ?? null,
                noteAt: point.noteAt?.toISOString() ?? null,
                createdAt: point.createdAt.toISOString(),
                updatedAt: point.updatedAt.toISOString(),
            })),
            tasks: tasks.map(({ task }) => {
                const blockIncluded =
                    !publishedOnly ||
                    (task.blockPointId !== null &&
                        visibleBlockIds.has(task.blockPointId));
                return {
                    ...task,
                    blockPointId: blockIncluded ? task.blockPointId : null,
                    blockPosition: blockIncluded
                        ? (task.blockPosition ?? 0)
                        : 0,
                    note: task.note ? decryptText(task.note) : null,
                    removedAt: task.removedAt?.toISOString() ?? null,
                };
            }),
        });
    }
    if (publishedOnly) {
        const points = result.flatMap((meeting) => meeting.points);
        const included = new Set(points.map((point) => point.id));
        for (const point of points) {
            if (point.originPointId && !included.has(point.originPointId)) {
                point.originPointId = null;
            }
        }
    }
    return result;
}
