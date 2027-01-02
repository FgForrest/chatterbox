import { createHash } from "node:crypto";
import {
    and,
    asc,
    desc,
    eq,
    getTableColumns,
    inArray,
    isNotNull,
    isNull,
    ne,
    notInArray,
    or,
    type SQL,
    sql,
} from "drizzle-orm";
import { nanoid } from "nanoid";
import type { z } from "zod";
import { db } from "@/db";
import {
    bumpAgendaInTx,
    publishAgendaEventInTx,
} from "@/db/queries/agenda-events";
import { lockAgendaSourceTasksInTx } from "@/db/queries/agenda-source-locks";
import {
    agendaSourceItemVisibility,
    hasVisibleAgendaSources,
    loadAgendaSourceVisibility,
} from "@/db/queries/agenda-source-visibility";
import {
    agendaBlockPointIds,
    blockTaskEligibility,
} from "@/db/queries/agenda-suggestions";
import { agendaPointTaskSourcesVisible } from "@/db/queries/agenda-task-sources";
import {
    notifyFolderReceiversInTx,
    notifyItemReceiversInTx,
} from "@/db/queries/item-shares";
import {
    meetingAudienceWithin,
    meetingItemAudienceInTx,
} from "@/db/queries/meeting-audience";
import {
    receivedMeetingFilings,
    receivedMeetingShares,
} from "@/db/queries/meeting-shares";
import {
    listMeetingRows,
    lockMeetingEvent,
    type MeetingTx,
    meetingFolders,
    meetingVisibility,
} from "@/db/queries/meetings";
import { agendaInputItemCondition } from "@/db/queries/restricted-agenda-sources";
import {
    placementVisibleCondition,
    withheldItemCondition,
} from "@/db/queries/restricted-folders";
import {
    ANY_TASK_ITEM,
    type TaskViewer,
    taskVisible,
} from "@/db/queries/task-visibility";
import {
    agendaPoints,
    agendaSuggestions,
    agendaTasks,
    asyncJobs,
    chatterItems,
    meetingAgendas,
    people,
    recordingFolderAssignments,
    recordingFolders,
    recordings,
    recordingTasks,
    taskMentions,
    users,
} from "@/db/schema";
import { retryOnDeadlock } from "@/lib/deadlock-retry";
import {
    decryptJsonField,
    decryptText,
    encryptJsonField,
    encryptText,
} from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import {
    assertCategorizableFolder,
    lockCategorizableFolderInTx,
    lockOrgTree,
    removeRecordingFromFolder,
    shareItemToOrganizationFolderInTx,
} from "@/lib/folders/folders";
import { getCalendarEvent } from "@/lib/integrations/google/calendar-events";
import { getGoogleConnectionStatus } from "@/lib/integrations/google/connection";
import {
    meetingRecordingRedirect,
    meetingViewer,
    requireMeetingAccess,
} from "@/lib/meetings/access";
import {
    arrangeAgendaPoints,
    canJoinBlock,
    isLifted,
    storedSiblingIndex,
    subtreeIds,
} from "@/lib/meetings/agenda-arrange";
import { meetingAttachmentAudienceInTx } from "@/lib/meetings/attachment-audience";
import {
    type BlockDraftLine,
    type BlockDraftPayload,
    type BlockDraftSuggestion,
    blockDraftPayloadSchema,
    blockDraftSources,
    blockDraftTextSchema,
} from "@/lib/meetings/block-draft";
import {
    cachedMeetingCalendarSnapshot,
    calendarSnapshotWithEditors,
    encryptCalendarSnapshot,
    readMeetingCalendarSnapshot,
} from "@/lib/meetings/calendar-snapshot";
import { meetingFolderNavigation } from "@/lib/meetings/folders";
import { meetingListChanged } from "@/lib/meetings/list-changed";
import { assertAgendaNotLive } from "@/lib/meetings/live-structure";
import { meetingInvitees } from "@/lib/meetings/meeting-roster";
import {
    agendaTaskIdsInput,
    createMeetingInput,
    createPointInput,
    groupAgendaTasks,
    type patchAgendaTaskInput,
    patchMeetingInput,
    patchPointInput,
    reorderAgendaTasksInput,
    type TreePoint,
    taskGroupOrderInput,
    validatePointTree,
} from "@/lib/meetings/model";
import {
    appendPointPosition,
    moveAgendaPoint,
    pointSiblings,
} from "@/lib/meetings/point-order";
import {
    AGENDA_TASK_POSITION_COMPACTION_BOUND,
    agendaTaskOrderPositions,
    OLDER_TASK_POSITION_BASE,
} from "@/lib/meetings/positions";
import { agendaRecordingBy } from "@/lib/meetings/recording-by";
import { agendaSuggestionsAvailability } from "@/lib/meetings/suggestions-provider";
import {
    agendaTaskGroupKey,
    mergeAgendaTaskGroupOrder,
    projectAgendaTaskGroupOrder,
} from "@/lib/meetings/task-groups";
import {
    deletePointTextDocsInTx,
    replaceAgendaTextInTx,
} from "@/lib/meetings/text-documents";
import { listVisibleItemFolders } from "@/lib/sharing/person-shares";
import { sharedItemCondition } from "@/lib/sharing/shared";
import { taskViewerById } from "@/lib/tasks/access";
import { getVisibleTasks } from "@/lib/tasks/tasks";

type Agenda = typeof meetingAgendas.$inferSelect;
type Access = Awaited<ReturnType<typeof requireMeetingAccess>>;
type Suggestion = typeof agendaSuggestions.$inferSelect;
type BlockChoice = {
    /** Without line keys, every line whose task is still eligible. */
    lineKeys?: readonly string[];
    /** Which of the draft's existing points to move; all when omitted. */
    pointIds?: readonly string[];
};
type BlockSelection = BlockChoice & { id: string };
type BlockAcceptance = {
    /** Also move the existing points the draft put under its blocks. */
    arrange?: boolean;
    /** Points the caller may not see: never moved, and no block adds to them. */
    hiddenPointIds?: ReadonlySet<string>;
};

function invalid(message: string): never {
    throw new AppError(ErrorCode.INVALID_INPUT, message, 400);
}
function whereAgenda(agenda: Agenda) {
    return and(
        eq(meetingAgendas.id, agenda.id),
        eq(meetingAgendas.userId, agenda.userId),
    );
}
function pointWhere(agenda: Agenda) {
    return and(
        eq(agendaPoints.agendaId, agenda.id),
        eq(agendaPoints.userId, agenda.userId),
    );
}
function suggestionWhere(agenda: Agenda) {
    return and(
        eq(agendaSuggestions.agendaId, agenda.id),
        eq(agendaSuggestions.userId, agenda.userId),
    );
}
function taskLinkWhere(agenda: Agenda) {
    return and(
        eq(agendaTasks.agendaId, agenda.id),
        eq(agendaTasks.userId, agenda.userId),
    );
}

function pointAttribution(agenda: Agenda, userId: string) {
    return {
        agendaId: agenda.id,
        userId: agenda.userId,
        authorUserId: userId,
        updatedByUserId: userId,
    };
}

function readPoint({
    sources: _sources,
    ...point
}: typeof agendaPoints.$inferSelect) {
    return {
        ...point,
        text: decryptText(point.text),
        note: point.note ? decryptText(point.note) : null,
    };
}

function readBlockPayload(suggestion: Suggestion) {
    const parsed = blockDraftPayloadSchema.safeParse(
        decryptJsonField<unknown>(suggestion.payload),
    );
    return parsed.success ? parsed.data : null;
}

function taskLineIds(lines: readonly BlockDraftLine[]) {
    return lines.flatMap((line) => (line.kind === "task" ? [line.taskId] : []));
}

function projectBlockWindow(
    window: BlockDraftPayload["window"],
    visibleItems: Pick<ReadonlySet<string>, "has">,
) {
    if (!window) return;
    const { sinceItemId, ...projected } = window;
    if (
        (window.predecessorItemId &&
            !visibleItems.has(window.predecessorItemId)) ||
        (sinceItemId && !visibleItems.has(sinceItemId))
    )
        return;
    return projected;
}

function eligibleBlockTasks(
    executor: Pick<MeetingTx, "select">,
    viewer: TaskViewer,
    itemId: string,
    filter: SQL | undefined,
) {
    return executor
        .select({
            id: recordingTasks.id,
            version: recordingTasks.version,
            updatedAt: recordingTasks.updatedAt,
        })
        .from(recordingTasks)
        .leftJoin(chatterItems, eq(chatterItems.id, recordingTasks.itemId))
        .where(and(filter, blockTaskEligibility(viewer, itemId)))
        .orderBy(asc(recordingTasks.id));
}

function openBlockTaskIds(agenda: Agenda) {
    return db
        .select({
            id: sql<string>`jsonb_array_elements_text(${agendaSuggestions.sources} -> 'taskIds')`,
        })
        .from(agendaSuggestions)
        .where(
            and(
                suggestionWhere(agenda),
                eq(agendaSuggestions.kind, "block"),
                eq(agendaSuggestions.state, "open"),
            ),
        );
}

/** Bump the polling version in the same transaction as an agenda edit. */
export async function bumpAgenda(tx: MeetingTx, agenda: Agenda) {
    await bumpAgendaInTx(tx, agenda);
}

/** Replace the open block draft while holding the caller's agenda lock. */
export async function replaceBlockSuggestionsInTx(
    tx: MeetingTx,
    agenda: Agenda,
    blocks: readonly BlockDraftSuggestion[],
    createdByUserId: string,
) {
    const rows = blocks.map(({ title, titleSources, payload: raw }) => {
        const payload = blockDraftPayloadSchema.parse(raw);
        const sources = blockDraftSources(payload.lines);
        return {
            agendaId: agenda.id,
            userId: agenda.userId,
            kind: "block" as const,
            text: encryptText(
                title === null ? "" : blockDraftTextSchema.parse(title),
            ),
            payload: encryptJsonField(payload),
            sources: {
                itemIds: [
                    ...new Set([
                        ...sources.itemIds,
                        ...(titleSources?.itemIds ?? []),
                    ]),
                ],
                taskIds: [
                    ...new Set([
                        ...sources.taskIds,
                        ...(titleSources?.taskIds ?? []),
                    ]),
                ],
            },
            createdByUserId,
        };
    });
    const locked = await lockAgendaSourceTasksInTx(tx, [
        ...new Set(rows.flatMap(({ sources }) => sources.taskIds)),
    ]);
    const present = new Set(locked.map(({ id }) => id));
    const valid = rows.filter(({ sources }) =>
        sources.taskIds.every((id) => present.has(id)),
    );
    await tx
        .delete(agendaSuggestions)
        .where(
            and(
                suggestionWhere(agenda),
                eq(agendaSuggestions.kind, "block"),
                eq(agendaSuggestions.state, "open"),
            ),
        );
    if (valid.length) await tx.insert(agendaSuggestions).values(valid);
    await bumpAgendaInTx(tx, agenda);
}

async function trackAgendaParticipantInTx(
    tx: MeetingTx,
    agenda: Agenda,
    userId: string,
) {
    await tx
        .update(meetingAgendas)
        .set({
            calendarSnapshot: sql`coalesce(${meetingAgendas.calendarSnapshot}, '{}'::jsonb) || jsonb_build_object('editorUserIds', coalesce(${meetingAgendas.calendarSnapshot}->'editorUserIds', '[]'::jsonb) || ${JSON.stringify([userId])}::jsonb)`,
        })
        .where(
            and(
                whereAgenda(agenda),
                sql`not coalesce(${meetingAgendas.calendarSnapshot}->'editorUserIds', '[]'::jsonb) @> ${JSON.stringify([userId])}::jsonb`,
            ),
        );
}

async function editMeeting<T>(
    userId: string,
    id: string,
    mode: "edit" | "manage",
    run: (tx: MeetingTx, access: Access) => Promise<T>,
    participant = false,
    serializeSources = false,
): Promise<T> {
    const viewer = await meetingViewer(userId);
    return retryOnDeadlock(() =>
        db.transaction(async (tx) => {
            if (serializeSources) await lockOrgTree(tx);
            const access = await requireMeetingAccess(userId, id, mode, {
                viewer,
                executor: tx,
                lock: true,
            });
            const result = await run(tx, access);
            if (result === false) return result;
            if (participant)
                await trackAgendaParticipantInTx(tx, access.agenda, userId);
            await bumpAgenda(tx, access.agenda);
            return result;
        }),
    );
}

