import { db } from "@/db";
import { openCareProblems } from "@/lib/knowledge/care";
import {
    type CorrectionView,
    isNameChange,
    type NameView,
    nameViews,
} from "@/lib/knowledge/change-proposal-names";
import {
    type FactValue,
    type RecordRef,
    refNames,
    refsOf,
    type StatementChange,
    statementEffects,
} from "@/lib/knowledge/change-proposal-statements";
import type { ChangeView, TypeLabel } from "@/lib/knowledge/change-proposals";
import {
    type FactSide,
    type RelationPageFact,
    readableOwnedFacts,
} from "@/lib/knowledge/fact-page";
import {
    readVocabularyProposalInbox,
    vocabularyVisibleTo,
} from "@/lib/knowledge/vocabulary";

/** A stored change to statements, to be read for a viewer. */
export interface StatementToView {
    change: StatementChange;
    /** The names of its relations when proposed. */
    labels: Record<string, string>;
    /** How many facts of each relation it was about when proposed. */
    orgFacts: Record<string, number>;
    open: boolean;
}

/** A new value of a relation, as a proposal states it. */
export interface StatedFact {
    relation: TypeLabel;
    /** Null when it is gone: a record deleted, or the text of an erased person's fact. */
    object: FactSide | null;
}

/** A conflict as it is now, and the option the proposal keeps. */
export interface ConflictView {
    /** Of corrections, the words heard. */
    heard?: string;
    relation?: TypeLabel;
    options: { id: string; label: string; stays: boolean }[];
}

/** What a proposal makes of a relation members suggested. */
export interface SuggestionView {
    decision: "decline" | "map" | "create";
    /** How many members suggested it. */
    members: number;
    /** The relation it means, or the new one. */
    relation?: TypeLabel;
    subjectTypes: TypeLabel[];
    /** None for a relation to text. */
    objectTypes: TypeLabel[];
    keepsOne: boolean;
}

/** The part of a change's view that says what it states or decides. */
export type StatementView = Pick<
    ChangeView,
    | "subjects"
    | "fact"
    | "affected"
    | "restored"
    | "conflict"
    | "suggestion"
    | "name"
    | "correction"
>;

export type { CorrectionView, NameView };

/**
 * Changes to statements as `viewerId` reads them: names and values as they
 * are now, a fact whose source they cannot open as null, and while a change
 * is open what applying it does to the facts there.
 */
