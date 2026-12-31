import { createHash } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { z } from "zod";
import { db } from "@/db";
import { lockAgendaSourceTasksInTx } from "@/db/queries/agenda-source-locks";
import { lockMeetingEvent } from "@/db/queries/meetings";
import { ANY_TASK_ITEM, taskVisible } from "@/db/queries/task-visibility";
import {
    agendaPoints,
    agendaTasks,
    aiEnhancements,
    chatterItems,
    meetingAgendas,
    recordingFolderAssignments,
    recordingFolders,
    recordings,
    recordingTasks,
} from "@/db/schema";
import { encryptJsonField, encryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import { archivedItemCondition } from "@/lib/export/archive-scope";
import { archivedMeetingSchema } from "@/lib/export/meetings";
import { resolveArchiveScope } from "@/lib/export/resolve-archive-scope";
import { assertCategorizableFolder, lockOrgTree } from "@/lib/folders/folders";
import { validatePointTree } from "@/lib/meetings/model";
import { taskViewerById } from "@/lib/tasks/access";

const id = z.string().min(1).max(255);
export const restoreMeetingsInput = z.object({
    meetings: z.array(z.unknown()).max(500),
    itemIdMap: z.record(id, id).default({}),
    folderIdMap: z.record(id, id).default({}),
    taskIdMap: z.record(id, id).default({}),
    summaryIdMap: z.record(id, id).default({}),
});

/** Restore meeting content onto authorized imported items and folders; never create users or shares. */
export async function restoreMeetings(userId: string, raw: unknown) {
    const input = restoreMeetingsInput.parse(raw);
    const scope = await resolveArchiveScope(userId);
    const restored: { oldId: string; id: string; meetingItemId: string }[] = [];
    const skipped: { id: string; reason: string }[] = [];
    const restoredPointIds = new Map<string, string>();
    const restoredItemIds = new Map(Object.entries(input.itemIdMap));
    const sourceLinks: {
        id: string;
        agendaId: string;
        sources: NonNullable<typeof agendaPoints.$inferSelect.sources>;
    }[] = [];
    const originLinks: { id: string; agendaId: string; sourceId: string }[] =
        [];
    let viewer: Awaited<ReturnType<typeof taskViewerById>> | undefined;
    for (const rawMeeting of input.meetings) {
        const parsed = archivedMeetingSchema.safeParse(rawMeeting);
        if (!parsed.success) {
            skipped.push({
                id:
                    typeof rawMeeting === "object" &&
                    rawMeeting !== null &&
                    "id" in rawMeeting &&
                    typeof rawMeeting.id === "string"
                        ? rawMeeting.id
                        : "unknown",
                reason: "Invalid meeting archive",
            });
            continue;
        }
        const meeting = parsed.data;
        const folders = meeting.folderIds
            .map((folderId) => input.folderIdMap[folderId])
            .filter(Boolean);
        if (
            !folders.length &&
            meeting.folderIds.length > 0 &&
            !meeting.recordingItemId
        ) {
            skipped.push({
                id: meeting.id,
                reason: "No mapped writable folder",
            });
            continue;
        }
        const recordingId = meeting.recordingItemId
            ? input.itemIdMap[meeting.recordingItemId]
            : null;
        if (meeting.recordingItemId && !recordingId) {
            skipped.push({
                id: meeting.id,
                reason: "Recording was not restored",
            });
            continue;
        }
        const pointLinks: { id: string; agendaId: string; sourceId: string }[] =
            [];
        const pointMap = new Map<string, string>();
        const skippedTasks: { id: string; reason: string }[] = [];
        const sourceTaskIds = [
            ...new Set(
                meeting.points.flatMap((point) => point.sources?.taskIds ?? []),
            ),
        ];
        try {
            if (sourceTaskIds.length && !viewer)
                viewer = {
                    ...(await taskViewerById(userId)),
                    includeReceived: true,
                };
            const taskViewer = viewer;
            const restoredMeeting = await db.transaction(async (tx) => {
                await lockOrgTree(tx);
                validatePointTree(meeting.points);
                for (const folderId of folders) {
                    const folder = await assertCategorizableFolder(
                        userId,
                        folderId,
                        tx,
                    );
                    if (
                        folder.ownerId !==
                        (scope.kind === "personal" ? userId : scope.orgUserId)
                    )
                        throw new AppError(
                            ErrorCode.FORBIDDEN,
                            "Mapped folder is outside your archive scope",
                            403,
                        );
                }
                const id = `restored-${createHash("sha256")
                    .update(
                        JSON.stringify([
                            userId,
                            scope.kind,
                            meeting.id,
                            recordingId,
                            [...folders].sort(),
                        ]),
                    )
                    .digest("hex")
                    .slice(0, 40)}`;
                await lockMeetingEvent(tx, `restore:${id}`);
                const [prior] = await tx
                    .select()
                    .from(meetingAgendas)
                    .where(
                        and(
                            eq(meetingAgendas.id, id),
                            eq(meetingAgendas.userId, userId),
                        ),
                    );
                if (prior?.meetingItemId) {
                    return {
                        oldId: meeting.id,
                        id: prior.id,
                        meetingItemId: prior.meetingItemId,
                    };
                }
                let recordingOwnerId = userId;
                if (recordingId) {
                    const [recording] = await tx
                        .select({
                            id: recordings.id,
                            userId: recordings.userId,
                        })
                        .from(recordings)
                        .innerJoin(
                            chatterItems,
                            eq(chatterItems.id, recordings.id),
                        )
                        .where(
                            and(
                                eq(recordings.id, recordingId),
                                archivedItemCondition(scope),
                                scope.kind === "personal"
                                    ? eq(recordings.userId, userId)
                                    : undefined,
                            ),
                        )
                        .for("update", { of: recordings });
                    if (!recording)
                        throw new AppError(
                            ErrorCode.FORBIDDEN,
                            "Mapped recording is outside your archive scope",
                            403,
                        );
                    recordingOwnerId = recording.userId;
                    const [absorbed] = await tx
                        .select({ id: meetingAgendas.id })
                        .from(meetingAgendas)
                        .where(eq(meetingAgendas.recordingItemId, recordingId));
                    if (absorbed)
                        throw new AppError(
                            ErrorCode.CONFLICT,
                            "Recording already has an agenda",
                            409,
                        );
                }
                const meetingItemId = nanoid();
                const at = (value: string | null) =>
                    value ? new Date(value) : null;
                await tx.insert(chatterItems).values({
                    id: meetingItemId,
                    userId,
                    kind: "meeting",
                    title: encryptText(meeting.title),
                    occurredAt:
                        at(meeting.plannedStart) ?? new Date(meeting.createdAt),
                    deletedAt: recordingId
                        ? (at(meeting.absorbedAt) ?? new Date())
                        : null,
                    createdAt: new Date(meeting.createdAt),
                    updatedAt: new Date(meeting.updatedAt),
                });
                const sourceId = meeting.taskSourceItemId
                    ? input.itemIdMap[meeting.taskSourceItemId]
                    : null;
                const [source] = sourceId
                    ? await tx
                          .select({ id: chatterItems.id })
                          .from(chatterItems)
                          .where(
                              and(
                                  eq(chatterItems.id, sourceId),
                                  eq(chatterItems.kind, "audio"),
                                  archivedItemCondition(scope),
                              ),
                          )
                    : [];
                const snapshotId = meeting.snapshotSourceItemId
                    ? input.itemIdMap[meeting.snapshotSourceItemId]
                    : null;
                const [snapshot] = snapshotId
                    ? await tx
                          .select({ id: chatterItems.id })
                          .from(chatterItems)
                          .where(
                              and(
                                  eq(chatterItems.id, snapshotId),
                                  eq(chatterItems.kind, "audio"),
                                  archivedItemCondition(scope),
                              ),
                          )
                    : [];
                const summaryId = meeting.outcomeSummaryId
                    ? input.summaryIdMap[meeting.outcomeSummaryId]
                    : null;
                const [summary] =
                    summaryId && recordingId
                        ? await tx
                              .select({ id: aiEnhancements.id })
                              .from(aiEnhancements)
                              .where(
                                  and(
                                      eq(aiEnhancements.id, summaryId),
                                      eq(aiEnhancements.itemId, recordingId),
                                      eq(
                                          aiEnhancements.userId,
                                          recordingOwnerId,
                                      ),
                                  ),
                              )
                        : [];
                await tx.insert(meetingAgendas).values({
                    id,
                    userId,
                    meetingItemId,
                    recordingItemId: recordingId,
                    calendarEventId: meeting.calendarEventId,
                    calendarSeriesId: meeting.calendarSeriesId,
                    plannedStart: at(meeting.plannedStart),
                    plannedEnd: at(meeting.plannedEnd),
                    timeSet: meeting.timeSet,
                    state: meeting.state,
                    liveStartedAt: at(meeting.liveStartedAt),
                    liveEndedAt: at(meeting.liveEndedAt),
                    absorbedAt: recordingId
                        ? (at(meeting.absorbedAt) ?? new Date())
                        : null,
                    taskSourceItemId: source?.id,
                    noTaskSource: meeting.noTaskSource,
                    taskGroupOrder: encryptJsonField(meeting.taskGroupOrder),
                    snapshotSourceItemId: snapshot?.id,
                    outcomeUnplanned: encryptJsonField(
                        meeting.outcomeUnplanned,
                    ),
                    outcomeSummaryId: summary?.id,
                    version: meeting.version,
                    createdAt: new Date(meeting.createdAt),
                    updatedAt: new Date(meeting.updatedAt),
                });
                for (const folderId of folders) {
                    const [folder] = await tx
                        .select({
                            restrictedAt: recordingFolders.restrictedAt,
                            restrictingAt: recordingFolders.restrictingAt,
                        })
                        .from(recordingFolders)
                        .where(eq(recordingFolders.id, folderId));
                    if (!folder)
                        throw new AppError(
                            ErrorCode.NOT_FOUND,
                            "Mapped folder no longer exists",
                            404,
                        );
                    const placement = meeting.folderPlacements.find(
                        (placement) =>
                            input.folderIdMap[placement.folderId] === folderId,
                    );
                    await tx.insert(recordingFolderAssignments).values({
                        itemId: meetingItemId,
                        userId,
                        folderId,
                        withheld: !!(
                            folder.restrictedAt ||
                            folder.restrictingAt ||
                            placement?.withheld
                        ),
                        releasedAt: placement?.releasedAt
                            ? new Date(placement.releasedAt)
                            : null,
                    });
                }
                const candidateIds = sourceTaskIds.map(
                    (id) => input.taskIdMap[id] ?? id,
                );
                const taskSources =
                    candidateIds.length && taskViewer
                        ? await tx
                              .select({ id: recordingTasks.id })
                              .from(recordingTasks)
                              .leftJoin(
                                  chatterItems,
                                  eq(chatterItems.id, recordingTasks.itemId),
                              )
                              .where(
                                  and(
                                      inArray(recordingTasks.id, candidateIds),
                                      taskVisible(
                                          taskViewer,
                                          ANY_TASK_ITEM,
                                          true,
                                      ),
                                  ),
                              )
                        : [];
                const taskIds = meeting.tasks
                    .map((task) => input.taskIdMap[task.taskId])
                    .filter(Boolean);
                const allowedTasks = taskIds.length
                    ? await tx
                          .select({ id: recordingTasks.id })
                          .from(recordingTasks)
                          .innerJoin(
                              chatterItems,
                              eq(chatterItems.id, recordingTasks.itemId),
                          )
                          .where(
                              and(
                                  inArray(recordingTasks.id, taskIds),
                                  archivedItemCondition(scope),
                              ),
                          )
                    : [];
                const visibleSources = new Set(taskSources.map(({ id }) => id));
                const lockedTasks = await lockAgendaSourceTasksInTx(tx, [
                    ...new Set([
                        ...candidateIds,
                        ...allowedTasks.map(({ id }) => id),
                    ]),
                ]);
                const present = new Set(lockedTasks.map(({ id }) => id));
                if (
                    sourceTaskIds.some(
                        (id) =>
                            input.taskIdMap[id] &&
                            (!visibleSources.has(input.taskIdMap[id]) ||
                                !present.has(input.taskIdMap[id])),
                    ) ||
                    taskSources.some(({ id }) => !present.has(id))
                )
                    throw new AppError(
                        ErrorCode.CONFLICT,
                        "Agenda task sources changed during restore",
                        409,
                    );
                const pointIds = new Map(
                    meeting.points.map((point) => [point.id, nanoid()]),
                );
                const pending = [...meeting.points];
                const inserted = new Set<string>();
                while (pending.length) {
                    const ready = pending.filter(
                        (point) =>
                            !point.parentId || inserted.has(point.parentId),
                    );
                    for (const point of ready) {
                        await tx.insert(agendaPoints).values({
                            ...point,
                            id: pointIds.get(point.id),
                            agendaId: id,
                            userId,
                            parentId: point.parentId
                                ? pointIds.get(point.parentId)
                                : null,
                            groupKey: point.parentId ? point.groupKey : null,
                            sources: point.sources && {
                                itemIds: point.sources.itemIds,
                                taskIds: point.sources.taskIds.map(
                                    (id) => input.taskIdMap[id] ?? id,
                                ),
                                // The archive holds only points its owner saw.
                                ...(point.sources.deletedTaskOwnerIds?.length
                                    ? { deletedTaskOwnerIds: [userId] }
                                    : {}),
                            },
                            text: encryptText(point.text),
                            note: point.note ? encryptText(point.note) : null,
                            authorUserId: userId,
                            discussedByUserId: point.discussedAt
                                ? userId
                                : null,
                            discussedAt: at(point.discussedAt),
                            noteAt: at(point.noteAt),
                            originPointId: null,
                            createdAt: new Date(point.createdAt),
                            updatedAt: new Date(point.updatedAt),
                        });
                        pointMap.set(
                            point.id,
                            pointIds.get(point.id) as string,
                        );
                        if (point.originPointId)
                            pointLinks.push({
                                id: pointIds.get(point.id) as string,
                                agendaId: id,
                                sourceId: point.originPointId,
                            });
                        inserted.add(point.id);
                        pending.splice(pending.indexOf(point), 1);
                    }
                }
                const allowed = new Set(allowedTasks.map((task) => task.id));
                const rootPointIds = new Set(
                    meeting.points
                        .filter((point) => point.parentId === null)
                        .map((point) => point.id),
                );
                for (const task of meeting.tasks) {
                    const taskId = input.taskIdMap[task.taskId];
                    if (
                        !taskId ||
                        !allowed.has(taskId) ||
                        !present.has(taskId)
                    ) {
                        skippedTasks.push({
                            id: task.taskId,
                            reason: "Agenda task was not restored in this scope",
                        });
                        continue;
                    }
                    const blockPointId =
                        task.blockPointId && rootPointIds.has(task.blockPointId)
                            ? (pointMap.get(task.blockPointId) ?? null)
                            : null;
                    await tx.insert(agendaTasks).values({
                        userId,
                        agendaId: id,
                        taskId,
                        origin: task.origin,
                        position: task.position,
                        blockPointId,
                        blockPosition: blockPointId ? task.blockPosition : 0,
                        note: task.note ? encryptText(task.note) : null,
                        removedAt: at(task.removedAt),
                    });
                }
                if (recordingId)
                    await tx
                        .update(recordings)
                        .set({
                            calendarEventId: sql`coalesce(${recordings.calendarEventId}, ${meeting.calendarEventId})`,
                            calendarSeriesId: sql`coalesce(${recordings.calendarSeriesId}, ${meeting.calendarSeriesId})`,
                        })
                        .where(
                            and(
                                eq(recordings.id, recordingId),
                                eq(recordings.userId, recordingOwnerId),
                            ),
                        );
                return { oldId: meeting.id, id, meetingItemId };
            });
            restored.push(restoredMeeting);
            if (meeting.meetingItemId)
                restoredItemIds.set(
                    meeting.meetingItemId,
                    restoredMeeting.meetingItemId,
                );
            for (const point of meeting.points) {
                const pointId = pointMap.get(point.id);
                if (pointId && point.sources)
                    sourceLinks.push({
                        id: pointId,
                        agendaId: restoredMeeting.id,
                        sources: point.sources,
                    });
            }
            skipped.push(...skippedTasks);
            for (const [oldId, newId] of pointMap)
                restoredPointIds.set(oldId, newId);
            originLinks.push(...pointLinks);
        } catch (error) {
            skipped.push({
                id: meeting.id,
                reason:
                    error instanceof AppError
                        ? error.message
                        : "Meeting could not be restored",
            });
        }
    }
    for (const link of sourceLinks) {
        await db
            .update(agendaPoints)
            .set({
                sources: sql`jsonb_set(${agendaPoints.sources}, '{itemIds}', ${JSON.stringify(
                    link.sources.itemIds.map(
                        (id) => restoredItemIds.get(id) ?? id,
                    ),
                )}::jsonb)`,
            })
            .where(
                and(
                    eq(agendaPoints.id, link.id),
                    eq(agendaPoints.agendaId, link.agendaId),
                    eq(agendaPoints.userId, userId),
                ),
            );
    }
    for (const link of originLinks) {
        const originPointId = restoredPointIds.get(link.sourceId);
        if (originPointId)
            await db
                .update(agendaPoints)
                .set({ originPointId })
                .where(
                    and(
                        eq(agendaPoints.id, link.id),
                        eq(agendaPoints.agendaId, link.agendaId),
                        eq(agendaPoints.userId, userId),
                    ),
                );
    }
    return {
        restored,
        skipped,
        itemIdMap: Object.fromEntries(restoredItemIds),
    };
}
