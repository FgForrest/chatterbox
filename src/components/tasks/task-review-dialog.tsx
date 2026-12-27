"use client";

import { Combine, ListChecks, Loader2, X } from "lucide-react";
import { useExtracted } from "next-intl";
import { useEffect, useState } from "react";
import { HelpLink } from "@/components/help/help-button";
import {
    WorkflowWidget,
    WorkflowWidgetLine,
} from "@/components/pipeline/workflow-widget";
import { usePlayback } from "@/components/playback/playback-context";
import { AddTaskButton } from "@/components/tasks/add-task-button";
import {
    AssigneePicker,
    type SpeakerChoice,
} from "@/components/tasks/assignee-picker";
import { EarlierTaskCard } from "@/components/tasks/earlier-task-card";
import { plainAnswer } from "@/components/tasks/earlier-task-cards";
import { MergeTaskPicker } from "@/components/tasks/merge-task-picker";
import { ProvenanceNote } from "@/components/tasks/provenance-note";
import type { TaskMergeOptions } from "@/components/tasks/task-api";
import {
    REVIEW_EVIDENCE_LEAD_IN_MS,
    TaskEvidenceLink,
} from "@/components/tasks/task-evidence-link";
import { DueDateField, TaskTextInput } from "@/components/tasks/task-fields";
import type {
    RecordingTasksState,
    TaskRowChange,
} from "@/components/tasks/use-recording-tasks";
import { Button } from "@/components/ui/button";
import { GroupCheckbox } from "@/components/ui/group-checkbox";
import { HeadingCount } from "@/components/ui/heading-count";
import type { WorkflowWidgetFrame } from "@/lib/pipeline/workflow-widgets";
import type { EarlierTaskAnswerKind } from "@/lib/tasks/review-answers";
import type { TaskView } from "@/lib/tasks/tasks";
import { cn } from "@/lib/utils";

/**
 * The proposed tasks of a recording, the way Learn's findings are: a link
 * with how many wait, opening a review to tick, correct or merge them and
 * the follow-ups heard about earlier tasks, then apply the selected changes.
 * Unticking is the one way to say no: it stays undoable until the review is applied.
 */
