"use client";

import { tz } from "@date-fns/tz";
import { parseISO } from "date-fns/parseISO";
import { CalendarDays, X } from "lucide-react";
import { useExtracted, useFormatter } from "next-intl";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { LinkedTextField } from "@/components/ui/linked-text-field";
import { useViewerTimeZone } from "@/hooks/use-date-time-formatter";
import { useLiveNow } from "@/hooks/use-live-now";
import { dateInTimeZone } from "@/lib/format-date";
import { getPasswordManagerAttributes } from "@/lib/password-manager";
import { splitTextLinks } from "@/lib/text/links";
import { cn } from "@/lib/utils";
import { fieldSavesItself, useWorkInProgress } from "@/lib/work-in-progress";

/**
 * A task's text, edited in place: saved on blur or Enter, put back on
 * Escape or when left empty or unchanged.
 */
export function TaskTextInput({
    text,
    className,
    onSave,
    onEdit,
    linkify = false,
}: {
    text: string;
    className?: string;
    onSave: (text: string) => void;
    onEdit?: () => void;
    linkify?: boolean;
}) {
    const i18n = useExtracted();
    const [draft, setDraft] = useState(text);
    const input = useRef<HTMLTextAreaElement>(null);
    useEffect(() => setDraft(text), [text]);
    useWorkInProgress(draft !== text);
    useLayoutEffect(() => {
        if (!input.current) return;
        fieldSavesItself(input.current);
        input.current.rows = draft.split("\n").length;
        input.current.style.height = "auto";
        input.current.style.height = `${input.current.scrollHeight}px`;
    }, [draft]);

    const save = () => {
        const next = draft.trim();
        if (!next || next === text) {
            setDraft(text);
            return;
        }
        onSave(next);
    };

    const field = (
        <textarea
            {...getPasswordManagerAttributes()}
            ref={input}
            rows={1}
            maxLength={2000}
            value={draft}
            onChange={(event) => {
                onEdit?.();
                setDraft(event.target.value);
            }}
            onBlur={save}
            onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    event.currentTarget.blur();
                }
                if (event.key === "Escape") {
                    setDraft(text);
                    event.currentTarget.blur();
                }
            }}
            aria-label={i18n("Task")}
            className={cn(
                "min-h-6 resize-none overflow-hidden whitespace-pre-wrap rounded border border-transparent bg-transparent px-1 hover:border-border focus:border-ring focus:outline-none",
                className,
            )}
        />
    );
    return linkify &&
        splitTextLinks(text).some((segment) => segment.type === "link") ? (
        <LinkedTextField
            text={draft}
            inputRef={input}
            displayClassName={cn(
                "min-h-6 border border-transparent px-1",
                className,
            )}
        >
            {field}
        </LinkedTextField>
    ) : (
        field
    );
}

/**
 * A task's due date: the day, shown in the viewer's format, picked with
 * the browser's date input; the deadline as it was said underneath, while
 * it is a proposal's. Red once past, for an open task.
 */
export function DueDateField({
    value,
    phrase,
    overdue,
    disabled,
    plain = false,
    onChange,
}: {
    value: string | null;
    phrase?: string | null;
    /** Mark a past date (an open task's). */
    overdue: boolean;
    disabled: boolean;
    /** Without the chip's border, for a one-line row. */
    plain?: boolean;
    onChange: (value: string | null) => void;
}) {
    const i18n = useExtracted();
    const format = useFormatter();
    const timeZone = useViewerTimeZone();
    const checkOverdue = overdue && value !== null;
    const now = useLiveNow(checkOverdue);
    const late = checkOverdue && value < dateInTimeZone(now, timeZone);
    const shown = value
        ? format.dateTime(parseISO(value, { in: tz(timeZone) }), {
              weekday: "short",
              day: "numeric",
              month: "short",
              timeZone,
          })
        : null;

    return (
        <span className="inline-flex items-center gap-1 text-xs">
            <span
                className={cn(
                    "relative inline-flex items-center gap-1 rounded-md py-1",
                    plain ? "px-1" : "border px-2",
                    disabled
                        ? "cursor-default"
                        : "cursor-pointer hover:bg-muted",
                    late && "border-destructive/60 text-destructive",
                    !value && "text-muted-foreground",
                )}
                title={
                    phrase ? i18n("Said: “{phrase}”", { phrase }) : undefined
                }
            >
                <CalendarDays className="size-3 shrink-0" />
                <span>
                    {shown ?? (phrase ? `“${phrase}”` : i18n("No date"))}
                </span>
                {!disabled && (
                    <input
                        {...getPasswordManagerAttributes()}
                        type="date"
                        value={value ?? ""}
                        onChange={(event) =>
                            onChange(event.target.value || null)
                        }
                        onClick={(event) => event.currentTarget.showPicker?.()}
                        aria-label={i18n("Due date")}
                        className="absolute inset-0 cursor-pointer opacity-0"
                    />
                )}
            </span>
            {value && !disabled && (
                <button
                    type="button"
                    onClick={() => onChange(null)}
                    className="text-muted-foreground hover:text-foreground"
                    aria-label={i18n("Clear the due date")}
                >
                    <X className="size-3" />
                </button>
            )}
            {value && phrase && !disabled && (
                <span className="text-muted-foreground">“{phrase}”</span>
            )}
        </span>
    );
}