async function snapshotTasks(
    tx: MeetingTx,
    agenda: Agenda,
    folderIds: readonly string[],
    viewer: TaskViewer,
    retainNotes = false,
) {
    let sourceId = agenda.taskSourceItemId;
    if (agenda.noTaskSource) {
        sourceId = null;
    } else if (sourceId) {
        const [source] = await tx
            .select({ id: chatterItems.id })
            .from(chatterItems)
            .where(
                and(
                    eq(chatterItems.id, sourceId),
                    eq(chatterItems.kind, "audio"),
                    meetingVisibility(
                        viewer.userId,
                        viewer.orgUserId,
                        chatterItems,
                        viewer.isCurator,
                    ),
                    agendaInputItemCondition(
                        agenda.meetingItemId ?? agenda.recordingItemId ?? "",
                    ),
                ),
            );
        if (!source) invalid("Task source is not a visible recording");
    } else {
        const [source] = await tx
            .select({ id: chatterItems.id })
            .from(chatterItems)
            .innerJoin(recordings, eq(recordings.id, chatterItems.id))
            .where(
                and(
                    meetingVisibility(
                        viewer.userId,
                        viewer.orgUserId,
                        chatterItems,
                        viewer.isCurator,
                    ),
                    agendaInputItemCondition(
                        agenda.meetingItemId ?? agenda.recordingItemId ?? "",
                    ),
                    agenda.plannedStart
                        ? sql`${chatterItems.occurredAt} < ${agenda.plannedStart.toISOString()}::timestamp`
                        : undefined,
                    agenda.calendarSeriesId
                        ? eq(
                              recordings.calendarSeriesId,
                              agenda.calendarSeriesId,
                          )
                        : sql`exists (select 1 from ${recordingFolderAssignments} where ${recordingFolderAssignments.itemId} = ${chatterItems.id} and ${inArray(recordingFolderAssignments.folderId, [...folderIds])})`,
                    agenda.calendarSeriesId
                        ? undefined
                        : sql`exists (select 1 from ${recordingTasks} where ${recordingTasks.itemId} = ${chatterItems.id} and ${recordingTasks.status} in ('open', 'done'))`,
                ),
            )
            .orderBy(desc(chatterItems.occurredAt), desc(chatterItems.id))
            .limit(1);
        sourceId = source?.id ?? null;
    }
    await tx
        .update(meetingAgendas)
        .set({ snapshotSourceItemId: sourceId })
        .where(whereAgenda(agenda));
    const locked = await tx
        .select({ id: recordingTasks.id, position: recordingTasks.position })
        .from(recordingTasks)
        .leftJoin(chatterItems, eq(chatterItems.id, recordingTasks.itemId))
        .where(
            and(
                inArray(recordingTasks.status, ["open", "done"]),
                taskVisible(viewer, ANY_TASK_ITEM, true),
                isNull(chatterItems.deletedAt),
                agendaInputItemCondition(
                    agenda.meetingItemId ?? agenda.recordingItemId ?? "",
                ),
                or(
                    !agenda.noTaskSource && folderIds.length
                        ? and(
                              inArray(recordingTasks.folderId, [...folderIds]),
                              blockTaskEligibility(
                                  viewer,
                                  agenda.meetingItemId ??
                                      agenda.recordingItemId ??
                                      "",
                              ),
                          )
                        : undefined,
                    sourceId ? eq(recordingTasks.itemId, sourceId) : sql`false`,
                    sourceId
                        ? and(
                              isNotNull(recordingTasks.itemId),
                              sql`exists (select 1 from ${taskMentions} where ${taskMentions.taskId} = ${recordingTasks.id} and ${taskMentions.itemId} = ${sourceId} and ${taskMentions.matchDecision} in ('home', 'accepted', 'kept_new'))`,
                          )
                        : sql`false`,
                ),
            ),
        )
        .orderBy(asc(recordingTasks.id))
        .for("key share", { of: recordingTasks });
    const tasks = locked.sort((a, b) => a.position - b.position);
    await tx.delete(agendaTasks).where(
        and(
            eq(agendaTasks.agendaId, agenda.id),
            eq(agendaTasks.userId, agenda.userId),
            eq(agendaTasks.origin, "last_meeting"),
            isNull(agendaTasks.blockPointId),
            retainNotes && !agenda.noTaskSource
                ? isNull(agendaTasks.note)
                : undefined,
            tasks.length
                ? notInArray(
                      agendaTasks.taskId,
                      tasks.map((task) => task.id),
                  )
                : undefined,
        ),
    );
    const remaining = await tx
        .select({ taskId: agendaTasks.taskId, position: agendaTasks.position })
        .from(agendaTasks)
        .where(
            and(
                eq(agendaTasks.agendaId, agenda.id),
                eq(agendaTasks.userId, agenda.userId),
            ),
        )
        .orderBy(asc(agendaTasks.position), asc(agendaTasks.taskId));
    const firstPosition = await agendaTaskAppendPosition(
        tx,
        agenda,
        remaining,
        tasks.length,
    );
    if (tasks.length)
        await tx
            .insert(agendaTasks)
            .values(
                tasks.map((task, position) => ({
                    userId: agenda.userId,
                    agendaId: agenda.id,
                    taskId: task.id,
                    origin: "last_meeting" as const,
                    position: firstPosition + position,
                })),
            )
            .onConflictDoNothing();
}

async function agendaTaskAppendPosition(
    tx: MeetingTx,
    agenda: Agenda,
    links: readonly { taskId: string; position: number }[],
    count: number,
    minimum = 0,
    field: "position" | "blockPosition" = "position",
) {
    const first = Math.max(
        minimum,
        links.reduce((max, link) => Math.max(max, link.position), -1) + 1,
    );
    if (!count || first + count - 1 <= AGENDA_TASK_POSITION_COMPACTION_BOUND)
        return first;
    for (const [position, link] of links.entries())
        await tx
            .update(agendaTasks)
            .set({ [field]: position })
            .where(
                and(taskLinkWhere(agenda), eq(agendaTasks.taskId, link.taskId)),
            );
    return Math.max(minimum, links.length);
}

async function carryOverInFolders(
    tx: MeetingTx,
    access: { agenda: Agenda; item: { id: string } },
    folderIds: readonly string[],
    userId: string,
    orgUserId: string | null,
) {
    const [previous] = await tx
        .select({ agenda: meetingAgendas })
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
                meetingVisibility(userId, orgUserId),
                agendaInputItemCondition(access.item.id),
                ne(meetingAgendas.id, access.agenda.id),
                or(
                    eq(meetingAgendas.state, "held"),
                    sql`${meetingAgendas.recordingItemId} is not null`,
                ),
                sql`${meetingAgendas.createdAt} < ${access.agenda.createdAt.toISOString()}::timestamp`,
                sql`coalesce(${meetingAgendas.plannedStart}, ${meetingAgendas.createdAt}) < ${(access.agenda.plannedStart ?? access.agenda.createdAt).toISOString()}::timestamp`,
                sql`exists (select 1 from ${recordingFolderAssignments} where ${recordingFolderAssignments.itemId} = coalesce(${meetingAgendas.recordingItemId}, ${meetingAgendas.meetingItemId}) and ${inArray(recordingFolderAssignments.folderId, [...folderIds])})`,
            ),
        )
        .orderBy(
            ...(access.agenda.calendarSeriesId
                ? [
                      desc(
                          sql`${meetingAgendas.calendarSeriesId} is not distinct from ${access.agenda.calendarSeriesId}`,
                      ),
                  ]
                : []),
            desc(
                sql`coalesce(${meetingAgendas.plannedStart}, ${meetingAgendas.createdAt})`,
            ),
            desc(meetingAgendas.createdAt),
        )
        .limit(1);
    if (!previous) return;
    const points = await tx
        .select()
        .from(agendaPoints)
        .where(
            and(
                pointWhere(previous.agenda),
                or(
                    isNull(agendaPoints.groupKey),
                    ne(agendaPoints.groupKey, "delivered"),
                ),
                previous.agenda.recordingItemId
                    ? eq(agendaPoints.summaryOutcome, "not_covered")
                    : isNull(agendaPoints.discussedAt),
            ),
        );
    const existing = await tx
        .select({ originPointId: agendaSuggestions.originPointId })
        .from(agendaSuggestions)
        .where(
            and(
                eq(agendaSuggestions.agendaId, access.agenda.id),
                eq(agendaSuggestions.userId, access.agenda.userId),
            ),
        );
    const referencedItems = [
        ...new Set(points.flatMap((point) => point.sources?.itemIds ?? [])),
    ];
    const referencedTasks = [
        ...new Set(points.flatMap((point) => point.sources?.taskIds ?? [])),
    ];
    const taskSources = await lockAgendaSourceTasksInTx(tx, referencedTasks);
    const sourceIds = [
        ...new Set([
            ...referencedItems,
            ...taskSources.flatMap((task) =>
                task.itemId ? [task.itemId] : [],
            ),
        ]),
    ];
    const allowedSources = new Set(
        sourceIds.length
            ? (
                  await tx
                      .select({ id: chatterItems.id })
                      .from(chatterItems)
                      .where(
                          and(
                              inArray(chatterItems.id, sourceIds),
                              agendaInputItemCondition(access.item.id),
                          ),
                      )
              ).map((item) => item.id)
            : [],
    );
    const offered = points.filter(
        (point) =>
            (point.sources?.itemIds ?? []).every((id) =>
                allowedSources.has(id),
            ) &&
            (point.sources?.taskIds ?? []).every((id) => {
                const task = taskSources.find((task) => task.id === id);
                return (
                    task && (!task.itemId || allowedSources.has(task.itemId))
                );
            }) &&
            !existing.some(
                (suggestion) => suggestion.originPointId === point.id,
            ),
    );
    if (offered.length) {
        await tx.insert(agendaSuggestions).values(
            offered.map((point) => ({
                agendaId: access.agenda.id,
                userId: access.agenda.userId,
                kind: "carry_over" as const,
                text: point.text,
                originPointId: point.id,
                sources: {
                    itemIds: [
                        ...new Set(
                            [
                                previous.agenda.recordingItemId ??
                                    previous.agenda.meetingItemId ??
                                    "",
                                ...(point.sources?.itemIds ?? []),
                            ].filter(Boolean),
                        ),
                    ],
                    taskIds: [...new Set(point.sources?.taskIds ?? [])],
                },
                createdByUserId: userId,
            })),
        );
    }
}

async function carryOver(
    tx: MeetingTx,
    access: { agenda: Agenda; item: { id: string } },
    folderIds: readonly string[],
    userId: string,
    orgUserId: string | null,
) {
    for (const folderId of [...new Set(folderIds)])
        await carryOverInFolders(tx, access, [folderId], userId, orgUserId);
}

/** Reconsider automatic preparation when the owner explicitly changes a planned agenda's filing. */
export async function refreshMeetingFolderContext(
    ownerUserId: string,
    itemId: string,
) {
    const tasksViewer = {
        ...(await taskViewerById(ownerUserId)),
        includeReceived: true,
    };
    await editMeeting(ownerUserId, itemId, "manage", async (tx, access) => {
        if (access.agenda.state !== "planned") return false;
        const folders = await meetingFolders(tx, itemId, ownerUserId);
        const folderIds = folders.map((folder) => folder.id);
        if (!folderIds.length && !access.agenda.snapshotSourceItemId)
            return false;
        if (!access.agenda.taskSourceItemId && !access.agenda.noTaskSource)
            await snapshotTasks(
                tx,
                access.agenda,
                folderIds,
                tasksViewer,
                true,
            );
        await carryOver(
            tx,
            access,
            folderIds,
            ownerUserId,
            access.viewer.orgUserId,
        );
    });
}

/** Create and file a meeting, returning a visible existing event agenda on repeated requests. */
export async function prepareMeeting(
    userId: string,
    raw: z.input<typeof createMeetingInput>,
    origin?: string,
) {
    const input = createMeetingInput.parse(raw);
    const [folder, viewer, tasksViewer] = await Promise.all([
        assertCategorizableFolder(userId, input.folderId),
        meetingViewer(userId),
        taskViewerById(userId).then((viewer) => ({
            ...viewer,
            includeReceived: true,
        })),
    ]);
    const event = input.calendarEventId
        ? await getCalendarEvent(userId, input.calendarEventId)
        : null;
    const start = event
        ? new Date(event.start)
        : input.start
          ? new Date(input.start)
          : null;
    const end = event
        ? new Date(event.end)
        : input.end
          ? new Date(input.end)
          : null;
    const title = event?.title ?? input.title;
    if (!title) invalid("Provide a title or calendar event");
    if (end && (!start || end <= start))
        invalid("Meeting end must follow its start");
    const result = await db.transaction(async (tx) => {
        if (viewer.orgUserId) await lockOrgTree(tx);
        if (event) {
            await lockMeetingEvent(tx, event.id);
            const [existing] = await listMeetingRows(
                userId,
                viewer.orgUserId,
                {
                    calendarEventId: event.id,
                    includePast: true,
                    includeAbsorbed: true,
                    includeCounts: false,
                    isCurator: viewer.curator,
                },
                tx,
            );
            if (existing) return { id: existing.agenda.id, existing: true };
        }
        if (folder.scope !== "org")
            await lockCategorizableFolderInTx(tx, userId, folder.folderId);
        const itemId = nanoid();
        const at = new Date();
        await tx.insert(chatterItems).values({
            id: itemId,
            userId,
            kind: "meeting",
            title: encryptText(title),
            occurredAt: start ?? at,
        });
        const [agenda] = await tx
            .insert(meetingAgendas)
            .values({
                userId,
                meetingItemId: itemId,
                calendarEventId: event?.id,
                calendarSeriesId: event?.recurringEventId,
                calendarSnapshot: event ? encryptCalendarSnapshot(event) : null,
                calendarRefreshedAt: event ? at : null,
                plannedStart: start,
                plannedEnd: end,
                timeSet: start !== null,
            })
            .returning();
        if (folder.scope === "org")
            await shareItemToOrganizationFolderInTx(tx, {
                ownerUserId: userId,
                itemId,
                folderId: folder.folderId,
                orgUserId: folder.ownerId,
                canReadRestricted: viewer.curator,
            });
        else
            await tx
                .insert(recordingFolderAssignments)
                .values({ userId, itemId, folderId: folder.folderId });
        await notifyFolderReceiversInTx(tx, userId, itemId, folder.folderId);
        await snapshotTasks(tx, agenda, [folder.folderId], tasksViewer);
        await carryOver(
            tx,
            { agenda, item: { id: itemId } },
            [folder.folderId],
            userId,
            viewer.orgUserId,
        );
        return { id: agenda.id, existing: false };
    });
    if (!result.existing)
        await meetingListChanged(folder.scope === "org", [userId], origin);
    return { ...result, meeting: await getMeeting(userId, result.id) };
}

