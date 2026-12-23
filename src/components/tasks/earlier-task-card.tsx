"use client";

import { tz } from "@date-fns/tz";
import { parseISO } from "date-fns/parseISO";
import { useExtracted, useFormatter } from "next-intl";
import { type ReactNode, useEffect, useId, useState } from "react";
import { usePlayback } from "@/components/playback/playback-context";
import {
    AssigneePicker,
    type SpeakerChoice,
} from "@/components/tasks/assignee-picker";
import {
    type EarlierTaskAnswer,
    type EarlierTaskCandidate,
    type EarlierTaskCard as EarlierTaskCardData,
    plainAnswer,
    suggestedOpenAnswer,
    suggestion,
    unresolvedAssignee,
} from "@/components/tasks/earlier-task-cards";
import { ProvenanceNote } from "@/components/tasks/provenance-note";
import {
    REVIEW_EVIDENCE_LEAD_IN_MS,
    TaskEvidenceLink,
} from "@/components/tasks/task-evidence-link";
import { DueDateField } from "@/components/tasks/task-fields";
import type { RecordingTasksState } from "@/components/tasks/use-recording-tasks";
import { NativeSelect } from "@/components/ui/native-select";
import { useViewerTimeZone } from "@/hooks/use-date-time-formatter";
import { useProductName } from "@/hooks/use-product-name";
import type { EarlierTaskAnswerKind } from "@/lib/tasks/review-answers";
import type { TaskUpdateView } from "@/lib/tasks/tasks";
import { cn } from "@/lib/utils";

/**
 * One line that is cut when it does not fit. The whole text is its hover
 * title, and pressing it lays the text over what is below, moving nothing.
 */
function CutLine({
    text,
    details,
    className,
}: {
    text: string;
    /** More than the line says, shown with the whole text. */
    details?: string;
    className?: string;
}) {
    const [whole, setWhole] = useState(false);
    const full = details ? `${text}\n${details}` : text;
    useEffect(() => {
        if (!whole) return;
        // Before the dialog around it, which would close as well.
        const close = (event: KeyboardEvent) => {
            if (event.key !== "Escape") return;
            event.stopPropagation();
            setWhole(false);
        };
        window.addEventListener("keydown", close, true);
        return () => window.removeEventListener("keydown", close, true);
    }, [whole]);
    return (
        <span className={cn("relative flex min-w-0", className)}>
            <button
                type="button"
                title={full}
                aria-expanded={whole}
                onClick={() => setWhole((shown) => !shown)}
                onBlur={() => setWhole(false)}
                className="min-w-0 cursor-default truncate rounded text-left focus-visible:outline-2 focus-visible:outline-ring"
            >
                {text}
            </button>
            {whole && (
                <span className="absolute top-full left-0 z-20 w-max max-w-[min(32rem,80cqw)] whitespace-pre-line rounded-md border bg-popover px-3 py-2 text-sm font-normal not-italic text-popover-foreground shadow-lg">
                    {full}
                </span>
            )}
        </span>
    );
}

/** The words the card is about: a suggested change's before a plain mention's. */
function heardWords(
    candidate: EarlierTaskCandidate,
    suggested: TaskUpdateView | null,
) {
    return suggested ?? candidate.match ?? candidate.updates[0] ?? null;
}

/**
 * An earlier task someone spoke of, and the one question about it. The three
 * rows keep their height whatever is chosen, so nothing below them moves.
 */
