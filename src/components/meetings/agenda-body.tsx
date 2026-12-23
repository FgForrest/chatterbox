"use client";

import {
    Ellipsis,
    History,
    MessageSquareText,
    PencilLine,
    Play,
    Square,
    SquarePen,
    WandSparkles,
    X,
} from "lucide-react";
import { nanoid } from "nanoid";
import { useRouter } from "next/navigation";
import { useExtracted, useFormatter } from "next-intl";
import {
    type ComponentProps,
    type ReactNode,
    useEffect,
    useId,
    useMemo,
    useRef,
    useState,
} from "react";
import { HelpLink } from "@/components/help/help-button";
import { IntentLink } from "@/components/intent-link";
import { ItemHeader } from "@/components/items/item-header";
import { ProvenanceLine } from "@/components/pipeline/provenance-line";
import {
    WorkflowWidget,
    WorkflowWidgetLine,
    type WorkflowWidgetProps,
} from "@/components/pipeline/workflow-widget";
import { ReceivedItemBanner } from "@/components/sharing/person-sharing";
import { announceTasksChanged } from "@/components/tasks/task-api";
import { TaskRow } from "@/components/tasks/task-row";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EditorActions } from "@/components/ui/editor-actions";
import { InlineEditorTrigger } from "@/components/ui/inline-editor-trigger";
import { LinkedText } from "@/components/ui/linked-text";
import { LinkedTextField } from "@/components/ui/linked-text-field";
import { Progress } from "@/components/ui/progress";
import { Textarea } from "@/components/ui/textarea";
import { ActionTooltip } from "@/components/ui/tooltip";
import { useLiveNow } from "@/hooks/use-live-now";
import { hasAgendaContributors } from "@/lib/meetings/attribution";
import { inviteeNames } from "@/lib/meetings/invitee-names";
import {
    appendPointPosition,
    moveAgendaPoint,
} from "@/lib/meetings/point-order";
import { groupAgendaTasks } from "@/lib/meetings/task-groups";
import type { TaskChange, TaskView } from "@/lib/tasks/tasks";
import { cn } from "@/lib/utils";
import type { RecordingFolder } from "@/types/folder";
import type { Recording } from "@/types/recording";
import { AgendaAttribution } from "./agenda-attribution";
import { pendingAgendaPoint } from "./agenda-draft";
import { AgendaDraftPreview } from "./agenda-draft-preview";
import { AgendaCalendarExport, AgendaExport } from "./agenda-export";
import { AgendaFolderTags } from "./agenda-folder-tags";
import { AgendaTaskGroups } from "./agenda-task-groups";
import { AgendaTaskSource } from "./agenda-task-source";
import { AttachRecordingDialog } from "./attach-recording-dialog";
import { MeetingSettings } from "./meeting-settings";
import { OlderTasksDialog } from "./older-tasks-dialog";
import { OutlineEditor, type PointPatch } from "./outline-editor";
import type { MeetingDetail, MeetingPoint, MeetingTask } from "./types";
import { useAgenda } from "./use-agenda";
import { useAgendaCollapse } from "./use-agenda-collapse";
import { useAgendaText } from "./use-agenda-text";