export async function statementViews(
    viewerId: string,
    ownerId: string,
    statements: readonly StatementToView[],
): Promise<Map<StatementChange, StatementView>> {
    if (statements.length === 0) return new Map();
    const open = statements.filter((statement) => statement.open);
    const effects = await statementEffects(
        db,
        ownerId,
        open.map(({ change }) => change),
    );
    // Conflicts and suggestions are the Organization's; a member may not read them.
    const personal = ownerId === viewerId;
    const settles =
        !personal && open.some(({ change }) => change.op === "settle_conflict");
    const decides =
        !personal &&
        statements.some(({ change }) => change.op === "decide_suggestion");
    const [names, vocabulary, facts, problems, phrases, named] =
        await Promise.all([
            refNames(
                db,
                viewerId,
                statements.flatMap(({ change }) => refsOf(change)),
            ),
            vocabularyVisibleTo(viewerId),
            readableOwnedFacts(
                viewerId,
                ownerId,
                [...effects.values()].flatMap(({ affected, restored }) => [
                    ...affected,
                    ...restored,
                ]),
            ),
            settles ? openCareProblems(viewerId) : [],
            decides ? readVocabularyProposalInbox(db) : [],
            nameViews(
                db,
                viewerId,
                ownerId,
                open.map(({ change }) => change).filter(isNameChange),
            ),
        ]);
    const relationLabels = new Map(
        vocabulary.relationTypes.map(({ key, label }) => [key, label]),
    );
    const typeLabels = new Map(
        vocabulary.entityTypes.map(({ key, label }) => [key, label]),
    );
    const typesOf = (keys: readonly string[]): TypeLabel[] =>
        keys.map((key) => ({ key, label: typeLabels.get(key) ?? key }));
    const factsOf = (ids: readonly string[]): (RelationPageFact | null)[] =>
        ids.map((id) => facts.get(id) ?? null);
    const sideOf = (value: FactValue): FactSide | null => {
        if ("text" in value) {
            return value.text ? { kind: "literal", text: value.text } : null;
        }
        const name = names.get(value.id);
        return name === undefined
            ? null
            : { kind: value.kind, id: value.id, text: name };
    };
    const recordView = (ref: RecordRef, count: number) => ({
        key: ref.id,
        label: names.get(ref.id) ?? "",
        layer: names.has(ref.id) ? ("org" as const) : ("gone" as const),
        orgFacts: count,
    });

    const viewOf = ({
        change,
        labels,
        orgFacts,
        open: undecided,
    }: StatementToView): StatementView => {
        const relationOf = (key: string): TypeLabel => ({
            key,
            label: relationLabels.get(key) ?? labels[key] ?? key,
        });
        const effect = effects.get(change);
        const touched = undecided
            ? {
                  affected: factsOf(effect?.affected ?? []),
                  restored: factsOf(effect?.restored ?? []),
              }
            : {};
        switch (change.op) {
            case "add_name":
            case "remove_name":
            case "revert_correction":
                return {
                    subjects: change.target
                        ? [recordView(change.target, 0)]
                        : [],
                    ...(change.op === "revert_correction"
                        ? {}
                        : { name: { text: change.name } }),
                    ...named.get(change),
                };
            case "add_fact":
            case "replace_fact": {
                const count = change.op === "replace_fact" ? 1 : 0;
                return {
                    subjects: change.subject
                        ? [recordView(change.subject, count)]
                        : [],
                    fact: {
                        relation: relationOf(change.relation ?? ""),
                        object: sideOf(change.object),
                    },
                    ...touched,
                };
            }
            case "delete_facts":
                return {
                    subjects: Object.entries(orgFacts).map(([key, count]) => ({
                        key,
                        label: relationOf(key).label,
                        layer: "org",
                        orgFacts: count,
                    })),
                    ...touched,
                };
            case "settle_conflict": {
                const problem = undecided
                    ? problems.find(({ key }) => key === change.problem)
                    : undefined;
                return {
                    subjects: (change.records ?? []).map((ref) =>
                        recordView(ref, 0),
                    ),
                    conflict: {
                        ...(problem?.heard ? { heard: problem.heard } : {}),
                        ...(change.relation
                            ? { relation: relationOf(change.relation) }
                            : {}),
                        options: (problem?.options ?? []).map(
                            ({ id, label }) => ({
                                id,
                                label,
                                stays: id === change.keep,
                            }),
                        ),
                    },
                };
            }
            case "decide_suggestion": {
                const { decision } = change;
                const phrase = phrases.find(
                    ({ id }) => id === change.suggestion,
                );
                const made = decision.action === "create" ? decision : null;
                let relation: TypeLabel | undefined;
                if (decision.action === "map") {
                    relation = relationOf(decision.relation);
                } else if (decision.action === "create") {
                    relation = { key: "", label: decision.label };
                }
                return {
                    subjects: [
                        {
                            key: change.suggestion,
                            label: phrase?.phrase ?? "",
                            layer: phrase ? "org" : "gone",
                            orgFacts: 0,
                        },
                    ],
                    suggestion: {
                        decision: decision.action,
                        members: phrase?.count ?? 0,
                        ...(relation ? { relation } : {}),
                        subjectTypes: typesOf(made?.subjectTypes ?? []),
                        objectTypes: typesOf(made?.objectTypes ?? []),
                        keepsOne: made?.cardinality === "one",
                    },
                };
            }
        }
    };
    return new Map(
        statements.map((statement) => [statement.change, viewOf(statement)]),
    );
}