export function EarlierTaskCard({
    card,
    itemId,
    speakers,
    disabled,
    onAnswer,
    onNavigate,
}: {
    card: EarlierTaskCardData;
    itemId: string;
    speakers: readonly SpeakerChoice[];
    disabled: boolean;
    onAnswer: RecordingTasksState["answer"];
    onNavigate: () => void;
}) {
    const i18n = useExtracted();
    const format = useFormatter();
    const timeZone = useViewerTimeZone();
    const playback = usePlayback();
    const product = useProductName();
    const name = useId();
    const { candidates, answer } = card;
    const several = candidates.length > 1;
    const picked =
        candidates.find((candidate) => candidate.id === answer.taskId) ?? null;
    const suggested = picked ? suggestion(picked) : null;
    const heardFrom = picked ?? candidates[0];
    if (!heardFrom) return null;
    const heard =
        answer.answer === "new" && card.words
            ? card.words
            : heardWords(heardFrom, suggested);

    const day = (value: string) =>
        format.dateTime(parseISO(value, { in: tz(timeZone) }), {
            day: "numeric",
            month: "numeric",
            year: "numeric",
            timeZone,
        });

    const statusTip =
        suggested?.kind === "done" || suggested?.kind === "drop"
            ? suggested.kind
            : null;
    const undecided = answer.answer === null;
    const options: {
        kind: EarlierTaskAnswerKind;
        label: string;
        tip: boolean;
        disabled: boolean;
    }[] = [
        {
            kind: "open",
            label: i18n("Keep open"),
            tip: suggested !== null && statusTip === null,
            disabled: !picked,
        },
        {
            kind: "done",
            label: i18n("Mark as done"),
            tip: statusTip === "done",
            disabled: !picked,
        },
        {
            kind: "drop",
            label: i18n("Cancel task"),
            tip: statusTip === "drop",
            disabled: !picked,
        },
        {
            kind: "new",
            label: i18n("Create a new one"),
            tip: false,
            disabled: !card.words,
        },
        {
            kind: "none",
            label: i18n("Do nothing"),
            tip: false,
            disabled: false,
        },
    ];

    const choose = (kind: EarlierTaskAnswerKind) => {
        const candidate = picked ?? undefined;
        const aboutTask = kind !== "new" && kind !== "none";
        let chosen: EarlierTaskAnswer;
        if (kind === "open" && candidate)
            chosen = suggestedOpenAnswer(candidate);
        else if (aboutTask || !several) chosen = plainAnswer(candidate, kind);
        else chosen = plainAnswer(undefined, kind);
        onAnswer(card, chosen);
    };

    let slot: ReactNode;
    if (answer.answer === "new")
        slot = i18n(
            "A new task is made from the quote. The earlier one does not change.",
        );
    else if (answer.answer === "none")
        slot = i18n("Nothing is created and nothing changes.");
    else if (!picked)
        slot = (
            <Soft>
                {i18n("Pick the task above, or one of the last two choices.")}
            </Soft>
        );
    else if (answer.answer === "open") slot = null;
    else if (answer.answer === "done" || answer.answer === "drop") {
        const done = answer.answer === "done";
        const mayApply = done ? picked.canClose : picked.canEdit;
        let result: string;
        if (picked.heldUntilShared && !mayApply)
            result = i18n(
                "Whoever decides about this task gets the proposal once you share this item.",
            );
        else if (picked.heldUntilShared)
            result = done
                ? i18n("It is marked as done once you share this item.")
                : i18n("It is cancelled once you share this item.");
        else if (!mayApply)
            result = i18n("Whoever decides about this task gets the proposal.");
        else
            result = done
                ? i18n("This task is marked as done.")
                : i18n("This task is cancelled and leaves the open ones.");
        // With the longer sentence about a proposal it would not fit the slot.
        slot =
            several && mayApply
                ? `${result} ${i18n("{count, plural, one {The other one does not change.} other {The others do not change.}}", { count: candidates.length - 1 })}`
                : result;
    } else if (!suggested)
        slot = (
            <Soft>{i18n("Until you choose, the task does not change.")}</Soft>
        );
    else {
        let hint: string;
        if (suggested.kind === "done")
            hint = i18n("{product} suggests marking the task as done.", {
                product,
            });
        else if (suggested.kind === "drop")
            hint = i18n("{product} suggests cancelling the task.", { product });
        else if (suggested.kind === "assignee") {
            const person =
                suggested.proposedAssignee?.name ??
                suggested.proposedAssigneeHint;
            hint = person
                ? i18n("{product} suggests a new assignee: {name}.", {
                      product,
                      name: person,
                  })
                : i18n("{product} suggests leaving the task unassigned.", {
                      product,
                  });
        } else {
            const due = suggested.dueDate
                ? day(suggested.dueDate)
                : suggested.duePhrase;
            hint = due
                ? i18n("{product} suggests a new due date: {date}.", {
                      product,
                      date: due,
                  })
                : i18n("{product} suggests removing the due date.", {
                      product,
                  });
        }
        slot = (
            <span className="text-amber-700 dark:text-amber-400">{hint}</span>
        );
    }

    const due = picked
        ? picked.dueDate
            ? day(picked.dueDate)
            : (picked.duePhrase ?? i18n("No due date"))
        : null;
    const origin = picked
        ? [
              picked.homeTitle
                  ? i18n("From {recording}", { recording: picked.homeTitle })
                  : i18n("Task without a recording"),
              ...(picked.homeQuote ? [`“${picked.homeQuote}”`] : []),
          ].join("\n")
        : undefined;

    return (
        <li className="@container/earlier" data-task-review-card={card.key}>
            <div
                className={cn(
                    "grid gap-1.5 rounded-md border px-3 py-2.5 text-sm",
                    undecided &&
                        suggested &&
                        "border-amber-600 dark:border-amber-500",
                )}
            >
                <div className="flex h-14 min-w-0 flex-col justify-center gap-0.5 @2xl/earlier:h-8 @2xl/earlier:flex-row @2xl/earlier:items-center @2xl/earlier:gap-3">
                    {several ? (
                        <span className="flex min-w-0 flex-1 items-center gap-2">
                            <span className="hidden shrink-0 text-xs font-semibold text-amber-700 @lg/earlier:inline dark:text-amber-400">
                                {i18n("Which one was it?")}
                            </span>
                            <NativeSelect
                                className="h-8 min-w-0 shrink font-semibold"
                                aria-label={i18n("Which task was it about?")}
                                disabled={disabled}
                                value={picked?.id ?? ""}
                                onChange={(event) =>
                                    onAnswer(
                                        card,
                                        plainAnswer(
                                            candidates.find(
                                                (candidate) =>
                                                    candidate.id ===
                                                    event.target.value,
                                            ),
                                            null,
                                        ),
                                    )
                                }
                            >
                                <option value="">
                                    {i18n(
                                        "{count, plural, one {Pick from # similar task} other {Pick from # similar tasks}}",
                                        { count: candidates.length },
                                    )}
                                </option>
                                {candidates.map((candidate) => (
                                    <option
                                        key={candidate.id}
                                        value={candidate.id}
                                    >
                                        {candidate.text}
                                    </option>
                                ))}
                            </NativeSelect>
                        </span>
                    ) : (
                        <CutLine
                            text={heardFrom.text}
                            className="flex-1 font-semibold"
                        />
                    )}
                    <span className="flex h-5 min-w-0 text-xs text-muted-foreground @2xl/earlier:max-w-[45%] @2xl/earlier:shrink-0">
                        {picked && (
                            <CutLine
                                text={`${picked.assignee?.name ?? i18n("Unassigned")} · ${due}`}
                                details={origin}
                            />
                        )}
                    </span>
                </div>
                <div className="flex h-7 min-w-0 items-center gap-2.5">
                    {heard && (
                        <>
                            <span className="shrink-0">
                                <TaskEvidenceLink
                                    evidence={{
                                        itemId,
                                        itemKind: heard.evidenceText
                                            ? "mail"
                                            : "audio",
                                        audioAvailable: playback !== null,
                                        startMs: heard.evidenceStartMs,
                                        text: heard.evidenceText,
                                    }}
                                    currentItemId={itemId}
                                    onNavigate={onNavigate}
                                    leadInMs={REVIEW_EVIDENCE_LEAD_IN_MS}
                                />
                            </span>
                            {heard.quote && (
                                <CutLine
                                    text={`“${heard.quote}”`}
                                    className="flex-1 italic"
                                />
                            )}
                            <span className="max-w-[45%] truncate">
                                <ProvenanceNote
                                    provenance={heard.evidenceProvenance}
                                />
                            </span>
                        </>
                    )}
                </div>
                <div className="flex min-w-0 flex-col gap-1.5 @3xl/earlier:flex-row @3xl/earlier:items-center @3xl/earlier:gap-3.5">
                    <div
                        role="radiogroup"
                        aria-label={i18n("What about “{task}”?", {
                            task: picked?.text ?? heard?.quote ?? "",
                        })}
                        className="flex flex-col gap-1.5 @xl/earlier:flex-row @xl/earlier:gap-2 @3xl/earlier:shrink-0"
                    >
                        {[options.slice(0, 3), options.slice(3)].map(
                            (group) => (
                                <div
                                    key={group[0]?.kind}
                                    className="flex h-9 divide-x overflow-hidden rounded-md border"
                                >
                                    {group.map((option) => (
                                        <Choice
                                            key={option.kind}
                                            name={name}
                                            label={option.label}
                                            checked={
                                                answer.answer === option.kind
                                            }
                                            tip={option.tip && undecided}
                                            tipLabel={i18n("suggested")}
                                            disabled={
                                                disabled || option.disabled
                                            }
                                            onChoose={() => choose(option.kind)}
                                        />
                                    ))}
                                </div>
                            ),
                        )}
                    </div>
                    <div className="flex h-16 min-w-0 shrink-0 flex-wrap content-center items-center gap-x-2 gap-y-1 text-sm leading-tight @xl/earlier:h-9 @xl/earlier:flex-nowrap @3xl/earlier:flex-1">
                        <span
                            aria-live="polite"
                            className={slot === null ? "sr-only" : undefined}
                        >
                            {slot}
                        </span>
                        {answer.answer === "open" && picked && (
                            <OpenFields
                                card={card}
                                candidate={picked}
                                speakers={speakers}
                                disabled={disabled}
                                onAnswer={onAnswer}
                            />
                        )}
                    </div>
                </div>
            </div>
        </li>
    );
}

