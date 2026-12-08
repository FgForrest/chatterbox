"use client";

import { Lock, Users } from "lucide-react";
import { useExtracted } from "next-intl";
import { type RefObject, useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import {
    type AssigneeChoice,
    AssigneePicker,
} from "@/components/tasks/assignee-picker";
import { addItemlessTask } from "@/components/tasks/task-api";
import { TaskFolderPicker } from "@/components/tasks/task-folder-picker";
import { folderDisplayPath } from "@/lib/folders/labels";
import { getPasswordManagerAttributes } from "@/lib/password-manager";
import type { TaskListItem, TaskTab } from "@/lib/tasks/tasks";
import type { RecordingFolder } from "@/types/folder";

/** The inline form for own tasks and direct assignments. */
export function OwnTaskForm({
    open,
    onOpenChange,
    onAdded,
    onReconciled,
    folders = [],
    defaultFolderId = null,
    focusRequest,
    triggerRef,
    onSavingChange,
    tab,
    onOpenFollowed,
    onOpenMine,
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onAdded: (task: TaskListItem) => void;
    onReconciled: (temporaryId: string, task: TaskListItem | null) => void;
    folders?: RecordingFolder[];
    defaultFolderId?: string | null;
    focusRequest?: string | null;
    triggerRef: RefObject<HTMLButtonElement | null>;
    onSavingChange: (saving: boolean) => void;
    tab: TaskTab;
    onOpenFollowed: () => void;
    onOpenMine: () => void;
}) {
    const i18n = useExtracted();
    const formId = useId();
    const nextId = useRef(0);
    const restoreFocus = useRef(false);
    const inputRef = useRef<HTMLTextAreaElement>(null);
    useEffect(() => {
        void focusRequest;
        if (open) inputRef.current?.focus();
        else if (restoreFocus.current) {
            triggerRef.current?.focus();
            restoreFocus.current = false;
        }
    }, [open, focusRequest, triggerRef]);
    const [text, setText] = useState("");
    const [dueDate, setDueDate] = useState("");
    const [assignee, setAssignee] = useState<AssigneeChoice | null>(null);
    const [saving, setSavingState] = useState(false);
    const setSaving = (value: boolean) => {
        setSavingState(value);
        onSavingChange(value);
    };
    const [chosenFolder, setChosenFolder] = useState<{
        id: string | null;
    } | null>(null);
    const folderId = chosenFolder ? chosenFolder.id : defaultFolderId;
    const close = () => {
        restoreFocus.current = true;
        onOpenChange(false);
    };
    if (!open) return null;
    return (
        <li className="p-3 text-sm">
            <form
                className="space-y-2"
                onKeyDown={(event) => {
                    if (event.key === "Escape" && !event.defaultPrevented) {
                        event.preventDefault();
                        event.stopPropagation();
                        close();
                    }
                }}
                onSubmit={(event) => {
                    event.preventDefault();
                    if (!text.trim() || saving) return;
                    const showOptimistic = assignee
                        ? tab !== "mine"
                        : tab !== "followed";
                    const temporaryId = `pending-${formId}-${++nextId.current}`;
                    const now = new Date().toISOString();
                    const folder = folders.find(
                        (entry) => entry.id === folderId,
                    );
                    const optimistic: TaskListItem = {
                        id: temporaryId,
                        recordingId: null,
                        evidenceItemId: null,
                        evidenceItemKind: "audio",
                        evidenceAudioAvailable: false,
                        status: "open",
                        text: text.trim(),
                        assignee,
                        assigneeHasEmail: assignee?.hasEmail ?? false,
                        assigneeHint: null,
                        assigneeCheck: false,
                        dueDate: dueDate || null,
                        duePhrase: null,
                        quote: null,
                        evidenceStartMs: null,
                        evidenceText: null,
                        evidenceProvenance: null,
                        source: assignee ? "direct" : "personal",
                        own: !assignee,
                        folder: folder
                            ? {
                                  id: folder.id,
                                  name: folder.name,
                                  scope: folder.scope,
                                  restricted:
                                      folder.restricted || folder.restricting,
                                  path: folderDisplayPath(
                                      folder,
                                      new Map(
                                          folders.map((entry) => [
                                              entry.id,
                                              entry,
                                          ]),
                                      ),
                                      (entry) => entry.name,
                                  ),
                              }
                            : null,
                        note: null,
                        noteBy: null,
                        noteUpdatedAt: null,
                        following: Boolean(assignee),
                        automaticFollow: Boolean(assignee),
                        canFollow: false,
                        canMerge: false,
                        canEdit: false,
                        canClose: false,
                        canUndoMatch: false,
                        ticked: true,
                        version: 0,
                        createdAt: now,
                        acceptedAt: now,
                        statusChangedAt: null,
                        recording: null,
                        evidence: null,
                        visibleMentionQuotes: [],
                    };
                    setSaving(true);
                    if (showOptimistic) onAdded(optimistic);
                    close();
                    void addItemlessTask(
                        text,
                        dueDate || null,
                        folderId,
                        assignee?.personId,
                    )
                        .then((task) => {
                            onReconciled(temporaryId, task);
                            if (assignee && task.source === "direct")
                                toast.success(
                                    i18n("Task added for {name}", {
                                        name: assignee.name,
                                    }),
                                    {
                                        action: {
                                            label: i18n("Followed"),
                                            onClick: onOpenFollowed,
                                        },
                                    },
                                );
                            else if (
                                tab === "followed" &&
                                task.source === "personal"
                            )
                                toast.success(i18n("Task added to Mine"), {
                                    action: {
                                        label: i18n("Mine"),
                                        onClick: onOpenMine,
                                    },
                                });
                            setText("");
                            setDueDate("");
                            setChosenFolder(null);
                            setAssignee(null);
                        })
                        .catch((error: unknown) => {
                            onReconciled(temporaryId, null);
                            toast.error(
                                error instanceof Error && error.message
                                    ? error.message
                                    : i18n("Could not save the task"),
                            );
                        })
                        .finally(() => setSaving(false));
                }}
            >
                <textarea
                    {...getPasswordManagerAttributes()}
                    ref={inputRef}
                    required
                    disabled={saving}
                    maxLength={2000}
                    aria-label={i18n("Task text")}
                    placeholder={i18n("What needs doing?")}
                    value={text}
                    onChange={(event) => setText(event.target.value)}
                    className="w-full rounded-md border bg-background p-2"
                />
                <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="inline-flex items-center gap-1 rounded-md border px-2 py-1">
                        {assignee?.hasEmail ? (
                            <>
                                <Users className="size-3" />
                                {i18n("You and {name}", {
                                    name: assignee.name,
                                })}
                            </>
                        ) : (
                            <>
                                <Lock className="size-3" />
                                {i18n("Only you")}
                            </>
                        )}
                    </span>
                    <AssigneePicker
                        itemless
                        organizationOnly
                        speakers={[]}
                        value={assignee}
                        disabled={saving}
                        onChange={setAssignee}
                    />
                    <TaskFolderPicker
                        folders={folders}
                        value={folderId}
                        disabled={saving}
                        onChange={(folder) =>
                            setChosenFolder({ id: folder?.id ?? null })
                        }
                    />
                    <input
                        {...getPasswordManagerAttributes()}
                        type="date"
                        disabled={saving}
                        aria-label={i18n("Due date")}
                        value={dueDate}
                        onChange={(event) => setDueDate(event.target.value)}
                        className="rounded-md border bg-background px-2 py-1"
                    />
                    <button type="button" className="ml-auto" onClick={close}>
                        {i18n("Cancel")}
                    </button>
                    <button
                        disabled={saving || !text.trim()}
                        className="rounded-md bg-primary px-3 py-1.5 text-primary-foreground"
                        type="submit"
                    >
                        {i18n("Add")}
                    </button>
                </div>
                {assignee && !assignee.hasEmail && (
                    <p className="text-xs text-amber-700 dark:text-amber-400">
                        {i18n(
                            "{name} has no email, so only you will see this task.",
                            { name: assignee.name },
                        )}
                    </p>
                )}
            </form>
        </li>
    );
}
