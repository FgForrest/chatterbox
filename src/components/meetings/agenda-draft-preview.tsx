"use client";

import { LoaderCircle } from "lucide-react";
import { useExtracted, useFormatter } from "next-intl";
import { type Ref, useState } from "react";
import { DueDateField } from "@/components/tasks/task-fields";
import { Button } from "@/components/ui/button";
import { ActionTooltip } from "@/components/ui/tooltip";
import { useViewerTimeZone } from "@/hooks/use-date-time-formatter";
import type { BlockDraftLine } from "@/lib/meetings/block-draft";
import { pointSiblings } from "@/lib/meetings/point-order";
import { useWorkInProgress } from "@/lib/work-in-progress";
import { AgendaBlockGroup } from "./agenda-block-group";
import {
    applyAgendaDraft,
    canMovePoint,
    type DraftSelection,
    openDraftBlocks,
} from "./agenda-draft";
import type { MeetingDetail, MeetingPoint } from "./types";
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
    const [arrangeChosen, setArrange] = useState(true);
    const blocks = live ? [] : openDraftBlocks(detail);
    const pointById = new Map(detail.points.map((point) => [point.id, point]));
    const canArrange = blocks.some(({ block }) => {
        const root = pointById.get(block.rootPointId ?? "");
        return block.pointIds?.length || canMovePoint(detail, root, userId);
    });
    const arrange = canArrange && arrangeChosen;
    const shownBlocks = blocks.flatMap((suggestion, index) =>
        arrange || suggestion.block.lines.length || !suggestion.block.pointIds
            ? [{ suggestion, index }]
            : [],
    );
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
        ...(arrange
            ? {
                  pointIds: (block.pointIds ?? []).filter(
                      (pointId) => !unchecked.get(id)?.has(pointId),
                  ),
              }
            : {}),
    }));
    const placedPointIds = new Set(
        blocks.flatMap(({ block }, index) => [
            ...(block.rootPointId &&
            canMovePoint(detail, pointById.get(block.rootPointId), userId)
                ? [block.rootPointId]
                : []),
            ...(selections[index].pointIds ?? []),
        ]),
    );
    const unplaced = arrange
        ? pointSiblings(detail.points, null).filter(
              (point) => !placedPointIds.has(point.id),
          )
        : [];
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
            {
                ...(all
                    ? { blocks }
                    : {
                          state: "added",
                          lineKeys: blocks[0].lineKeys,
                          ...(arrange ? { pointIds: blocks[0].pointIds } : {}),
                      }),
                ...(arrange ? { arrange } : {}),
            },
            (value) =>
                applyAgendaDraft(value, blocks, userId, at, all && arrange),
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
    const toggle = (id: string, key: string, checked: boolean) =>
        setUnchecked((previous) => {
            const next = new Map(previous);
            const keys = new Set(previous.get(id));
            if (checked) keys.delete(key);
            else keys.add(key);
            if (keys.size) next.set(id, keys);
            else next.delete(id);
            return next;
        });
    const pointSource = (point: MeetingPoint) => (
        <span className="text-xs font-normal text-muted-foreground">
            {point.authorUserId === userId
                ? i18n("Your point")
                : i18n("Already on the agenda")}
        </span>
    );
    const renderPoint = (id: string, point: MeetingPoint) => (
        <label
            key={point.id}
            className="flex items-start gap-2 rounded px-1 py-1 text-sm"
        >
            <input
                type="checkbox"
                checked={!unchecked.get(id)?.has(point.id)}
                disabled={disabled}
                className="mt-1 size-4 shrink-0 accent-primary"
                aria-label={point.text}
                onChange={(event) =>
                    toggle(id, point.id, event.currentTarget.checked)
                }
            />
            <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                <span className="wrap-anywhere">{point.text}</span>
                {pointSource(point)}
            </span>
        </label>
    );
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
                    onChange={(event) =>
                        toggle(id, line.key, event.currentTarget.checked)
                    }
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
                {shownBlocks.length > 0 && (
                    <ActionTooltip label={titleOnlyTip}>
                        <Button
                            size="sm"
                            disabled={disabled}
                            onClick={() =>
                                apply(
                                    shownBlocks.map(
                                        ({ index }) => selections[index],
                                    ),
                                    true,
                                )
                            }
                        >
                            {i18n("Add all")}
                        </Button>
                    </ActionTooltip>
                )}
            </div>
            {canArrange && (
                <div className="space-y-1">
                    <label className="flex items-center gap-2 text-sm">
                        <input
                            type="checkbox"
                            checked={arrange}
                            disabled={disabled}
                            className="size-4 shrink-0 accent-primary"
                            onChange={(event) =>
                                setArrange(event.currentTarget.checked)
                            }
                        />
                        {i18n("Arrange existing points too")}
                    </label>
                    {unplaced.length > 0 && (
                        <p className="wrap-anywhere text-xs text-muted-foreground">
                            {i18n("Stays at the top unchanged: {points}", {
                                points: format.list(
                                    unplaced.map((point) => point.text),
                                ),
                            })}
                        </p>
                    )}
                </div>
            )}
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
            {shownBlocks.map(({ suggestion, index }, shownIndex) => {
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
                const root = block.rootPointId
                    ? pointById.get(block.rootPointId)
                    : undefined;
                const joining = arrange
                    ? (block.pointIds ?? []).flatMap(
                          (pointId) => pointById.get(pointId) ?? [],
                      )
                    : [];
                const addButton = (
                    <Button
                        size="sm"
                        variant="outline"
                        disabled={disabled}
                        onClick={() => apply([selections[index]], false)}
                    >
                        {i18n("Add block")}
                    </Button>
                );
                return (
                    <article
                        key={id}
                        className="space-y-3 rounded-md border bg-card p-3"
                    >
                        <h4 className="text-sm font-semibold">
                            <span className="mr-2 text-muted-foreground tabular-nums">
                                {format.number(shownIndex + 1)}.
                            </span>
                            {text}
                            {root && <> {pointSource(root)}</>}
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
                        {(discuss.length > 0 || joining.length > 0) && (
                            <AgendaBlockGroup group="discuss">
                                {discuss.map((line) => renderLine(id, line))}
                                {joining.map((point) => renderPoint(id, point))}
                            </AgendaBlockGroup>
                        )}
                        <div className="flex flex-wrap gap-2">
                            {root ? (
                                addButton
                            ) : (
                                <ActionTooltip label={titleOnlyTip}>
                                    {addButton}
                                </ActionTooltip>
                            )}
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