export type AgendaVariant = "meeting" | "live" | "recording";
function taskAttribution(task: MeetingTask) {
    return task.statusChangedAt &&
        (!task.agendaUpdatedAt || task.statusChangedAt > task.agendaUpdatedAt)
        ? { at: task.statusChangedAt, userId: task.statusChangedByUserId }
        : { at: task.agendaUpdatedAt, userId: task.agendaUpdatedByUserId };
}
function elapsed(start: string | null, now: number) {
    const seconds = start
        ? Math.max(0, Math.floor((now - Date.parse(start)) / 1000))
        : 0;
    return [
        Math.floor(seconds / 3600),
        Math.floor(seconds / 60) % 60,
        seconds % 60,
    ]
        .map((value) => String(value).padStart(2, "0"))
        .join(":");
}
export function AgendaBody({
    id,
    variant = "meeting",
    initial,
    userId,
    active = true,
    recordings = [],
    folders = [],
    onChanged,
    onDeleted,
    onRecording,
}: {
    id: string;
    variant?: AgendaVariant;
    initial?: MeetingDetail;
    userId?: string;
    active?: boolean;
    recordings?: Recording[];
    folders?: RecordingFolder[];
    onChanged?: () => void;
    onDeleted?: () => void;
    onRecording?: (id: string) => void;
}) {
    const i18n = useExtracted();
    const format = useFormatter();
    const router = useRouter();
    const agenda = useAgenda(id, initial, {
        active,
        pollEnabled: variant !== "recording",
        userId,
    });
    const { detail, mutate } = agenda;
    const readOnly =
        variant === "recording" ||
        Boolean(detail?.attachedRecording) ||
        Boolean(detail?.recordingItemId);
    const canEdit = Boolean(detail?.permissions.edit) && !readOnly;
    const hasPlacedTasks = Boolean(
        detail?.tasks.some(
            (task) =>
                !task.removedAt &&
                task.blockPointId &&
                detail.points.some(
                    (point) =>
                        point.id === task.blockPointId &&
                        point.parentId === null,
                ),
        ),
    );
    const [tasksCollapsed, toggleTasks] = useAgendaCollapse(
        id,
        "tasks",
        hasPlacedTasks,
    );
    const [completionNotes, setCompletionNotes] = useState<ReadonlySet<string>>(
        () => new Set(),
    );
    const [pointsCollapsed, togglePoints] = useAgendaCollapse(id, "points");
    const [olderOpen, setOlderOpen] = useState(false);
    const [attachOpen, setAttachOpen] = useState(false);
    const suggestionsReasonId = useId();
    const suggestionsHeadingId = useId();
    const progressLabelId = useId();
    const suggestionsSection = useRef<HTMLElement>(null);
    const suggestionsHeading = useRef<HTMLHeadingElement>(null);
    const revealSuggestions = useRef(false);
    const [suggestionRequestPending, setSuggestionRequestPending] =
        useState(false);
    const suggestionJobKey = canEdit
        ? JSON.stringify([
              id,
              detail?.aiSuggestions.job?.state ?? null,
              detail?.aiSuggestions.job?.errorCode ?? null,
              detail?.suggestions
                  .filter(
                      (entry) => entry.kind === "ai" || entry.kind === "block",
                  )
                  .map((entry) => [entry.id, entry.state]),
          ])
        : null;
    const [suggestionFailureKey, setSuggestionFailureKey] = useState<
        string | null
    >(null);
    const suggestionRequestFailed =
        canEdit && suggestionFailureKey === suggestionJobKey;
    useEffect(() => {
        if (!canEdit) {
            setSuggestionFailureKey(null);
            return;
        }
        if (
            suggestionFailureKey !== null &&
            suggestionFailureKey !== suggestionJobKey
        )
            setSuggestionFailureKey(null);
    }, [canEdit, suggestionFailureKey, suggestionJobKey]);
    const [suggestionAnnouncement, setSuggestionAnnouncement] = useState("");
    const suggestionState = !canEdit
        ? undefined
        : suggestionRequestFailed
          ? "failed"
          : detail?.aiSuggestions.job?.state;
    const previousSuggestionJob = useRef({ id, state: suggestionState });
    const draftSuggestionCount =
        (canEdit
            ? detail?.suggestions.filter(
                  (entry) =>
                      (entry.kind === "ai" || entry.kind === "block") &&
                      entry.state === "open",
              ).length
            : 0) ?? 0;
    const readyMessage = i18n("The agenda draft is ready.");
    const noSuggestionsMessage = i18n("No new agenda blocks to suggest.");
    useEffect(() => {
        if (!canEdit) {
            setSuggestionAnnouncement("");
            previousSuggestionJob.current = { id, state: undefined };
            return;
        }
        if (!suggestionState && suggestionRequestPending) return;
        const previous = previousSuggestionJob.current;
        if (
            previous.id === id &&
            (previous.state === "queued" || previous.state === "running") &&
            !suggestionState
        )
            setSuggestionAnnouncement(
                draftSuggestionCount ? readyMessage : noSuggestionsMessage,
            );
        else if (previous.id !== id || suggestionState)
            setSuggestionAnnouncement("");
        previousSuggestionJob.current = { id, state: suggestionState };
    }, [
        canEdit,
        id,
        suggestionState,
        suggestionRequestPending,
        draftSuggestionCount,
        readyMessage,
        noSuggestionsMessage,
    ]);
    useEffect(() => {
        if (!canEdit) {
            revealSuggestions.current = false;
            return;
        }
        if (!suggestionState && !suggestionRequestPending) return;
        if (
            pointsCollapsed ||
            !revealSuggestions.current ||
            !suggestionsSection.current
        )
            return;
        revealSuggestions.current = false;
        suggestionsSection.current.scrollIntoView?.({
            behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)")
                .matches
                ? "instant"
                : "smooth",
            block: "nearest",
        });
        suggestionsHeading.current?.focus({ preventScroll: true });
    }, [canEdit, pointsCollapsed, suggestionState, suggestionRequestPending]);
    const sourceRecordings = useMemo(() => {
        const folderIds = new Set(detail?.folderRecordingIds ?? []);
        return [
            ...new Map(
                recordings
                    .filter((recording) => recording.kind !== "mail")
                    .map((recording) => [recording.id, recording]),
            ).values(),
        ].sort(
            (a, b) =>
                Number(folderIds.has(b.id)) - Number(folderIds.has(a.id)) ||
                Date.parse(b.startTime) - Date.parse(a.startTime) ||
                a.id.localeCompare(b.id),
        );
    }, [recordings, detail?.folderRecordingIds]);
    const live =
        !readOnly &&
        (detail?.state === "live" ||
            (variant === "live" && detail?.state !== "held"));
    const now = useLiveNow(live && active, 1000);
    const [title, setTitle] = useState<HTMLDivElement | null>(null);
    const [bar, setBar] = useState<HTMLDivElement | null>(null);
    const [titleHidden, setTitleHidden] = useState(false);
    useEffect(() => {
        if (!title || !bar || typeof IntersectionObserver !== "function") {
            setTitleHidden(false);
            return;
        }
        let observer: IntersectionObserver | undefined;
        const observe = () => {
            observer?.disconnect();
            const top = Number.parseFloat(getComputedStyle(bar).top) || 0;
            observer = new IntersectionObserver(
                ([entry]) =>
                    setTitleHidden(
                        !entry.isIntersecting &&
                            entry.boundingClientRect.top < top,
                    ),
                { rootMargin: `${-top}px 0px 0px 0px` },
            );
            observer.observe(title);
        };
        observe();
        window.addEventListener("resize", observe);
        return () => {
            observer?.disconnect();
            window.removeEventListener("resize", observe);
        };
    }, [title, bar]);
    useEffect(() => {
        if (variant !== "recording" && detail?.redirectTo)
            router.replace(detail.redirectTo);
    }, [detail?.redirectTo, router, variant]);
    if (!detail)
        return (
            <Card>
                <CardContent className="py-8">
                    <p role={agenda.error ? "alert" : "status"}>
                        {agenda.error ?? i18n("Loading agenda…")}
                    </p>
                    {agenda.conflict && (
                        <p role="alert" className="text-sm">
                            {i18n(
                                "Someone else changed this agenda. Your input is kept. Review their changes and try again.",
                            )}
                        </p>
                    )}
                    {agenda.error && (
                        <Button
                            variant="outline"
                            onClick={() => void agenda.reload().catch(() => {})}
                        >
                            {i18n("Try again")}
                        </Button>
                    )}
                </CardContent>
            </Card>
        );
    const showAttribution = hasAgendaContributors(detail);
    const suggestionsErrorCode =
        "errorCode" in detail.aiSuggestions
            ? detail.aiSuggestions.errorCode
            : undefined;
    const suggestionsReason = detail.aiSuggestions.available
        ? null
        : detail.aiSuggestions.reason ===
            "Choose a default processing profile before running this step"
          ? i18n("Choose a default processing profile to draft the agenda.")
          : suggestionsErrorCode === "CONFLICT"
            ? i18n(
                  "The selected agenda provider is disabled. Enable it or update the processing profile.",
              )
            : suggestionsErrorCode === "FORBIDDEN"
              ? i18n(
                    "Your Organization access does not permit using the selected agenda provider.",
                )
              : suggestionsErrorCode === "NOT_FOUND"
                ? i18n(
                      "The agenda folder or selected agenda provider is unavailable. Check the folder and processing profile.",
                  )
                : suggestionsErrorCode === "INVALID_INPUT"
                  ? i18n(
                        "Choose a chat provider for Agenda in the processing profile.",
                    )
                  : i18n(
                        "Configure an Agenda provider and its default model to draft the agenda.",
                    );
    const groups = groupAgendaTasks(
        detail.tasks.filter((task) => !task.removedAt),
        detail.invitees,
        detail.taskGroupOrder,
    );
    const emptyInvitees = inviteeNames([
        ...groups
            .filter((group) => group.invited && !group.tasks.length)
            .map((group) => ({ name: group.name ?? "" })),
        ...detail.invitees.filter((invitee) => !invitee.name.trim()),
    ]);
    const removed = detail.tasks.filter((task) => task.removedAt);
    const tasks = detail.tasks.filter((task) => !task.removedAt);
    const taskChanged = (task: MeetingTask) =>
        Boolean(
            detail.liveStartedAt &&
                task.statusChangedAt &&
                Date.parse(task.statusChangedAt) >=
                    Date.parse(detail.liveStartedAt) &&
                (!detail.liveEndedAt ||
                    Date.parse(task.statusChangedAt) <=
                        Date.parse(detail.liveEndedAt)),
        );
    const changedCount = tasks.filter(taskChanged).length;
    const topLevelPoints = detail.points.filter((point) => !point.parentId);
    const discussed = topLevelPoints.filter(
        (point) => point.discussedAt,
    ).length;
    const busy = agenda.pending > 0;
    const taskPending = (taskId: string) =>
        agenda.pendingPaths.some(
            (path) =>
                path === `/tasks/${encodeURIComponent(taskId)}` ||
                path === `/api/tasks/${encodeURIComponent(taskId)}`,
        );
    const job = detail.aiSuggestions.job;
    const suggesting =
        suggestionState === "queued" || suggestionState === "running";
    const completingDraft =
        previousSuggestionJob.current.id === id &&
        (previousSuggestionJob.current.state === "queued" ||
            previousSuggestionJob.current.state === "running");
    const suggest = () => {
        revealSuggestions.current = true;
        setSuggestionRequestPending(true);
        setSuggestionFailureKey(null);
        setSuggestionAnnouncement("");
        void mutate("/suggestions", "POST", {}, (value) => ({
            ...value,
            aiSuggestions: { ...value.aiSuggestions, job: { state: "queued" } },
        })).then((saved) => {
            setSuggestionFailureKey(saved ? null : suggestionJobKey);
            setSuggestionRequestPending(false);
        });
    };
    const patchPoint = (point: MeetingPoint, patch: PointPatch) => {
        return mutate(
            `/points/${encodeURIComponent(point.id)}`,
            "PATCH",
            { ...patch, version: point.version },
            (value) => ({
                ...value,
                tasks:
                    point.parentId === null && patch.parentId
                        ? value.tasks.map((task) =>
                              task.blockPointId === point.id
                                  ? {
                                        ...task,
                                        blockPointId: null,
                                        blockPosition: null,
                                    }
                                  : task,
                          )
                        : value.tasks,
                points: (patch.siblingIndex !== undefined
                    ? (moveAgendaPoint(
                          value.points,
                          point.id,
                          patch.parentId !== undefined
                              ? patch.parentId
                              : point.parentId,
                          patch.siblingIndex,
                      ) ?? value.points)
                    : value.points
                ).map((entry) =>
                    entry.id === point.id
                        ? {
                              ...entry,
                              ...patch,
                              ...(patch.parentId !== undefined &&
                              patch.parentId !== point.parentId
                                  ? { groupKey: null }
                                  : {}),
                              ...(patch.discussed !== undefined
                                  ? {
                                        discussedAt: patch.discussed
                                            ? new Date().toISOString()
                                            : null,
                                    }
                                  : {}),
                              version: entry.version + 1,
                          }
                        : patch.siblingIndex !== undefined &&
                            entry.position !==
                                value.points.find(
                                    (shown) => shown.id === entry.id,
                                )?.position
                          ? { ...entry, version: entry.version + 1 }
                          : patch.position !== undefined &&
                              entry.position >= patch.position
                            ? { ...entry, position: entry.position + 1 }
                            : entry,
                ),
            }),
        );
    };
    const changeTask = (
        task: MeetingTask,
        change: Omit<TaskChange, "version">,
        optimistic: Partial<TaskView>,
    ) => {
        void mutate(
            `/api/tasks/${encodeURIComponent(task.id)}`,
            "PATCH",
            (value: MeetingDetail) => ({
                ...change,
                version:
                    value.tasks.find((entry) => entry.id === task.id)
                        ?.version ?? task.version,
            }),
            (value) => ({
                ...value,
                tasks: value.tasks.map((entry) =>
                    entry.id === task.id
                        ? {
                              ...entry,
                              ...optimistic,
                              ...(change.status
                                  ? {
                                        statusChangedAt:
                                            new Date().toISOString(),
                                    }
                                  : {}),
                          }
                        : entry,
                ),
            }),
        ).then(() => announceTasksChanged());
    };
    const removeTask = (task: MeetingTask, removed: boolean) =>
        void mutate(
            `/tasks/${encodeURIComponent(task.id)}`,
            "PATCH",
            { removed },
            (value) => ({
                ...value,
                tasks: value.tasks.map((entry) =>
                    entry.id === task.id
                        ? {
                              ...entry,
                              removedAt: removed
                                  ? new Date().toISOString()
                                  : null,
                          }
                        : entry,
                ),
            }),
        );
    const changeState = (state: "live" | "held") =>
        void mutate("", "PATCH", { state }, (value) => ({
            ...value,
            state,
            ...(state === "live"
                ? {
                      liveStartedAt:
                          value.liveStartedAt ?? new Date().toISOString(),
                      liveEndedAt: null,
                  }
                : { liveEndedAt: new Date().toISOString() }),
        })).then(() => onChanged?.());
    const taskCount = i18n("{count, plural, one {# task} other {# tasks}}", {
        count: tasks.length,
    });
    const doneCount = i18n("{count, number} done", {
        count: tasks.filter((task) => task.status === "done").length,
    });
    const pointCount =
        live || readOnly
            ? i18n("{discussed, number} of {total, number} discussed", {
                  discussed,
                  total: topLevelPoints.length,
              })
            : i18n("{count, plural, one {# point} other {# points}}", {
                  count: topLevelPoints.length,
              });
    const unplaceTask = (task: MeetingTask) =>
        void mutate(
            `/tasks/${encodeURIComponent(task.id)}`,
            "PATCH",
            { blockPointId: null },
            (value) => ({
                ...value,
                tasks: value.tasks.map((entry) =>
                    entry.id === task.id
                        ? { ...entry, blockPointId: null, blockPosition: null }
                        : entry,
                ),
            }),
        );
    const renderAgendaTask = (
        task: MeetingTask,
        controls?: Parameters<
            ComponentProps<typeof AgendaTaskGroups>["renderTask"]
        >[1],
    ) => {
        const inBlock = !controls;
        const optimistic = Boolean(
            task.blockPointId?.startsWith("pending-draft-"),
        );
        return (
            <AgendaTaskRow
                key={task.id}
                rowProps={controls?.rowProps}
                leading={controls?.leading}
                orderActions={controls?.actions}
                inBlock={inBlock}
                onUnplace={inBlock ? () => unplaceTask(task) : undefined}
                completionNote={
                    inBlock
                        ? {
                              open: completionNotes.has(task.id),
                              onOpenChange: (open) =>
                                  setCompletionNotes((current) => {
                                      const next = new Set(current);
                                      if (open) next.add(task.id);
                                      else next.delete(task.id);
                                      return next;
                                  }),
                          }
                        : undefined
                }
                showAttribution={showAttribution}
                task={task}
                agendaId={detail.id}
                collaborative={detail.textProtocol === 1}
                attribution={
                    detail.authors.find(
                        (author) => author.id === taskAttribution(task).userId,
                    )?.name
                }
                recording={task.recording}
                evidence={task.evidence}
                readOnly={readOnly || (live && !canEdit)}
                pending={optimistic || taskPending(task.id)}
                canEdit={canEdit && !optimistic}
                live={live}
                changed={taskChanged(task)}
                onRemove={() => removeTask(task, true)}
                onNote={(note) =>
                    mutate(
                        `/tasks/${encodeURIComponent(task.id)}`,
                        "PATCH",
                        { note },
                        (value) => ({
                            ...value,
                            tasks: value.tasks.map((entry) =>
                                entry.id === task.id
                                    ? {
                                          ...entry,
                                          agendaNote: note,
                                      }
                                    : entry,
                            ),
                        }),
                    )
                }
                currentItemId={detail.taskSource?.id}
                organizationOnly={detail.folders.some(
                    (folder) =>
                        folders.find((entry) => entry.id === folder.id)
                            ?.scope === "org",
                )}
                showAssignee={inBlock}
                onChange={(change, optimistic) =>
                    changeTask(task, change, optimistic)
                }
            />
        );
    };
    const tasksTitle = hasPlacedTasks
        ? i18n("Tasks by person")
        : i18n("1 · Tasks by person");
    const pointsTitle = hasPlacedTasks
        ? i18n("Discussion points")
        : i18n("2 · Discussion points");
    const taskCard = (
        <div
            key="tasks"
            className={cn(!hasPlacedTasks && live && "order-2 sm:order-1")}
        >
            <AgendaSection
                recording={variant === "recording" && !hasPlacedTasks}
                id={`agenda-${id}-tasks`}
                frame="inline"
                tone="quiet"
                title={tasksTitle}
                helpLink={
                    <HelpLink
                        topic="meetings.tasks"
                        label={i18n("task review")}
                    />
                }
                collapsed={tasksCollapsed}
                onCollapse={toggleTasks}
                collapseLabel={i18n("Collapse tasks by person")}
                expandLabel={i18n("Expand tasks by person")}
                inlineLine={
                    tasksCollapsed ? (
                        <WorkflowWidgetLine
                            title={tasksTitle}
                            facts={`${taskCount} · ${doneCount} · ${detail.noTaskSource ? i18n("No tasks from other meetings") : detail.taskSource ? i18n("from {meeting}", { meeting: detail.taskSource.title }) : i18n("No previous meeting with tasks")}`}
                            onExpand={toggleTasks}
                            expandLabel={i18n("Expand tasks by person")}
                        />
                    ) : undefined
                }
                headerAction={
                    canEdit &&
                    !live && (
                        <OlderTasksDialog
                            detail={detail}
                            open={olderOpen}
                            onOpenChange={setOlderOpen}
                            mutate={mutate}
                        />
                    )
                }
                footer={{
                    actions: null,
                    status: (
                        <ProvenanceLine
                            items={[
                                {
                                    key: "source",
                                    content: (
                                        <AgendaTaskSource
                                            detail={detail}
                                            recordings={sourceRecordings}
                                            canManage={
                                                detail.permissions.manage &&
                                                !readOnly &&
                                                !live
                                            }
                                            busy={busy}
                                            mutate={mutate}
                                        />
                                    ),
                                },
                                { key: "count", content: taskCount },
                                { key: "done", content: doneCount },
                                {
                                    key: "changed",
                                    content:
                                        (live || changedCount > 0) &&
                                        i18n(
                                            "{count, number} changed during the meeting",
                                            { count: changedCount },
                                        ),
                                },
                            ]}
                        />
                    ),
                }}
                bodyClassName="space-y-4"
            >
                <AgendaTaskGroups
                    detail={detail}
                    canEdit={canEdit && !live}
                    mutate={mutate}
                    renderTask={renderAgendaTask}
                />
                {emptyInvitees && (
                    <p className="text-xs text-muted-foreground">
                        {i18n("Invitees without tasks: {names}", {
                            names: emptyInvitees,
                        })}
                    </p>
                )}
                {removed.length > 0 && canEdit && !live && (
                    <div className="text-xs text-muted-foreground">
                        {i18n(
                            "{count, plural, one {# task removed from agenda} other {# tasks removed from agenda}}",
                            {
                                count: removed.length,
                            },
                        )}
                        {removed.map((task) => (
                            <Button
                                key={task.id}
                                variant="ghost"
                                size="sm"
                                disabled={taskPending(task.id)}
                                title={task.text}
                                onClick={() => removeTask(task, false)}
                            >
                                {i18n("Restore")}
                            </Button>
                        ))}
                    </div>
                )}
                {!tasks.length && (
                    <p className="text-sm text-muted-foreground">
                        {canEdit && !live
                            ? i18n(
                                  "No tasks. Add older tasks with the icon in the header.",
                              )
                            : i18n("No tasks in this agenda")}
                    </p>
                )}
            </AgendaSection>
        </div>
    );
    const pointsCard = (
        <div
            key="points"
            className={cn(!hasPlacedTasks && live && "order-1 sm:order-2")}
        >
            <AgendaSection
                recording={variant === "recording"}
                divider={!hasPlacedTasks}
                id={`agenda-${id}-points`}
                frame="inline"
                tone="quiet"
                title={pointsTitle}
                helpLink={
                    <HelpLink
                        topic="meetings.points"
                        label={i18n("discussion points and keyboard shortcuts")}
                    />
                }
                collapsed={pointsCollapsed}
                onCollapse={togglePoints}
                collapseLabel={i18n("Collapse discussion points")}
                expandLabel={i18n("Expand discussion points")}
                inlineLine={
                    pointsCollapsed ? (
                        <WorkflowWidgetLine
                            title={pointsTitle}
                            facts={pointCount}
                            onExpand={togglePoints}
                            expandLabel={i18n("Expand discussion points")}
                        />
                    ) : undefined
                }
                headerAction={
                    canEdit &&
                    !live && (
                        <Button
                            variant="outline"
                            size="sm"
                            disabled={
                                busy ||
                                suggesting ||
                                !detail.aiSuggestions.available
                            }
                            aria-describedby={
                                suggestionsReason
                                    ? suggestionsReasonId
                                    : undefined
                            }
                            onClick={suggest}
                        >
                            <WandSparkles
                                className="size-4"
                                aria-hidden="true"
                            />
                            {suggesting
                                ? i18n("Drafting the agenda…")
                                : i18n("Draft agenda")}
                        </Button>
                    )
                }
                footer={{
                    actions: null,
                    status: (
                        <ProvenanceLine
                            items={[
                                { key: "count", content: pointCount },
                                {
                                    key: "save",
                                    content: !readOnly && (
                                        <output>
                                            {busy
                                                ? i18n("Saving…")
                                                : i18n("Saved")}
                                        </output>
                                    ),
                                },
                            ]}
                        />
                    ),
                }}
                bodyClassName="space-y-3"
            >
                {canEdit && !live && suggestionsReason && (
                    <p
                        id={suggestionsReasonId}
                        className="text-xs text-muted-foreground"
                    >
                        {suggestionsReason}
                    </p>
                )}
                {canEdit && (
                    <AgendaDraftPreview
                        key={id}
                        detail={detail}
                        mutate={mutate}
                        userId={userId}
                        busy={busy}
                        live={live}
                        suggesting={suggesting}
                        failed={
                            job?.state === "failed" || suggestionRequestFailed
                        }
                        finishing={completingDraft}
                        emptyMessage={
                            suggestionAnnouncement === noSuggestionsMessage
                                ? noSuggestionsMessage
                                : ""
                        }
                        headingId={suggestionsHeadingId}
                        headingRef={suggestionsHeading}
                        sectionRef={suggestionsSection}
                        onRetry={suggest}
                    />
                )}
                <OutlineEditor
                    showProposers={showAttribution}
                    detail={detail}
                    userId={userId}
                    readOnly={readOnly}
                    live={live}
                    pendingPaths={agenda.pendingPaths}
                    onPatch={patchPoint}
                    renderTask={(task) => renderAgendaTask(task)}
                    onRemove={(point, mergeUp = false) => {
                        const removedIds = new Set([point.id]);
                        if (!mergeUp)
                            for (let depth = 0; depth < 3; depth++)
                                for (const entry of detail.points)
                                    if (
                                        entry.parentId &&
                                        removedIds.has(entry.parentId)
                                    )
                                        removedIds.add(entry.id);
                        void mutate(
                            `/points/${encodeURIComponent(point.id)}?version=${point.version}&mergeUp=${mergeUp}`,
                            "DELETE",
                            undefined,
                            (value) => ({
                                ...value,
                                tasks: value.tasks.map((task) =>
                                    task.blockPointId &&
                                    removedIds.has(task.blockPointId)
                                        ? {
                                              ...task,
                                              blockPointId: null,
                                              blockPosition: null,
                                          }
                                        : task,
                                ),
                                points: value.points
                                    .filter(
                                        (entry) => !removedIds.has(entry.id),
                                    )
                                    .map((entry) =>
                                        mergeUp && entry.parentId === point.id
                                            ? {
                                                  ...entry,
                                                  parentId: point.parentId,
                                                  ...(point.parentId === null
                                                      ? { groupKey: null }
                                                      : {}),
                                              }
                                            : entry,
                                    ),
                            }),
                        );
                    }}
                    onAdd={async (
                        text,
                        parentId,
                        position,
                        siblingIndex,
                        groupKey,
                    ) => {
                        const point = pendingAgendaPoint(
                            detail,
                            userId,
                            new Date().toISOString(),
                            {
                                id: `pending-${nanoid()}`,
                                text,
                                parentId,
                                position,
                                groupKey,
                                origin: live ? "live" : "manual",
                            },
                        );
                        let savedId: string | undefined;
                        const saved = await mutate(
                            "/points",
                            "POST",
                            live
                                ? { text }
                                : {
                                      text,
                                      parentId,
                                      ...(siblingIndex === undefined
                                          ? { position }
                                          : { siblingIndex }),
                                      origin: point.origin,
                                      ...(groupKey ? { groupKey } : {}),
                                  },
                            (value) => ({
                                ...value,
                                points: live
                                    ? [
                                          ...value.points,
                                          {
                                              ...point,
                                              position: appendPointPosition(
                                                  value.points,
                                              ),
                                          },
                                      ]
                                    : siblingIndex !== undefined
                                      ? (
                                            moveAgendaPoint(
                                                [...value.points, point],
                                                point.id,
                                                parentId,
                                                Math.min(
                                                    siblingIndex,
                                                    value.points.filter(
                                                        (entry) =>
                                                            entry.parentId ===
                                                            parentId,
                                                    ).length,
                                                ),
                                            ) ?? [...value.points, point]
                                        ).map((entry) =>
                                            entry.id !== point.id &&
                                            entry.position !==
                                                value.points.find(
                                                    (before) =>
                                                        before.id === entry.id,
                                                )?.position
                                                ? {
                                                      ...entry,
                                                      version:
                                                          entry.version + 1,
                                                  }
                                                : entry,
                                        )
                                      : [
                                            ...value.points.map((entry) =>
                                                entry.position >= position
                                                    ? {
                                                          ...entry,
                                                          position:
                                                              entry.position +
                                                              1,
                                                      }
                                                    : entry,
                                            ),
                                            point,
                                        ],
                            }),
                            (result) => {
                                if (
                                    result &&
                                    typeof result === "object" &&
                                    "id" in result &&
                                    typeof result.id === "string"
                                )
                                    savedId = result.id;
                            },
                        );
                        return savedId && saved ? savedId : saved;
                    }}
                />
            </AgendaSection>
        </div>
    );
    const suggestions = detail.suggestions.filter(
        (suggestion) => suggestion.state === "open",
    );
    const meetingMetadata: ReactNode[] = [
        detail.timeSet && detail.plannedStart
            ? `${format.dateTime(new Date(detail.plannedStart), { dateStyle: "medium", timeStyle: "short" })}${detail.plannedEnd ? `–${format.dateTime(new Date(detail.plannedEnd), { timeStyle: "short" })}` : ""}`
            : i18n("No scheduled time"),
        detail.attachedRecording || detail.recordingItemId
            ? i18n("Recorded")
            : live
              ? i18n("In progress")
              : detail.state === "held"
                ? i18n("Agenda without recording")
                : i18n("Preparing"),
    ];
    if (detail.calendarEventId)
        meetingMetadata.push(
            detail.calendar?.htmlLink ? (
                <a
                    key="event"
                    href={detail.calendar.htmlLink}
                    target="_blank"
                    rel="noreferrer"
                    className="underline"
                >
                    {i18n("Calendar event")}
                </a>
            ) : (
                i18n("Calendar event")
            ),
        );
    if (detail.invitees.length)
        meetingMetadata.push(
            `${i18n("Invitees")}: ${inviteeNames(detail.invitees)}`,
        );
    meetingMetadata.push(
        `${i18n("Editors")}: ${detail.authors.map((author) => author.name ?? i18n("Unknown author")).join(", ")}`,
    );
    return (
        <div className="space-y-4" data-agenda-variant={variant}>
            {variant !== "recording" && (
                <div className="space-y-3">
                    <div ref={setTitle}>
                        <ItemHeader
                            itemId={detail.meetingItemId ?? detail.id}
                            kind="meeting"
                            isOwn={detail.userId === userId}
                            shared={detail.shared}
                            sharingManageOnly={readOnly}
                            received={Boolean(detail.receivedShare)}
                            view={
                                detail.shared
                                    ? "org"
                                    : detail.userId !== userId
                                      ? "received"
                                      : undefined
                            }
                            ownerName={
                                detail.authors.find(
                                    (author) => author.id === detail.userId,
                                )?.name
                            }
                            title={detail.title}
                            metadata={meetingMetadata}
                            readOnly
                            action={
                                <>
                                    <AgendaExport
                                        detail={detail}
                                        disabled={busy}
                                    />
                                    {(!detail.permissions.manage || readOnly) &&
                                        detail.calendarEventId &&
                                        detail.canExportCalendar !== false && (
                                            <AgendaCalendarExport
                                                detail={detail}
                                                disabled={busy}
                                            />
                                        )}
                                    {detail.permissions.manage &&
                                        !readOnly &&
                                        !live && (
                                            <MeetingSettings
                                                detail={detail}
                                                recordings={recordings}
                                                onSave={(change, optimistic) =>
                                                    mutate(
                                                        "",
                                                        "PATCH",
                                                        change,
                                                        (value) => ({
                                                            ...value,
                                                            ...optimistic,
                                                        }),
                                                    ).then((saved) => {
                                                        if (saved)
                                                            onChanged?.();
                                                        return saved;
                                                    })
                                                }
                                                onDelete={() =>
                                                    mutate(
                                                        "",
                                                        "DELETE",
                                                        undefined,
                                                        (value) => value,
                                                    ).then((saved) => {
                                                        if (saved) {
                                                            onDeleted?.();
                                                            onChanged?.();
                                                        }
                                                        return saved;
                                                    })
                                                }
                                            />
                                        )}
                                    {detail.permissions.manage && !readOnly && (
                                        <Button
                                            size="sm"
                                            disabled={busy}
                                            onClick={() =>
                                                changeState(
                                                    live ? "held" : "live",
                                                )
                                            }
                                        >
                                            {live ? (
                                                <Square className="size-3" />
                                            ) : (
                                                <Play className="size-3" />
                                            )}
                                            {live
                                                ? i18n("End meeting")
                                                : i18n("Start meeting")}
                                        </Button>
                                    )}
                                </>
                            }
                            folders={
                                <AgendaFolderTags
                                    detail={
                                        detail.receivedShare
                                            ? {
                                                  ...detail,
                                                  folders:
                                                      detail.folders.filter(
                                                          (folder) =>
                                                              folder.id !==
                                                                  detail
                                                                      .receivedShare
                                                                      ?.filingFolderId ||
                                                              detail.receivedFolders?.some(
                                                                  (path) =>
                                                                      path.id ===
                                                                      folder.id,
                                                              ),
                                                      ),
                                              }
                                            : detail
                                    }
                                    userId={userId}
                                    folders={folders}
                                    disabled={busy || readOnly}
                                    mutate={mutate}
                                    onChanged={onChanged}
                                />
                            }
                        />
                    </div>
                    {detail.receivedShare && (
                        <ReceivedItemBanner
                            readOnly={readOnly}
                            recording={{
                                id: detail.meetingItemId ?? detail.id,
                                filename: detail.title,
                                kind: "meeting",
                                ownerName: detail.authors.find(
                                    (author) => author.id === detail.userId,
                                )?.name,
                                receivedShare: detail.receivedShare,
                                receivedFolderIds: detail.receivedFolders?.map(
                                    (folder) => folder.id,
                                ),
                            }}
                            folders={folders}
                            shared={detail.shared}
                            onFiled={() => void agenda.reload().catch(() => {})}
                            onRemoved={() => {
                                onChanged?.();
                                if (
                                    !detail.shared &&
                                    !detail.receivedFolders?.length
                                )
                                    onDeleted?.();
                            }}
                        />
                    )}
                    {!readOnly && detail.state === "held" && (
                        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3 text-sm">
                            <p className="max-w-xl text-muted-foreground">
                                {i18n(
                                    "The meeting ended without a recording. Discussed points and notes remain, and task changes already apply. You can attach a recording later.",
                                )}
                            </p>
                            {canEdit && (
                                <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => setAttachOpen(true)}
                                >
                                    {i18n("Attach recording…")}
                                </Button>
                            )}
                        </div>
                    )}
                </div>
            )}
            {live && (
                <div
                    ref={setBar}
                    className={cn(
                        // The offsets are AppHeader's height (h-11, sm:h-[54px], padding and border) less 1px.
                        "sticky top-[68px] z-20 flex items-center gap-3 rounded-lg border border-meeting/30 bg-[color-mix(in_oklab,var(--meeting)_6%,var(--background))] p-3 text-sm sm:top-[78px]",
                        titleHidden &&
                            "shadow-[0_8px_18px_-14px_rgb(0_0_0/0.45)]",
                    )}
                >
                    <time className="font-mono tabular-nums">
                        {elapsed(detail.liveStartedAt, now.getTime())}
                    </time>
                    <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex min-w-0 gap-1.5 whitespace-nowrap">
                            {titleHidden && (
                                <span
                                    aria-hidden="true"
                                    className="min-w-0 truncate font-semibold"
                                >
                                    {detail.title}
                                    <span className="font-normal text-muted-foreground">
                                        {" ·"}
                                    </span>
                                </span>
                            )}
                            <span id={progressLabelId} className="shrink-0">
                                {i18n(
                                    "Discussed {discussed, number} of {total, number}",
                                    {
                                        discussed,
                                        total: topLevelPoints.length,
                                    },
                                )}
                            </span>
                        </div>
                        <Progress
                            aria-labelledby={progressLabelId}
                            value={
                                topLevelPoints.length
                                    ? Math.round(
                                          (discussed / topLevelPoints.length) *
                                              100,
                                      )
                                    : 0
                            }
                        />
                    </div>
                </div>
            )}
            {detail.attachedRecording?.visible === false && (
                <output className="block rounded-lg border bg-muted/30 p-3 text-sm text-muted-foreground">
                    {i18n(
                        "This agenda went with the recording. You'll see the recording once its author shares it.",
                    )}
                </output>
            )}
            {!!detail.recordingBy?.length && (
                <p className="text-sm text-muted-foreground">
                    {i18n("Recording this meeting: {names}", {
                        names: detail.recordingBy
                            .map(
                                (person) =>
                                    person.name ?? i18n("Unknown author"),
                            )
                            .join(", "),
                    })}
                </p>
            )}
            {agenda.colleagueChange && (
                <output className="fixed right-4 bottom-4 z-50 flex max-w-md items-center justify-between rounded-lg border bg-background p-3 text-sm shadow-lg">
                    {i18n(
                        "A colleague changed the agenda. Their changes are shown below.",
                    )}
                    <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={i18n("Dismiss change notice")}
                        onClick={agenda.dismissChange}
                    >
                        <X className="size-3" />
                    </Button>
                </output>
            )}
            {agenda.conflict && (
                <p role="alert" className="text-sm">
                    {i18n(
                        "Someone else changed this agenda. Your input is kept. Review their changes and try again.",
                    )}
                </p>
            )}
            {agenda.error && (
                <p role="alert" className="text-sm">
                    {agenda.error}
                </p>
            )}
            <div className="flex flex-col gap-4">
                {hasPlacedTasks
                    ? [pointsCard, taskCard]
                    : [taskCard, pointsCard]}
            </div>
            {canEdit &&
                !live &&
                (["carry_over", "ai"] as const).map((kind) => {
                    const offered = suggestions.filter(
                        (suggestion) => suggestion.kind === kind,
                    );
                    const ai = kind === "ai";
                    return (
                        offered.length > 0 &&
                        (!ai || !suggesting) && (
                            <section
                                key={kind}
                                className="space-y-3 rounded-lg border bg-muted/20 p-4"
                            >
                                <h3 className="text-sm font-medium">
                                    {kind === "carry_over"
                                        ? i18n("Not covered last time")
                                        : i18n(
                                              "Suggestions from activity since the last meeting",
                                          )}
                                </h3>
                                {ai && (
                                    <Button
                                        size="sm"
                                        variant="ghost"
                                        disabled={busy}
                                        onClick={() => {
                                            void mutate(
                                                "/suggestions",
                                                "PATCH",
                                                {
                                                    state: "dismissed",
                                                    kind: "ai",
                                                },
                                                (value) => ({
                                                    ...value,
                                                    suggestions:
                                                        value.suggestions.map(
                                                            (entry) =>
                                                                entry.kind ===
                                                                    "ai" &&
                                                                entry.state ===
                                                                    "open"
                                                                    ? {
                                                                          ...entry,
                                                                          state: "dismissed",
                                                                      }
                                                                    : entry,
                                                        ),
                                                }),
                                            );
                                        }}
                                    >
                                        {i18n("Dismiss all")}
                                    </Button>
                                )}
                                {offered.map((suggestion) => (
                                    <div
                                        key={suggestion.id}
                                        className="flex flex-wrap items-start gap-2 rounded-md border bg-card p-3 text-sm"
                                    >
                                        <div className="min-w-0 flex-1">
                                            <p>{suggestion.text}</p>
                                            {suggestion.parentPointId && (
                                                <p className="text-xs text-muted-foreground">
                                                    {i18n("Under: {point}", {
                                                        point:
                                                            detail.points.find(
                                                                (point) =>
                                                                    point.id ===
                                                                    suggestion.parentPointId,
                                                            )?.text ?? "",
                                                    })}
                                                </p>
                                            )}
                                            <div className="mt-1 flex flex-wrap gap-2 text-xs text-muted-foreground">
                                                {suggestion.sources?.itemIds?.map(
                                                    (itemId) => (
                                                        <IntentLink
                                                            className="underline"
                                                            key={itemId}
                                                            href={`/dashboard?recording=${encodeURIComponent(itemId)}`}
                                                        >
                                                            {recordings.find(
                                                                (recording) =>
                                                                    recording.id ===
                                                                    itemId,
                                                            )?.filename ??
                                                                i18n(
                                                                    "Source item",
                                                                )}
                                                        </IntentLink>
                                                    ),
                                                )}
                                                {suggestion.sources?.taskIds?.map(
                                                    (taskId) => {
                                                        const text =
                                                            detail.suggestionTasks?.find(
                                                                (task) =>
                                                                    task.id ===
                                                                    taskId,
                                                            )?.text ??
                                                            detail.tasks.find(
                                                                (task) =>
                                                                    task.id ===
                                                                    taskId,
                                                            )?.text;
                                                        return (
                                                            <IntentLink
                                                                className="text-tasks underline"
                                                                key={taskId}
                                                                href="/tasks"
                                                                title={text}
                                                            >
                                                                {text
                                                                    ? text.length >
                                                                      40
                                                                        ? `${text.slice(0, 40)}…`
                                                                        : text
                                                                    : i18n(
                                                                          "Source task",
                                                                      )}
                                                            </IntentLink>
                                                        );
                                                    },
                                                )}
                                            </div>
                                        </div>
                                        {(["added", "dismissed"] as const).map(
                                            (state) => (
                                                <Button
                                                    key={state}
                                                    size="sm"
                                                    variant="ghost"
                                                    disabled={busy}
                                                    onClick={() =>
                                                        void mutate(
                                                            `/suggestions/${encodeURIComponent(suggestion.id)}`,
                                                            "PATCH",
                                                            { state },
                                                            (value) => ({
                                                                ...value,
                                                                suggestions:
                                                                    value.suggestions.map(
                                                                        (
                                                                            entry,
                                                                        ) =>
                                                                            entry.id ===
                                                                            suggestion.id
                                                                                ? {
                                                                                      ...entry,
                                                                                      state,
                                                                                  }
                                                                                : entry,
                                                                    ),
                                                            }),
                                                        )
                                                    }
                                                >
                                                    {state === "added"
                                                        ? i18n("Add")
                                                        : i18n("Dismiss")}
                                                </Button>
                                            ),
                                        )}
                                    </div>
                                ))}
                            </section>
                        )
                    );
                })}
            {canEdit && (
                <p className="sr-only" aria-live="polite" aria-atomic="true">
                    {suggestionAnnouncement}
                </p>
            )}
            {attachOpen && (
                <AttachRecordingDialog
                    detail={detail}
                    userId={userId}
                    recordings={recordings.filter(
                        (recording) =>
                            recording.kind !== "mail" &&
                            recording.isOwn !== false &&
                            recording.view !== "org" &&
                            recording.view !== "received",
                    )}
                    folders={folders}
                    open
                    onOpenChange={setAttachOpen}
                    onAttached={(recordingId) => {
                        onChanged?.();
                        onRecording?.(recordingId);
                    }}
                />
            )}
        </div>
    );
}