function Soft({ children }: { children: ReactNode }) {
    return <span className="text-muted-foreground">{children}</span>;
}

function Choice({
    name,
    label,
    checked,
    tip,
    tipLabel,
    disabled,
    onChoose,
}: {
    name: string;
    label: string;
    checked: boolean;
    tip: boolean;
    tipLabel: string;
    disabled: boolean;
    onChoose: () => void;
}) {
    return (
        <label
            className={cn(
                "relative flex flex-1 cursor-pointer items-center justify-center whitespace-nowrap px-2 text-[13px] transition-colors hover:bg-muted/50 has-focus-visible:ring-2 has-focus-visible:ring-inset has-focus-visible:ring-ring @3xl/earlier:px-2.5",
                checked &&
                    "bg-primary/15 font-semibold ring-2 ring-inset ring-primary",
                tip &&
                    "text-amber-700 shadow-[inset_0_-3px_0_currentColor] dark:text-amber-400",
                disabled && "cursor-default opacity-45 hover:bg-transparent",
            )}
        >
            <input
                type="radio"
                name={name}
                className="sr-only"
                checked={checked}
                disabled={disabled}
                onChange={onChoose}
            />
            {/* The bold copy holds the width, so choosing moves nothing. */}
            <span
                data-label={label}
                className="after:invisible after:block after:h-0 after:overflow-hidden after:font-semibold after:content-[attr(data-label)]"
            >
                {label}
            </span>
            {tip && <span className="sr-only"> ({tipLabel})</span>}
        </label>
    );
}