/** List visible meetings with bounded payloads for calendar picking and recorder reminders. */
export async function listMeetings(
    userId: string,
    input: Parameters<typeof listMeetingRows>[2] = {},
) {
    const viewer = await meetingViewer(userId);
    const { orgUserId } = viewer;
    const isCurator = input?.isCurator ?? viewer.curator;
    const organizationOnly = input?.organizationOnly;
    const [rows, navigation] = await Promise.all([
        listMeetingRows(userId, orgUserId, {
            ...input,
            isCurator,
            includeCalendarSnapshot: false,
        }),
        meetingFolderNavigation(userId, orgUserId),
    ]);
    if (rows.length === 0) return [];

    const attachedIds = rows.flatMap(({ agenda }) =>
        agenda.recordingItemId ? [agenda.recordingItemId] : [],
    );
    const originalMeetings = rows.flatMap(({ agenda }) =>
        agenda.meetingItemId
            ? [{ itemId: agenda.meetingItemId, ownerId: agenda.userId }]
            : [],
    );
    const itemIds = originalMeetings.map(({ itemId }) => itemId);
    let folderVisibility: SQL | undefined;
    let recordingVisibility: SQL;
    if (organizationOnly) {
        folderVisibility = and(
            orgUserId ? eq(recordingFolders.userId, orgUserId) : sql`false`,
            eq(recordingFolderAssignments.withheld, false),
            isNull(recordingFolders.restrictedAt),
        );
        recordingVisibility = orgUserId
            ? sharedItemCondition(orgUserId)
            : sql`false`;
    } else {
        folderVisibility = or(
            eq(recordingFolderAssignments.userId, userId),
            placementVisibleCondition({ userId, isCurator }),
        );
        recordingVisibility = meetingVisibility(
            userId,
            orgUserId,
            chatterItems,
            isCurator,
        );
    }

    const [folders, editors, visibleRecordings, filings, receipts] =
        await Promise.all([
            db
                .select({
                    itemId: recordingFolderAssignments.itemId,
                    id: recordingFolders.id,
                    name: recordingFolders.name,
                    userId: recordingFolders.userId,
                    parentId: recordingFolders.parentId,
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
                        folderVisibility,
                        inArray(recordingFolderAssignments.itemId, itemIds),
                        or(
                            ...originalMeetings.map(({ itemId, ownerId }) =>
                                and(
                                    eq(
                                        recordingFolderAssignments.itemId,
                                        itemId,
                                    ),
                                    eq(
                                        recordingFolderAssignments.userId,
                                        ownerId,
                                    ),
                                ),
                            ),
                        ),
                    ),
                ),
            db
                .selectDistinct({
                    agendaId: agendaPoints.agendaId,
                    id: users.id,
                    name: users.name,
                })
                .from(agendaPoints)
                .innerJoin(users, eq(users.id, agendaPoints.authorUserId))
                .where(
                    or(
                        ...rows.map(({ agenda }) =>
                            and(
                                eq(agendaPoints.agendaId, agenda.id),
                                eq(agendaPoints.userId, agenda.userId),
                            ),
                        ),
                    ),
                ),
            attachedIds.length
                ? db
                      .select({ id: chatterItems.id })
                      .from(chatterItems)
                      .where(
                          and(
                              inArray(chatterItems.id, attachedIds),
                              recordingVisibility,
                          ),
                      )
                : [],
            organizationOnly ? [] : receivedMeetingFilings(userId, itemIds),
            organizationOnly ? [] : receivedMeetingShares(userId, itemIds),
        ]);
    const visibleRecordingIds = new Set(visibleRecordings.map((row) => row.id));
    const publishedOriginalIds = new Set(
        folders.map((folder) => folder.itemId),
    );
    const folderRows = [...folders, ...filings].sort((a, b) =>
        a.id.localeCompare(b.id),
    );
    return rows.map(({ agenda, item, counts, authorName }) => ({
        id: agenda.id,
        meetingItemId:
            organizationOnly &&
            !publishedOriginalIds.has(agenda.meetingItemId ?? "")
                ? null
                : agenda.meetingItemId,
        recordingItemId:
            agenda.recordingItemId &&
            visibleRecordingIds.has(agenda.recordingItemId)
                ? agenda.recordingItemId
                : null,
        title: decryptText(item.title),
        start: agenda.plannedStart,
        end: agenda.plannedEnd,
        timeSet: agenda.timeSet,
        createdAt: agenda.createdAt,
        state: agenda.state,
        liveStartedAt: agenda.liveStartedAt,
        editors: [
            { id: agenda.userId, name: authorName },
            ...editors
                .filter(
                    (editor) =>
                        editor.agendaId === agenda.id &&
                        editor.id !== agenda.userId,
                )
                .map(({ id, name }) => ({ id, name })),
        ],
        calendarEventId: agenda.calendarEventId,
        calendarSeriesId: agenda.calendarSeriesId,
        author: { id: agenda.userId, name: authorName },
        own: agenda.userId === userId,
        recorded: !!agenda.recordingItemId,
        received: receipts.some(
            (share) => share.itemId === agenda.meetingItemId,
        ),
        folders: [
            ...new Map(
                folderRows
                    .filter((folder) => folder.itemId === agenda.meetingItemId)
                    .flatMap((folder) => {
                        const visible = navigation.project(folder);
                        return visible ? [[visible.id, visible] as const] : [];
                    }),
            ).values(),
        ],
        counts,
        version: agenda.version,
    }));
}

function buildPointTree<T extends { id: string; parentId: string | null }>(
    points: T[],
    parentId: string | null = null,
): (T & { children: ReturnType<typeof buildPointTree<T>> })[] {
    return points
        .filter((point) => point.parentId === parentId)
        .map((point) => ({
            ...point,
            children: buildPointTree(points, point.id),
        }));
}