function AgendaTaskRow({
    task,
    canEdit,
    live,
    pending,
    changed,
    onRemove,
    onNote,
    agendaId,
    collaborative,
    attribution,
    showAttribution,
    orderActions,
    inBlock,
    onUnplace,
    ...rowProps
}: Omit<ComponentProps<typeof TaskRow>, "task"> & {
    task: MeetingTask;
    canEdit: boolean;
    live: boolean;
    pending: boolean;
    changed: boolean;
    onRemove: () => void;
    onNote: (note: string | null) => Promise<boolean>;
    agendaId: string;
    collaborative: boolean;
    attribution?: string | null;
    showAttribution: boolean;
    orderActions?: ReactNode;
    inBlock: boolean;
    onUnplace?: () => void;
}) {
    const i18n = useExtracted();
    const [noteOpen, setNoteOpen] = useState(false);
    const [noteLive, setNoteLive] = useState(live);
    if (noteLive !== live) {
        setNoteLive(live);
        setNoteOpen(false);
    }
    const noteTrigger = useRef<HTMLButtonElement>(null);
    const restoreNoteFocus = useRef(false);
    const closeNote = () => {
        restoreNoteFocus.current = true;
        setNoteOpen(false);
    };
    useEffect(() => {
        if (!noteOpen && !pending && restoreNoteFocus.current) {
            restoreNoteFocus.current = false;
            noteTrigger.current?.focus();
        }
    }, [noteOpen, pending]);
    let meetingNote: ReactNode = null;
    if (live && canEdit)
        meetingNote = (
            <LiveTaskNote
                task={task}
                agendaId={agendaId}
                collaborative={collaborative}
                open={noteOpen}
                onClose={() => setNoteOpen(false)}
                onSave={onNote}
            />
        );
    else if (live && task.agendaNote)
        meetingNote = (
            <p className="pb-1 text-xs text-muted-foreground">
                <LinkedText text={task.agendaNote} />
            </p>
        );
    else if (!live && noteOpen && canEdit)
        meetingNote = (
            <AgendaTaskNote
                task={task}
                agendaId={agendaId}
                collaborative={collaborative}
                saving={pending}
                onCancel={closeNote}
                onSave={async (note) => {
                    if (await onNote(note)) closeNote();
                }}
            />
        );
    else if (!live && task.agendaNote)
        meetingNote = (
            <div className="flex gap-2 border-l-2 border-border pl-3">
                <MessageSquareText
                    className="mt-1 size-3 shrink-0"
                    aria-hidden="true"
                />
                <div className="min-w-0">
                    <p className="whitespace-pre-wrap">
                        <LinkedText text={task.agendaNote} />
                    </p>
                    <p className="text-xs text-muted-foreground">
                        {i18n("Meeting note")}
                    </p>
                </div>
            </div>
        );
    return (
        <TaskRow
            {...rowProps}
            task={task}
            pending={pending}
            readOnlyCheckbox
            statusOnly={live}
            hideFolderControl
            notesReadOnly={live}
            compact={live}
            badges={
                <>
                    {task.agendaOrigin === "older" && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-1 text-xs">
                            <History className="size-3" aria-hidden="true" />
                            {i18n("Older")}
                        </span>
                    )}
                    {changed && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-1 text-xs">
                            <PencilLine className="size-3" aria-hidden="true" />
                            {i18n("Changed during the meeting")}
                        </span>
                    )}
                    {showAttribution && (
                        <AgendaAttribution
                            name={attribution}
                            at={taskAttribution(task).at}
                        />
                    )}
                </>
            }
            extraNotes={meetingNote}
            actions={
                <>
                    {orderActions}
                    {canEdit && !live && onUnplace && (
                        <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                                <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-xs"
                                    disabled={pending}
                                    aria-label={i18n(
                                        "Block task actions for {task}",
                                        { task: task.text },
                                    )}
                                >
                                    <Ellipsis
                                        className="size-4"
                                        aria-hidden="true"
                                    />
                                </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                                <DropdownMenuItem onSelect={onUnplace}>
                                    {i18n("Remove from block")}
                                </DropdownMenuItem>
                            </DropdownMenuContent>
                        </DropdownMenu>
                    )}
                    {canEdit && (inBlock || live || task.agendaNote) && (
                        <ActionTooltip label={i18n("Meeting note")}>
                            <InlineEditorTrigger
                                ref={noteTrigger}
                                open={noteOpen}
                                type="button"
                                variant="ghost"
                                size={live ? "icon-sm" : "icon-xs"}
                                disabled={pending}
                                aria-label={i18n("Meeting note")}
                                // Invisible while the note shows, so the due dates keep their column.
                                className={cn(
                                    "text-muted-foreground hover:text-foreground",
                                    live &&
                                        (noteOpen || task.agendaNote) &&
                                        "invisible",
                                )}
                                onClick={() => setNoteOpen(true)}
                            >
                                <SquarePen
                                    className={live ? "size-4" : "size-3"}
                                    aria-hidden="true"
                                />
                            </InlineEditorTrigger>
                        </ActionTooltip>
                    )}
                </>
            }
            corner={
                canEdit &&
                !live && (
                    <ActionTooltip label={i18n("Remove from agenda")}>
                        <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            disabled={pending}
                            aria-label={i18n("Remove {task} from agenda", {
                                task: task.text,
                            })}
                            className="text-muted-foreground hover:text-foreground"
                            onClick={onRemove}
                        >
                            <X className="size-3.5" aria-hidden="true" />
                        </Button>
                    </ActionTooltip>
                )
            }
        />
    );
}