export function TaskReviewLink({
    state,
    speakers,
    organizationOnly,
    allowAdd = true,
    frame = "dialog",
    widgetId,
    showTrigger = true,
    skipped = false,
}: {
    state: RecordingTasksState;
    /** People attributed to the recording's speakers, offered first. */
    speakers: readonly SpeakerChoice[];
    /** The Organization view: assignees come from the Organization only. */
    organizationOnly: boolean;
    /** Offer adding tasks by hand; not without a summary they would die with. */
    allowAdd?: boolean;
    frame?: WorkflowWidgetFrame;
    widgetId?: string;
    showTrigger?: boolean;
    skipped?: boolean;
}) {
    const i18n = useExtracted();
    const [open, setOpen] = useState(false);
    const [merging, setMerging] = useState<string[] | null>(null);
    const [focusTaskId, setFocusTaskId] = useState<string | null>(null);
    const playback = usePlayback();
    const { data, waiting } = state;
    const reviewing = skipped
        ? Boolean(data?.canEdit && data.taskReviewSkipped && waiting > 0)
        : state.reviewing;
    const resolvedWidgetId = widgetId ?? `task-review-${state.itemId}`;

    // Nothing left to review: the dialog has done its job.
    useEffect(() => {
        if (waiting === 0 || (!skipped && data?.taskReviewSkipped)) {
            setOpen(false);
            setMerging(null);
        }
    }, [waiting, skipped, data?.taskReviewSkipped]);

    useEffect(() => {
        if (!focusTaskId) return;
        const card = [
            ...document.querySelectorAll<HTMLElement>(
                "[data-task-review-card]",
            ),
        ].find((element) => element.dataset.taskReviewCard === focusTaskId);
        const input = card?.querySelector<
            HTMLInputElement | HTMLTextAreaElement
        >('textarea, input:not([type]), input[type="text"]');
        if (!card || !input) return;
        card.scrollIntoView?.({ block: "nearest" });
        input.focus({ preventScroll: true });
        setFocusTaskId(null);
    }, [focusTaskId]);

    if (!data || !reviewing) return null;

    /** Select or unselect a proposal to merge, keeping the selection order. */
    const toggleMerging = (id: string) =>
        setMerging((current) => {
            const selected = current ?? [];
            return selected.includes(id)
                ? selected.filter((other) => other !== id)
                : [...selected, id];
        });

    const merge = async () => {
        if (merging && (await state.merge(merging))) setMerging(null);
    };

    const addTask = async () => {
        const added = await state.add("proposed");
        if (added) setFocusTaskId(added.id);
    };

    const { cards } = state;
    const cardByProposal = new Map(
        cards.flatMap((card) =>
            card.proposal ? [[card.proposal.id, card] as const] : [],
        ),
    );
    // A card's own new task is listed once "Create a new one" is chosen there.
    // One the reviewer worked on stays listed, so that work is not lost.
    const visibleProposals = data.proposals.filter(
        (task) =>
            task.ticked ||
            task.source === "manual" ||
            !cardByProposal.has(task.id),
    );
    /** Ticking a card's new task answers the card. */
    const changeProposal = (
        task: TaskView,
        ...[change, optimistic]: Parameters<TaskRowChange>
    ) => {
        const card = cardByProposal.get(task.id);
        if (card && change.ticked !== undefined)
            state.answer(
                card,
                plainAnswer(
                    card.candidates.length === 1
                        ? card.candidates[0]
                        : undefined,
                    change.ticked ? "new" : "none",
                ),
            );
        else state.update(task, change, optimistic);
    };
    const editableProposals = visibleProposals.filter((task) => task.canEdit);
    const selectedProposals = editableProposals.filter(
        (task) => task.ticked,
    ).length;
    const allProposalsSelected =
        editableProposals.length > 0 &&
        selectedProposals === editableProposals.length;
    const earlierMentions = data.updates.filter((row) => row.earlierMention);
    const answered = (kind: EarlierTaskAnswerKind) =>
        cards.filter((card) => card.answer.answer === kind).length;
    const newTasks = visibleProposals.filter((task) => task.ticked).length;
    const unanswered = cards.filter(
        (card) => card.answer.answer === null,
    ).length;
    const changesSomething =
        newTasks > 0 ||
        cards.some(
            ({ answer }) =>
                answer.answer === "done" ||
                answer.answer === "drop" ||
                answer.answer === "new" ||
                answer.dueChanged ||
                answer.assigneeChanged,
        );
    const outcome = [
        answered("done") > 0 &&
            i18n("{count} done", {
                count: String(answered("done")),
            }),
        answered("drop") > 0 &&
            i18n("{count} cancelled", {
                count: String(answered("drop")),
            }),
        answered("open") > 0 &&
            i18n("{count} kept open", {
                count: String(answered("open")),
            }),
        i18n("{count} new", {
            count: String(newTasks),
        }),
        answered("none") > 0 &&
            i18n("{count} unchanged", {
                count: String(answered("none")),
            }),
    ]
        .filter(Boolean)
        .join(", ");
    const summary = `${outcome.charAt(0).toLocaleUpperCase()}${outcome.slice(1)}.`;

    return (
        <>
            {showTrigger && (
                <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className={
                        skipped
                            ? "h-auto rounded px-1 text-xs text-muted-foreground hover:bg-transparent hover:text-foreground"
                            : "h-auto gap-1 px-0 text-sm font-medium hover:bg-transparent hover:text-primary"
                    }
                    onClick={() => setOpen(true)}
                >
                    {!skipped && <ListChecks className="size-4" />}
                    {skipped
                        ? i18n("Skipped proposals ({count})", {
                              count: String(waiting),
                          })
                        : i18n("Review tasks ({count})", {
                              count: String(waiting),
                          })}
                </Button>
            )}
            <WorkflowWidget
                id={resolvedWidgetId}
                frame={frame}
                stickyFooter={frame === "inline"}
                tone="review"
                open={open}
                onOpenChange={(next) => {
                    setOpen(next);
                    if (!next) setMerging(null);
                }}
                title={
                    <>
                        <ListChecks className="size-4" />
                        {i18n("Task review")}
                    </>
                }
                headerAction={
                    !skipped &&
                    data.canEdit &&
                    !data.taskReviewChanged &&
                    merging === null &&
                    state.skip ? (
                        <Button
                            variant="ghost"
                            size="sm"
                            disabled={state.accepting}
                            onClick={state.skip}
                        >
                            {i18n("Skip")}
                        </Button>
                    ) : undefined
                }
                helpLink={
                    <HelpLink
                        topic="tasks.review"
                        label={i18n("reviewing proposed tasks")}
                    />
                }
                description={
                    merging
                        ? i18n(
                              "Select the tasks that are one. They become the first one selected.",
                          )
                        : i18n(
                              "What the summary found to do. Say what happens to earlier tasks, untick what is not a task and correct who and when. Unticked ones are not proposed again.",
                          )
                }
                footer={{
                    status: unanswered
                        ? `${summary} ${i18n(
                              "{count} without a choice, nothing changes there.",
                              { count: String(unanswered) },
                          )}`
                        : summary,
                    actions: (
                        <Button
                            disabled={state.accepting || merging !== null}
                            onClick={() => void state.accept()}
                        >
                            {state.accepting && (
                                <Loader2 className="size-4 animate-spin" />
                            )}
                            {changesSomething
                                ? i18n("Save")
                                : i18n("Finish without tasks")}
                        </Button>
                    ),
                }}
                closeLabel={i18n("Save and continue later")}
                dialogWidth="xl"
                dialogLine={
                    showTrigger ? undefined : (
                        <WorkflowWidgetLine
                            title={i18n("Task review")}
                            facts={i18n(
                                "{count, plural, one {# change waits for your review} other {# changes wait for your review}}",
                                { count: waiting },
                            )}
                            tone="review"
                            action={
                                <Button size="sm" onClick={() => setOpen(true)}>
                                    {i18n("Review")}
                                </Button>
                            }
                        />
                    )
                }
            >
                <div className="space-y-8">
                    {cards.length > 0 && (
                        <section className="space-y-2">
                            <SectionTitle
                                title={i18n(
                                    "You spoke of tasks you already have",
                                )}
                                count={cards.length}
                            />
                            <p className="text-xs text-muted-foreground">
                                {i18n(
                                    "The first three choices are about that earlier task, and the quote is saved with it. Where you choose nothing, nothing changes.",
                                )}
                            </p>
                            <ul className="space-y-2">
                                {cards.map((card) => (
                                    <EarlierTaskCard
                                        key={card.key}
                                        card={card}
                                        itemId={state.itemId}
                                        speakers={speakers}
                                        disabled={
                                            state.accepting || !data.canEdit
                                        }
                                        onAnswer={state.answer}
                                        onNavigate={() => setOpen(false)}
                                    />
                                ))}
                            </ul>
                        </section>
                    )}
                    {(visibleProposals.length > 0 || allowAdd) && (
                        <section className="space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex flex-wrap items-center gap-2">
                                    {visibleProposals.length > 0 && (
                                        <GroupCheckbox
                                            state={
                                                allProposalsSelected
                                                    ? "all"
                                                    : selectedProposals > 0
                                                      ? "some"
                                                      : "none"
                                            }
                                            disabled={
                                                state.accepting ||
                                                merging !== null ||
                                                editableProposals.length === 0
                                            }
                                            label={
                                                allProposalsSelected
                                                    ? i18n(
                                                          "Untick all: {group}",
                                                          {
                                                              group: i18n(
                                                                  "New tasks",
                                                              ),
                                                          },
                                                      )
                                                    : i18n(
                                                          "Tick all: {group}",
                                                          {
                                                              group: i18n(
                                                                  "New tasks",
                                                              ),
                                                          },
                                                      )
                                            }
                                            onToggle={() => {
                                                const next =
                                                    !allProposalsSelected;
                                                for (const task of editableProposals)
                                                    if (task.ticked !== next)
                                                        changeProposal(
                                                            task,
                                                            { ticked: next },
                                                            { ticked: next },
                                                        );
                                            }}
                                        />
                                    )}
                                    <SectionTitle
                                        title={i18n("New tasks")}
                                        count={visibleProposals.length}
                                    />
                                    <span className="text-xs tabular-nums text-muted-foreground">
                                        {i18n(
                                            "{selected} of {total} selected",
                                            {
                                                selected:
                                                    String(selectedProposals),
                                                total: String(
                                                    editableProposals.length,
                                                ),
                                            },
                                        )}
                                    </span>
                                </div>
                                <div className="flex items-center gap-2">
                                    {merging ? (
                                        <>
                                            <Button
                                                size="sm"
                                                variant="outline"
                                                disabled={merging.length < 2}
                                                onClick={() => void merge()}
                                            >
                                                <Combine className="mr-1 size-3.5" />
                                                {i18n(
                                                    "Merge {count, plural, one {# task} other {# tasks}}",
                                                    {
                                                        count: merging.length,
                                                    },
                                                )}
                                            </Button>
                                            <Button
                                                size="sm"
                                                variant="ghost"
                                                onClick={() => setMerging(null)}
                                            >
                                                <X className="size-3.5" />
                                                <span className="sr-only">
                                                    {i18n("Cancel merging")}
                                                </span>
                                            </Button>
                                        </>
                                    ) : (
                                        visibleProposals.length > 1 && (
                                            <Button
                                                size="sm"
                                                variant="ghost"
                                                onClick={() => setMerging([])}
                                            >
                                                <Combine className="mr-1 size-3.5" />
                                                {i18n("Merge…")}
                                            </Button>
                                        )
                                    )}
                                </div>
                            </div>
                            {visibleProposals.length > 0 && (
                                <ul className="space-y-2">
                                    {visibleProposals.map((task) => (
                                        <ProposalRow
                                            key={task.id}
                                            task={task}
                                            speakers={speakers}
                                            organizationOnly={organizationOnly}
                                            onNavigate={() => setOpen(false)}
                                            onMerge={(targetTaskId, options) =>
                                                state.mergeInto(
                                                    task.id,
                                                    targetTaskId,
                                                    options,
                                                )
                                            }
                                            selection={
                                                merging
                                                    ? {
                                                          selected:
                                                              merging.includes(
                                                                  task.id,
                                                              ),
                                                          onToggle: () =>
                                                              toggleMerging(
                                                                  task.id,
                                                              ),
                                                      }
                                                    : null
                                            }
                                            onTouch={state.touch}
                                            onChange={(change, optimistic) =>
                                                changeProposal(
                                                    task,
                                                    change,
                                                    optimistic,
                                                )
                                            }
                                        />
                                    ))}
                                </ul>
                            )}
                            {allowAdd && !merging && (
                                <AddTaskButton onClick={() => void addTask()} />
                            )}
                        </section>
                    )}
                    {earlierMentions.length > 0 && (
                        <section className="space-y-2">
                            <SectionTitle
                                title={i18n("Earlier mention")}
                                count={earlierMentions.length}
                            />
                            <p className="text-xs text-muted-foreground">
                                {i18n(
                                    "No action is offered because newer information already set this field.",
                                )}
                            </p>
                            <ul className="space-y-1 text-sm">
                                {earlierMentions.map((row) => (
                                    <li
                                        key={row.id}
                                        className="flex flex-wrap items-center gap-x-2"
                                    >
                                        <span>{row.task.text}</span>
                                        <TaskEvidenceLink
                                            evidence={{
                                                itemId: state.itemId,
                                                itemKind: row.evidenceText
                                                    ? "mail"
                                                    : "audio",
                                                audioAvailable:
                                                    playback !== null,
                                                startMs: row.evidenceStartMs,
                                                text: row.evidenceText,
                                            }}
                                            quote={row.quote}
                                            currentItemId={state.itemId}
                                            onNavigate={() => setOpen(false)}
                                            leadInMs={
                                                REVIEW_EVIDENCE_LEAD_IN_MS
                                            }
                                        />
                                    </li>
                                ))}
                            </ul>
                        </section>
                    )}
                </div>
            </WorkflowWidget>
        </>
    );
}

