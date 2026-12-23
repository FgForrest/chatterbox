"use client";

import { ArrowRight } from "lucide-react";
import { useExtracted } from "next-intl";
import {
    FactEvidenceLinks,
    FactSideName,
} from "@/components/people/known-facts";
import type { ChangeView } from "@/lib/knowledge/change-proposals";
import type { RelationPageFact } from "@/lib/knowledge/fact-page";
import { useVocabularyLabels } from "@/lib/knowledge/vocabulary-labels";

/** One line on a proposed change to facts, a conflict or a suggested relation: what would be true. */
export function StatementSummary({ change }: { change: ChangeView }) {
    const i18n = useExtracted();
    const labels = useVocabularyLabels();
    const [first] = change.subjects;
    const relationName = (relation: { key: string; label: string }) =>
        labels.relation(relation.key, relation.label);
    if (change.op === "delete_facts") {
        return (
            <span className="font-medium">
                {change.subjects
                    .map((relation) =>
                        i18n(
                            "{relation}: {count, plural, one {# fact} other {# facts}}",
                            {
                                relation: relationName(relation),
                                count: relation.orgFacts,
                            },
                        ),
                    )
                    .join(", ")}
            </span>
        );
    }
    if (change.suggestion && first) {
        const { decision, relation } = change.suggestion;
        return (
            <span className="inline-flex flex-wrap items-center gap-1.5">
                <span className="font-medium">"{first.label}"</span>
                <ArrowRight
                    className="size-3.5 text-muted-foreground"
                    aria-hidden
                />
                <span>
                    {decision === "decline" && i18n("declined")}
                    {decision === "map" &&
                        relation &&
                        i18n("means {relation}", {
                            relation: relationName(relation),
                        })}
                    {decision === "create" &&
                        relation &&
                        i18n("new relation {relation}", {
                            relation: relation.label,
                        })}
                </span>
            </span>
        );
    }
    if (change.conflict) {
        const { heard, relation } = change.conflict;
        return (
            <span className="font-medium">
                {heard !== undefined && `"${heard}"`}
                {heard === undefined &&
                    relation &&
                    `${first?.label ?? ""}: ${relationName(relation)}`}
                {heard === undefined &&
                    !relation &&
                    change.subjects
                        .map((subject) => subject.label)
                        .filter(Boolean)
                        .join(", ")}
            </span>
        );
    }
    if (!change.fact) return null;
    return (
        <span className="inline-flex flex-wrap items-center gap-1.5">
            <span className="font-medium">
                {first?.label || i18n("a deleted record")}
            </span>
            <span className="text-muted-foreground">
                {relationName(change.fact.relation)}
            </span>
            <span className="font-medium">
                {change.fact.object?.text ?? i18n("a deleted value")}
            </span>
        </span>
    );
}

/** What applying such a change does to the facts there now. */
export function StatementImpact({ change }: { change: ChangeView }) {
    const i18n = useExtracted();
    const labels = useVocabularyLabels();
    const open = change.state === "open";
    const { conflict, suggestion } = change;
    const affected = change.affected ?? [];
    const restored = change.restored ?? [];
    const typeNames = (types: readonly { key: string; label: string }[]) =>
        types.map((type) => labels.entityType(type.key, type.label)).join(", ");
    function affectedTitle(): string {
        if (change.op === "add_fact") {
            return i18n(
                "The relation keeps one value. This one becomes an earlier value:",
            );
        }
        return change.op === "replace_fact"
            ? i18n("Deletes the fact as it is now, with its quotes:")
            : i18n("Deletes these facts, with their quotes:");
    }
    return (
        <div className="space-y-1 text-xs text-muted-foreground">
            {change.fact && (
                <p>
                    {i18n(
                        "Counts as entered by hand: no recording or mail is quoted for it.",
                    )}
                </p>
            )}
            {affected.length > 0 && (
                <div>
                    <p
                        className={
                            change.op === "add_fact"
                                ? ""
                                : "font-medium text-destructive"
                        }
                    >
                        {affectedTitle()}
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
            {conflict && conflict.options.length > 0 && (
                <>
                    <ul className="list-disc pl-4 text-foreground">
                        {conflict.options.map((option) => (
                            <li key={option.id}>
                                {option.label}{" "}
                                {option.stays && (
                                    <span className="font-medium text-primary">
                                        {i18n("stays")}
                                    </span>
                                )}
                            </li>
                        ))}
                    </ul>
                    <p>
                        {conflict.heard === undefined
                            ? i18n("The other values are kept as earlier ones.")
                            : i18n(
                                  "Corrections pointing at the others are deleted.",
                              )}
                    </p>
                </>
            )}
            {conflict && open && conflict.options.length === 0 && (
                <p>
                    {i18n(
                        "The conflict is no longer there or has changed since the proposal.",
                    )}
                </p>
            )}
            {suggestion && (
                <>
                    {suggestion.members > 0 && (
                        <p>
                            {i18n(
                                "Suggested by {count, plural, one {# member} other {# members}}.",
                                { count: suggestion.members },
                            )}
                        </p>
                    )}
                    {suggestion.decision === "create" && (
                        <p>
                            {suggestion.objectTypes.length === 0
                                ? i18n("new relation: {subjects} to text", {
                                      subjects: typeNames(
                                          suggestion.subjectTypes,
                                      ),
                                  })
                                : i18n(
                                      "new relation: {subjects} to {objects}",
                                      {
                                          subjects: typeNames(
                                              suggestion.subjectTypes,
                                          ),
                                          objects: typeNames(
                                              suggestion.objectTypes,
                                          ),
                                      },
                                  )}
                            {", "}
                            {suggestion.keepsOne
                                ? i18n("One value at a time")
                                : i18n("Many values")}
                        </p>
                    )}
                    <p>
                        {suggestion.decision === "decline"
                            ? i18n(
                                  "Members keep their own relations of this name.",
                              )
                            : i18n(
                                  "Members' own relations of this name use this one from now on. This cannot be undone.",
                              )}
                    </p>
                </>
            )}
        </div>
    );
}

/** Facts a change touches; those the viewer cannot open are only counted. */
export function FactLines({ facts }: { facts: (RelationPageFact | null)[] }) {
    const i18n = useExtracted();
    const labels = useVocabularyLabels();
    const hidden = facts.filter((fact) => fact === null).length;
    return (
        <ul className="mt-1 space-y-1 text-foreground">
            {facts
                .filter((fact) => fact !== null)
                .map((fact) => (
                    <li key={fact.id} className="rounded border px-2 py-1">
                        <span className="inline-flex flex-wrap items-center gap-1.5">
                            <FactSideName side={fact.subject} />
                            <span className="text-muted-foreground">
                                {labels.relation(
                                    fact.relation.key,
                                    fact.relation.label,
                                )}
                            </span>
                            <FactSideName side={fact.object} />
                        </span>
                        <FactEvidenceLinks evidence={fact.evidence} />
                    </li>
                ))}
            {hidden > 0 && (
                <li>
                    {i18n(
                        "{count, plural, one {# fact} other {# facts}} from recordings or mail you cannot open",
                        { count: hidden },
                    )}
                </li>
            )}
        </ul>
    );
}