function AgendaTaskNote({
    task,
    saving,
    onCancel,
    onSave,
    agendaId,
    collaborative,
}: {
    task: MeetingTask;
    saving: boolean;
    onCancel: () => void;
    onSave: (note: string | null) => Promise<void>;
    agendaId: string;
    collaborative: boolean;
}) {
    const i18n = useExtracted();
    const [draft, setDraft] = useState(task.agendaNote ?? "");
    const input = useRef<HTMLTextAreaElement>(null);
    const textSync = useAgendaText(
        input,
        agendaId,
        `task:${task.id}:note`,
        collaborative,
        task.agendaVersion ?? 0,
        setDraft,
    );
    useEffect(() => input.current?.focus(), []);
    return (
        <div className="space-y-2">
            <Textarea
                autoGrow
                ref={input}
                aria-label={i18n("Meeting note for {task}", {
                    task: task.text,
                })}
                className="min-h-20 max-h-[50vh]"
                value={draft}
                maxLength={2000}
                onChange={(event) =>
                    setDraft(event.target.value.replace(/[\r\n]/gu, " "))
                }
            />
            <EditorActions
                cancelLabel={textSync.enabled ? i18n("Close") : i18n("Cancel")}
                saveLabel={i18n("Save")}
                saving={saving}
                onCancel={onCancel}
                onSave={() => {
                    if (textSync.enabled)
                        void textSync.flush().then((saved) => {
                            if (saved) onCancel();
                        });
                    else void onSave(draft.trim() || null);
                }}
            />
        </div>
    );
}

