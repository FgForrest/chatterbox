"use client";

import { LoaderCircle } from "lucide-react";
import { useExtracted, useFormatter } from "next-intl";
import { type Ref, useState } from "react";
import { DueDateField } from "@/components/tasks/task-fields";
import { Button } from "@/components/ui/button";
import { ActionTooltip } from "@/components/ui/tooltip";
import { useViewerTimeZone } from "@/hooks/use-date-time-formatter";
import type { BlockDraftLine } from "@/lib/meetings/block-draft";
import { useWorkInProgress } from "@/lib/work-in-progress";
import { AgendaBlockGroup } from "./agenda-block-group";
import {
    applyAgendaDraft,
    type DraftSelection,
    openDraftBlocks,
} from "./agenda-draft";
import type { MeetingDetail } from "./types";
import type { AgendaController } from "./use-agenda";

/** Preview of the drafted agenda blocks with add-all, add-block and per-line selection. */
export function AgendaDraftPreview({
    detail,
    mutate,
    userId,
    busy,
    live,
    suggesting,
    finishing,
    failed,
    emptyMessage,
    headingId,
    headingRef,
    sectionRef,
    onRetry,
}: {
    detail: MeetingDetail;
    mutate: AgendaController["mutate"];
    userId?: string;
    busy: boolean;
    live: boolean;
    suggesting: boolean;
    finishing: boolean;
    failed: boolean;
    emptyMessage: string;
    headingId: string;
    headingRef: Ref<HTMLHeadingElement>;
    sectionRef: Ref<HTMLElement>;
    onRetry: () => void;
}) {
    const i18n = useExtracted();
    const format = useFormatter();
    const timeZone = useViewerTimeZone();
    const [unchecked, setUnchecked] = useState<
        ReadonlyMap<string, ReadonlySet<string>>
    >(() => new Map());
    const blocks = live ? [] : openDraftBlocks(detail);
    useWorkInProgress(
        blocks.some(({ id }) => (unchecked.get(id)?.size ?? 0) > 0),
    );
    if (!blocks.length && !suggesting && !finishing && !failed && !emptyMessage)
        return null;
    const disabled = busy || suggesting;
    const taskById = new Map(
        detail.suggestionTasks?.map((task) => [task.id, task]),
    );
    const selections = blocks.map(({ id, block }) => ({
        id,
        lineKeys: block.lines
            .filter((line) => !unchecked.get(id)?.has(line.key))
            .map((line) => line.key),
    }));
    const activityWindow = blocks[0]?.block.window;
    const windowDate = (date: string) =>
        format.dateTime(new Date(date), { dateStyle: "medium", timeZone });
    const titleOnlyTip = i18n(
        "A block with no lines selected is added with its title only.",
    );
    const apply = (blocks: DraftSelection[], all: boolean) => {
        const at = new Date().toISOString();
        void mutate(
            all
                ? "/suggestions/accept-all"
                : `/suggestions/${encodeURIComponent(blocks[0].id)}`,
            all ? "POST" : "PATCH",
            all ? { blocks } : { state: "added", lineKeys: blocks[0].lineKeys },
            (value) => applyAgendaDraft(value, blocks, userId, at),
        );
    };
    const dismiss = (id: string) => {
        void mutate(
            `/suggestions/${encodeURIComponent(id)}`,
            "PATCH",
            { state: "dismissed" },
            (value) => ({
                ...value,
                suggestions: value.suggestions.map((suggestion) =>
                    suggestion.id === id
                        ? { ...suggestion, state: "dismissed" }
                        : suggestion,
                ),
            }),
        );
    };
    const renderLine = (id: string, line: BlockDraftLine) => {
        const task =
            line.kind === "task" ? taskById.get(line.taskId) : undefined;
        const text =
            line.kind === "point"
                ? line.text
                : (task?.text ?? i18n("Source task"));
        const assignee = task?.assignee?.name ?? task?.assigneeHint;
        return (
            <label
                key={line.key}
                className="flex items-start gap-2 rounded px-1 py-1 text-sm"
            >
                <input
                    type="checkbox"
                    checked={!unchecked.get(id)?.has(line.key)}
                    disabled={disabled}
                    className="mt-1 size-4 shrink-0 accent-primary"
                    aria-label={text}
                    onChange={(event) => {
                        const checked = event.currentTarget.checked;
                        setUnchecked((previous) => {
                            const next = new Map(previous);
                            const keys = new Set(previous.get(id));
                            if (checked) keys.delete(line.key);
                            else keys.add(line.key);
                            if (keys.size) next.set(id, keys);
                            else next.delete(id);
                            return next;
                        });
                    }}
                />
                <span className="min-w-0">
                    <span className="block wrap-break-word">{text}</span>
                    {task && (
                        <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                            {task.status === "done"
                                ? i18n("Done")
                                : task.status === "dropped"
                                  ? i18n("Dropped")
                                  : i18n({
                                        id: "task-status-open",
                                        message: "Open",
                                    })}
                            {assignee && <span>{assignee}</span>}
                            {task.dueDate && (
                                <DueDateField
                                    value={task.dueDate}
                                    overdue={task.status === "open"}
                                    disabled
                                    onChange={() => {}}
                                />
                            )}
                        </span>
                    )}
                </span>
            </label>
        );
    };
    return (
        <section
            ref={sectionRef}
            aria-labelledby={headingId}
            aria-busy={suggesting}
            className="space-y-3 rounded-lg border bg-muted/20 p-4"
        >
            <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                    <h3
                        ref={headingRef}
                        id={headingId}
                        tabIndex={-1}
                        className="text-sm font-semibold focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
                    >
                        {i18n("Agenda draft")}
                    </h3>
                    {activityWindow && (
                        <p className="mt-1 text-xs text-muted-foreground">
                            {activityWindow.predecessorItemId
                                ? i18n(
                                      "From {since} to {until} · follows the meeting of {date}",
                                      {
                                          since: windowDate(
                                              activityWindow.since,
                                          ),
                                          until: windowDate(
                                              activityWindow.until,
                                          ),
                                          date: windowDate(
                                              activityWindow.since,
                                          ),
                                      },
                                  )
                                : i18n("From {since} to {until}", {
                                      since: windowDate(activityWindow.since),
                                      until: windowDate(activityWindow.until),
                                  })}
                        </p>
                    )}
                </div>
                {blocks.length > 0 && (
                    <ActionTooltip label={titleOnlyTip}>
                        <Button
                            size="sm"
                            disabled={disabled}
                            onClick={() => apply(selections, true)}
                        >
                            {i18n("Add all")}
                        </Button>
                    </ActionTooltip>
                )}
            </div>
            {suggesting && (
                <output className="flex items-center gap-2 text-sm text-muted-foreground">
                    <LoaderCircle
                        aria-hidden="true"
                        className="size-4 shrink-0 motion-safe:animate-spin"
                    />
                    {detail.aiSuggestions.job?.state === "queued"
                        ? i18n("Suggestions queued…")
                        : i18n("Analyzing previous meetings and tasks…")}
                </output>
            )}
            {failed && (
                <div
                    role="alert"
                    className="flex flex-wrap items-center gap-2 text-sm"
                >
                    <span>
                        {detail.aiSuggestions.job?.errorCode ===
                        "AI_PROVIDER_API_ERROR"
                            ? i18n(
                                  "The provider returned invalid agenda suggestions. Try again.",
                              )
                            : i18n(
                                  "Could not draft the agenda. Check the processing profile and try again.",
                              )}
                    </span>
                    <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy || !detail.aiSuggestions.available}
                        onClick={onRetry}
                    >
                        {i18n("Try again")}
                    </Button>
                </div>
            )}
            {!suggesting && !failed && !blocks.length && emptyMessage && (
                <p className="text-sm text-muted-foreground">{emptyMessage}</p>
            )}
            {blocks.map((suggestion, index) => {
                const { id, block, text } = suggestion;
                const delivered = block.lines.filter(
                    (line) =>
                        line.kind === "point" && line.group === "delivered",
                );
                const tasks = block.lines.filter(
                    (line) => line.kind === "task",
                );
                const done = tasks.filter(
                    (line) => taskById.get(line.taskId)?.status === "done",
                );
                const missing = tasks.filter(
                    (line) => taskById.get(line.taskId)?.status !== "done",
                );
                const discuss = block.lines.filter(
                    (line) => line.kind === "point" && line.group === "discuss",
                );
                return (
                    <article
                        key={id}
                        className="space-y-3 rounded-md border bg-card p-3"
                    >
                        <h4 className="text-sm font-semibold">
                            <span className="mr-2 text-muted-foreground tabular-nums">
                                {format.number(index + 1)}.
                            </span>
                            {text}
                        </h4>
                        {(delivered.length > 0 || done.length > 0) && (
                            <AgendaBlockGroup group="delivered">
                                {[...delivered, ...done].map((line) =>
                                    renderLine(id, line),
                                )}
                            </AgendaBlockGroup>
                        )}
                        {missing.length > 0 && (
                            <AgendaBlockGroup group="missing">
                                {missing.map((line) => renderLine(id, line))}
                            </AgendaBlockGroup>
                        )}
                        {discuss.length > 0 && (
                            <AgendaBlockGroup group="discuss">
                                {discuss.map((line) => renderLine(id, line))}
                            </AgendaBlockGroup>
                        )}
                        <div className="flex flex-wrap gap-2">
                            <ActionTooltip label={titleOnlyTip}>
                                <Button
                                    size="sm"
                                    variant="outline"
                                    disabled={disabled}
                                    onClick={() =>
                                        apply([selections[index]], false)
                                    }
                                >
                                    {i18n("Add block")}
                                </Button>
                            </ActionTooltip>
                            <Button
                                size="sm"
                                variant="ghost"
                                disabled={disabled}
                                onClick={() => dismiss(id)}
                            >
                                {i18n({
                                    id: "dismiss-agenda-block",
                                    message: "Dismiss",
                                })}
                            </Button>
                        </div>
                    </article>
                );
            })}
        </section>
    );
}
