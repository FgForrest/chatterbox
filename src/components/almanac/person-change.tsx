"use client";

import { ArrowRight } from "lucide-react";
import Link from "next/link";
import { useExtracted } from "next-intl";
import { FactLines } from "@/components/almanac/statement-change";
import { itemDetailHref } from "@/lib/item-detail";
import type { ChangeView } from "@/lib/knowledge/change-proposals";
import { useVocabularyLabels } from "@/lib/knowledge/vocabulary-labels";

/** Changes to people, names and corrections, shown here. */
export const PERSON_CHANGE_OPS: ReadonlySet<ChangeView["op"]> = new Set<
    ChangeView["op"]
>([
    "delete_person",
    "person_to_thing",
    "set_email",
    "add_name",
    "remove_name",
    "revert_correction",
]);

/** One line on a proposed change to a person, a name or a correction. */
export function PersonChangeSummary({ change }: { change: ChangeView }) {
    const i18n = useExtracted();
    const labels = useVocabularyLabels();
    const [subject] = change.subjects;
    const open = change.state === "open";
    const type = change.into?.type;
    const name = subject?.label || change.into?.label;
    const arrow = (
        <ArrowRight className="size-3.5 text-muted-foreground" aria-hidden />
    );
    const correction = change.correction;
    return (
        <span className="inline-flex flex-wrap items-center gap-1.5">
            <span className="font-medium">
                {name || i18n("a deleted record")}
                {open && subject?.layer === "gone" && (
                    <span className="ml-1 text-xs font-normal text-muted-foreground">
                        {i18n("(no longer exists)")}
                    </span>
                )}
            </span>
            {change.op === "person_to_thing" && type && (
                <>
                    {arrow}
                    <span>
                        {i18n("a thing: {type}", {
                            type: labels.entityType(type.key, type.label),
                        })}
                    </span>
                </>
            )}
            {change.email && (
                <>
                    {arrow}
                    <span className="font-medium">
                        {change.email.to ?? i18n("no e-mail")}
                    </span>
                </>
            )}
            {change.name?.text && (
                <span
                    className={
                        change.op === "remove_name"
                            ? "text-muted-foreground line-through"
                            : "font-medium"
                    }
                >
                    "{change.name.text}"
                </span>
            )}
            {correction && (
                <span className="inline-flex flex-wrap items-center gap-1.5">
                    {correction.replacement && (
                        <>
                            <span className="text-muted-foreground line-through">
                                "{correction.replacement}"
                            </span>
                            {arrow}
                        </>
                    )}
                    <span className="font-medium">"{correction.heard}"</span>
                </span>
            )}
        </span>
    );
}

/** What applying such a change does, and what only people have and lose. */
export function PersonChangeImpact({
    change,
    personal,
}: {
    change: ChangeView;
    personal: boolean;
}) {
    const i18n = useExtracted();
    const open = change.state === "open";
    const facts = change.subjects[0]?.orgFacts ?? 0;
    const { usage, email, correction } = change;
    const affected = change.affected ?? [];
    const restored = change.restored ?? [];
    const leaves = change.op === "delete_person";
    const becomes = change.op === "person_to_thing";
    return (
        <div className="space-y-1 text-xs text-muted-foreground">
            {leaves && (
                <p className={open ? "font-medium text-destructive" : ""}>
                    {i18n(
                        "Deletes the person and {count, plural, =0 {no facts} one {# fact} other {# facts}} about them, earlier values included, with their nicknames, notes and the corrections in transcripts that link to them.",
                        { count: facts },
                    )}
                </p>
            )}
            {becomes && (
                <p>
                    {i18n(
                        "The record was never a person: it becomes a thing of the same name. Its facts, nicknames, notes and corrections move along.",
                    )}
                </p>
            )}
            {(leaves || becomes) && usage && (
                <ul className="list-disc pl-4 text-foreground">
                    {usage.recordings > 0 && (
                        <li>
                            {i18n(
                                "No longer the speaker in {count, plural, one {# recording} other {# recordings}}",
                                { count: usage.recordings },
                            )}
                        </li>
                    )}
                    {usage.tasks > 0 && (
                        <li>
                            {i18n(
                                "{count, plural, one {# task stays, assigned to nobody} other {# tasks stay, assigned to nobody}}",
                                { count: usage.tasks },
                            )}
                        </li>
                    )}
                    {leaves && usage.names > 0 && (
                        <li>
                            {i18n(
                                "{count, plural, one {# other name is deleted} other {# other names are deleted}}",
                                { count: usage.names },
                            )}
                        </li>
                    )}
                    {leaves && usage.corrections > 0 && (
                        <li>
                            {i18n(
                                "{count, plural, one {# correction in transcripts is deleted} other {# corrections in transcripts are deleted}}",
                                { count: usage.corrections },
                            )}
                        </li>
                    )}
                </ul>
            )}
            {affected.length > 0 && (
                <div>
                    <p className="font-medium text-destructive">
                        {i18n("Deletes the facts such a thing cannot have:")}
                    </p>
                    <FactLines facts={affected} />
                </div>
            )}
            {restored.length > 0 && (
                <div>
                    <p className="font-medium text-foreground">
                        {i18n("An earlier value becomes current again:")}
                    </p>
                    <FactLines facts={restored} />
                </div>
            )}
            {(leaves || becomes) && !personal && (
                <p>
                    {leaves
                        ? i18n(
                              "Members' own facts, notes and nicknames about this person are deleted too, and the person goes from their private recordings and tasks.",
                          )
                        : i18n(
                              "Members' own facts, notes and nicknames move too; their facts that do not fit are deleted, and the record goes as a person from their private recordings and tasks.",
                          )}
                </p>
            )}
            {leaves && (
                <p>
                    {i18n(
                        "The name is not remembered, so Learn may suggest it again. What proposals said about this person is taken out of them.",
                    )}
                </p>
            )}
            {email?.from && (
                <p>{i18n("E-mail now: {email}", { email: email.from })}</p>
            )}
            {email?.account && (
                <p className="font-medium text-foreground">
                    {personal
                        ? i18n("Someone signs in here with this e-mail.")
                        : i18n(
                              "Someone signs in here with this e-mail: tasks assigned to this person become theirs, with access to those assigned directly.",
                          )}
                </p>
            )}
            {change.op === "remove_name" && (
                <p>
                    {change.name?.misheard
                        ? i18n(
                              "A form transcription misheard. Corrections already made in transcripts stay.",
                          )
                        : i18n(
                              "What is said under this name is no longer recognized. Corrections already made in transcripts stay.",
                          )}
                </p>
            )}
            {change.op === "revert_correction" && (
                <p>
                    {i18n(
                        "The transcript reads as it was heard there again, and the misheard form this correction taught is forgotten.",
                    )}
                </p>
            )}
            {correction && (
                <p>
                    <Link
                        href={itemDetailHref(correction.recording.id, {
                            view: correction.recording.view,
                        })}
                        className="text-primary hover:underline"
                    >
                        {correction.recording.title}
                    </Link>
                </p>
            )}
            {change.op === "revert_correction" && open && !correction && (
                <p>
                    {i18n(
                        "The correction is no longer there, or you cannot open its recording.",
                    )}
                </p>
            )}
        </div>
    );
}
