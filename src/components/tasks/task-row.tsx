"use client";

import "./task-row.css";

import {
    ArrowUpRight,
    Circle,
    CircleCheck,
    CircleSlash,
    Eye,
    Lock,
    Mail,
    MessageSquare,
    Mic,
    RotateCcw,
    Trash2,
    Unlink,
    Users,
} from "lucide-react";
import Link from "next/link";
import { useExtracted, useFormatter } from "next-intl";
import {
    type HTMLAttributes,
    type ReactNode,
    useEffect,
    useRef,
    useState,
} from "react";
import { toast } from "sonner";
import { PlayAtButton } from "@/components/playback/play-at-button";
import {
    folderMarkKind,
    SharedFolderIcon,
} from "@/components/sharing/shared-folder-icon";
import {
    type AssigneeChoice,
    AssigneePicker,
    type SpeakerChoice,
} from "@/components/tasks/assignee-picker";
import { MergeTaskPicker } from "@/components/tasks/merge-task-picker";
import {
    type RestrictedTaskAssignment,
    RestrictedTaskWarning,
    restrictedTaskAssignment,
} from "@/components/tasks/restricted-task-warning";
import {
    announceTasksChanged,
    setTaskFollow,
    type TaskMergeOptions,
} from "@/components/tasks/task-api";
import { TaskEvidenceLink } from "@/components/tasks/task-evidence-link";
import { DueDateField, TaskTextInput } from "@/components/tasks/task-fields";
import { TaskFolderPicker } from "@/components/tasks/task-folder-picker";
import type { TaskRowChange } from "@/components/tasks/use-recording-tasks";
import { Button } from "@/components/ui/button";
import { EditorActions } from "@/components/ui/editor-actions";
import { InlineEditorTrigger } from "@/components/ui/inline-editor-trigger";
import { LinkedText } from "@/components/ui/linked-text";
import { Textarea } from "@/components/ui/textarea";
import {
    ActionTooltip,
    Tooltip,
    TooltipContent,
    TooltipProvider,
    TooltipTrigger,
} from "@/components/ui/tooltip";
import type { TaskListItem, TaskView } from "@/lib/tasks/tasks";
import { formatClock } from "@/lib/topics/timeline";
import { cn } from "@/lib/utils";
import type { RecordingFolder } from "@/types/folder";

/**
 * An accepted task as the Tasks page lists it, and its recording too: done
 * box, text (editable for whoever may change it), who and by when, where it
 * came from, and dropping it. Rows go in a `divide-y` bordered list.
 */