/** Meeting detail; unchanged polls avoid loading tasks, points and Google. */
export async function getMeeting(
    userId: string,
    id: string,
    since?: number | string,
    webContext = false,
    serviceAccount = false,
) {
    const meetingPrincipal = await meetingViewer(userId);
    if (serviceAccount) meetingPrincipal.curator = false;
    const access = await requireMeetingAccess(userId, id, "view", {
        viewer: meetingPrincipal,
        organizationOnly: serviceAccount,
    });
    if (serviceAccount && !access.shared)
        throw new AppError(ErrorCode.NOT_FOUND, ErrorCode.NOT_FOUND, 404);
    if (serviceAccount) {
        since = undefined;
        access.permissions.edit = false;
        access.permissions.manage = false;
    }

    let { agenda } = access;
    const { item } = access;
    const viewerPromise = taskViewerById(userId).then((value) => ({
        ...value,
        includeReceived: !serviceAccount,
        ...(serviceAccount ? { isCurator: false, isOrg: true } : {}),
    }));
    const numericPoll =
        !agenda.recordingItemId && Number(since) === agenda.version;
    const [
        presence,
        [suggestionJob],
        openBlockTasks,
        numericDraftDependencies,
    ] = await Promise.all([
        agendaRecordingBy(userId, agenda.id),
        db
            .select({
                status: asyncJobs.status,
                errorCode: asyncJobs.errorCode,
            })
            .from(asyncJobs)
            .where(
                and(
                    eq(asyncJobs.subjectId, agenda.id),
                    eq(asyncJobs.kind, "agenda.suggestions"),
                ),
            )
            .orderBy(
                sql`case when ${asyncJobs.status} in ('pending', 'processing') then 0 else 1 end`,
                desc(asyncJobs.createdAt),
                desc(asyncJobs.id),
            )
            .limit(1),
        viewerPromise.then((viewer) =>
            eligibleBlockTasks(
                db,
                viewer,
                item.id,
                inArray(recordingTasks.id, openBlockTaskIds(agenda)),
            ),
        ),
        numericPoll ? openBlockTaskIds(agenda).limit(1) : [],
    ]);
    const job = {
        state:
            suggestionJob?.status === "pending"
                ? ("queued" as const)
                : suggestionJob?.status === "processing"
                  ? ("running" as const)
                  : suggestionJob?.status === "failed"
                    ? ("failed" as const)
                    : null,
        ...(suggestionJob?.status === "failed" && suggestionJob.errorCode
            ? { errorCode: suggestionJob.errorCode }
            : {}),
    };
    const taskCursor = openBlockTasks.length
        ? `:t${createHash("sha256").update(JSON.stringify(openBlockTasks)).digest("hex").slice(0, 16)}`
        : "";
    const cursorSuffix = `${agenda.recordingItemId ? (access.recordingVisible ? "visible" : "hidden") : "standalone"}:${job.state ?? "idle"}${presence.cursor}${taskCursor}`;
    const cursor = `${agenda.version}:${cursorSuffix}`;
    if (agenda.recordingItemId && since === cursor)
        return { unchanged: true as const, version: agenda.version, cursor };
    if (
        ((!presence.cursor &&
            numericPoll &&
            !numericDraftDependencies.length) ||
            since === cursor) &&
        !agenda.recordingItemId &&
        (!agenda.calendarEventId ||
            (agenda.calendarRefreshedAt &&
                agenda.calendarRefreshedAt.getTime() > Date.now() - 10 * 60000))
    ) {
        const [changedTask] = await db
            .select({ id: agendaTasks.taskId })
            .from(agendaTasks)
            .innerJoin(
                recordingTasks,
                eq(recordingTasks.id, agendaTasks.taskId),
            )
            .where(
                and(
                    eq(agendaTasks.agendaId, agenda.id),
                    eq(agendaTasks.userId, agenda.userId),
                    sql`${recordingTasks.updatedAt} > ${agenda.updatedAt.toISOString()}::timestamp`,
                ),
            )
            .limit(1);
        if (!changedTask)
            return {
                unchanged: true as const,
                version: agenda.version,
                cursor,
            };
        const [refreshed] = await db
            .update(meetingAgendas)
            .set({
                version: sql`${meetingAgendas.version} + 1`,
                updatedAt: new Date(),
            })
            .where(whereAgenda(agenda))
            .returning();
        agenda = refreshed;
        await publishAgendaEventInTx(db, agenda.id, String(agenda.version));
    }
    const viewer = await viewerPromise;
    const [
        allPoints,
        links,
        suggestions,
        folders,
        event,
        navigation,
        receipts,
        filings,
        receivedFolders,
        originalItems,
    ] = await Promise.all([
        db
            .select({
                ...getTableColumns(agendaPoints),
                visible: sql<boolean>`${agendaPointTaskSourcesVisible(viewer)}`,
            })
            .from(agendaPoints)
            .where(pointWhere(agenda))
            .orderBy(asc(agendaPoints.position), asc(agendaPoints.id)),
        db
            .select({
                ...getTableColumns(agendaTasks),
                statusChangedByUserId: recordingTasks.statusChangedByUserId,
            })
            .from(agendaTasks)
            .innerJoin(
                recordingTasks,
                eq(recordingTasks.id, agendaTasks.taskId),
            )
            .where(
                and(
                    eq(agendaTasks.agendaId, agenda.id),
                    eq(agendaTasks.userId, agenda.userId),
                ),
            )
            .orderBy(asc(agendaTasks.position), asc(agendaTasks.taskId)),
        db
            .select()
            .from(agendaSuggestions)
            .where(suggestionWhere(agenda))
            .orderBy(asc(agendaSuggestions.createdAt)),
        agenda.meetingItemId
            ? meetingFolders(
                  db,
                  agenda.meetingItemId,
                  agenda.userId,
                  serviceAccount
                      ? and(
                            access.viewer.orgUserId
                                ? eq(
                                      recordingFolders.userId,
                                      access.viewer.orgUserId,
                                  )
                                : sql`false`,
                            eq(recordingFolderAssignments.withheld, false),
                            isNull(recordingFolders.restrictedAt),
                        )
                      : agenda.userId === userId
                        ? undefined
                        : placementVisibleCondition({
                              userId,
                              isCurator: access.viewer.curator,
                          }),
              )
            : [],
        readMeetingCalendarSnapshot(agenda),
        meetingFolderNavigation(userId, access.viewer.orgUserId),
        serviceAccount
            ? []
            : receivedMeetingShares(
                  userId,
                  agenda.meetingItemId ? [agenda.meetingItemId] : [],
              ),
        serviceAccount
            ? []
            : receivedMeetingFilings(
                  userId,
                  agenda.meetingItemId ? [agenda.meetingItemId] : [],
              ),
        !serviceAccount && agenda.userId !== userId
            ? listVisibleItemFolders(
                  userId,
                  agenda.meetingItemId ? [agenda.meetingItemId] : [],
              )
            : [],
        agenda.meetingItemId && agenda.meetingItemId !== item.id
            ? db
                  .select({ title: chatterItems.title })
                  .from(chatterItems)
                  .where(
                      and(
                          eq(chatterItems.id, agenda.meetingItemId),
                          eq(chatterItems.userId, agenda.userId),
                          serviceAccount
                              ? access.viewer.orgUserId
                                  ? sharedItemCondition(access.viewer.orgUserId)
                                  : sql`false`
                              : undefined,
                      ),
                  )
            : [],
    ]);
    const points = allPoints.flatMap(({ visible, ...point }) =>
        visible ? [point] : [],
    );
    const blockPayloads = new Map(
        suggestions
            .filter((suggestion) => suggestion.kind === "block")
            .map((suggestion) => [suggestion.id, readBlockPayload(suggestion)]),
    );
    const suggestionTaskIds = [
        ...new Set(
            [...suggestions, ...points].flatMap(
                (entry) => entry.sources?.taskIds ?? [],
            ),
        ),
    ];
    const sourceItemIds = [
        ...new Set([
            ...[...suggestions, ...points].flatMap(
                (entry) => entry.sources?.itemIds ?? [],
            ),
            ...[...blockPayloads.values()].flatMap((payload) =>
                [
                    payload?.window?.predecessorItemId,
                    payload?.window?.sinceItemId,
                ].filter((id): id is string => !!id),
            ),
            ...[agenda.taskSourceItemId, agenda.snapshotSourceItemId].filter(
                (id): id is string => id !== null,
            ),
        ]),
    ];
    const blockTaskIds = [
        ...new Set(
            suggestions
                .filter((suggestion) => suggestion.kind === "block")
                .flatMap((suggestion) => suggestion.sources.taskIds),
        ),
    ];
    const [sourceRows, taskRows, eligibleTasks] = await Promise.all([
        sourceItemIds.length
            ? db
                  .select({
                      id: chatterItems.id,
                      title: chatterItems.title,
                      occurredAt: chatterItems.occurredAt,
                  })
                  .from(chatterItems)
                  .where(
                      and(
                          inArray(chatterItems.id, sourceItemIds),
                          agendaSourceItemVisibility(
                              userId,
                              access.viewer.orgUserId,
                              access.viewer.curator,
                              serviceAccount,
                          ),
                      ),
                  )
            : [],
        getVisibleTasks(
            viewer,
            [
                ...new Set([
                    ...links.map((link) => link.taskId),
                    ...suggestionTaskIds,
                ]),
            ],
            true,
        ),
        blockTaskIds.length
            ? eligibleBlockTasks(
                  db,
                  viewer,
                  item.id,
                  inArray(recordingTasks.id, blockTaskIds),
              )
            : [],
    ]);
    const visibleItems = new Map(sourceRows.map((row) => [row.id, row]));
    const visibleTasks = new Map(taskRows.map((task) => [task.id, task]));
    const eligibleTaskIds = new Set(eligibleTasks.map(({ id }) => id));
    const taskRootIds = new Set(
        links.flatMap((link) => (link.blockPointId ? [link.blockPointId] : [])),
    );
    const visibleSuggestions = suggestions
        .filter(
            (suggestion) =>
                (suggestion.kind !== "block" ||
                    blockPayloads.get(suggestion.id)) &&
                hasVisibleAgendaSources(
                    suggestion.sources,
                    visibleItems,
                    visibleTasks,
                ),
        )
        .flatMap(({ payload: _payload, ...suggestion }) => {
            const draft = blockPayloads.get(suggestion.id);
            const root = draft?.rootPointId
                ? points.find(
                      (point) =>
                          point.id === draft.rootPointId &&
                          point.parentId === null,
                  )
                : undefined;
            if (draft?.rootPointId && !root) return [];
            const pointIds = (draft?.pointIds ?? []).filter((id) => {
                const point = points.find((entry) => entry.id === id);
                return (
                    point &&
                    (access.permissions.manage ||
                        point.authorUserId === userId) &&
                    canJoinBlock(allPoints, point, taskRootIds)
                );
            });
            if (
                draft?.pointIds?.length &&
                !draft.lines.length &&
                !pointIds.length
            )
                return [];
            const window = projectBlockWindow(draft?.window, visibleItems);
            return {
                ...suggestion,
                text: decryptText(root?.text ?? suggestion.text),
                ...(draft
                    ? {
                          block: {
                              order: draft.order,
                              ...(root ? { rootPointId: root.id } : {}),
                              ...(pointIds.length ? { pointIds } : {}),
                              lines: draft.lines.filter(
                                  (line) =>
                                      line.kind !== "task" ||
                                      eligibleTaskIds.has(line.taskId),
                              ),
                              ...(window ? { window } : {}),
                          },
                      }
                    : {}),
            };
        });
    const visibleSuggestionTaskIds = new Set(
        visibleSuggestions
            .filter((suggestion) => suggestion.state === "open")
            .flatMap((suggestion) =>
                suggestion.block
                    ? (suggestion.sources?.taskIds ?? []).filter((id) =>
                          eligibleTaskIds.has(id),
                      )
                    : (suggestion.sources?.taskIds ?? []),
            ),
    );
    const taskSource = agenda.snapshotSourceItemId
        ? visibleItems.get(agenda.snapshotSourceItemId)
        : undefined;
    const shownPointIds = new Set(points.map((point) => point.id));
    const tree = points
        .map((point) => ({
            ...readPoint(point),
            ...(isLifted(shownPointIds, point)
                ? { parentId: null, inHiddenBlock: true as const }
                : {}),
            ...(point.sources?.taskIds.some((id) => {
                const task = visibleTasks.get(id);
                return task?.source === "personal" || task?.source === "direct";
            })
                ? { hasItemlessTaskSource: true as const }
                : {}),
            originPointId:
                serviceAccount &&
                (!point.sources ||
                    !hasVisibleAgendaSources(
                        point.sources,
                        visibleItems,
                        visibleTasks,
                    ))
                    ? null
                    : point.originPointId,
            summaryOutcome:
                agenda.recordingItemId && !access.recordingVisible
                    ? null
                    : point.summaryOutcome,
        }))
        .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
    const pointTree = buildPointTree(tree);
    const rootPointIds = new Set(pointTree.map((point) => point.id));
    const tasks = links.flatMap((link) => {
        const task = visibleTasks.get(link.taskId);
        const placed =
            link.blockPointId !== null && rootPointIds.has(link.blockPointId);
        return task
            ? [
                  {
                      ...task,
                      removedAt: link.removedAt,
                      agendaNote: link.note ? decryptText(link.note) : null,
                      agendaOrigin: link.origin,
                      agendaVersion: link.version,
                      agendaUpdatedAt: link.updatedAt,
                      agendaUpdatedByUserId: link.updatedByUserId,
                      statusChangedByUserId: link.statusChangedByUserId,
                      position: link.position,
                      blockPointId: placed ? link.blockPointId : null,
                      blockPosition: placed ? link.blockPosition : null,
                  },
              ]
            : [];
    });
    const authorIds = [
        ...new Set([
            agenda.userId,
            ...points.flatMap((point) =>
                [
                    point.authorUserId,
                    point.updatedByUserId,
                    point.discussedByUserId,
                ].filter((id): id is string => id !== null),
            ),
            ...links
                .filter((link) => visibleTasks.has(link.taskId))
                .flatMap((link) =>
                    link.updatedByUserId ? [link.updatedByUserId] : [],
                ),
            ...tasks.flatMap((task) =>
                task.statusChangedByUserId ? [task.statusChangedByUserId] : [],
            ),
        ]),
    ];
    const authors = await db
        .select({ id: users.id, name: users.name })
        .from(users)
        .where(inArray(users.id, authorIds));
    let canExportCalendar: boolean | null = event?.organizer?.self === true;
    if (agenda.calendarEventId && agenda.userId !== userId) {
        const connection = await getGoogleConnectionStatus(userId);
        canExportCalendar =
            connection?.status === "active" &&
            connection.email &&
            event?.organizer?.email
                ? connection.email.trim().toLowerCase() ===
                  event.organizer.email.trim().toLowerCase()
                : null;
    }
    const standaloneItemId = !agenda.recordingItemId
        ? agenda.meetingItemId
        : null;
    const [invitees, folderRecordings, attachmentAudience] = await Promise.all([
        event ? meetingInvitees(userId, event.attendees) : [],
        webContext && folders.length
            ? db
                  .selectDistinct({ id: chatterItems.id })
                  .from(recordingFolderAssignments)
                  .innerJoin(
                      chatterItems,
                      eq(chatterItems.id, recordingFolderAssignments.itemId),
                  )
                  .where(
                      and(
                          inArray(
                              recordingFolderAssignments.folderId,
                              folders.map((folder) => folder.id),
                          ),
                          eq(chatterItems.kind, "audio"),
                          meetingVisibility(
                              userId,
                              access.viewer.orgUserId,
                              chatterItems,
                              access.viewer.curator,
                              serviceAccount,
                          ),
                      ),
                  )
            : [],
        access.permissions.edit && standaloneItemId
            ? retryOnDeadlock(() =>
                  db.transaction(
                      async (tx) =>
                          (
                              await meetingAttachmentAudienceInTx(tx, {
                                  itemId: standaloneItemId,
                                  ownerUserId: agenda.userId,
                                  actorUserId: userId,
                                  isCurator: access.viewer.curator,
                                  orgUserId: access.viewer.orgUserId,
                                  folderIds: folders.map((folder) => folder.id),
                              })
                          ).disclosure,
                  ),
              )
            : undefined,
    ]);
    const storedGroupOrder =
        decryptJsonField<string[]>(agenda.taskGroupOrder) ?? [];
    const taskGroups = groupAgendaTasks(
        tasks.filter((task) => !task.removedAt),
        invitees,
        storedGroupOrder,
    );
    const {
        calendarSnapshot: _snapshot,
        calendarRefreshedAt: _refreshedAt,
        outcomeUnplanned: _unplanned,
        outcomeSummaryId: _summaryId,
        ...publicAgenda
    } = agenda;
    return {
        unchanged: false as const,
        ...publicAgenda,
        meetingItemId:
            serviceAccount &&
            agenda.meetingItemId !== item.id &&
            !originalItems.length
                ? null
                : agenda.meetingItemId,
        taskGroupOrder: projectAgendaTaskGroupOrder(
            storedGroupOrder,
            taskGroups,
        ),
        recordingItemId: access.recordingVisible
            ? agenda.recordingItemId
            : null,
        noTaskSource:
            agenda.recordingItemId && !access.recordingVisible
                ? false
                : agenda.noTaskSource,
        taskSourceItemId:
            agenda.recordingItemId && !access.recordingVisible
                ? null
                : agenda.taskSourceItemId &&
                    visibleItems.has(agenda.taskSourceItemId)
                  ? agenda.taskSourceItemId
                  : null,
        snapshotSourceItemId:
            agenda.recordingItemId && !access.recordingVisible
                ? null
                : agenda.snapshotSourceItemId &&
                    visibleItems.has(agenda.snapshotSourceItemId)
                  ? agenda.snapshotSourceItemId
                  : null,
        cursor: `${agenda.version}:${cursorSuffix}`,
        recordingBy: presence.recordingBy,
        attachedRecording: agenda.recordingItemId
            ? { visible: access.recordingVisible }
            : null,
        title: decryptText(item.title),
        agendaTitle: decryptText(originalItems[0]?.title ?? item.title),
        permissions: access.permissions,
        authors,
        canExportCalendar,
        redirectTo: await meetingRecordingRedirect(userId, access),
        shared: access.shared,
        receivedFolders,
        receivedShare: receipts[0] ?? null,
        folders: [
            ...new Map(
                [...folders, ...filings].flatMap((folder) => {
                    const visible = navigation.project(folder);
                    return visible ? [[visible.id, visible] as const] : [];
                }),
            ).values(),
        ],
        ...(attachmentAudience ? { attachmentAudience } : {}),
        invitees,
        ...(webContext
            ? {
                  folderRecordingIds: folderRecordings.map(
                      (recording) => recording.id,
                  ),
                  suggestionTasks: [...visibleTasks.values()]
                      .filter((task) => visibleSuggestionTaskIds.has(task.id))
                      .map(
                          ({
                              id,
                              text,
                              status,
                              assignee,
                              assigneeHint,
                              dueDate,
                          }) => ({
                              id,
                              text,
                              status,
                              assignee,
                              assigneeHint,
                              dueDate,
                          }),
                      ),
              }
            : {}),
        taskSource:
            taskSource && (!agenda.recordingItemId || access.recordingVisible)
                ? {
                      ...taskSource,
                      title: decryptText(taskSource.title),
                      automatic: agenda.taskSourceItemId === null,
                  }
                : null,
        points: tree,
        textProtocol: 1,
        pointTree,
        tasks,
        taskGroups,
        suggestions: visibleSuggestions,
        aiSuggestions: {
            ...(agenda.recordingItemId
                ? { available: false, reason: null }
                : await agendaSuggestionsAvailability(userId, agenda.id)),
            job,
        },
        ...(agenda.recordingItemId && !access.recordingVisible
            ? {}
            : {
                  outcomeSummaryId: agenda.outcomeSummaryId,
                  outcomeUnplanned:
                      decryptJsonField<string[]>(agenda.outcomeUnplanned) ?? [],
              }),
        calendar: event
            ? {
                  organizer: event.organizer
                      ? {
                            self: event.organizer.self,
                            name: event.organizer.name,
                        }
                      : undefined,
                  htmlLink: event.htmlLink,
                  attendeeCount: event.attendees.length,
                  externalInviteeCount: event.organizer?.email
                      ? event.attendees.filter(
                            (attendee) =>
                                attendee.email &&
                                attendee.email.split("@")[1]?.toLowerCase() !==
                                    event.organizer?.email
                                        ?.split("@")[1]
                                        ?.toLowerCase(),
                        ).length
                      : null,
              }
            : null,
    };
}

async function agendaOrderContext(
    userId: string,
    id: string,
    withInvitees = false,
) {
    const { agenda } = await requireMeetingAccess(userId, id, "edit");
    const viewer = { ...(await taskViewerById(userId)), includeReceived: true };
    const links = await agendaOrderLinks(db, agenda);
    const event =
        withInvitees && agenda.calendarEventId
            ? cachedMeetingCalendarSnapshot(agenda)
            : null;
    const [tasks, invitees] = await Promise.all([
        getVisibleTasks(
            viewer,
            links.filter((link) => !link.removedAt).map((link) => link.taskId),
            true,
        ),
        event ? meetingInvitees(userId, event.attendees) : [],
    ]);
    return { agenda, links, tasks, invitees, viewer };
}

