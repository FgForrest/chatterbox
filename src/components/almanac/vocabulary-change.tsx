"use client";

import { ArrowRight } from "lucide-react";
import Link from "next/link";
import { useExtracted, useFormatter } from "next-intl";
import { useAdditionNames } from "@/components/almanac/share-additions-list";
import { FactLines } from "@/components/almanac/statement-change";
import { itemDetailHref } from "@/lib/item-detail";
import type { ChangeView, ShapeView } from "@/lib/knowledge/change-proposals";
import { useVocabularyLabels } from "@/lib/knowledge/vocabulary-labels";

/** Changes that make something, give a relation another shape, or put right what the Organization alone has, shown here. */
export const VOCABULARY_CHANGE_OPS: ReadonlySet<ChangeView["op"]> = new Set<
    ChangeView["op"]
>([
    "create_relation",
    "create_type",
    "create_thing",
    "reshape_relation",
    "allow_rejected",
    "undo_share_additions",
]);

/** One line on such a change. */
export function VocabularyChangeSummary({ change }: { change: ChangeView }) {
    const i18n = useExtracted();
    const labels = useVocabularyLabels();
    const open = change.state === "open";
    const [subject] = change.subjects;
    if (change.op === "undo_share_additions") {
        const item = change.share?.item;
        return (
            <span className="font-medium">
                {item
                    ? item.title
                    : i18n(
                          "{count, plural, one {# addition} other {# additions}} from a share",
                          { count: change.share?.removed ?? 0 },
                      )}
            </span>
        );
    }
    if (change.into) {
        const { label, type } = change.into;
        return (
            <span className="font-medium">
                {type
                    ? i18n("{name} ({type})", {
                          name: label,
                          type: labels.entityType(type.key, type.label),
                      })
                    : label}
            </span>
        );
    }
    if (!subject) return null;
    return (
        <span className="font-medium">
            {change.op === "reshape_relation"
                ? labels.relation(subject.key, subject.label)
                : subject.label}
            {open && subject.layer === "gone" && (
                <span className="ml-1 text-xs font-normal text-muted-foreground">
                    {i18n("(no longer exists)")}
                </span>
            )}
        </span>
    );
}

/** What applying such a change does. */
export function VocabularyChangeImpact({
    change,
    personal,
}: {
    change: ChangeView;
    personal: boolean;
}) {
    const i18n = useExtracted();
    const labels = useVocabularyLabels();
    function shapeLine(shape: ShapeView): string {
        const names = (types: ShapeView["subjectTypes"]) =>
            types
                .map((type) => labels.entityType(type.key, type.label))
                .join(", ");
        const subjects = names(shape.subjectTypes);
        const objects =
            shape.objectTypes.length > 0
                ? names(shape.objectTypes)
                : i18n("text");
        return shape.cardinality === "one"
            ? i18n("{subjects} to {objects}, one value at a time", {
                  subjects,
                  objects,
              })
            : i18n("{subjects} to {objects}, several values", {
                  subjects,
                  objects,
              });
    }
    switch (change.op) {
        case "create_relation":
            return change.into ? (
                <p className="text-xs text-muted-foreground">
                    {shapeLine({
                        subjectTypes: change.into.subjectTypes,
                        objectTypes: change.into.objectTypes,
                        cardinality: change.cardinality ?? "many",
                    })}
                </p>
            ) : null;
        case "create_thing":
            return change.description ? (
                <p className="whitespace-pre-wrap text-xs">
                    {change.description}
                </p>
            ) : null;
        case "allow_rejected":
            return (
                <p className="text-xs text-muted-foreground">
                    {i18n(
                        "Learn and sharing may add a thing of this name to the Organization again. The thing that was deleted does not come back.",
                    )}
                </p>
            );
        case "reshape_relation":
            return (
                <div className="space-y-1 text-xs text-muted-foreground">
                    {change.reshape && (
                        <p className="inline-flex flex-wrap items-center gap-1.5">
                            {change.reshape.from && (
                                <>
                                    <span>
                                        {shapeLine(change.reshape.from)}
                                    </span>
                                    <ArrowRight
                                        className="size-3.5"
                                        aria-label={i18n("changes to")}
                                    />
                                </>
                            )}
                            <span className="text-foreground">
                                {shapeLine(change.reshape.to)}
                            </span>
                        </p>
                    )}
                    <ReshapedFacts change={change} />
                    {!personal && (
                        <p>
                            {i18n(
                                "Members' own facts that do not fit are deleted too, and where the relation keeps one value now, their older ones become earlier values.",
                            )}
                        </p>
                    )}
                </div>
            );
        case "undo_share_additions":
            return <ShareUndoImpact change={change} />;
        default:
            return null;
    }
}

function ReshapedFacts({ change }: { change: ChangeView }) {
    const i18n = useExtracted();
    const affected = change.affected ?? [];
    const restored = change.restored ?? [];
    return (
        <>
            {affected.length > 0 && (
                <div>
                    <p className="font-medium text-destructive">
                        {i18n("Deletes the facts it has no place for:")}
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
        </>
    );
}

function ShareUndoImpact({ change }: { change: ChangeView }) {
    const i18n = useExtracted();
    const format = useFormatter();
    const names = useAdditionNames();
    const { share } = change;
    if (!share) return null;
    const additions = share.additions ?? [];
    const more = share.removed - additions.length;
    return (
        <div className="space-y-1 text-xs text-muted-foreground">
            {share.sharedAt && (
                <p>
                    {i18n("Shared by {name}, {date}", {
                        name: share.sharer ?? i18n("Member"),
                        date: format.dateTime(new Date(share.sharedAt), {
                            dateStyle: "medium",
                        }),
                    })}
                    {share.item && (
                        <>
                            {" "}
                            <Link
                                href={itemDetailHref(share.item.id, {
                                    view: "org",
                                })}
                                className="text-primary hover:underline"
                            >
                                {i18n("Open")}
                            </Link>
                        </>
                    )}
                </p>
            )}
            {additions.length > 0 && (
                <div>
                    <p className="font-medium text-destructive">
                        {i18n("Removes from the Organization Almanac:")}
                    </p>
                    <ul className="list-disc pl-4 text-foreground">
                        {additions.map((addition, index) => (
                            // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list whose labels may repeat
                            <li key={index}>
                                {names.kind(addition.kind)}:{" "}
                                {names.label(addition)}
                            </li>
                        ))}
                    </ul>
                    {more > 0 && (
                        <p>
                            {i18n(
                                "{count, plural, one {and # more} other {and # more}}",
                                { count: more },
                            )}
                        </p>
                    )}
                </div>
            )}
            {(share.kept ?? []).map(({ reason, count }) => (
                <p key={reason}>
                    {i18n("{reason} ({count, number})", {
                        reason: names.reason(reason),
                        count,
                    })}
                </p>
            ))}
            <p>{i18n("The item stays shared.")}</p>
        </div>
    );
}