/** The assignee and due date of a task that stays open. */
function OpenFields({
    card,
    candidate,
    speakers,
    disabled,
    onAnswer,
}: {
    card: EarlierTaskCardData;
    candidate: EarlierTaskCandidate;
    speakers: readonly SpeakerChoice[];
    disabled: boolean;
    onAnswer: RecordingTasksState["answer"];
}) {
    const i18n = useExtracted();
    const { answer } = card;
    const heardName = answer.assigneeChanged
        ? null
        : unresolvedAssignee(candidate);
    return (
        <>
            <span className="flex min-w-0 items-center gap-1 [&_button]:min-w-0">
                <AssigneePicker
                    value={answer.assignee}
                    speakers={speakers}
                    organizationOnly={
                        candidate.shared || candidate.homeTitle === null
                    }
                    disabled={disabled}
                    onChange={(person) =>
                        onAnswer(
                            card,
                            {
                                ...answer,
                                assignee: person,
                                assigneeChanged:
                                    (person?.personId ?? null) !==
                                    (candidate.assignee?.personId ?? null),
                            },
                            { assigneePersonId: person?.personId ?? null },
                        )
                    }
                />
                {answer.assigneeChanged && <NewMark candidate={candidate} />}
                {heardName && (
                    <span
                        className="max-w-32 truncate text-xs text-amber-700 dark:text-amber-400"
                        title={i18n("Heard {name}, who is not in Almanac.", {
                            name: heardName,
                        })}
                    >
                        {i18n("heard: {name}?", { name: heardName })}
                    </span>
                )}
            </span>
            <span className="flex shrink-0 items-center gap-1">
                <DueDateField
                    value={answer.dueDate}
                    phrase={answer.dueDate ? null : answer.duePhrase}
                    overdue={false}
                    disabled={disabled}
                    onChange={(dueDate) =>
                        onAnswer(
                            card,
                            {
                                ...answer,
                                dueDate,
                                duePhrase:
                                    dueDate === candidate.dueDate
                                        ? candidate.duePhrase
                                        : null,
                                dueChanged: dueDate !== candidate.dueDate,
                            },
                            { dueDate },
                        )
                    }
                />
                {answer.dueChanged && <NewMark candidate={candidate} />}
            </span>
        </>
    );
}

/** Marks a changed value, and says when it does not reach the task at once. */
function NewMark({ candidate }: { candidate: EarlierTaskCandidate }) {
    const i18n = useExtracted();
    let later: string | undefined;
    if (candidate.heldUntilShared && !candidate.canEdit)
        later = i18n(
            "Whoever decides about this task gets the proposal once you share this item.",
        );
    else if (candidate.heldUntilShared)
        later = i18n("The task changes once you share this item.");
    else if (!candidate.canEdit)
        later = i18n("Whoever decides about this task gets the proposal.");
    return (
        <span
            className="shrink-0 text-xs text-amber-700 dark:text-amber-400"
            title={later}
        >
            {later ? i18n("(proposal)") : i18n("(new)")}
            {later && <span className="sr-only"> {later}</span>}
        </span>
    );
}