function agendaOrderLinks(executor: Pick<MeetingTx, "select">, agenda: Agenda) {
    return executor
        .select()
        .from(agendaTasks)
        .where(
            and(
                eq(agendaTasks.agendaId, agenda.id),
                eq(agendaTasks.userId, agenda.userId),
            ),
        )
        .orderBy(asc(agendaTasks.taskId));
}

async function checkedAgendaOrderLinks(
    tx: MeetingTx,
    agenda: Agenda,
    context: Awaited<ReturnType<typeof agendaOrderContext>>,
) {
    const links = await agendaOrderLinks(tx, agenda);
    if (
        agenda.id !== context.agenda.id ||
        agenda.userId !== context.agenda.userId ||
        links.length !== context.links.length ||
        links.some(
            (link, index) =>
                link.taskId !== context.links[index].taskId ||
                link.removedAt?.getTime() !==
                    context.links[index].removedAt?.getTime(),
        )
    )
        throw new AppError(ErrorCode.CONFLICT, "Agenda tasks changed", 409);
    const taskIds = links
        .filter((link) => !link.removedAt)
        .map((link) => link.taskId);
    const tasks = taskIds.length
        ? await tx
              .select({
                  id: recordingTasks.id,
                  assigneeName: people.displayName,
                  assigneeHint: recordingTasks.assigneeHint,
              })
              .from(recordingTasks)
              .leftJoin(
                  chatterItems,
                  eq(chatterItems.id, recordingTasks.itemId),
              )
              .leftJoin(people, eq(people.id, recordingTasks.assigneePersonId))
              .where(
                  and(
                      inArray(recordingTasks.id, taskIds),
                      ne(recordingTasks.status, "proposed"),
                      isNull(chatterItems.deletedAt),
                      or(
                          isNull(recordingTasks.itemId),
                          inArray(chatterItems.kind, ["audio", "mail"]),
                      ),
                      taskVisible(context.viewer, ANY_TASK_ITEM, true),
                  ),
              )
              .for("share", { of: recordingTasks })
        : [];
    const groupKeys = new Map(
        tasks.map((task) => [
            task.id,
            agendaTaskGroupKey(
                (task.assigneeName ? decryptText(task.assigneeName) : null) ??
                    (task.assigneeHint ? decryptText(task.assigneeHint) : null),
            ),
        ]),
    );
    if (
        tasks.length !== context.tasks.length ||
        context.tasks.some(
            (task) =>
                groupKeys.get(task.id) !==
                agendaTaskGroupKey(task.assignee?.name ?? task.assigneeHint),
        )
    )
        throw new AppError(
            ErrorCode.CONFLICT,
            "Agenda task groups changed",
            409,
        );
    return links;
}

/** Change meeting metadata or resnapshot its task source under the agenda lock. */
export async function patchMeeting(
    userId: string,
    id: string,
    raw: z.input<typeof patchMeetingInput>,
    origin?: string,
) {
    const input = patchMeetingInput.parse(raw);
    // Lists show the title, the time and whether the meeting is live.
    const listed = [
        input.title,
        input.start,
        input.end,
        input.calendarEventId,
        input.state,
    ].some((value) => value !== undefined);
    let listing: { shared: boolean; ownerUserId: string } | undefined;
    if (input.noTaskSource && input.taskSourceItemId)
        invalid("No task source cannot be combined with a recording");
    const calendarLookup = input.calendarEventId
        ? await getCalendarEvent(userId, input.calendarEventId).then(
              (event) => ({ event }),
              (error: unknown) => ({ error }),
          )
        : null;
    const tasksViewer = {
        ...(await taskViewerById(userId)),
        includeReceived: true,
    };
    const orderContext =
        input.taskGroupOrder !== undefined
            ? await agendaOrderContext(userId, id, true)
            : null;
    const groupOrderOnly =
        input.taskGroupOrder !== undefined &&
        Object.keys(input).every((key) =>
            ["taskGroupOrder", "previous", "version"].includes(key),
        );
    await editMeeting(
        userId,
        id,
        groupOrderOnly ? "edit" : "manage",
        async (tx, access) => {
            const agenda = access.agenda;
            const noTaskSource =
                input.noTaskSource ??
                (input.taskSourceItemId !== undefined
                    ? false
                    : agenda.noTaskSource);
            const taskSourceItemId = noTaskSource
                ? null
                : input.taskSourceItemId !== undefined
                  ? input.taskSourceItemId
                  : agenda.taskSourceItemId;
            const calendarEventChanged =
                input.calendarEventId !== undefined &&
                input.calendarEventId !== agenda.calendarEventId;
            if (
                input.taskGroupOrder !== undefined ||
                taskSourceItemId !== agenda.taskSourceItemId ||
                noTaskSource !== agenda.noTaskSource ||
                calendarEventChanged
            )
                assertAgendaNotLive(agenda);
            const patchesCalendarEvent =
                input.calendarEventId !== undefined && agenda.state !== "live";
            if (
                patchesCalendarEvent &&
                calendarLookup &&
                "error" in calendarLookup
            )
                throw calendarLookup.error;
            const event =
                patchesCalendarEvent &&
                calendarLookup &&
                "event" in calendarLookup
                    ? calendarLookup.event
                    : null;
            const storedOrder =
                decryptJsonField<string[]>(agenda.taskGroupOrder) ?? [];
            const visibleGroups = orderContext
                ? groupAgendaTasks(
                      orderContext.tasks,
                      orderContext.invitees,
                      storedOrder,
                  )
                : [];
            if (orderContext) {
                await checkedAgendaOrderLinks(tx, agenda, orderContext);
                if (
                    agenda.calendarEventId !==
                        orderContext.agenda.calendarEventId ||
                    JSON.stringify(agenda.calendarSnapshot) !==
                        JSON.stringify(orderContext.agenda.calendarSnapshot)
                )
                    throw new AppError(
                        ErrorCode.CONFLICT,
                        "Meeting invitees changed",
                        409,
                    );
            }
            const current = {
                title: decryptText(access.item.title),
                start: agenda.plannedStart?.toISOString() ?? null,
                end: agenda.plannedEnd?.toISOString() ?? null,
                calendarEventId: agenda.calendarEventId,
                taskSourceItemId: agenda.taskSourceItemId,
                noTaskSource: agenda.noTaskSource,
                taskGroupOrder: projectAgendaTaskGroupOrder(
                    storedOrder,
                    visibleGroups,
                ),
            };
            const metadataFields = [
                "title",
                "start",
                "end",
                "calendarEventId",
                "taskSourceItemId",
                "noTaskSource",
                "taskGroupOrder",
            ] as const;
            const patchesTaskSource =
                input.taskSourceItemId !== undefined ||
                input.noTaskSource !== undefined;
            const fields = metadataFields.filter(
                (field) =>
                    input[field] !== undefined ||
                    (patchesTaskSource &&
                        (field === "taskSourceItemId" ||
                            field === "noTaskSource")),
            );
            if (fields.length === 0 && input.state === agenda.state)
                return false;
            const conflict = input.previous
                ? fields.some((field) => {
                      const previous = input.previous?.[field];
                      return (field === "start" || field === "end") &&
                          typeof previous === "string"
                          ? new Date(previous).toISOString() !== current[field]
                          : field === "taskGroupOrder"
                            ? JSON.stringify(previous) !==
                              JSON.stringify(current[field])
                            : previous !== current[field];
                  })
                : fields.length > 0 &&
                  input.version !== undefined &&
                  input.version !== agenda.version;
            if (conflict)
                throw new AppError(ErrorCode.CONFLICT, "Meeting changed", 409, {
                    version: agenda.version,
                });
            if (
                input.taskGroupOrder !== undefined &&
                (input.taskGroupOrder.length !== visibleGroups.length ||
                    input.taskGroupOrder.some(
                        (key) =>
                            !visibleGroups.some(
                                (group) =>
                                    agendaTaskGroupKey(group.name) === key,
                            ),
                    ))
            )
                throw new AppError(
                    ErrorCode.CONFLICT,
                    "Agenda task groups changed",
                    409,
                );
            if (event) {
                await lockMeetingEvent(tx, event.id);
                const existing = await listMeetingRows(
                    userId,
                    access.viewer.orgUserId,
                    {
                        calendarEventId: event.id,
                        includePast: true,
                        includeAbsorbed: true,
                        includeCounts: false,
                        isCurator: access.viewer.curator,
                    },
                    tx,
                );
                if (existing.some((entry) => entry.agenda.id !== agenda.id))
                    throw new AppError(
                        ErrorCode.CONFLICT,
                        "A visible agenda already exists for this event",
                        409,
                        { agendaId: existing[0].agenda.id },
                    );
            }
            const start = event
                ? new Date(event.start)
                : input.start !== undefined
                  ? input.start
                      ? new Date(input.start)
                      : null
                  : agenda.plannedStart;
            const end = event
                ? new Date(event.end)
                : input.end !== undefined
                  ? input.end
                      ? new Date(input.end)
                      : null
                  : agenda.plannedEnd;
            if (end && (!start || end <= start))
                invalid("Meeting end must follow its start");
            const [updated] = await tx
                .update(meetingAgendas)
                .set({
                    plannedStart: start,
                    plannedEnd: end,
                    timeSet: start !== null,
                    ...(input.taskGroupOrder !== undefined
                        ? {
                              taskGroupOrder: encryptJsonField(
                                  taskGroupOrderInput.parse(
                                      mergeAgendaTaskGroupOrder(
                                          storedOrder,
                                          input.taskGroupOrder,
                                      ),
                                  ),
                              ),
                          }
                        : {}),
                    ...(patchesCalendarEvent
                        ? {
                              calendarEventId: event?.id ?? null,
                              calendarSeriesId: event?.recurringEventId ?? null,
                              calendarSnapshot: calendarSnapshotWithEditors(
                                  event ? encryptCalendarSnapshot(event) : null,
                              ),
                              calendarRefreshedAt: event ? new Date() : null,
                          }
                        : {}),
                    taskSourceItemId,
                    noTaskSource,
                    ...(input.state
                        ? {
                              state: input.state,
                              ...(input.state === "live"
                                  ? {
                                        liveStartedAt:
                                            agenda.liveStartedAt ?? new Date(),
                                        liveEndedAt: null,
                                    }
                                  : input.state === "held"
                                    ? {
                                          liveEndedAt:
                                              agenda.liveEndedAt ?? new Date(),
                                      }
                                    : {}),
                          }
                        : {}),
                })
                .where(whereAgenda(agenda))
                .returning();
            if (agenda.meetingItemId)
                await tx
                    .update(chatterItems)
                    .set({
                        ...(input.title || event
                            ? {
                                  title: encryptText(
                                      input.title ?? event?.title ?? "Meeting",
                                  ),
                                  titleEditedAt: new Date(),
                              }
                            : {}),
                        occurredAt: start ?? agenda.createdAt,
                        updatedAt: new Date(),
                    })
                    .where(
                        and(
                            eq(chatterItems.id, agenda.meetingItemId),
                            eq(chatterItems.userId, agenda.userId),
                        ),
                    );
            if (listed && agenda.meetingItemId) {
                await notifyItemReceiversInTx(
                    tx,
                    agenda.userId,
                    agenda.meetingItemId,
                );
                listing = {
                    shared: access.shared,
                    ownerUserId: agenda.userId,
                };
            }
            if (
                updated.taskSourceItemId !== agenda.taskSourceItemId ||
                updated.noTaskSource !== agenda.noTaskSource ||
                calendarEventChanged
            ) {
                const folders = agenda.meetingItemId
                    ? await meetingFolders(
                          tx,
                          agenda.meetingItemId,
                          agenda.userId,
                      )
                    : [];
                await snapshotTasks(
                    tx,
                    updated,
                    folders.map((folder) => folder.id),
                    tasksViewer,
                );
            }
        },
    );
    if (listing)
        await meetingListChanged(listing.shared, [listing.ownerUserId], origin);
    return getMeeting(userId, id);
}

/** Unfile a standalone agenda through the ordinary item filing permissions and locks. */
export async function removeMeetingFromFolder(
    userId: string,
    id: string,
    folderId: string,
) {
    const { agenda } = await requireMeetingAccess(userId, id, "edit");
    if (!agenda.meetingItemId)
        throw new AppError(ErrorCode.NOT_FOUND, "Meeting not found", 404);
    await removeRecordingFromFolder({
        userId,
        recordingId: agenda.meetingItemId,
        folderId,
        withdraw: true,
    });
    if (agenda.userId === userId)
        await refreshMeetingFolderContext(userId, agenda.meetingItemId);
}

/** Delete a standalone meeting and its agenda, leaving real task changes intact. */
export async function deleteMeeting(
    userId: string,
    id: string,
    origin?: string,
) {
    const listing = { shared: false, ownerUserId: userId };
    await editMeeting(userId, id, "manage", async (tx, { agenda, shared }) => {
        listing.shared = shared;
        listing.ownerUserId = agenda.userId;
        assertAgendaNotLive(agenda);
        // While the rows that say who receives it still exist.
        if (agenda.meetingItemId)
            await notifyItemReceiversInTx(
                tx,
                agenda.userId,
                agenda.meetingItemId,
            );
        await tx.delete(meetingAgendas).where(whereAgenda(agenda));
        if (agenda.meetingItemId)
            await tx
                .delete(chatterItems)
                .where(
                    and(
                        eq(chatterItems.id, agenda.meetingItemId),
                        eq(chatterItems.userId, agenda.userId),
                    ),
                );
        await publishAgendaEventInTx(tx, agenda.id, String(agenda.version + 1));
        return false;
    });
    await meetingListChanged(listing.shared, [listing.ownerUserId], origin);
}