function LiveTaskNote({
    task,
    agendaId,
    collaborative,
    open,
    onClose,
    onSave,
}: {
    task: MeetingTask;
    agendaId: string;
    collaborative: boolean;
    open: boolean;
    onClose: () => void;
    onSave: (note: string | null) => Promise<boolean>;
}) {
    const i18n = useExtracted();
    const [draft, setDraft] = useState(task.agendaNote ?? "");
    const focused = useRef(false);
    const dirty = useRef(false);
    const input = useRef<HTMLTextAreaElement>(null);
    const textSync = useAgendaText(
        input,
        agendaId,
        `task:${task.id}:note`,
        collaborative,
        task.agendaVersion ?? 0,
        setDraft,
    );
    useEffect(() => {
        if (!focused.current && !dirty.current) setDraft(task.agendaNote ?? "");
    }, [task.agendaNote]);
    useEffect(() => {
        if (open) input.current?.focus();
    }, [open]);
    return (
        <div
            hidden={!task.agendaNote && !open}
            className="pb-1 text-xs text-muted-foreground"
        >
            <LinkedTextField
                text={draft}
                inputRef={input}
                displayClassName="min-h-6 rounded p-1 hover:bg-muted"
            >
                <Textarea
                    rows={1}
                    ref={input}
                    aria-label={i18n("Meeting note for {task}", {
                        task: task.text,
                    })}
                    placeholder={i18n("Meeting note")}
                    maxLength={2000}
                    value={draft}
                    className="min-h-6 min-w-0 flex-1 resize-none overflow-y-auto rounded border border-transparent bg-transparent p-1 text-xs shadow-none focus:border-input focus:outline-none md:text-xs"
                    onFocus={() => {
                        focused.current = true;
                    }}
                    onChange={(event) => {
                        dirty.current = true;
                        setDraft(event.target.value.replace(/[\r\n]/gu, " "));
                    }}
                    onBlur={() => {
                        focused.current = false;
                        if (!draft.trim()) onClose();
                        if (textSync.enabled) {
                            void textSync.flush();
                            return;
                        }
                        if (!dirty.current) return;
                        const note = draft.trim() || null;
                        void onSave(note).then((saved) => {
                            if (
                                saved &&
                                (input.current?.value.trim() || null) === note
                            )
                                dirty.current = false;
                        });
                    }}
                    onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing) return;
                        if (event.key === "Enter") {
                            event.preventDefault();
                            event.currentTarget.blur();
                        }
                    }}
                />
            </LinkedTextField>
        </div>
    );
}

function AgendaSection({
    recording,
    divider = false,
    ...props
}: WorkflowWidgetProps & { recording: boolean; divider?: boolean }) {
    if (!recording) return <WorkflowWidget {...props} />;
    return (
        <section className={cn("space-y-3", divider && "border-t pt-4")}>
            <div className="flex items-center justify-between gap-2">
                <h3 className="flex items-center gap-2 text-sm font-semibold">
                    {props.title}
                    {props.helpLink}
                </h3>
                {props.headerAction}
            </div>
            {props.children}
        </section>
    );
}
