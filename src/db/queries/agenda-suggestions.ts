import {
    type AnyColumn,
    and,
    asc,
    desc,
    eq,
    exists,
    inArray,
    isNotNull,
    isNull,
    ne,
    not,
    notInArray,
    or,
    type SQL,
    sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/db";
import { loadAgendaSourceVisibility } from "@/db/queries/agenda-source-visibility";
import { meetingFolderVisibility } from "@/db/queries/meeting-folder-visibility";
import {
    findMeeting,
    type MeetingTx,
    meetingFolders,
    meetingVisibility,
    originalMeetingVisibility,
} from "@/db/queries/meetings";
import { agendaInputItemCondition } from "@/db/queries/restricted-agenda-sources";
import {
    placementVisibleCondition,
    restrictedFolderVisibleCondition,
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
    aiEnhancements,
    asyncJobs,
    chatterItems,
    mailContents,
    meetingAgendas,
    people,
    recordingFolderAssignments,
    recordingFolders,
    recordings,
    recordingTasks,
    taskMentions,
} from "@/db/schema";
import { decryptJsonField, decryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import { dateTimeInput } from "@/lib/i18n/time-zone";
import { userTimeZone } from "@/lib/i18n/user-time-zone";
import { canJoinBlock } from "@/lib/meetings/agenda-arrange";
import {
    type AgendaDraftInput,
    clipAgendaDraftInput,
} from "@/lib/meetings/agenda-draft-input";
import { blockDraftPayloadSchema } from "@/lib/meetings/block-draft";
import { taskMentionVisible } from "@/lib/tasks/mentions";

const FOLDER_ITEM_LIMIT = 100;
const RECENT_TASK_LIMIT = 160;
const OLDER_TASK_LIMIT = 40;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

type Agenda = typeof meetingAgendas.$inferSelect;
type Point = typeof agendaPoints.$inferSelect;
type Item = Parameters<typeof meetingVisibility>[2];
type Window = { since: Date; until: Date; untilDay: string };

const cutAgendaPlacement = alias(
    recordingFolderAssignments,
    "cut_agenda_placement",
);
const cutSourcePlacement = alias(
    recordingFolderAssignments,
    "cut_source_placement",
);
const mentionItem = alias(chatterItems, "agenda_mention_item");
const originalItem = alias(chatterItems, "original_meeting_item");
const recordedItem = alias(chatterItems, "recorded_meeting_item");

function agendaItemId(agenda: Agenda) {
    return agenda.meetingItemId ?? agenda.recordingItemId ?? "";
}

function visibleInputItem(
    viewer: TaskViewer,
    agenda: Agenda,
    item: Item = chatterItems,
) {
    return and(
        meetingVisibility(
            viewer.userId,
            viewer.orgUserId,
            item,
            viewer.isCurator,
        ),
        agendaInputItemCondition(agendaItemId(agenda), item.id),
    );
}

/** Tasks that may become block lines, with the live home item left-joined. */
export function blockTaskEligibility(viewer: TaskViewer, itemId: string) {
    return and(
        taskVisible(viewer, ANY_TASK_ITEM, true),
        inArray(recordingTasks.status, ["open", "done"]),
        isNull(chatterItems.deletedAt),
        or(
            and(
                inArray(chatterItems.kind, ["audio", "mail"]),
                agendaInputItemCondition(itemId),
            ),
            and(
                isNull(recordingTasks.itemId),
                sql`exists (
                select 1 from ${recordingFolderAssignments}
                inner join ${recordingFolders} on ${recordingFolders.id} = ${recordingFolderAssignments.folderId}
                where ${recordingFolderAssignments.itemId} = ${itemId}
                    and ${recordingFolders.id} = ${recordingTasks.folderId}
                    and (${recordingFolders.userId} = ${viewer.userId} or
                         (${recordingFolders.userId} = ${viewer.orgUserId} and ${restrictedFolderVisibleCondition(viewer)}))
            )`,
            ),
        ),
    );
}

function inWindow(column: AnyColumn, { since, until }: Window) {
    return sql`${column} > ${since.toISOString()}::timestamp and ${column} <= ${until.toISOString()}::timestamp`;
}

async function previousSeriesOccurrence(
    tx: MeetingTx,
    agenda: Agenda,
    viewer: TaskViewer,
    until: Date,
    timeZone: string,
) {
    if (!agenda.calendarSeriesId) return null;
    const series = agenda.calendarSeriesId;
    const currentItemIds = [
        agenda.meetingItemId,
        agenda.recordingItemId,
    ].filter((id): id is string => id !== null);
    const recorded = sql`${recordedItem.id} is not null`;
    const at =
        sql<Date>`coalesce(${recordedItem.occurredAt}, ${meetingAgendas.liveStartedAt}, ${meetingAgendas.plannedStart}, ${originalItem.occurredAt}, ${meetingAgendas.createdAt})`.mapWith(
            chatterItems.occurredAt,
        );
    const recordingCondition = and(
        eq(recordings.calendarSeriesId, series),
        notInArray(chatterItems.id, currentItemIds),
        visibleInputItem(viewer, agenda),
        sql`${chatterItems.occurredAt} < ${until.toISOString()}::timestamp`,
    );
    const [agendas, seriesRecordings] = await Promise.all([
        tx
            .select({
                agenda: meetingAgendas,
                title: sql<string>`coalesce(${originalItem.title}, ${recordedItem.title})`,
                at,
                visibleRecordingId: recordedItem.id,
            })
            .from(meetingAgendas)
            .leftJoin(
                originalItem,
                and(
                    eq(originalItem.id, meetingAgendas.meetingItemId),
                    eq(originalItem.userId, meetingAgendas.userId),
                    agendaInputItemCondition(
                        agendaItemId(agenda),
                        originalItem.id,
                    ),
                    or(
                        meetingVisibility(
                            viewer.userId,
                            viewer.orgUserId,
                            originalItem,
                            viewer.isCurator,
                        ),
                        and(
                            isNotNull(meetingAgendas.recordingItemId),
                            originalMeetingVisibility(
                                viewer.userId,
                                viewer.orgUserId,
                                viewer.isCurator,
                                false,
                                originalItem,
                            ),
                        ),
                    ),
                ),
            )
            .leftJoin(
                recordedItem,
                and(
                    eq(recordedItem.id, meetingAgendas.recordingItemId),
                    visibleInputItem(viewer, agenda, recordedItem),
                ),
            )
            .where(
                and(
                    eq(meetingAgendas.calendarSeriesId, series),
                    ne(meetingAgendas.id, agenda.id),
                    or(recorded, isNotNull(originalItem.id)),
                    or(
                        eq(meetingAgendas.state, "held"),
                        isNotNull(meetingAgendas.recordingItemId),
                    ),
                    sql`${at} < ${until.toISOString()}::timestamp`,
                ),
            )
            .orderBy(desc(at), asc(meetingAgendas.id))
            .limit(1),
        tx
            .select({
                id: chatterItems.id,
                title: chatterItems.title,
                at: chatterItems.occurredAt,
            })
            .from(recordings)
            .innerJoin(chatterItems, eq(chatterItems.id, recordings.id))
            .where(recordingCondition)
            .orderBy(desc(chatterItems.occurredAt), asc(chatterItems.id))
            .limit(1),
    ]);
    const previousAgenda = agendas[0];
    const latestRecording = seriesRecordings[0];
    const latest =
        previousAgenda &&
        (!latestRecording || previousAgenda.at >= latestRecording.at)
            ? previousAgenda
            : latestRecording;
    if (!latest) return null;
    const day = dateTimeInput(latest.at.toISOString(), timeZone).slice(0, 10);
    const plan =
        previousAgenda &&
        dateTimeInput(previousAgenda.at.toISOString(), timeZone).startsWith(day)
            ? previousAgenda
            : null;
    const parts = await tx
        .select({ id: chatterItems.id, at: chatterItems.occurredAt })
        .from(recordings)
        .innerJoin(chatterItems, eq(chatterItems.id, recordings.id))
        .where(
            and(
                or(
                    recordingCondition,
                    plan?.visibleRecordingId
                        ? eq(chatterItems.id, plan.visibleRecordingId)
                        : undefined,
                ),
                sql`timezone(${timeZone}, ${chatterItems.occurredAt} at time zone 'UTC')::date = ${day}::date`,
            ),
        )
        .orderBy(asc(chatterItems.occurredAt), asc(chatterItems.id));
    const predecessorItemId =
        plan?.visibleRecordingId ??
        plan?.agenda.meetingItemId ??
        latestRecording?.id ??
        null;
    const recordingIds = parts.map((part) => part.id);
    return {
        agenda: plan?.agenda ?? null,
        visibleRecordingId: plan?.visibleRecordingId ?? null,
        predecessorItemId,
        itemIds: [
            ...new Set(
                [plan?.agenda.meetingItemId, ...recordingIds].filter(
                    (id): id is string => !!id,
                ),
            ),
        ],
        recordingIds,
        title: decryptText(plan?.title ?? latest.title),
        since: parts[0]?.at ?? latest.at,
        sinceItemId: parts[0]?.id ?? predecessorItemId,
    };
}

function visiblePlacement(viewer: TaskViewer, folderIds: string[]) {
    return and(
        inArray(recordingFolderAssignments.folderId, folderIds),
        placementVisibleCondition(viewer),
        meetingFolderVisibility(
            viewer.userId,
            viewer.orgUserId,
            viewer.isCurator,
        ),
    );
}

async function summarizedItems(
    tx: MeetingTx,
    agenda: Agenda,
    viewer: TaskViewer,
    folderIds: string[],
    window: Window,
    previousRecordingIds: string[],
    previousOnly = false,
) {
    const placed = tx
        .select({ id: recordingFolderAssignments.itemId })
        .from(recordingFolderAssignments)
        .innerJoin(
            recordingFolders,
            eq(recordingFolders.id, recordingFolderAssignments.folderId),
        )
        .where(
            and(
                eq(recordingFolderAssignments.itemId, chatterItems.id),
                visiblePlacement(viewer, folderIds),
            ),
        );
    const preferred = tx
        .select({ summary: aiEnhancements.summary })
        .from(aiEnhancements)
        .where(
            and(
                eq(aiEnhancements.itemId, chatterItems.id),
                eq(aiEnhancements.userId, chatterItems.userId),
                isNotNull(aiEnhancements.summary),
            ),
        )
        .orderBy(
            desc(eq(aiEnhancements.source, "riffado")),
            desc(aiEnhancements.source),
        )
        .limit(1)
        .as("preferred_summary");

    return tx
        .select({
            itemId: chatterItems.id,
            title: chatterItems.title,
            date: chatterItems.occurredAt,
            kind: sql<"audio" | "mail">`${chatterItems.kind}`,
            duration: recordings.duration,
            summary: sql<string>`${preferred.summary}`,
            language: sql<
                string | null
            >`coalesce(${recordings.confirmedLanguage}, ${mailContents.language})`,
            total: sql<number>`count(*) over ()`.mapWith(Number),
        })
        .from(chatterItems)
        .innerJoinLateral(preferred, sql`true`)
        .leftJoin(
            recordings,
            and(
                eq(recordings.id, chatterItems.id),
                eq(recordings.userId, chatterItems.userId),
            ),
        )
        .leftJoin(
            mailContents,
            and(
                eq(mailContents.itemId, chatterItems.id),
                eq(mailContents.userId, chatterItems.userId),
            ),
        )
        .where(
            and(
                visibleInputItem(viewer, agenda),
                inArray(chatterItems.kind, ["audio", "mail"]),
                isNull(chatterItems.summaryReapedAt),
                previousOnly
                    ? inArray(chatterItems.id, previousRecordingIds)
                    : and(
                          notInArray(chatterItems.id, [
                              agendaItemId(agenda),
                              ...previousRecordingIds,
                          ]),
                          inWindow(chatterItems.occurredAt, window),
                          exists(placed),
                      ),
            ),
        )
        .orderBy(
            previousOnly
                ? asc(chatterItems.occurredAt)
                : desc(chatterItems.occurredAt),
            asc(chatterItems.id),
        )
        .limit(previousOnly ? previousRecordingIds.length : FOLDER_ITEM_LIMIT);
}

async function suggestionTasks(
    tx: MeetingTx,
    agenda: Agenda,
    viewer: TaskViewer,
    folderIds: string[],
    window: Window,
    previousAgenda: Agenda | null,
    citedTaskIds: string[],
) {
    const homePlacement = tx
        .select({ id: recordingFolderAssignments.itemId })
        .from(recordingFolderAssignments)
        .innerJoin(
            recordingFolders,
            eq(recordingFolders.id, recordingFolderAssignments.folderId),
        )
        .where(
            and(
                eq(recordingFolderAssignments.itemId, recordingTasks.itemId),
                visiblePlacement(viewer, folderIds),
            ),
        );
    const folderMentions = (occurrence?: SQL) =>
        tx
            .select({ id: taskMentions.itemId })
            .from(taskMentions)
            .innerJoin(mentionItem, eq(mentionItem.id, taskMentions.itemId))
            .innerJoin(
                recordingFolderAssignments,
                eq(recordingFolderAssignments.itemId, taskMentions.itemId),
            )
            .innerJoin(
                recordingFolders,
                eq(recordingFolders.id, recordingFolderAssignments.folderId),
            )
            .where(
                and(
                    eq(taskMentions.taskId, recordingTasks.id),
                    inArray(taskMentions.matchDecision, [
                        "home",
                        "accepted",
                        "kept_new",
                    ]),
                    visiblePlacement(viewer, folderIds),
                    visibleInputItem(viewer, agenda, mentionItem),
                    taskMentionVisible(viewer, taskMentions, mentionItem),
                    occurrence,
                ),
            );
    const recent = sql<boolean>`(
        ${inWindow(recordingTasks.createdAt, window)}
        or (${recordingTasks.status} = 'done' and coalesce(${inWindow(recordingTasks.statusChangedAt, window)}, false))
        or (${recordingTasks.status} = 'open' and ${exists(folderMentions(inWindow(mentionItem.occurredAt, window)))})
    )`;
    const overdue = sql<boolean>`coalesce(${recordingTasks.status} = 'open' and ${recordingTasks.dueDate} < ${window.untilDay}::date, false)`;
    const previousSnapshot = previousAgenda
        ? exists(
              tx
                  .select({ id: agendaTasks.taskId })
                  .from(agendaTasks)
                  .where(
                      and(
                          eq(agendaTasks.agendaId, previousAgenda.id),
                          eq(agendaTasks.userId, previousAgenda.userId),
                          eq(agendaTasks.taskId, recordingTasks.id),
                          isNull(agendaTasks.removedAt),
                      ),
                  ),
          )
        : sql`false`;
    const previouslyRaised = or(
        inArray(recordingTasks.id, citedTaskIds),
        previousSnapshot,
    );
    const removed = tx
        .select({ id: agendaTasks.taskId })
        .from(agendaTasks)
        .where(
            and(
                eq(agendaTasks.agendaId, agenda.id),
                eq(agendaTasks.userId, agenda.userId),
                eq(agendaTasks.taskId, recordingTasks.id),
                isNotNull(agendaTasks.removedAt),
            ),
        );
    const selectGroup = (isRecent: boolean) =>
        tx
            .select({
                id: recordingTasks.id,
                text: recordingTasks.text,
                assignee: sql<
                    string | null
                >`coalesce(${people.displayName}, ${recordingTasks.assigneeHint})`,
                status: sql<"open" | "done">`${recordingTasks.status}`,
                statusSince:
                    sql<Date>`coalesce(${recordingTasks.statusChangedAt}, ${recordingTasks.acceptedAt}, ${recordingTasks.createdAt})`.mapWith(
                        recordingTasks.createdAt,
                    ),
                created: recordingTasks.createdAt,
                due: recordingTasks.dueDate,
                overdue,
                sourceItemId: chatterItems.id,
                sourceDate: chatterItems.occurredAt,
                total: sql<number>`count(*) over ()`.mapWith(Number),
            })
            .from(recordingTasks)
            .leftJoin(chatterItems, eq(chatterItems.id, recordingTasks.itemId))
            .leftJoin(people, eq(people.id, recordingTasks.assigneePersonId))
            .where(
                and(
                    blockTaskEligibility(viewer, agendaItemId(agenda)),
                    sql`${recordingTasks.createdAt} <= ${window.until.toISOString()}::timestamp`,
                    not(exists(removed)),
                    or(
                        exists(homePlacement),
                        exists(folderMentions()),
                        inArray(recordingTasks.folderId, folderIds),
                    ),
                    isRecent
                        ? recent
                        : and(eq(recordingTasks.status, "open"), not(recent)),
                ),
            )
            .orderBy(
                ...(isRecent
                    ? [
                          desc(
                              sql`greatest(${recordingTasks.createdAt}, case when ${recordingTasks.status} = 'done' then ${recordingTasks.statusChangedAt} end)`,
                          ),
                      ]
                    : [
                          desc(previouslyRaised ?? sql`false`),
                          desc(overdue),
                          asc(recordingTasks.createdAt),
                      ]),
                asc(recordingTasks.id),
            )
            .limit(isRecent ? RECENT_TASK_LIMIT : OLDER_TASK_LIMIT);
    return Promise.all([selectGroup(true), selectGroup(false)]);
}

function agendaPointsFor(tx: MeetingTx, agenda: Agenda) {
    return tx
        .select()
        .from(agendaPoints)
        .where(
            and(
                eq(agendaPoints.agendaId, agenda.id),
                eq(agendaPoints.userId, agenda.userId),
            ),
        )
        .orderBy(asc(agendaPoints.position), asc(agendaPoints.id));
}

/** What a dismissed block proposed: its title, or its lines when it added to an existing point. */
export function dismissedDraftTexts(
    row: Pick<typeof agendaSuggestions.$inferSelect, "text" | "payload">,
): string[] {
    const title = decryptText(row.text);
    if (title) return [title];
    const payload = blockDraftPayloadSchema.safeParse(
        decryptJsonField<unknown>(row.payload),
    );
    return payload.success
        ? payload.data.lines.flatMap((line) =>
              line.kind === "point" ? [line.text] : [],
          )
        : [];
}

/** Top-level points that hold tasks of the review, and so are blocks. */
export async function agendaBlockPointIds(
    executor: Pick<MeetingTx, "select">,
    agenda: Pick<Agenda, "id" | "userId">,
): Promise<Set<string>> {
    const rows = await executor
        .select({ id: agendaTasks.blockPointId })
        .from(agendaTasks)
        .where(
            and(
                eq(agendaTasks.agendaId, agenda.id),
                eq(agendaTasks.userId, agenda.userId),
                isNotNull(agendaTasks.blockPointId),
            ),
        );
    return new Set(rows.flatMap((row) => (row.id ? [row.id] : [])));
}

function pointTree<T>(
    points: Point[],
    project: (point: Point, rootIndex: number) => T,
) {
    type Node = T & { children: Node[] };
    const byParent = new Map<string | null, Point[]>();
    for (const point of points) {
        const siblings = byParent.get(point.parentId) ?? [];
        siblings.push(point);
        byParent.set(point.parentId, siblings);
    }
    function children(
        parent: string | null,
        depth: number,
        rootIndex = 0,
    ): Node[] {
        return depth === 0
            ? []
            : (byParent.get(parent) ?? []).map((point, index) => {
                  const root = parent === null ? index : rootIndex;
                  return {
                      ...project(point, root),
                      children: children(point.id, depth - 1, root),
                  };
              });
    }
    return children(null, 3);
}

/** Read the model input and source versions from one caller-scoped snapshot. */
export async function agendaSuggestionInputs(input: {
    agenda: Agenda;
    folderId: string | readonly string[];
    userId: string;
    orgUserId: string | null;
    viewer: TaskViewer;
    requestedAt?: Date;
}) {
    const viewer = {
        ...input.viewer,
        userId: input.userId,
        orgUserId: input.orgUserId,
    };
    const requestedAt = input.requestedAt ?? new Date();
    const timeZone = await userTimeZone(viewer.userId);
    return db.transaction(
        async (tx) => {
            const current = await findMeeting(
                viewer.userId,
                viewer.orgUserId,
                input.agenda.id,
                tx,
                false,
                viewer.isCurator,
            );
            if (!current)
                throw new AppError(
                    ErrorCode.NOT_FOUND,
                    "Meeting not found",
                    404,
                );
            const { agenda, item: meeting } = current;
            const until =
                agenda.plannedStart && agenda.plannedStart < requestedAt
                    ? agenda.plannedStart
                    : requestedAt;
            const [folders, previous, currentPoints, dismissed] =
                await Promise.all([
                    meetingFolders(
                        tx,
                        agendaItemId(agenda),
                        agenda.userId,
                        visiblePlacement(
                            viewer,
                            typeof input.folderId === "string"
                                ? [input.folderId]
                                : [...input.folderId],
                        ),
                    ),
                    previousSeriesOccurrence(
                        tx,
                        agenda,
                        viewer,
                        until,
                        timeZone,
                    ),
                    agendaPointsFor(tx, agenda),
                    tx
                        .select({
                            text: agendaSuggestions.text,
                            payload: agendaSuggestions.payload,
                            sources: agendaSuggestions.sources,
                        })
                        .from(agendaSuggestions)
                        .where(
                            and(
                                eq(agendaSuggestions.agendaId, agenda.id),
                                eq(agendaSuggestions.userId, agenda.userId),
                                eq(agendaSuggestions.kind, "block"),
                                eq(agendaSuggestions.state, "dismissed"),
                            ),
                        )
                        .orderBy(
                            asc(agendaSuggestions.createdAt),
                            asc(agendaSuggestions.id),
                        ),
                ]);
            const folderIds = folders.map((folder) => folder.id);
            const window = {
                since:
                    previous?.since ??
                    new Date(until.getTime() - THIRTY_DAYS_MS),
                until,
                untilDay: dateTimeInput(until.toISOString(), timeZone).slice(
                    0,
                    10,
                ),
            };
            const previousRecordingIds = previous?.recordingIds ?? [];
            const [folderRows, previousSummaries, previousPoints] =
                await Promise.all([
                    summarizedItems(
                        tx,
                        agenda,
                        viewer,
                        folderIds,
                        window,
                        previousRecordingIds,
                    ),
                    previousRecordingIds.length
                        ? summarizedItems(
                              tx,
                              agenda,
                              viewer,
                              folderIds,
                              window,
                              previousRecordingIds,
                              true,
                          )
                        : [],
                    previous?.agenda
                        ? agendaPointsFor(tx, previous.agenda)
                        : [],
                ]);
            const visible = await loadAgendaSourceVisibility(
                viewer,
                [...currentPoints, ...previousPoints, ...dismissed].map(
                    (row) => row.sources,
                ),
                agendaItemId(agenda),
                tx,
            );
            const visibleCurrent = currentPoints.filter((row) =>
                visible(row.sources),
            );
            const visiblePrevious = previousPoints.filter((row) =>
                visible(row.sources),
            );
            const visibleDismissed = dismissed.filter((row) =>
                visible(row.sources),
            );
            const [recent, older] = await suggestionTasks(
                tx,
                agenda,
                viewer,
                folderIds,
                window,
                previous?.agenda ?? null,
                visiblePrevious.flatMap((p) => p.sources?.taskIds ?? []),
            );
            const toTask = ({
                total: _total,
                ...row
            }: (typeof recent)[number]) => ({
                ...row,
                text: decryptText(row.text),
                assignee: decryptText(row.assignee) ?? null,
                created: row.created.toISOString(),
                statusSince: row.statusSince.toISOString(),
                sourceDate: row.sourceDate?.toISOString() ?? null,
            });
            const blockPointIds = await agendaBlockPointIds(tx, agenda);
            const previousSourcesByRoot: NonNullable<Point["sources"]>[][] = [];
            const draft: AgendaDraftInput = {
                meeting: {
                    title: decryptText(meeting.title),
                    plannedStart: agenda.plannedStart?.toISOString() ?? null,
                    folder: folders
                        .map((folder) => decryptText(folder.name))
                        .join(", "),
                    recurring: !!agenda.calendarSeriesId,
                },
                window: {
                    since: window.since.toISOString(),
                    until: until.toISOString(),
                    basis: previous ? "previous_meeting" : "fixed_30_days",
                },
                previousMeeting: previous
                    ? {
                          itemIds: previous.itemIds,
                          title: previous.title,
                          date: previous.since.toISOString(),
                          summary:
                              previousSummaries
                                  .map((row) => decryptText(row.summary))
                                  .join("\n\n") || null,
                          agenda: pointTree(visiblePrevious, (point, root) => {
                              if (point.sources) {
                                  previousSourcesByRoot[root] ??= [];
                                  previousSourcesByRoot[root].push(
                                      point.sources,
                                  );
                              }
                              return {
                                  text: decryptText(point.text),
                                  outcome:
                                      (previous.visibleRecordingId
                                          ? point.summaryOutcome
                                          : null) ??
                                      (point.discussedAt
                                          ? "discussed"
                                          : "open"),
                              };
                          }),
                      }
                    : null,
                folderItems: folderRows.map((row) => ({
                    itemId: row.itemId,
                    title: decryptText(row.title),
                    date: row.date.toISOString(),
                    kind: row.kind,
                    durationMinutes: (row.duration ?? 0) / 60_000,
                    summary: decryptText(row.summary),
                })),
                tasks: [...recent, ...older].map(toTask),
                currentPoints: pointTree(visibleCurrent, (point) => ({
                    ...(point.parentId === null
                        ? {
                              id: point.id,
                              canMove: canJoinBlock(
                                  currentPoints,
                                  point,
                                  blockPointIds,
                              ),
                          }
                        : {}),
                    text: decryptText(point.text),
                })),
                dismissed: visibleDismissed.flatMap(dismissedDraftTexts),
            };
            const { omitted, prompt } = clipAgendaDraftInput(draft, {
                folderItems: (folderRows[0]?.total ?? 0) - folderRows.length,
                tasks:
                    (recent[0]?.total ?? 0) +
                    (older[0]?.total ?? 0) -
                    draft.tasks.length,
            });
            const previousSources = previousSourcesByRoot
                .slice(0, draft.previousMeeting?.agenda.length ?? 0)
                .flat();
            const predecessorLineage = {
                itemIds: [
                    ...new Set(
                        previousSources.flatMap((source) => source.itemIds),
                    ),
                ],
                taskIds: [
                    ...new Set(
                        previousSources.flatMap((source) => source.taskIds),
                    ),
                ],
            };
            const agendaSources = [...visibleCurrent, ...visibleDismissed]
                .flatMap(({ sources }) => (sources ? [sources] : []))
                .concat(predecessorLineage);
            const sourceItemIds = [
                ...new Set(
                    [
                        ...previousRecordingIds,
                        ...draft.folderItems.map((row) => row.itemId),
                        ...draft.tasks.map((row) => row.sourceItemId),
                        ...agendaSources.flatMap((source) => source.itemIds),
                    ].filter((id): id is string => id !== null),
                ),
            ];
            const citedTaskIds = [
                ...new Set(agendaSources.flatMap((source) => source.taskIds)),
            ];
            const recordingVersions = await tx
                .select({
                    id: recordings.id,
                    userId: recordings.userId,
                    cutAt: recordings.cutAt,
                })
                .from(recordings)
                .innerJoin(chatterItems, eq(chatterItems.id, recordings.id))
                .where(
                    and(
                        visibleInputItem(viewer, agenda),
                        or(
                            inArray(recordings.id, sourceItemIds),
                            exists(
                                tx
                                    .select({ id: recordingTasks.id })
                                    .from(recordingTasks)
                                    .where(
                                        and(
                                            eq(
                                                recordingTasks.itemId,
                                                recordings.id,
                                            ),
                                            inArray(
                                                recordingTasks.id,
                                                citedTaskIds,
                                            ),
                                        ),
                                    ),
                            ),
                        ),
                    ),
                );
            const included = new Set(
                draft.folderItems.map((row) => row.itemId),
            );
            return {
                draft,
                omitted,
                prompt,
                recordingVersions,
                currentPointSources: new Map(
                    visibleCurrent.map((row) => [row.id, row.sources]),
                ),
                predecessorItemId: previous?.predecessorItemId ?? null,
                sinceItemId: previous?.sinceItemId ?? null,
                predecessorLineage,
                previousAgendaItemId: previous?.agenda?.meetingItemId ?? null,
                languages: [
                    ...folderRows.filter((row) => included.has(row.itemId)),
                    ...previousSummaries,
                ].map(({ itemId, language }) => ({ itemId, language })),
            };
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
    );
}

/** Lock source recordings before the agenda, refusing results made from content cut during generation. */
export async function lockAgendaSuggestionSourcesInTx(
    tx: MeetingTx,
    versions: { id: string; userId: string; cutAt: Date | null }[],
) {
    for (const version of [...versions].sort((a, b) =>
        a.id.localeCompare(b.id),
    )) {
        const [current] = await tx
            .select({
                cutAt: recordings.cutAt,
                deletedAt: recordings.deletedAt,
            })
            .from(recordings)
            .where(
                and(
                    eq(recordings.id, version.id),
                    eq(recordings.userId, version.userId),
                ),
            )
            .for("update");
        if (
            !current ||
            current.deletedAt ||
            current.cutAt?.getTime() !== version.cutAt?.getTime()
        )
            throw new AppError(
                ErrorCode.CONFLICT,
                "Suggestion sources changed during generation",
                409,
            );
    }
}

/** Match suggestions derived from a recording or a block line citing one of its tasks. */
export function agendaSuggestionUsesRecording(
    tx: MeetingTx,
    userId: string,
    recordingId: string,
) {
    return or(
        sql`${agendaSuggestions.sources} -> 'itemIds' @> ${JSON.stringify([recordingId])}::jsonb`,
        and(
            eq(agendaSuggestions.kind, "block"),
            exists(
                tx
                    .select({ id: recordingTasks.id })
                    .from(recordingTasks)
                    .where(
                        and(
                            eq(recordingTasks.itemId, recordingId),
                            eq(recordingTasks.userId, userId),
                            sql`${agendaSuggestions.sources} -> 'taskIds' @> jsonb_build_array(${recordingTasks.id})`,
                        ),
                    ),
            ),
        ),
    );
}

/** Cancel all agenda drafts that use this owner's recording, including jobs not yet reading their folders. */
export async function cancelAgendaSuggestionsForRecordingInTx(
    tx: MeetingTx,
    userId: string,
    recordingId: string,
) {
    const now = new Date();
    await tx
        .update(asyncJobs)
        .set({
            status: "failed",
            completedAt: now,
            updatedAt: now,
            claimToken: null,
            heartbeatAt: null,
            errorCode: ErrorCode.CONFLICT,
            lastError: "Cancelled because a source recording was cut",
        })
        .where(
            and(
                eq(asyncJobs.kind, "agenda.suggestions"),
                inArray(asyncJobs.status, ["pending", "processing"]),
                or(
                    sql`${asyncJobs.payload} -> 'sourceItemIds' @> ${JSON.stringify([recordingId])}::jsonb`,
                    exists(
                        tx
                            .select({ id: meetingAgendas.id })
                            .from(meetingAgendas)
                            .innerJoin(
                                cutAgendaPlacement,
                                eq(
                                    cutAgendaPlacement.itemId,
                                    meetingAgendas.meetingItemId,
                                ),
                            )
                            .innerJoin(
                                cutSourcePlacement,
                                eq(
                                    cutSourcePlacement.folderId,
                                    cutAgendaPlacement.folderId,
                                ),
                            )
                            .where(
                                and(
                                    eq(meetingAgendas.id, asyncJobs.subjectId),
                                    eq(cutSourcePlacement.itemId, recordingId),
                                    eq(cutSourcePlacement.userId, userId),
                                ),
                            ),
                    ),
                    exists(
                        tx
                            .select({ id: agendaSuggestions.id })
                            .from(agendaSuggestions)
                            .where(
                                and(
                                    eq(
                                        agendaSuggestions.agendaId,
                                        asyncJobs.subjectId,
                                    ),
                                    agendaSuggestionUsesRecording(
                                        tx,
                                        userId,
                                        recordingId,
                                    ),
                                ),
                            ),
                    ),
                ),
            ),
        );
}