/** Add one point, preserving author attribution and checking the whole resulting tree. */
export async function addPoint(
    userId: string,
    id: string,
    raw: z.input<typeof createPointInput>,
) {
    const input = createPointInput.parse(raw);
    const viewer =
        input.siblingIndex !== undefined
            ? { ...(await taskViewerById(userId)), includeReceived: true }
            : null;
    return editMeeting(
        userId,
        id,
        "edit",
        async (tx, { agenda }) => {
            const points = await tx
                .select({
                    ...getTableColumns(agendaPoints),
                    visible: viewer
                        ? sql<boolean>`${agendaPointTaskSourcesVisible(viewer)}`
                        : sql<boolean>`true`,
                })
                .from(agendaPoints)
                .where(pointWhere(agenda));
            const live = agenda.state === "live";
            const siblingIndex =
                viewer && input.siblingIndex !== undefined
                    ? storedSiblingIndex(
                          points,
                          null,
                          input.parentId ?? null,
                          input.siblingIndex,
                      )
                    : undefined;
            const appendPosition = appendPointPosition(points);
            if (
                input.parentId != null ||
                input.siblingIndex !== undefined ||
                input.groupKey !== undefined ||
                (input.position !== undefined &&
                    input.position !== appendPosition)
            )
                assertAgendaNotLive(agenda);
            if (
                input.siblingIndex !== undefined &&
                input.position !== undefined
            )
                invalid("Use either a sibling index or a position");
            if (
                input.groupKey &&
                !points.some(
                    (point) =>
                        point.id === input.parentId && point.parentId === null,
                )
            )
                invalid("A grouped point must be a child of a root point");
            let next = {
                id: nanoid(),
                parentId: input.parentId ?? null,
                position: live
                    ? appendPosition
                    : (input.position ?? appendPosition),
            };
            if (siblingIndex !== undefined) {
                const ordered = moveAgendaPoint(
                    [
                        ...points.map(({ id, parentId, position }) => ({
                            id,
                            parentId,
                            position,
                        })),
                        next,
                    ],
                    next.id,
                    next.parentId,
                    siblingIndex,
                );
                if (!ordered)
                    throw new AppError(
                        ErrorCode.CONFLICT,
                        "Agenda point siblings changed",
                        409,
                    );
                next = ordered.find((entry) => entry.id === next.id) ?? next;
                const positions = new Map(
                    ordered.map((entry) => [entry.id, entry.position]),
                );
                for (const point of points) {
                    const position = positions.get(point.id);
                    if (position !== undefined && position !== point.position)
                        await tx
                            .update(agendaPoints)
                            .set({
                                position,
                                version: sql`${agendaPoints.version} + 1`,
                            })
                            .where(
                                and(
                                    pointWhere(agenda),
                                    eq(agendaPoints.id, point.id),
                                ),
                            );
                }
            }
            validatePointTree([...points, next]);
            if (!live && input.position !== undefined)
                await tx
                    .update(agendaPoints)
                    .set({ position: sql`${agendaPoints.position} + 1` })
                    .where(
                        and(
                            pointWhere(agenda),
                            sql`${agendaPoints.position} >= ${input.position}`,
                        ),
                    );
            const [point] = await tx
                .insert(agendaPoints)
                .values({
                    ...next,
                    ...pointAttribution(agenda, userId),
                    text: encryptText(input.text),
                    groupKey: input.groupKey,
                    origin: live ? "live" : (input.origin ?? "manual"),
                })
                .returning();
            return readPoint(point);
        },
        true,
    );
}

/** Update or delete a point with optimistic concurrency and per-author structural permissions. */
export async function changePoint(
    userId: string,
    id: string,
    pointId: string,
    raw: z.input<typeof patchPointInput>,
    remove = false,
) {
    const input = patchPointInput.parse(raw);
    const viewer = { ...(await taskViewerById(userId)), includeReceived: true };
    return editMeeting(
        userId,
        id,
        "edit",
        async (tx, access) => {
            const { agenda } = access;
            const points = await tx
                .select({
                    ...getTableColumns(agendaPoints),
                    visible: sql<boolean>`${agendaPointTaskSourcesVisible(viewer)}`,
                })
                .from(agendaPoints)
                .where(pointWhere(agenda));
            const selected = points.find((entry) => entry.id === pointId);
            if (!selected?.visible)
                throw new AppError(
                    ErrorCode.NOT_FOUND,
                    "Agenda point not found",
                    404,
                );
            const { visible: _visible, ...point } = selected;
            const structural =
                remove ||
                input.text !== undefined ||
                input.parentId !== undefined ||
                input.position !== undefined ||
                input.siblingIndex !== undefined;
            if (structural) assertAgendaNotLive(agenda);
            if (
                input.siblingIndex !== undefined &&
                input.position !== undefined
            )
                invalid("Use either a sibling index or a position");
            if (point.version !== input.version) {
                const { groupKey: _groupKey, ...current } = readPoint(point);
                throw new AppError(
                    ErrorCode.CONFLICT,
                    "Agenda point changed",
                    409,
                    {
                        point: current,
                    },
                );
            }
            if (
                structural &&
                point.authorUserId !== userId &&
                !access.permissions.manage
            )
                throw new AppError(
                    ErrorCode.FORBIDDEN,
                    "You may edit only your own points",
                    403,
                );
            const shownIds = new Set(
                points.filter((entry) => entry.visible).map(({ id }) => id),
            );
            if (
                isLifted(shownIds, point) &&
                (input.parentId !== undefined ||
                    input.position !== undefined ||
                    input.siblingIndex !== undefined)
            )
                throw new AppError(
                    ErrorCode.FORBIDDEN,
                    "This point is part of a block you cannot see",
                    403,
                );
            if (remove) {
                const descendants = new Set([point.id]);
                for (let depth = 0; depth < 3; depth++)
                    for (const entry of points)
                        if (entry.parentId && descendants.has(entry.parentId))
                            descendants.add(entry.id);
                if (
                    !access.permissions.manage &&
                    points.some(
                        (entry) =>
                            descendants.has(entry.id) &&
                            entry.authorUserId !== userId,
                    )
                )
                    throw new AppError(
                        ErrorCode.FORBIDDEN,
                        "This point contains another author's points",
                        403,
                    );
                if (input.mergeUp)
                    await tx
                        .update(agendaPoints)
                        .set({
                            parentId: point.parentId,
                            ...(point.parentId === null
                                ? { groupKey: null }
                                : {}),
                            version: sql`${agendaPoints.version} + 1`,
                            updatedAt: new Date(),
                        })
                        .where(
                            and(
                                pointWhere(agenda),
                                eq(agendaPoints.parentId, point.id),
                            ),
                        );
                await deletePointTextDocsInTx(
                    tx,
                    agenda,
                    input.mergeUp ? [point.id] : [...descendants],
                );
                await tx
                    .delete(agendaPoints)
                    .where(
                        and(pointWhere(agenda), eq(agendaPoints.id, pointId)),
                    );
                return null;
            }
            const moved =
                input.siblingIndex !== undefined
                    ? moveAgendaPoint(
                          points,
                          pointId,
                          input.parentId !== undefined
                              ? input.parentId
                              : point.parentId,
                          storedSiblingIndex(
                              points,
                              pointId,
                              input.parentId !== undefined
                                  ? input.parentId
                                  : point.parentId,
                              input.siblingIndex,
                          ),
                      )
                    : points.map((entry) =>
                          entry.id === pointId && input.parentId !== undefined
                              ? { ...entry, parentId: input.parentId }
                              : entry,
                      );
            if (!moved)
                throw new AppError(
                    ErrorCode.CONFLICT,
                    "Agenda point siblings changed",
                    409,
                );
            validatePointTree(moved);
            if (point.parentId === null && input.parentId)
                await tx
                    .update(agendaTasks)
                    .set({ blockPointId: null })
                    .where(
                        and(
                            taskLinkWhere(agenda),
                            eq(agendaTasks.blockPointId, pointId),
                        ),
                    );
            const beforePositions = new Map(
                points.map((point) => [point.id, point.position]),
            );
            if (input.siblingIndex !== undefined)
                for (const entry of moved) {
                    if (
                        entry.id !== pointId &&
                        beforePositions.get(entry.id) !== entry.position
                    )
                        await tx
                            .update(agendaPoints)
                            .set({
                                position: entry.position,
                                version: sql`${agendaPoints.version} + 1`,
                            })
                            .where(
                                and(
                                    pointWhere(agenda),
                                    eq(agendaPoints.id, entry.id),
                                ),
                            );
                }
            if (input.position !== undefined)
                await tx
                    .update(agendaPoints)
                    .set({ position: sql`${agendaPoints.position} + 1` })
                    .where(
                        and(
                            pointWhere(agenda),
                            ne(agendaPoints.id, pointId),
                            sql`${agendaPoints.position} >= ${input.position}`,
                        ),
                    );
            if (input.text !== undefined)
                await replaceAgendaTextInTx(
                    tx,
                    agenda,
                    `point:${point.id}:text`,
                    decryptText(point.text),
                    input.text,
                    userId,
                );
            if (input.note !== undefined)
                await replaceAgendaTextInTx(
                    tx,
                    agenda,
                    `point:${point.id}:note`,
                    decryptText(point.note) ?? "",
                    input.note ?? "",
                    userId,
                );
            const [updated] = await tx
                .update(agendaPoints)
                .set({
                    ...(input.text !== undefined
                        ? { text: encryptText(input.text) }
                        : {}),
                    ...(input.parentId !== undefined
                        ? { parentId: input.parentId }
                        : {}),
                    ...(input.parentId !== undefined &&
                    input.parentId !== point.parentId
                        ? { groupKey: null }
                        : {}),
                    ...(input.siblingIndex !== undefined
                        ? {
                              position: moved.find(
                                  (entry) => entry.id === pointId,
                              )?.position,
                          }
                        : input.position !== undefined
                          ? { position: input.position }
                          : {}),
                    ...(input.discussed !== undefined
                        ? {
                              discussedAt: input.discussed ? new Date() : null,
                              discussedByUserId: input.discussed
                                  ? userId
                                  : null,
                          }
                        : {}),
                    ...(input.note !== undefined
                        ? {
                              note: input.note ? encryptText(input.note) : null,
                              noteAt: new Date(),
                          }
                        : {}),
                    version: point.version + 1,
                    updatedByUserId: userId,
                    updatedAt: new Date(),
                })
                .where(
                    and(
                        pointWhere(agenda),
                        eq(agendaPoints.id, pointId),
                        eq(agendaPoints.version, input.version),
                    ),
                )
                .returning();
            return readPoint(updated);
        },
        true,
    );
}

/** Add an explicitly chosen older visible task to the frozen review list. */
export async function addAgendaTask(
    userId: string,
    id: string,
    taskId: string,
) {
    return addAgendaTasks(userId, id, [taskId]);
}

/** Add older tasks atomically in selection order under the agenda lock. */
export async function addAgendaTasks(
    userId: string,
    id: string,
    rawTaskIds: readonly string[],
) {
    const taskIds = agendaTaskIdsInput.parse(rawTaskIds);
    const viewer = { ...(await taskViewerById(userId)), includeReceived: true };
    await editMeeting(userId, id, "edit", async (tx, { agenda }) => {
        assertAgendaNotLive(agenda);
        const folders = agenda.meetingItemId
            ? await meetingFolders(tx, agenda.meetingItemId, agenda.userId)
            : [];
        const candidates = await tx
            .select({ id: recordingTasks.id })
            .from(recordingTasks)
            .leftJoin(chatterItems, eq(chatterItems.id, recordingTasks.itemId))
            .where(
                and(
                    inArray(recordingTasks.id, taskIds),
                    agendaInputItemCondition(
                        agenda.meetingItemId ?? agenda.recordingItemId ?? "",
                    ),
                    or(
                        olderTaskCondition(
                            viewer,
                            folders.map((folder) => folder.id),
                        ),
                        and(
                            isNull(recordingTasks.itemId),
                            eq(recordingTasks.status, "open"),
                            taskVisible(viewer, ANY_TASK_ITEM, true),
                        ),
                    ),
                ),
            )
            .orderBy(asc(recordingTasks.id))
            .for("key share", { of: recordingTasks });
        const links = await tx
            .select()
            .from(agendaTasks)
            .where(
                and(
                    eq(agendaTasks.agendaId, agenda.id),
                    eq(agendaTasks.userId, agenda.userId),
                ),
            )
            .orderBy(asc(agendaTasks.position), asc(agendaTasks.taskId));
        const eligible = new Set(candidates.map((task) => task.id));
        const current = new Set(
            links.filter((link) => !link.removedAt).map((link) => link.taskId),
        );
        const refusedTaskIds = taskIds.filter(
            (taskId) => !eligible.has(taskId),
        );
        if (refusedTaskIds.length)
            throw new AppError(
                ErrorCode.NOT_FOUND,
                "Open task in this folder not found",
                404,
                { refusedTaskIds },
            );
        const addedTaskIds = taskIds.filter((taskId) => !current.has(taskId));
        if (!addedTaskIds.length) return false;
        const firstPosition = await agendaTaskAppendPosition(
            tx,
            agenda,
            links,
            addedTaskIds.length,
            OLDER_TASK_POSITION_BASE,
        );
        await tx
            .insert(agendaTasks)
            .values(
                addedTaskIds.map((taskId, index) => ({
                    agendaId: agenda.id,
                    userId: agenda.userId,
                    taskId,
                    origin: "older" as const,
                    position: firstPosition + index,
                })),
            )
            .onConflictDoUpdate({
                target: [agendaTasks.agendaId, agendaTasks.taskId],
                set: { removedAt: null, position: sql`excluded.position` },
                setWhere: eq(agendaTasks.userId, agenda.userId),
            });
    });
}