/** A section of the review: what it holds, and how many. */
function SectionTitle({ title, count }: { title: string; count: number }) {
    return (
        <h3 className="flex items-baseline gap-2 text-sm font-semibold">
            {title}
            <HeadingCount>{count}</HeadingCount>
        </h3>
    );
}

function ProposalRow({
    task,
    speakers,
    organizationOnly,
    onNavigate,
    selection,
    onChange,
    onMerge,
    onTouch,
}: {
    onTouch?: () => void;
    task: TaskView;
    speakers: readonly SpeakerChoice[];
    organizationOnly: boolean;
    onNavigate: () => void;
    selection: { selected: boolean; onToggle: () => void } | null;
    onChange: TaskRowChange;
    onMerge: (
        targetTaskId: string,
        options?: TaskMergeOptions,
    ) => Promise<boolean>;
}) {
    const i18n = useExtracted();

    return (
        <li
            data-task-review-card={task.id}
            className={cn(
                "-mx-2 flex items-start gap-2 rounded-md px-2 py-1.5 text-sm transition-colors hover:bg-muted/50",
                !task.ticked && !selection && "opacity-60",
                selection?.selected && "bg-primary/5 ring-2 ring-primary",
            )}
        >
            {selection ? (
                <input
                    type="checkbox"
                    className="mt-1.5 size-4 shrink-0 accent-primary"
                    checked={selection.selected}
                    onChange={selection.onToggle}
                    aria-label={i18n("Select to merge")}
                />
            ) : (
                <input
                    type="checkbox"
                    className="mt-1.5 size-4 shrink-0"
                    checked={task.ticked}
                    disabled={!task.canEdit}
                    onChange={(event) =>
                        onChange(
                            { ticked: event.target.checked },
                            { ticked: event.target.checked },
                        )
                    }
                    aria-label={i18n("Keep this task")}
                />
            )}
            <div className="min-w-0 flex-1 space-y-1.5">
                {task.canEdit ? (
                    <TaskTextInput
                        text={task.text}
                        onEdit={onTouch}
                        onSave={(text) => onChange({ text }, { text })}
                        className="w-full py-0.5"
                    />
                ) : (
                    <p className="px-1 py-0.5">{task.text}</p>
                )}
                {task.source === "plaud" && (
                    <p className="px-1 text-xs font-medium text-muted-foreground">
                        {i18n("Not matched against earlier tasks")}
                    </p>
                )}
                <div className="flex flex-wrap items-center gap-2 px-1">
                    <AssigneePicker
                        value={task.assignee}
                        hint={task.assigneeHint}
                        check={task.assigneeCheck}
                        speakers={speakers}
                        organizationOnly={organizationOnly}
                        disabled={!task.canEdit}
                        onChange={(person) =>
                            onChange(
                                { assigneePersonId: person?.personId ?? null },
                                {
                                    assignee: person,
                                    assigneeHint: null,
                                    assigneeCheck: false,
                                },
                            )
                        }
                    />
                    <DueDateField
                        value={task.dueDate}
                        phrase={task.duePhrase}
                        overdue={false}
                        disabled={!task.canEdit}
                        onChange={(dueDate) =>
                            onChange({ dueDate }, { dueDate })
                        }
                    />
                    <TaskEvidenceLink
                        evidence={{
                            itemId: task.evidenceItemId ?? "",
                            itemKind: task.evidenceItemKind,
                            audioAvailable: task.evidenceAudioAvailable,
                            startMs: task.evidenceStartMs,
                            text: task.evidenceText,
                        }}
                        quote={task.quote}
                        currentItemId={task.recordingId ?? undefined}
                        onNavigate={onNavigate}
                        leadInMs={REVIEW_EVIDENCE_LEAD_IN_MS}
                    />
                    {task.quote &&
                        (task.evidenceStartMs !== null ||
                            task.evidenceText !== null) && (
                            <span className="min-w-0 truncate text-xs italic text-muted-foreground">
                                “{task.quote}”
                            </span>
                        )}
                    <ProvenanceNote provenance={task.evidenceProvenance} />
                    {!selection && task.canEdit && (
                        <MergeTaskPicker
                            itemId={task.recordingId}
                            sourceTaskId={task.id}
                            label={i18n("Merge into an earlier task")}
                            searchLabel={i18n("Search earlier tasks")}
                            onMerge={onMerge}
                        />
                    )}
                </div>
            </div>
        </li>
    );
}