export function TaskRow({
    task: suppliedTask,
    readOnly = false,
    readOnlyCheckbox = false,
    statusOnly = false,
    pending = false,
    notesReadOnly = false,
    completionNote,
    actions,
    badges,
    leading,
    corner,
    rowProps,
    extraNotes,
    recording,
    evidence,
    currentItemId,
    showAssignee = true,
    speakers = [],
    organizationOnly,
    onChange,
    onMerge,
    onUndoMatch,
    onFollow,
    folders = [],
    hideFolderControl = false,
}: {
    task: TaskView;
    readOnly?: boolean;
    /** Keep a disabled native checkbox on agenda rows without close permission. */
    readOnlyCheckbox?: boolean;
    /** Keep task status editable according to its permissions while restricting other task edits. */
    statusOnly?: boolean;
    /** A save is in flight: fields lock, the done checkbox stays in place, disabled. */
    pending?: boolean;
    notesReadOnly?: boolean;
    completionNote?: { open: boolean; onOpenChange: (open: boolean) => void };
    actions?: ReactNode;
    badges?: ReactNode;
    leading?: ReactNode;
    /** The row's primary action, at its top right corner beside the text. */
    corner?: ReactNode;
    rowProps?: HTMLAttributes<HTMLLIElement>;
    extraNotes?: ReactNode;
    /** The recording it came from, on the Tasks page. */
    recording?: TaskListItem["recording"];
    /** The latest visible item that evidences the task. */
    evidence?: TaskListItem["evidence"];
    currentItemId?: string;
    showAssignee?: boolean;
    speakers?: readonly SpeakerChoice[];
    organizationOnly: boolean;
    onChange: TaskRowChange;
    onMerge?: (
        targetTaskId: string,
        options?: TaskMergeOptions,
    ) => Promise<{ ownerNotified?: boolean } | boolean>;
    onUndoMatch?: () => void;
    onFollow?: () => void;
    folders?: RecordingFolder[];
    hideFolderControl?: boolean;
}) {
    const task =
        readOnly || pending || statusOnly
            ? {
                  ...suppliedTask,
                  canEdit: false,
                  canClose: !readOnly && !pending && suppliedTask.canClose,
                  canFollow: false,
                  canMerge: false,
                  canUndoMatch: false,
              }
            : suppliedTask;
    const i18n = useExtracted();
    const format = useFormatter();
    const [assignmentWarning, setAssignmentWarning] =
        useState<RestrictedTaskAssignment | null>(null);
    const assignmentRevision = useRef(0);
    const [directAssignment, setDirectAssignment] =
        useState<AssigneeChoice | null>(null);
    const showAssignmentPanels =
        suppliedTask.canEdit && !readOnly && !statusOnly;
    const saveAssignee = (
        person: { personId: string; name: string } | null,
    ) => {
        setAssignmentWarning(null);
        onChange(
            { assigneePersonId: person?.personId ?? null },
            { assignee: person, assigneeHint: null, assigneeCheck: false },
        );
    };
    const [localNoteOpen, setLocalNoteOpen] = useState(false);
    const noteOpen = completionNote?.open ?? localNoteOpen;
    const setNoteOpen = completionNote?.onOpenChange ?? setLocalNoteOpen;
    // The permission, not the pending-adjusted copy: ticking done opens the editor while that save is in flight.
    const canNote = suppliedTask.canClose && !readOnly && !notesReadOnly;
    const [reasonOpen, setReasonOpen] = useState(false);
    const noteInput = useRef<HTMLTextAreaElement>(null);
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
    useEffect(() => {
        if (noteOpen) noteInput.current?.focus();
    }, [noteOpen]);
    const [noteDraft, setNoteDraft] = useState(task.note ?? "");
    const [following, setFollowing] = useState(task.following);
    useEffect(() => setFollowing(task.following), [task.following]);
    useEffect(() => setNoteDraft(task.note ?? ""), [task.note]);
    const own = task.source === "personal";
    const direct = task.source === "direct";
    const itemless = own || direct;
    const showFolderPicker = itemless && task.canEdit && !hideFolderControl;
    const folder = task.folder
        ? {
              ...task.folder,
              parentId: null,
              kind: "custom" as const,
              scope:
                  task.folder.scope ??
                  (suppliedTask.canEdit
                      ? ("personal" as const)
                      : ("org" as const)),
          }
        : null;
    const folderMark = folder ? folderMarkKind(folder) : undefined;
    const VisibilityIcon =
        direct && task.assignee && task.assigneeHasEmail ? Users : Lock;
    const saveItemlessAssignee = (person: AssigneeChoice | null) => {
        setDirectAssignment(null);
        onChange(
            { assigneePersonId: person?.personId ?? null },
            {
                source: person ? "direct" : "personal",
                own: !person,
                assignee: person
                    ? { personId: person.personId, name: person.name }
                    : null,
                assigneeHasEmail: person?.hasEmail ?? false,
                following: person ? own || task.following : false,
                automaticFollow: Boolean(person),
                canMerge: task.status === "open",
            },
        );
    };
    const pageRow =
        recording !== undefined || evidence !== undefined || itemless;
    const done = task.status === "done";
    const dropped = task.status === "dropped";
    const editable = task.canEdit && !dropped;
    let closeReason: string | null = null;
    if (
        !readOnly &&
        !pending &&
        task.receivedOwnerName &&
        !task.canClose &&
        !dropped
    ) {
        closeReason = i18n("Only {owner} can edit this task.", {
            owner: task.receivedOwnerName,
        });
    } else if (
        !itemless &&
        !readOnly &&
        !pending &&
        !task.canClose &&
        !dropped
    ) {
        if (!task.assignee) {
            closeReason = i18n(
                "Nobody is assigned yet. Only the recording's owner or a curator can mark it done.",
            );
        } else if (task.assigneeHasEmail) {
            closeReason = i18n(
                "Assigned to {name}. Only they, the recording's owner or a curator can mark it done.",
                { name: task.assignee.name },
            );
        } else {
            closeReason = i18n(
                "Assigned to {name}, who has no email in the Almanac, so the task is on nobody's list.",
                { name: task.assignee.name },
            );
        }
    }
    const StatusIcon = dropped ? CircleSlash : done ? CircleCheck : Circle;
    const statusMark =
        (readOnlyCheckbox ||
            (pending ? suppliedTask.canClose && !readOnly : task.canClose)) &&
        !dropped ? (
            <input
                type="checkbox"
                disabled={pending || !task.canClose}
                className="mt-1 size-4 shrink-0 accent-primary focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
                checked={done}
                onChange={(event) => {
                    const status = event.target.checked ? "done" : "open";
                    onChange({ status }, { status });
                    if (status === "done" && !notesReadOnly) setNoteOpen(true);
                }}
                aria-label={i18n("Done")}
            />
        ) : (
            <span
                role="img"
                aria-label={
                    dropped
                        ? i18n("Dropped")
                        : done
                          ? i18n("Done")
                          : i18n({ id: "task-status-open", message: "Open" })
                }
                tabIndex={closeReason ? 0 : undefined}
                className="mt-1 inline-flex size-4 shrink-0 rounded-full text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
            >
                <StatusIcon className="size-4" aria-hidden="true" />
            </span>
        );

    return (
        <li
            {...rowProps}
            className={cn(
                "task-row group relative flex items-start gap-3 p-3 text-sm",
                rowProps?.className,
            )}
        >
            {leading}
            {closeReason ? (
                <TooltipProvider>
                    <Tooltip open={reasonOpen} onOpenChange={setReasonOpen}>
                        <TooltipTrigger
                            asChild
                            onClick={(event) => {
                                // A tap opens the reason too; touch has no hover and Radix closes on click.
                                event.preventDefault();
                                setReasonOpen(true);
                            }}
                        >
                            {statusMark}
                        </TooltipTrigger>
                        <TooltipContent className="max-w-72">
                            {closeReason}
                        </TooltipContent>
                    </Tooltip>
                </TooltipProvider>
            ) : (
                statusMark
            )}
            <div className="min-w-0 flex-1 space-y-1.5">
                <div className={cn(corner && "pr-7")}>
                    {editable ? (
                        <TaskTextInput
                            linkify
                            text={task.text}
                            onSave={(text) => onChange({ text }, { text })}
                            className={cn(
                                "-mx-1 w-[calc(100%+0.5rem)]",
                                done && "text-muted-foreground line-through",
                            )}
                        />
                    ) : (
                        <p
                            className={cn(
                                "whitespace-pre-wrap",
                                (done || dropped) &&
                                    "text-muted-foreground line-through",
                            )}
                        >
                            <LinkedText text={task.text} />
                        </p>
                    )}
                </div>
                {task.receivedOwnerName && !editable && (
                    <p className="text-xs text-muted-foreground">
                        {i18n("Only {owner} can edit this task.", {
                            owner: task.receivedOwnerName,
                        })}
                    </p>
                )}
                {pageRow && (
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        {own ? (
                            <span>
                                {i18n("Own task")} ·{" "}
                                {format.dateTime(new Date(task.createdAt), {
                                    day: "numeric",
                                    month: "short",
                                    year: "numeric",
                                })}
                            </span>
                        ) : (
                            <>
                                {" "}
                                {evidence && (
                                    <Link
                                        href={`/dashboard?recording=${encodeURIComponent(evidence.id)}${evidence.view !== "private" ? `&view=${evidence.view}` : ""}${task.evidenceStartMs !== null && evidence.audioAvailable ? `&playFrom=${task.evidenceStartMs}` : ""}`}
                                        className="inline-flex max-w-full items-center gap-1 rounded-md border px-2 py-1 hover:text-primary"
                                    >
                                        {evidence.kind === "mail" ? (
                                            <Mail className="size-3" />
                                        ) : (
                                            <Mic className="size-3" />
                                        )}
                                        <ArrowUpRight
                                            className="mr-1 inline size-3"
                                            aria-hidden="true"
                                        />
                                        <span>{evidence.title}</span>
                                        {" · "}
                                        <span>
                                            {format.dateTime(
                                                new Date(evidence.startTime),
                                                {
                                                    day: "numeric",
                                                    month: "short",
                                                    year: "numeric",
                                                },
                                            )}
                                        </span>
                                    </Link>
                                )}
                            </>
                        )}
                        {direct && !suppliedTask.canEdit && task.assignedBy && (
                            <span>
                                {i18n("From {name}", { name: task.assignedBy })}
                            </span>
                        )}
                        {showFolderPicker && (
                            <TaskFolderPicker
                                folders={folders}
                                value={task.folder?.id ?? null}
                                fallbackName={task.folder?.name}
                                row
                                onChange={(folder) =>
                                    onChange(
                                        { folderId: folder?.id ?? null },
                                        { folder },
                                    )
                                }
                            />
                        )}
                        {itemless && !showFolderPicker && folder && (
                            <span
                                title={folder.path}
                                className={cn(
                                    "inline-flex items-center gap-1",
                                    folderMark === "organization" &&
                                        "text-organization",
                                    folderMark === "private" && "text-primary",
                                    folderMark === "restricted" &&
                                        "text-restricted",
                                )}
                            >
                                <SharedFolderIcon
                                    folder={folder}
                                    className="size-3"
                                />
                                {folder.name}
                            </span>
                        )}
                        {!itemless && task.automaticFollow && (
                            <span>{i18n("from your recording")}</span>
                        )}
                    </div>
                )}
                {task.note && !noteOpen && (
                    <div className="flex gap-2 border-l-2 border-border pl-3">
                        <MessageSquare className="mt-1 size-3 shrink-0" />
                        <div className="min-w-0">
                            <p className="whitespace-pre-wrap">
                                <LinkedText text={task.note} />
                            </p>
                            <p className="text-xs text-muted-foreground">
                                {task.noteBy?.name ?? i18n("Unknown author")}
                                {task.noteUpdatedAt && (
                                    <>
                                        {" "}
                                        ·{" "}
                                        {format.dateTime(
                                            new Date(task.noteUpdatedAt),
                                            {
                                                dateStyle: "medium",
                                                timeStyle: "short",
                                            },
                                        )}
                                    </>
                                )}
                            </p>
                        </div>
                    </div>
                )}
                {noteOpen && canNote && (
                    <div className="space-y-2">
                        <Textarea
                            autoGrow
                            ref={noteInput}
                            aria-label={i18n("Note")}
                            maxLength={2000}
                            value={noteDraft}
                            onChange={(event) =>
                                setNoteDraft(event.target.value)
                            }
                            className="min-h-20 max-h-[50vh]"
                        />
                        <EditorActions
                            hint={i18n(
                                "One note per task. Everyone who sees the task can read it.",
                            )}
                            cancelLabel={i18n("Skip")}
                            saveLabel={i18n("Save note")}
                            onCancel={closeNote}
                            saveDisabled={pending}
                            onSave={() => {
                                const note = noteDraft.trim() || null;
                                onChange({ note }, { note });
                                closeNote();
                            }}
                        />
                    </div>
                )}
                {showAssignmentPanels && assignmentWarning && (
                    <RestrictedTaskWarning
                        assignment={assignmentWarning}
                        onAssign={() => saveAssignee(assignmentWarning.person)}
                        onCancel={() => {
                            ++assignmentRevision.current;
                            setAssignmentWarning(null);
                        }}
                    />
                )}
                {showAssignmentPanels && directAssignment && (
                    <div
                        className="space-y-2 rounded-md border p-3"
                        role="alert"
                    >
                        <p>
                            {directAssignment.hasEmail
                                ? i18n(
                                      "{name} will see this task, its due date and its note.",
                                      { name: directAssignment.name },
                                  )
                                : i18n(
                                      "{name} has no email, so only you will see this task.",
                                      { name: directAssignment.name },
                                  )}
                        </p>
                        {direct && task.assignee && task.assigneeHasEmail && (
                            <p>
                                {i18n("{name} will no longer see this task.", {
                                    name: task.assignee.name,
                                })}
                            </p>
                        )}
                        <div className="flex gap-2">
                            <Button
                                size="sm"
                                onClick={() =>
                                    saveItemlessAssignee(directAssignment)
                                }
                            >
                                {i18n("Assign")}
                            </Button>
                            <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => setDirectAssignment(null)}
                            >
                                {i18n("Cancel")}
                            </Button>
                        </div>
                    </div>
                )}
                {extraNotes}
                <div className="task-row-pills flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    {itemless && (
                        <span className="inline-flex items-center gap-1 rounded-md border bg-muted px-2 py-1">
                            <VisibilityIcon className="size-3" />
                            {direct && task.assignee && task.assigneeHasEmail
                                ? i18n("You and {name}", {
                                      name: suppliedTask.canEdit
                                          ? task.assignee.name
                                          : (task.assignedBy ??
                                            task.assignee.name),
                                  })
                                : i18n("Only you")}
                        </span>
                    )}
                    {itemless ? (
                        suppliedTask.canEdit && !statusOnly ? (
                            <AssigneePicker
                                itemless
                                unassigned={direct && !task.assignee}
                                value={task.assignee}
                                speakers={[]}
                                organizationOnly
                                disabled={!editable}
                                onChange={(person) => {
                                    if (person) setDirectAssignment(person);
                                    else saveItemlessAssignee(person);
                                }}
                            />
                        ) : null
                    ) : (
                        showAssignee && (
                            <AssigneePicker
                                value={task.assignee}
                                hint={task.assigneeHint}
                                check={task.assigneeCheck}
                                speakers={speakers}
                                organizationOnly={organizationOnly}
                                disabled={!editable}
                                onChange={(person) => {
                                    setAssignmentWarning(null);
                                    const revision =
                                        ++assignmentRevision.current;
                                    const itemId =
                                        task.recordingId ?? currentItemId;
                                    if (!person || !itemId) {
                                        saveAssignee(person);
                                        return;
                                    }
                                    void restrictedTaskAssignment(
                                        itemId,
                                        person,
                                    )
                                        .then((warning) => {
                                            if (
                                                revision !==
                                                assignmentRevision.current
                                            )
                                                return;
                                            if (warning)
                                                setAssignmentWarning(warning);
                                            else saveAssignee(person);
                                        })
                                        .catch(() => {
                                            if (
                                                revision ===
                                                assignmentRevision.current
                                            )
                                                saveAssignee(person);
                                        });
                                }}
                            />
                        )
                    )}
                    <DueDateField
                        value={task.dueDate}
                        overdue={task.status === "open"}
                        disabled={!editable}
                        onChange={(dueDate) =>
                            onChange({ dueDate }, { dueDate })
                        }
                    />
                    {!pageRow &&
                        task.evidenceItemId === currentItemId &&
                        task.evidenceItemKind === "audio" &&
                        task.evidenceStartMs !== null &&
                        (task.evidenceAudioAvailable ? (
                            <PlayAtButton
                                ms={task.evidenceStartMs}
                                label={i18n("Where it was said")}
                                playLabel={i18n("Play where it was said")}
                                title={task.quote ?? undefined}
                            />
                        ) : (
                            <span
                                className="rounded-md border px-2 py-1 tabular-nums"
                                title={task.quote ?? undefined}
                            >
                                {formatClock(task.evidenceStartMs)}
                            </span>
                        ))}
                    {!pageRow &&
                        task.evidenceItemId &&
                        (task.evidenceItemId !== currentItemId ||
                            task.evidenceItemKind === "mail") && (
                            <TaskEvidenceLink
                                evidence={{
                                    itemId: task.evidenceItemId,
                                    itemKind: task.evidenceItemKind,
                                    audioAvailable: task.evidenceAudioAvailable,
                                    startMs: task.evidenceStartMs,
                                    text: task.evidenceText,
                                }}
                                quote={task.quote}
                                currentItemId={currentItemId}
                            />
                        )}
                    {dropped && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-1 text-xs">
                            <CircleSlash
                                className="size-3"
                                aria-hidden="true"
                            />
                            {i18n("Dropped")}
                        </span>
                    )}
                    {badges}
                    <TooltipProvider>
                        <div className="task-row-actions ml-auto flex flex-wrap items-center justify-end gap-3">
                            <div className="task-row-hover-actions flex flex-wrap items-center justify-end gap-1">
                                {actions && (
                                    <div className="flex flex-wrap items-center gap-3">
                                        {actions}
                                    </div>
                                )}
                                {task.canClose && !notesReadOnly && (
                                    <ActionTooltip label={i18n("Note")}>
                                        <InlineEditorTrigger
                                            ref={noteTrigger}
                                            open={noteOpen}
                                            type="button"
                                            size="icon-xs"
                                            variant="ghost"
                                            aria-label={i18n("Note")}
                                            className="text-muted-foreground hover:text-foreground"
                                            onClick={() => setNoteOpen(true)}
                                        >
                                            <MessageSquare className="size-3" />
                                        </InlineEditorTrigger>
                                    </ActionTooltip>
                                )}
                                {(task.canMerge || (!direct && task.canEdit)) &&
                                    task.status === "open" &&
                                    onMerge && (
                                        <MergeTaskPicker
                                            itemId={task.recordingId}
                                            sourceTaskId={task.id}
                                            taskVersion={task.version}
                                            inlineTrigger
                                            onMerge={onMerge}
                                        />
                                    )}
                                {task.canUndoMatch && onUndoMatch && (
                                    <ActionTooltip label={i18n("Undo match")}>
                                        <Button
                                            type="button"
                                            size="icon-xs"
                                            variant="ghost"
                                            aria-label={i18n("Undo match")}
                                            className="text-muted-foreground hover:text-foreground"
                                            onClick={onUndoMatch}
                                        >
                                            <Unlink className="size-3" />
                                        </Button>
                                    </ActionTooltip>
                                )}
                                {task.canEdit && (
                                    <ActionTooltip
                                        label={
                                            dropped
                                                ? i18n("Restore")
                                                : i18n("Drop")
                                        }
                                    >
                                        <Button
                                            type="button"
                                            size="icon-xs"
                                            variant="ghost"
                                            aria-label={
                                                dropped
                                                    ? i18n("Restore")
                                                    : i18n("Drop")
                                            }
                                            className="text-muted-foreground hover:text-foreground"
                                            onClick={() => {
                                                const status = dropped
                                                    ? "open"
                                                    : "dropped";
                                                onChange(
                                                    { status },
                                                    { status },
                                                );
                                            }}
                                        >
                                            {dropped ? (
                                                <RotateCcw className="size-3" />
                                            ) : (
                                                <Trash2 className="size-3" />
                                            )}
                                        </Button>
                                    </ActionTooltip>
                                )}
                            </div>
                            {task.canFollow && !own && (
                                <button
                                    type="button"
                                    aria-pressed={following}
                                    title={
                                        following
                                            ? i18n("Stop following")
                                            : i18n("Follow")
                                    }
                                    className={cn(
                                        "inline-flex items-center gap-1 hover:text-foreground",
                                        following &&
                                            "task-following text-primary",
                                    )}
                                    onClick={() => {
                                        const next = !following;
                                        setFollowing(next);
                                        void setTaskFollow(task.id, next)
                                            .then(() => {
                                                announceTasksChanged();
                                                onFollow?.();
                                            })
                                            .catch(() => {
                                                setFollowing(!next);
                                                toast.error(
                                                    i18n(
                                                        "Could not save the task",
                                                    ),
                                                );
                                            });
                                    }}
                                >
                                    <Eye className="size-3" />
                                    {following
                                        ? i18n("Following")
                                        : i18n("Follow")}
                                </button>
                            )}
                        </div>
                    </TooltipProvider>
                </div>
            </div>
            {corner && <div className="absolute top-2.5 right-3">{corner}</div>}
        </li>
    );
}