/** Reorder exactly one current assignee group without changing its attribution or membership. */
export async function reorderAgendaTasks(
    userId: string,
    id: string,
    raw: z.input<typeof reorderAgendaTasksInput>,
) {
    const input = reorderAgendaTasksInput.parse(raw);
    const context = await agendaOrderContext(userId, id);
    await editMeeting(userId, id, "edit", async (tx, { agenda }) => {
        assertAgendaNotLive(agenda);
        const links = (
            await checkedAgendaOrderLinks(tx, agenda, context)
        ).filter((link) => !link.removedAt);
        const visible = context.tasks;
        const group = groupAgendaTasks(visible, []).find(
            (group) => agendaTaskGroupKey(group.name) === input.groupKey,
        );
        const ids = new Set(group?.tasks.map((task) => task.id) ?? []);
        if (
            ids.size !== input.taskIds.length ||
            input.taskIds.some((id) => !ids.has(id))
        )
            throw new AppError(
                ErrorCode.CONFLICT,
                "Agenda task group changed",
                409,
            );
        const positions = agendaTaskOrderPositions(
            links.filter((link) => ids.has(link.taskId)),
        );
        for (const [index, taskId] of input.taskIds.entries())
            await tx
                .update(agendaTasks)
                .set({ position: positions[index] })
                .where(
                    and(
                        eq(agendaTasks.agendaId, agenda.id),
                        eq(agendaTasks.userId, agenda.userId),
                        eq(agendaTasks.taskId, taskId),
                    ),
                );
    });
}

/** Update the agenda's task note, snapshot membership or block placement. */
export async function changeAgendaTask(
    userId: string,
    id: string,
    taskId: string,
    change: z.infer<typeof patchAgendaTaskInput>,
) {
    const viewer = { ...(await taskViewerById(userId)), includeReceived: true };
    await editMeeting(userId, id, "edit", async (tx, { agenda }) => {
        if (change.removed !== undefined || change.blockPointId !== undefined)
            assertAgendaNotLive(agenda);
        const [task] = await tx
            .select({ id: recordingTasks.id })
            .from(recordingTasks)
            .leftJoin(chatterItems, eq(chatterItems.id, recordingTasks.itemId))
            .where(
                and(
                    eq(recordingTasks.id, taskId),
                    taskVisible(viewer, ANY_TASK_ITEM, true),
                ),
            )
            .limit(1);
        if (!task)
            throw new AppError(
                ErrorCode.NOT_FOUND,
                "Agenda task not found",
                404,
            );
        let blockPosition = 0;
        if (change.blockPointId) {
            const [root] = await tx
                .select({ id: agendaPoints.id })
                .from(agendaPoints)
                .where(
                    and(
                        pointWhere(agenda),
                        eq(agendaPoints.id, change.blockPointId),
                        isNull(agendaPoints.parentId),
                    ),
                );
            if (!root)
                invalid("Task block must be a root point of this agenda");
            const links = await tx
                .select({
                    taskId: agendaTasks.taskId,
                    position: agendaTasks.blockPosition,
                })
                .from(agendaTasks)
                .where(
                    and(
                        taskLinkWhere(agenda),
                        eq(agendaTasks.blockPointId, root.id),
                        ne(agendaTasks.taskId, taskId),
                    ),
                )
                .orderBy(
                    asc(agendaTasks.blockPosition),
                    asc(agendaTasks.taskId),
                );
            blockPosition = await agendaTaskAppendPosition(
                tx,
                agenda,
                links,
                1,
                0,
                "blockPosition",
            );
        }
        if (change.note !== undefined) {
            const [link] = await tx
                .select({ note: agendaTasks.note })
                .from(agendaTasks)
                .where(
                    and(
                        eq(agendaTasks.agendaId, agenda.id),
                        eq(agendaTasks.userId, agenda.userId),
                        eq(agendaTasks.taskId, taskId),
                    ),
                );
            if (!link)
                throw new AppError(
                    ErrorCode.NOT_FOUND,
                    "Agenda task not found",
                    404,
                );
            await replaceAgendaTextInTx(
                tx,
                agenda,
                `task:${taskId}:note`,
                decryptText(link.note) ?? "",
                change.note ?? "",
                userId,
            );
        }
        const [row] = await tx
            .update(agendaTasks)
            .set({
                ...(change.note !== undefined
                    ? { note: change.note ? encryptText(change.note) : null }
                    : {}),
                ...(change.removed !== undefined
                    ? { removedAt: change.removed ? new Date() : null }
                    : {}),
                ...(change.blockPointId !== undefined
                    ? { blockPointId: change.blockPointId, blockPosition }
                    : {}),
                version: sql`${agendaTasks.version} + 1`,
                updatedAt: new Date(),
                updatedByUserId: userId,
            })
            .where(
                and(
                    eq(agendaTasks.agendaId, agenda.id),
                    eq(agendaTasks.userId, agenda.userId),
                    eq(agendaTasks.taskId, taskId),
                ),
            )
            .returning();
        if (!row)
            throw new AppError(
                ErrorCode.NOT_FOUND,
                "Agenda task not found",
                404,
            );
    });
}

function staleSuggestion(): never {
    throw new AppError(
        ErrorCode.STALE_AGENDA_SUGGESTION,
        "Suggestion sources changed",
        409,
        { reason: "stale_suggestion_sources" },
    );
}

async function requireSuggestionSourcesInTx(
    tx: MeetingTx,
    { agenda, item }: Access,
    viewer: TaskViewer,
    sources: Suggestion["sources"],
) {
    const taskSources = sources.taskIds.length
        ? await tx
              .select({ itemId: recordingTasks.itemId })
              .from(recordingTasks)
              .leftJoin(
                  chatterItems,
                  eq(chatterItems.id, recordingTasks.itemId),
              )
              .where(
                  and(
                      inArray(recordingTasks.id, sources.taskIds),
                      taskVisible(viewer, ANY_TASK_ITEM, true),
                  ),
              )
              .orderBy(asc(recordingTasks.id))
              .for("key share", { of: recordingTasks })
        : [];
    const visible = await loadAgendaSourceVisibility(
        viewer,
        [sources],
        item.id,
        tx,
    );
    if (!visible(sources)) staleSuggestion();
    const sourceIds = [
        ...new Set([
            ...sources.itemIds,
            ...taskSources.flatMap((task) =>
                task.itemId ? [task.itemId] : [],
            ),
        ]),
    ];
    if (!sourceIds.length) return;
    const withheldSources = await tx
        .select({ id: chatterItems.id, ownerId: chatterItems.userId })
        .from(chatterItems)
        .where(
            and(
                inArray(chatterItems.id, sourceIds),
                agendaSourceItemVisibility(
                    viewer.userId,
                    viewer.orgUserId,
                    viewer.isCurator,
                ),
                withheldItemCondition(),
                viewer.orgUserId
                    ? sql`not (${sharedItemCondition(viewer.orgUserId)})`
                    : undefined,
            ),
        );
    if (!withheldSources.length) return;
    const audience = await meetingItemAudienceInTx(
        tx,
        item.id,
        agenda.userId,
        viewer.orgUserId,
    );
    for (const source of withheldSources) {
        const sourceAudience = await meetingItemAudienceInTx(
            tx,
            source.id,
            source.ownerId,
            viewer.orgUserId,
        );
        if (!meetingAudienceWithin(audience, sourceAudience)) staleSuggestion();
    }
}

async function agendaSuggestionInTx(tx: MeetingTx, agenda: Agenda, id: string) {
    const [suggestion] = await tx
        .select()
        .from(agendaSuggestions)
        .where(and(suggestionWhere(agenda), eq(agendaSuggestions.id, id)));
    return suggestion;
}

async function acceptBlocksInTx(
    tx: MeetingTx,
    access: Access,
    viewer: TaskViewer,
    suggestions: readonly Suggestion[],
    {
        selections,
        arrange = false,
        hiddenPointIds,
        all = false,
    }: BlockAcceptance & {
        selections?: ReadonlyMap<string, BlockChoice>;
        /** The whole draft: blocks take its order, those without their point wait. */
        all?: boolean;
    } = {},
): Promise<boolean> {
    const { agenda, item } = access;
    const points = await tx
        .select({
            ...getTableColumns(agendaPoints),
            visible: sql<boolean>`${agendaPointTaskSourcesVisible(viewer)}`,
        })
        .from(agendaPoints)
        .where(pointWhere(agenda));
    const roots = new Map(
        points
            .filter(
                (point) =>
                    point.visible &&
                    point.parentId === null &&
                    !hiddenPointIds?.has(point.id),
            )
            .map((point) => [point.id, point]),
    );
    const mayMove = (point: { authorUserId: string | null }) =>
        access.permissions.manage || point.authorUserId === viewer.userId;
    const blocks = suggestions
        .flatMap((suggestion) => {
            const payload = readBlockPayload(suggestion);
            if (!payload) staleSuggestion();
            const anchor = payload.rootPointId
                ? roots.get(payload.rootPointId)
                : undefined;
            if (payload.rootPointId && !anchor) {
                if (all && !selections) return [];
                staleSuggestion();
            }
            const { lineKeys, pointIds } = selections?.get(suggestion.id) ?? {};
            const selectedKeys =
                lineKeys === undefined ? null : new Set(lineKeys);
            const lines = selectedKeys
                ? payload.lines.filter((line) => selectedKeys.has(line.key))
                : payload.lines;
            if (selectedKeys && selectedKeys.size !== lines.length)
                invalid("Unknown draft line key");
            if (pointIds?.some((id) => !payload.pointIds?.includes(id)))
                invalid("Unknown draft point");
            return [
                {
                    suggestion,
                    order: payload.order,
                    anchor,
                    pointIds: arrange
                        ? (payload.pointIds ?? []).filter(
                              (id) => !pointIds || pointIds.includes(id),
                          )
                        : [],
                    // Choosing none of its points leaves the title alone.
                    groupsOnly:
                        !payload.lines.length &&
                        !!payload.pointIds?.length &&
                        !(arrange && pointIds?.length === 0),
                    lines,
                    explicit: lineKeys !== undefined,
                    sources: suggestion.sources,
                },
            ];
        })
        .sort(
            (a, b) =>
                a.order - b.order ||
                a.suggestion.id.localeCompare(b.suggestion.id),
        );
    if (!blocks.length) return false;

    const requestedTaskIds = [
        ...new Set(blocks.flatMap((block) => taskLineIds(block.lines))),
    ];
    const eligible = requestedTaskIds.length
        ? await eligibleBlockTasks(
              tx,
              viewer,
              item.id,
              inArray(recordingTasks.id, requestedTaskIds),
          ).for("share", { of: recordingTasks })
        : [];
    const eligibleTaskIds = new Set(eligible.map(({ id }) => id));
    if (
        blocks.some(
            (block) =>
                block.explicit &&
                taskLineIds(block.lines).some((id) => !eligibleTaskIds.has(id)),
        )
    )
        staleSuggestion();
    const taskIds = requestedTaskIds.filter((id) => eligibleTaskIds.has(id));
    await requireSuggestionSourcesInTx(tx, access, viewer, {
        itemIds: [...new Set(blocks.flatMap((block) => block.sources.itemIds))],
        taskIds: [...new Set(blocks.flatMap((block) => block.sources.taskIds))],
    });

    const taskRootIds = await agendaBlockPointIds(tx, agenda);
    const taken = new Set(
        blocks.flatMap(({ anchor }) => (anchor ? [anchor.id] : [])),
    );
    const attribution = {
        ...pointAttribution(agenda, viewer.userId),
        origin: "ai" as const,
    };
    const acceptedBlocks = blocks.flatMap((block) => {
        const { suggestion, anchor, lines, sources } = block;
        const pointIds = block.pointIds.filter((id) => {
            const point = roots.get(id);
            if (
                !point ||
                taken.has(id) ||
                !mayMove(point) ||
                !canJoinBlock(points, point, taskRootIds) ||
                (hiddenPointIds &&
                    [...subtreeIds(points, id)].some((entry) =>
                        hiddenPointIds.has(entry),
                    ))
            )
                return false;
            taken.add(id);
            return true;
        });
        if (block.groupsOnly && !pointIds.length) {
            if (all) return [];
            if (!arrange)
                invalid(
                    "This block only arranges existing points: accept it with arrange",
                );
            staleSuggestion();
        }
        const root = anchor ?? {
            ...attribution,
            id: nanoid(),
            parentId: null,
            position: 0,
            text: suggestion.text,
            sources,
        };
        const firstPosition = anchor
            ? appendPointPosition(pointSiblings(points, anchor.id))
            : 0;
        const pointLines = lines.filter((line) => line.kind === "point");
        const children = [
            ...pointLines.filter((line) => line.group === "delivered"),
            ...pointLines.filter((line) => line.group === "discuss"),
        ].map((line, index) => ({
            ...attribution,
            id: nanoid(),
            parentId: root.id,
            position: firstPosition + index,
            text: encryptText(line.text),
            sources: line.sources,
            groupKey: line.group,
        }));
        return [
            {
                suggestionId: suggestion.id,
                rootId: root.id,
                placeRoot: anchor ? all && arrange && mayMove(anchor) : true,
                pointIds,
                created: anchor ? children : [root, ...children],
                taskIds: taskLineIds(lines).filter((id) =>
                    eligibleTaskIds.has(id),
                ),
            },
        ];
    });
    if (!acceptedBlocks.length) return false;
    const created = acceptedBlocks.flatMap((block) => block.created);
    const arranged = new Map(
        arrangeAgendaPoints<TreePoint>(
            [...points, ...created],
            acceptedBlocks,
        ).map((point) => [point.id, point]),
    );
    validatePointTree(
        [...points, ...created].map((point) => arranged.get(point.id) ?? point),
    );
    if (created.length)
        await tx.insert(agendaPoints).values(
            created.map((point) => ({
                ...point,
                position: arranged.get(point.id)?.position ?? point.position,
            })),
        );
    for (const point of points) {
        const moved = arranged.get(point.id);
        if (!moved) continue;
        await tx
            .update(agendaPoints)
            .set({
                position: moved.position,
                version: sql`${agendaPoints.version} + 1`,
                ...(moved.parentId !== point.parentId
                    ? {
                          parentId: moved.parentId,
                          groupKey: null,
                          updatedByUserId: viewer.userId,
                          updatedAt: new Date(),
                      }
                    : {}),
            })
            .where(and(pointWhere(agenda), eq(agendaPoints.id, point.id)));
    }

    if (taskIds.length) {
        const links = await tx
            .select({
                taskId: agendaTasks.taskId,
                position: agendaTasks.position,
                blockPointId: agendaTasks.blockPointId,
                blockPosition: agendaTasks.blockPosition,
            })
            .from(agendaTasks)
            .where(taskLinkWhere(agenda))
            .orderBy(asc(agendaTasks.position), asc(agendaTasks.taskId));
        const memberIds = new Set(links.map((link) => link.taskId));
        const newTaskIds = taskIds.filter((taskId) => !memberIds.has(taskId));
        const firstPosition = await agendaTaskAppendPosition(
            tx,
            agenda,
            links,
            newTaskIds.length,
        );
        const newPositions = new Map(
            newTaskIds.map((id, index) => [id, firstPosition + index]),
        );
        const updatedAt = new Date();
        for (const { rootId, taskIds } of acceptedBlocks) {
            if (!taskIds.length) continue;
            const firstBlockPosition =
                links.reduce(
                    (max, link) =>
                        link.blockPointId === rootId
                            ? Math.max(max, link.blockPosition ?? 0)
                            : max,
                    -1,
                ) + 1;
            await tx
                .insert(agendaTasks)
                .values(
                    taskIds.map((taskId, index) => ({
                        userId: agenda.userId,
                        agendaId: agenda.id,
                        taskId,
                        origin: "draft" as const,
                        position: newPositions.get(taskId) ?? 0,
                        blockPointId: rootId,
                        blockPosition: firstBlockPosition + index,
                        updatedByUserId: viewer.userId,
                        updatedAt,
                    })),
                )
                .onConflictDoUpdate({
                    target: [agendaTasks.agendaId, agendaTasks.taskId],
                    set: {
                        removedAt: null,
                        blockPointId: rootId,
                        blockPosition: sql`excluded.block_position`,
                        version: sql`${agendaTasks.version} + 1`,
                        updatedAt,
                        updatedByUserId: viewer.userId,
                    },
                    setWhere: eq(agendaTasks.userId, agenda.userId),
                });
        }
    }

    await tx
        .update(agendaSuggestions)
        .set({ state: "added", updatedAt: new Date() })
        .where(
            and(
                suggestionWhere(agenda),
                inArray(
                    agendaSuggestions.id,
                    acceptedBlocks.map((block) => block.suggestionId),
                ),
            ),
        );
    await trackAgendaParticipantInTx(tx, agenda, viewer.userId);
    return true;
}

/** Accept an open block and optionally select which of its lines to keep. */
export async function acceptBlockSuggestion(
    userId: string,
    agendaId: string,
    suggestionId: string,
    choice: BlockChoice = {},
    acceptance: BlockAcceptance = {},
) {
    const viewer = { ...(await taskViewerById(userId)), includeReceived: true };
    await editMeeting(
        userId,
        agendaId,
        "edit",
        async (tx, access) => {
            assertAgendaNotLive(access.agenda);
            const suggestion = await agendaSuggestionInTx(
                tx,
                access.agenda,
                suggestionId,
            );
            if (!suggestion) staleSuggestion();
            if (suggestion.kind !== "block")
                invalid("Only block suggestions accept line keys");
            if (suggestion.state !== "open") return false;
            await acceptBlocksInTx(tx, access, viewer, [suggestion], {
                ...acceptance,
                selections: new Map([[suggestion.id, choice]]),
            });
        },
        false,
        true,
    );
}

/**
 * Accept the selected blocks, or all open blocks, in draft order in one revision.
 * With `arrange`, the existing points take their place in the draft too; the
 * ones it does not mention stay above the blocks in their order.
 */
export async function acceptAllBlockSuggestions(
    userId: string,
    agendaId: string,
    blocks?: readonly BlockSelection[],
    acceptance: BlockAcceptance = {},
) {
    const viewer = { ...(await taskViewerById(userId)), includeReceived: true };
    const selections =
        blocks && new Map(blocks.map((block) => [block.id, block]));
    if (selections && selections.size !== blocks?.length)
        invalid("Duplicate draft block");
    await editMeeting(
        userId,
        agendaId,
        "edit",
        async (tx, access) => {
            assertAgendaNotLive(access.agenda);
            if (selections?.size === 0) return false;
            const suggestions = await tx
                .select()
                .from(agendaSuggestions)
                .where(
                    and(
                        suggestionWhere(access.agenda),
                        eq(agendaSuggestions.kind, "block"),
                        eq(agendaSuggestions.state, "open"),
                        selections
                            ? inArray(agendaSuggestions.id, [
                                  ...selections.keys(),
                              ])
                            : undefined,
                    ),
                );
            if (selections && suggestions.length !== selections.size)
                staleSuggestion();
            if (!suggestions.length) return false;
            if (
                !(await acceptBlocksInTx(tx, access, viewer, suggestions, {
                    ...acceptance,
                    selections,
                    all: true,
                }))
            )
                return false;
        },
        false,
        true,
    );
}

/** Accept or dismiss a suggestion atomically. */
export async function decideSuggestion(
    userId: string,
    id: string,
    suggestionId: string,
    state: "added" | "dismissed",
    acceptance: BlockAcceptance = {},
) {
    const viewer = { ...(await taskViewerById(userId)), includeReceived: true };
    await editMeeting(
        userId,
        id,
        "edit",
        async (tx, access) => {
            const { agenda } = access;
            if (state === "added") assertAgendaNotLive(agenda);
            const suggestion = await agendaSuggestionInTx(
                tx,
                agenda,
                suggestionId,
            );
            if (!suggestion)
                throw new AppError(
                    ErrorCode.NOT_FOUND,
                    "Suggestion not found",
                    404,
                );
            if (suggestion.state !== "open")
                return suggestion.kind === "block" ? false : undefined;
            if (state === "added") {
                if (suggestion.kind === "block") {
                    await acceptBlocksInTx(
                        tx,
                        access,
                        viewer,
                        [suggestion],
                        acceptance,
                    );
                    return;
                }
                await requireSuggestionSourcesInTx(
                    tx,
                    access,
                    viewer,
                    suggestion.sources,
                );
                const points = await tx
                    .select()
                    .from(agendaPoints)
                    .where(pointWhere(agenda));
                const point = {
                    id: nanoid(),
                    parentId: points.some(
                        (entry) => entry.id === suggestion.parentPointId,
                    )
                        ? suggestion.parentPointId
                        : null,
                    position: points.length,
                };
                try {
                    validatePointTree([...points, point]);
                } catch {
                    point.parentId = null;
                }
                await tx.insert(agendaPoints).values({
                    ...point,
                    ...pointAttribution(agenda, userId),
                    text: suggestion.text,
                    sources: suggestion.sources,
                    origin:
                        suggestion.kind === "carry_over" ? "carry_over" : "ai",
                    originPointId: suggestion.originPointId,
                });
            }
            await tx
                .update(agendaSuggestions)
                .set({ state, updatedAt: new Date() })
                .where(
                    and(
                        suggestionWhere(agenda),
                        eq(agendaSuggestions.id, suggestionId),
                    ),
                );
        },
        false,
        true,
    );
}

function olderTaskCondition(viewer: TaskViewer, folderIds: string[]) {
    return and(
        eq(recordingTasks.status, "open"),
        isNull(chatterItems.deletedAt),
        or(
            isNull(chatterItems.id),
            inArray(chatterItems.kind, ["audio", "mail"]),
        ),
        or(
            inArray(recordingTasks.folderId, folderIds),
            sql`exists (select 1 from ${recordingFolderAssignments} where ${recordingFolderAssignments.itemId} = ${recordingTasks.itemId} and ${inArray(recordingFolderAssignments.folderId, folderIds)})`,
            sql`exists (select 1 from ${taskMentions} inner join ${recordingFolderAssignments} on ${recordingFolderAssignments.itemId} = ${taskMentions.itemId} where ${taskMentions.taskId} = ${recordingTasks.id} and ${taskMentions.matchDecision} in ('home', 'accepted', 'kept_new') and ${inArray(recordingFolderAssignments.folderId, folderIds)})`,
        ),
        taskVisible(viewer, ANY_TASK_ITEM, true),
    );
}

/** Open tasks in the meeting's folder, optionally limited to its invitees; never pre-added. */
export async function olderTasks(
    userId: string,
    id: string,
    scope: "invited" | "all",
) {
    const detail = await getMeeting(userId, id);
    if (detail.unchanged) return [];
    const folders = detail.meetingItemId
        ? await meetingFolders(db, detail.meetingItemId, detail.userId)
        : [];
    const folderIds = folders.map((folder) => folder.id);
    if (!folderIds.length) return [];
    const viewer = { ...(await taskViewerById(userId)), includeReceived: true };
    const rows = await db
        .select({ id: recordingTasks.id })
        .from(recordingTasks)
        .leftJoin(chatterItems, eq(chatterItems.id, recordingTasks.itemId))
        .where(
            and(
                olderTaskCondition(viewer, folderIds),
                agendaInputItemCondition(detail.meetingItemId ?? detail.id),
                or(
                    isNotNull(recordingTasks.itemId),
                    blockTaskEligibility(
                        viewer,
                        detail.meetingItemId ?? detail.id,
                    ),
                ),
            ),
        )
        .limit(500);
    const current = new Set(
        detail.tasks.filter((task) => !task.removedAt).map((task) => task.id),
    );
    const names = new Set(
        detail.invitees.map((invitee) => invitee.name.toLocaleLowerCase()),
    );
    const tasks = await getVisibleTasks(
        viewer,
        [...new Set(rows.map((row) => row.id))].filter(
            (taskId) => !current.has(taskId),
        ),
        true,
    );
    return tasks.filter(
        (task) =>
            task &&
            (scope === "all" ||
                names.has(
                    (
                        task.assignee?.name ??
                        task.assigneeHint ??
                        ""
                    ).toLocaleLowerCase(),
                )),
    );
}

/** Resolve reminder paths in one batch, using the receiver's filing instead of private owner ancestors. */
export async function meetingFolderPaths(userId: string) {
    const viewer = await meetingViewer(userId);
    const navigation = await meetingFolderNavigation(userId, viewer.orgUserId);
    return (
        folders: readonly {
            id: string;
            name: string;
            parentId: string | null;
        }[],
    ) => navigation.path(folders);
}

/** Include authors, direct receivers, point editors and stored Calendar invitees in recorder reminders. */
export async function reminderMeetings(
    userId: string,
    input: Parameters<typeof listMeetingRows>[2],
) {
    const viewer = await meetingViewer(userId);
    const [rows, connection] = await Promise.all([
        listMeetingRows(userId, viewer.orgUserId, {
            ...input,
            isCurator: input?.isCurator ?? viewer.curator,
            includeCalendarSnapshot: true,
            includeCounts: false,
        }),
        getGoogleConnectionStatus(userId),
    ]);
    const email =
        connection?.status === "active"
            ? connection.email?.trim().toLowerCase()
            : null;
    const receipts = await receivedMeetingShares(
        userId,
        rows.flatMap(({ agenda }) =>
            agenda.meetingItemId ? [agenda.meetingItemId] : [],
        ),
    );
    const eligible = new Set<string>(
        rows
            .filter(({ agenda }) =>
                receipts.some((share) => share.itemId === agenda.meetingItemId),
            )
            .map(({ agenda }) => agenda.id),
    );
    for (const { agenda } of rows) {
        const snapshot = decryptJsonField<{ attendees?: { email?: string }[] }>(
            agenda.calendarSnapshot,
        );
        const metadata = agenda.calendarSnapshot as {
            editorUserIds?: string[];
        } | null;
        if (
            agenda.userId === userId ||
            metadata?.editorUserIds?.includes(userId) ||
            (email &&
                snapshot?.attendees?.some(
                    (attendee) =>
                        attendee.email?.trim().toLowerCase() === email,
                ))
        )
            eligible.add(agenda.id);
    }
    if (rows.length) {
        const edited = await db
            .select({ agendaId: agendaPoints.agendaId })
            .from(agendaPoints)
            .where(
                and(
                    or(
                        ...rows.map(({ agenda }) =>
                            and(
                                eq(agendaPoints.agendaId, agenda.id),
                                eq(agendaPoints.userId, agenda.userId),
                            ),
                        ),
                    ),
                    or(
                        eq(agendaPoints.authorUserId, userId),
                        eq(agendaPoints.discussedByUserId, userId),
                    ),
                ),
            );
        for (const row of edited) eligible.add(row.agendaId);
    }
    return (await listMeetings(userId, input)).filter(
        (row) => !row.recorded && eligible.has(row.id),
    );
}
