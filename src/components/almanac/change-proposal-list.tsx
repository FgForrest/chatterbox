"use client";

import { ArrowRight } from "lucide-react";
import { useRouter } from "next/navigation";
import { useExtracted, useFormatter } from "next-intl";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
    PERSON_CHANGE_OPS,
    PersonChangeImpact,
    PersonChangeSummary,
} from "@/components/almanac/person-change";
import {
    StatementImpact,
    StatementSummary,
} from "@/components/almanac/statement-change";
import {
    VOCABULARY_CHANGE_OPS,
    VocabularyChangeImpact,
    VocabularyChangeSummary,
} from "@/components/almanac/vocabulary-change";
import { useConfirm } from "@/components/confirm-dialog";
import { announceLearnReviewsChanged } from "@/components/learn/review-events";
import {
    FactEvidenceLinks,
    FactSideName,
} from "@/components/people/known-facts";
import { Button } from "@/components/ui/button";
import { getApiErrorMessage } from "@/lib/api-errors";
import { isHarmlessChange } from "@/lib/knowledge/change-consent";
import type {
    ChangeOutcome,
    ChangeSubjectView,
    ChangeView,
    KeptFact,
    ProposalView,
} from "@/lib/knowledge/change-proposals";
import type { RelationPageFact } from "@/lib/knowledge/fact-page";
import { useVocabularyLabels } from "@/lib/knowledge/vocabulary-labels";

const GROUP_ORDER: readonly ChangeView["op"][] = [
    "settle_conflict",
    "add_fact",
    "replace_fact",
    "delete_facts",
    "merge_records",
    "not_duplicates",
    "update_record",
    "set_email",
    "add_name",
    "remove_name",
    "revert_correction",
    "person_to_thing",
    "delete_person",
    "reject_record",
    "allow_rejected",
    "undo_share_additions",
    "create_thing",
    "merge_types",
    "rename_type",
    "keep_type",
    "create_type",
    "merge_relations",
    "reshape_relation",
    "reject_relation",
    "rename_relation",
    "keep_relation",
    "create_relation",
    "decide_suggestion",
    "unknown",
];

/**
 * Proposals a person's agent sent, for them to apply or decline change by
 * change: to the Organization's Almanac in Care, or (`personal`) to their own
 * in Review.
 */
export function ChangeProposalList({
    proposals,
    personal = false,
    focus,
}: {
    proposals: ProposalView[];
    personal?: boolean;
    focus?: string | null;
}) {
    return (
        <div className="space-y-4">
            {proposals.map((proposal) => (
                <ProposalCard
                    key={proposal.id}
                    proposal={proposal}
                    personal={personal}
                    focused={proposal.id === focus}
                />
            ))}
        </div>
    );
}

function ProposalCard({
    proposal: initial,
    personal,
    focused,
}: {
    proposal: ProposalView;
    personal: boolean;
    focused: boolean;
}) {
    const i18n = useExtracted();
    const format = useFormatter();
    const router = useRouter();
    const confirm = useConfirm();
    const [proposal, setProposal] = useState(initial);
    useEffect(() => setProposal(initial), [initial]);
    const open = proposal.changes.filter((change) => change.state === "open");
    const [selected, setSelected] = useState<Set<number>>(
        () =>
            new Set(
                open
                    .filter((change) => isHarmlessChange(change.op))
                    .map((change) => change.index),
            ),
    );
    const [busy, setBusy] = useState(false);
    const card = useRef<HTMLElement>(null);
    useEffect(() => {
        if (focused) card.current?.scrollIntoView({ block: "start" });
    }, [focused]);

    const chosen = open.filter((change) => selected.has(change.index));
    const applicable = chosen.filter((change) => change.op !== "unknown");
    function toggle(index: number) {
        setSelected((current) => {
            const next = new Set(current);
            if (!next.delete(index)) next.add(index);
            return next;
        });
    }

    async function decide(decision: "apply" | "decline") {
        const changes = decision === "apply" ? applicable : chosen;
        if (changes.length === 0 || busy) return;
        const deletions = [
            chosen.some((change) => change.op === "reject_relation") &&
                (personal
                    ? i18n("Deleting a relation deletes its facts.")
                    : i18n(
                          "Rejecting a relation deletes its facts, members' facts included.",
                      )),
            chosen.some((change) => change.op === "reject_record") &&
                (personal
                    ? i18n(
                          "Deleting a thing deletes all facts, nicknames and corrections about it too.",
                      )
                    : i18n(
                          "Rejecting a thing deletes it with all facts, notes, nicknames and corrections about it, members' included.",
                      )),
            chosen.some((change) => change.op === "delete_person") &&
                (personal
                    ? i18n(
                          "Deleting a person deletes all facts, notes, nicknames and corrections about them.",
                      )
                    : i18n(
                          "Deleting a person deletes all facts, notes, nicknames and corrections about them, members' included.",
                      )),
            chosen.some((change) => change.op === "person_to_thing") &&
                i18n(
                    "What becomes a thing is no longer a speaker and has no tasks or e-mail.",
                ),
            chosen.some((change) => change.email?.account && !personal) &&
                i18n(
                    "Whoever signs in with a new e-mail gets the tasks assigned to that person.",
                ),
            chosen.some((change) => change.op === "reshape_relation") &&
                (personal
                    ? i18n(
                          "Facts a relation's new shape has no place for are deleted.",
                      )
                    : i18n(
                          "Facts a relation's new shape has no place for are deleted, members' included.",
                      )),
            chosen.some((change) => change.op === "undo_share_additions") &&
                i18n("What a share added is removed; the item stays shared."),
            chosen.some((change) => change.op === "revert_correction") &&
                i18n("Corrections taken back are deleted."),
            chosen.some(
                (change) =>
                    change.op === "delete_facts" ||
                    change.op === "replace_fact",
            ) &&
                i18n(
                    "Facts deleted or corrected go with the quotes that supported them.",
                ),
            chosen.some(
                (change) =>
                    change.op === "settle_conflict" &&
                    change.conflict?.heard !== undefined,
            ) &&
                i18n(
                    "Corrections pointing at someone or something else are deleted.",
                ),
            chosen.some(
                (change) =>
                    change.suggestion !== undefined &&
                    change.suggestion.decision !== "decline",
            ) &&
                i18n(
                    "Members' own relations of a suggested name turn into the Organization's.",
                ),
        ].filter((sentence) => sentence !== false);
        if (
            decision === "apply" &&
            deletions.length > 0 &&
            !(await confirm({
                title: i18n(
                    "Apply {count, plural, one {# change} other {# changes}}?",
                    { count: changes.length },
                ),
                description: [
                    ...deletions,
                    i18n("This cannot be undone."),
                ].join(" "),
                confirmLabel: i18n("Apply"),
                destructive: true,
                onConfirm: () => {},
            }))
        )
            return;
        setBusy(true);
        try {
            const response = await fetch(
                `/api/knowledge/change-proposals/${encodeURIComponent(proposal.id)}`,
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        decision,
                        changes: changes.map((change) => change.index),
                    }),
                },
            );
            if (!response.ok)
                throw new Error(
                    await getApiErrorMessage(
                        response,
                        i18n(
                            "Could not decide these changes. Reload and try again.",
                        ),
                    ),
                );
            const { decided } = (await response.json()) as {
                decided: { index: number; outcome: ChangeOutcome }[];
            };
            const byIndex = new Map(
                decided.map(({ index, outcome }) => [index, outcome]),
            );
            setProposal((current) => ({
                ...current,
                changes: current.changes.map((change) => {
                    const outcome = byIndex.get(change.index);
                    return outcome
                        ? {
                              ...change,
                              state: outcome.state,
                              staleReason: outcome.reason ?? null,
                              decidedAt: outcome.at,
                          }
                        : change;
                }),
            }));
            const count = (state: ChangeOutcome["state"]) =>
                decided.filter(({ outcome }) => outcome.state === state).length;
            const applied = count("applied");
            const declined = count("declined");
            const stale = count("stale");
            if (applied > 0)
                toast.success(
                    i18n(
                        "{count, plural, one {# change applied} other {# changes applied}}.",
                        { count: applied },
                    ),
                );
            if (declined > 0)
                toast.success(
                    i18n(
                        "{count, plural, one {# change declined} other {# changes declined}}.",
                        { count: declined },
                    ),
                );
            if (stale > 0)
                toast.warning(
                    i18n(
                        "{count, plural, one {# change was out of date and not applied} other {# changes were out of date and not applied}}.",
                        { count: stale },
                    ),
                );
            if (personal) announceLearnReviewsChanged();
            router.refresh();
        } catch (error) {
            toast.error(
                error instanceof Error && error.message
                    ? error.message
                    : i18n(
                          "Could not decide these changes. Reload and try again.",
                      ),
            );
            // Changes decided before the failure show as decided.
            router.refresh();
        } finally {
            setBusy(false);
        }
    }

    const created = format.dateTime(new Date(proposal.createdAt), {
        dateStyle: "medium",
        timeStyle: "short",
    });
    function byline(): string {
        if (!proposal.authorName) {
            return i18n("Proposed by an agent, {date}", { date: created });
        }
        if (!proposal.clientId) {
            return i18n("Proposed by {author}'s agent, {date}", {
                author: proposal.authorName,
                date: created,
            });
        }
        return i18n("Proposed by {author}'s agent ({client}), {date}", {
            author: proposal.authorName,
            client: proposal.clientId,
            date: created,
        });
    }
    function groupTitle(op: ChangeView["op"]): string {
        switch (op) {
            case "merge_relations":
                return i18n("Merge relations");
            case "reject_relation":
                return i18n("Delete relations");
            case "rename_relation":
                return i18n("Rename relations");
            case "keep_relation":
                return i18n("Keep relations");
            case "merge_types":
                return i18n("Merge types of things");
            case "rename_type":
                return i18n("Rename types of things");
            case "keep_type":
                return i18n("Keep types of things");
            case "merge_records":
                return i18n("Merge people and things");
            case "not_duplicates":
                return i18n("Not duplicates");
            case "update_record":
                return i18n("Edit people and things");
            case "reject_record":
                return personal
                    ? i18n("Delete things")
                    : i18n("Reject things for good");
            case "delete_person":
                return i18n("Delete people");
            case "person_to_thing":
                return i18n("Not people but things");
            case "set_email":
                return i18n("Change e-mails");
            case "add_name":
                return i18n("Add nicknames");
            case "remove_name":
                return i18n("Remove other names");
            case "revert_correction":
                return i18n("Take back corrections in transcripts");
            case "add_fact":
                return i18n("Add facts");
            case "replace_fact":
                return i18n("Correct facts");
            case "delete_facts":
                return i18n("Delete facts");
            case "settle_conflict":
                return i18n("Settle conflicts");
            case "decide_suggestion":
                return i18n("Relations members suggested");
            case "create_relation":
                return i18n("New relations");
            case "create_type":
                return i18n("New types of things");
            case "create_thing":
                return i18n("New things");
            case "reshape_relation":
                return i18n("Change what relations relate");
            case "allow_rejected":
                return i18n("Allow rejected things again");
            case "undo_share_additions":
                return i18n("Take back what shares added");
            case "unknown":
                return i18n("Changes this version does not know");
        }
    }
    return (
        <article
            ref={card}
            id={`proposal-${proposal.id}`}
            className={`space-y-4 rounded-lg border bg-card p-4 ${focused ? "ring-2 ring-primary/40" : ""}`}
        >
            <header className="space-y-1">
                <h2 className="text-sm font-semibold">{proposal.title}</h2>
                <p className="text-xs text-muted-foreground">{byline()}</p>
                {open.length > 0 && (
                    <p className="text-xs text-muted-foreground">
                        {personal
                            ? i18n("Only you see this proposal.")
                            : i18n(
                                  "Only you see this proposal. Other curators see its changes once you apply them.",
                              )}
                    </p>
                )}
            </header>
            {GROUP_ORDER.map((op) => {
                const changes = proposal.changes.filter(
                    (change) => change.op === op,
                );
                if (changes.length === 0) return null;
                return (
                    <section key={op} className="space-y-2">
                        <h3 className="text-xs font-medium text-muted-foreground">
                            {groupTitle(op)}
                        </h3>
                        <ul className="space-y-2">
                            {changes.map((change) => (
                                <ChangeRow
                                    key={change.index}
                                    proposalId={proposal.id}
                                    personal={personal}
                                    change={change}
                                    checked={selected.has(change.index)}
                                    onToggle={() => toggle(change.index)}
                                />
                            ))}
                        </ul>
                    </section>
                );
            })}
            {open.length > 0 && (
                <footer className="flex flex-wrap gap-2 border-t pt-3">
                    <Button
                        size="sm"
                        disabled={busy || applicable.length === 0}
                        onClick={() => void decide("apply")}
                    >
                        {i18n("Apply selected ({count, number})", {
                            count: applicable.length,
                        })}
                    </Button>
                    <Button
                        size="sm"
                        variant="outline"
                        disabled={busy || chosen.length === 0}
                        onClick={() => void decide("decline")}
                    >
                        {i18n("Decline selected ({count, number})", {
                            count: chosen.length,
                        })}
                    </Button>
                    {chosen.length < open.length && (
                        <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            onClick={() =>
                                setSelected(
                                    new Set(open.map((change) => change.index)),
                                )
                            }
                        >
                            {i18n("Select all ({count, number})", {
                                count: open.length,
                            })}
                        </Button>
                    )}
                </footer>
            )}
        </article>
    );
}

function ChangeRow({
    proposalId,
    personal,
    change,
    checked,
    onToggle,
}: {
    proposalId: string;
    personal: boolean;
    change: ChangeView;
    checked: boolean;
    onToggle: () => void;
}) {
    const i18n = useExtracted();
    const format = useFormatter();
    const labels = useVocabularyLabels();
    const open = change.state === "open";
    const relationName = (relation: { key: string; label: string }) =>
        labels.relation(relation.key, relation.label);
    const typeName = (type: { key: string; label: string }) =>
        labels.entityType(type.key, type.label);
    const typeNames = (types: readonly { key: string; label: string }[]) =>
        types.map(typeName).join(", ");
    const orgFacts = change.subjects.reduce(
        (sum, subject) => sum + subject.orgFacts,
        0,
    );
    const inputId = `change-${proposalId}-${change.index}`;

    const [first] = change.subjects;
    function recordName(subject: ChangeSubjectView): ReactNode {
        return (
            <SubjectName
                label={
                    subject.type
                        ? i18n("{name} ({type})", {
                              name: subject.label,
                              type: typeName(subject.type),
                          })
                        : subject.label
                }
                gone={subject.layer === "gone" && open}
            />
        );
    }
    function keptLine(kept: KeptFact): string {
        const hidden = i18n("a value you cannot open");
        const relation = kept.relation ? relationName(kept.relation) : "";
        if (kept.value === undefined) {
            return i18n("{relation}: one value was chosen to stay.", {
                relation,
            });
        }
        return i18n("{relation}: {value} stays; kept as earlier: {replaced}.", {
            relation,
            value: kept.value ?? hidden,
            replaced: (kept.replaced ?? [])
                .map((value) => value ?? hidden)
                .join(", "),
        });
    }
    function mergeLine(
        nameOf: (subject: ChangeSubjectView) => ReactNode,
        into: ReactNode,
    ): ReactNode {
        return (
            <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-1">
                {change.subjects.map((subject, position) => (
                    <span key={subject.key}>
                        {nameOf(subject)}
                        {position < change.subjects.length - 1 && ","}
                    </span>
                ))}
                <ArrowRight
                    className="size-3.5 text-muted-foreground"
                    aria-label={i18n("into")}
                />
                {into}
            </span>
        );
    }

    let summary: ReactNode;
    let impact: ReactNode = null;
    if (
        change.op === "add_fact" ||
        change.op === "replace_fact" ||
        change.op === "delete_facts" ||
        change.op === "settle_conflict" ||
        change.op === "decide_suggestion"
    ) {
        summary = <StatementSummary change={change} />;
        impact = <StatementImpact change={change} />;
    } else if (PERSON_CHANGE_OPS.has(change.op)) {
        summary = <PersonChangeSummary change={change} />;
        impact = <PersonChangeImpact change={change} personal={personal} />;
    } else if (VOCABULARY_CHANGE_OPS.has(change.op)) {
        summary = <VocabularyChangeSummary change={change} />;
        impact = <VocabularyChangeImpact change={change} personal={personal} />;
    } else if (change.op === "merge_records" && change.into) {
        summary = mergeLine(
            recordName,
            recordName({
                key: change.into.key ?? "",
                label: change.into.label,
                type: change.into.type,
                layer: change.into.layer === "gone" ? "gone" : "org",
                orgFacts: 0,
            }),
        );
        impact = (
            <div className="space-y-1 text-xs text-muted-foreground">
                {change.label && (
                    <p>
                        {i18n("It will be called {name}.", {
                            name: change.label,
                        })}
                    </p>
                )}
                <p>
                    {personal
                        ? i18n(
                              "Moves {count, plural, =0 {no facts} one {# fact} other {# facts}}. Other names, recordings, mail and notes move too. This cannot be undone.",
                              { count: orgFacts },
                          )
                        : i18n(
                              "Moves {count, plural, =0 {no facts} one {# fact} other {# facts}} of the Organization. Other names, recordings, mail and members' own facts and notes move too. This cannot be undone.",
                              { count: orgFacts },
                          )}
                </p>
                {change.recordKind === "person" && (
                    <p className="font-medium text-foreground">
                        {i18n(
                            "Tasks assigned to the merged people move as well, and with them the access to tasks assigned directly. Merge only records of the same person.",
                        )}
                    </p>
                )}
                {change.kept && change.kept.length > 0 && (
                    <div>
                        <p>{i18n("The records disagree:")}</p>
                        <ul className="list-disc pl-4 text-foreground">
                            {change.kept.map((kept) => (
                                <li key={kept.factId}>{keptLine(kept)}</li>
                            ))}
                        </ul>
                    </div>
                )}
            </div>
        );
    } else if (change.op === "not_duplicates") {
        summary = (
            <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-1">
                {change.subjects.map((subject, position) => (
                    <span key={subject.key}>
                        {recordName(subject)}
                        {position < change.subjects.length - 1 && ","}
                    </span>
                ))}
            </span>
        );
        impact = (
            <p className="text-xs text-muted-foreground">
                {i18n(
                    "Both stay, and Organization care no longer offers them as duplicates.",
                )}
            </p>
        );
    } else if (change.op === "update_record") {
        const { name, description, type } = change.update ?? {};
        summary = first && recordName(first);
        impact = (
            <div className="space-y-1 text-xs">
                {name && <p>{i18n("New name: {name}", { name: name.to })}</p>}
                {type && (
                    <p>
                        {i18n("New type: {type}", { type: typeName(type.to) })}
                    </p>
                )}
                {description && (
                    <p className="whitespace-pre-wrap">
                        {description.to
                            ? i18n("New description: {description}", {
                                  description: description.to,
                              })
                            : i18n("The description is removed.")}
                    </p>
                )}
                {description?.from && (
                    <p className="whitespace-pre-wrap text-muted-foreground">
                        {i18n("Description now: {description}", {
                            description: description.from,
                        })}
                    </p>
                )}
            </div>
        );
    } else if (change.op === "reject_record") {
        summary = first && recordName(first);
        impact = (
            <div className="space-y-1 text-xs text-muted-foreground">
                <p className={open ? "font-medium text-destructive" : ""}>
                    {personal
                        ? i18n(
                              "Deletes the thing and {count, plural, =0 {no facts} one {# fact} other {# facts}} about it, earlier values included, with its nicknames and the corrections in transcripts that link to it.",
                              { count: orgFacts },
                          )
                        : i18n(
                              "Deletes the thing and {count, plural, =0 {no facts} one {# fact} other {# facts}} of the Organization, earlier values included. Members' facts and notes about it, its nicknames and the corrections in transcripts that link to it are deleted too.",
                              { count: orgFacts },
                          )}
                </p>
                <p>
                    {personal
                        ? i18n(
                              "Its name is not remembered, so Learn may suggest it again.",
                          )
                        : i18n(
                              "Its name is remembered: neither Learn nor sharing adds it to the Organization again, until a curator allows it in Organization care. Things members keep for themselves stay.",
                          )}
                </p>
                {!personal &&
                    change.alsoNamed &&
                    change.alsoNamed.length > 0 && (
                        <p>
                            {i18n("So are the names merged into it: {names}.", {
                                names: change.alsoNamed.join(", "),
                            })}
                        </p>
                    )}
            </div>
        );
    } else if (change.op === "merge_types" && change.into) {
        summary = mergeLine(
            (subject) => (
                <SubjectName
                    label={typeName(subject)}
                    gone={subject.layer === "gone" && open}
                />
            ),
            <SubjectName
                label={typeName({
                    key: change.into.key ?? "",
                    label: change.into.label,
                })}
                gone={change.into.layer === "gone" && open}
            />,
        );
        impact = (
            <div className="space-y-1 text-xs text-muted-foreground">
                <p>
                    {i18n(
                        "Moves {count, plural, =0 {no things} one {# thing} other {# things}} of the Organization. Members' things of these types move too, and an account's things of the same name are joined into one. This cannot be undone.",
                        { count: orgFacts },
                    )}
                </p>
                {(change.joined ?? 0) > 0 && (
                    <p className="font-medium text-foreground">
                        {i18n(
                            "Joins {count, plural, one {# thing} other {# things}} of the Organization into another of the same name.",
                            { count: change.joined ?? 0 },
                        )}
                    </p>
                )}
            </div>
        );
    } else if (change.op === "rename_type" || change.op === "keep_type") {
        summary = first && (
            <span className="inline-flex flex-wrap items-center gap-1.5">
                <SubjectName
                    label={typeName(first)}
                    gone={first.layer === "gone" && open}
                />
                {change.op === "rename_type" && (
                    <>
                        <ArrowRight
                            className="size-3.5 text-muted-foreground"
                            aria-label={i18n("renamed to")}
                        />
                        <span className="font-medium">{change.label}</span>
                    </>
                )}
            </span>
        );
        impact = change.op === "keep_type" && (
            <p className="text-xs text-muted-foreground">
                {i18n("Stays as it is, no longer marked as from a share.")}
            </p>
        );
    } else if (change.op === "merge_relations" && change.into) {
        const into = change.into;
        summary = mergeLine(
            (relation) => (
                <SubjectName
                    label={relationName(relation)}
                    gone={relation.layer === "gone" && open}
                />
            ),
            <>
                <SubjectName
                    label={relationName({
                        key: into.key ?? "",
                        label: into.label,
                    })}
                    gone={into.layer === "gone" && open}
                />
                {into.layer === "new" && (
                    <span className="text-xs text-muted-foreground">
                        {into.objectKind === "literal"
                            ? i18n("new relation: {subjects} to text", {
                                  subjects: typeNames(into.subjectTypes),
                              })
                            : i18n("new relation: {subjects} to {objects}", {
                                  subjects: typeNames(into.subjectTypes),
                                  objects: typeNames(into.objectTypes),
                              })}
                    </span>
                )}
            </>,
        );
        impact = (
            <p className="text-xs text-muted-foreground">
                {i18n(
                    "Moves {count, plural, =0 {no facts} one {# fact} other {# facts}} of the Organization. Nothing is lost: members' facts with these relations move too and keep the old name as their original wording; facts that say the same are combined.",
                    { count: orgFacts },
                )}
            </p>
        );
    } else if (change.op === "reject_relation") {
        const relation = change.subjects[0];
        summary = relation && (
            <SubjectName
                label={relationName(relation)}
                gone={relation.layer === "gone" && open}
            />
        );
        impact = (
            <p
                className={`text-xs ${open ? "font-medium text-destructive" : "text-muted-foreground"}`}
            >
                {personal
                    ? i18n(
                          "Deletes the relation and {count, plural, =0 {no facts} one {# fact} other {# facts}} with it.",
                          { count: orgFacts },
                      )
                    : i18n(
                          "Deletes the relation and {count, plural, =0 {no facts} one {# fact} other {# facts}} of the Organization. Members' facts with it are deleted too; a member whose own relation was adopted as this one gets it back, with their facts.",
                          { count: orgFacts },
                      )}
            </p>
        );
    } else if (change.op === "unknown") {
        summary = i18n(
            "A newer version stored this change. Here you can only decline it.",
        );
    } else if (change.op === "rename_relation") {
        const relation = change.subjects[0];
        summary = relation && (
            <span className="inline-flex flex-wrap items-center gap-1.5">
                <SubjectName
                    label={relationName(relation)}
                    gone={relation.layer === "gone" && open}
                />
                <ArrowRight
                    className="size-3.5 text-muted-foreground"
                    aria-label={i18n("renamed to")}
                />
                <span className="font-medium">{change.label}</span>
            </span>
        );
    } else {
        const relation = change.subjects[0];
        summary = relation && (
            <SubjectName
                label={relationName(relation)}
                gone={relation.layer === "gone" && open}
            />
        );
        impact = (
            <p className="text-xs text-muted-foreground">
                {i18n("Stays as it is, no longer marked as from a share.")}
            </p>
        );
    }

    // The facts a curator may want to see first. Those of the record merged
    // into show only where one of them may be the value that stays or goes.
    const unfolded: { key: string; label: string }[] =
        change.op === "merge_relations" ||
        change.op === "reject_relation" ||
        change.op === "reshape_relation" ||
        change.op === "reject_record" ||
        change.op === "delete_person" ||
        change.op === "person_to_thing" ||
        change.op === "merge_records"
            ? change.subjects.filter(
                  (subject) => subject.layer !== "gone" && subject.orgFacts > 0,
              )
            : [];
    if (change.into?.key && (change.kept?.length ?? 0) > 0) {
        unfolded.push({ key: change.into.key, label: change.into.label });
    }

    const date = change.decidedAt
        ? format.dateTime(new Date(change.decidedAt), { dateStyle: "medium" })
        : "";
    function decision(): string {
        if (change.state === "applied") {
            return change.decidedBy
                ? i18n("Applied by {name}, {date}", {
                      name: change.decidedBy,
                      date,
                  })
                : i18n("Applied, {date}", { date });
        }
        if (change.state === "declined") {
            return change.decidedBy
                ? i18n("Declined by {name}, {date}", {
                      name: change.decidedBy,
                      date,
                  })
                : i18n("Declined, {date}", { date });
        }
        switch (change.staleReason) {
            case "restored":
                return i18n(
                    "Not applied: it came back from a backup undecided.",
                );
            case "conflict":
                return i18n(
                    "Not applied: it no longer fits the Almanac (a name is taken or something it needs is gone).",
                );
            default:
                return i18n(
                    "Not applied: what it is about changed since the proposal.",
                );
        }
    }
    return (
        <li className="flex gap-3 rounded-md border px-3 py-2 text-sm">
            {open ? (
                <input
                    id={inputId}
                    type="checkbox"
                    className="mt-1 size-4 shrink-0 accent-primary"
                    checked={checked}
                    onChange={onToggle}
                />
            ) : (
                <span className="mt-1 size-4 shrink-0" />
            )}
            <div className="min-w-0 flex-1 space-y-1">
                <label htmlFor={open ? inputId : undefined} className="block">
                    {summary}
                </label>
                {impact}
                {change.reason && (
                    <p className="text-xs">
                        {i18n("Agent's reason: {reason}", {
                            reason: change.reason,
                        })}
                    </p>
                )}
                {!open && (
                    <p className="text-xs text-muted-foreground">
                        {decision()}
                        {change.decidedVia && change.state !== "stale" && (
                            <>
                                {" "}
                                {i18n("Through an agent ({client}).", {
                                    client: change.decidedVia,
                                })}
                            </>
                        )}
                    </p>
                )}
                {open &&
                    unfolded.map((subject) => (
                        <SubjectFacts
                            key={subject.key}
                            proposalId={proposalId}
                            query={
                                change.recordKind
                                    ? { record: subject.key }
                                    : { relation: subject.key }
                            }
                            label={
                                change.recordKind
                                    ? subject.label
                                    : relationName(subject)
                            }
                            multiple={unfolded.length > 1}
                            kept={change.kept?.map(({ factId }) => factId)}
                        />
                    ))}
            </div>
        </li>
    );
}

function SubjectName({ label, gone }: { label: string; gone: boolean }) {
    const i18n = useExtracted();
    return (
        <span className="font-medium">
            {label}
            {gone && (
                <span className="ml-1 text-xs font-normal text-muted-foreground">
                    {i18n("(no longer exists)")}
                </span>
            )}
        </span>
    );
}

/** The Almanac's facts of one relation or about one record, loaded when unfolded. */
function SubjectFacts({
    proposalId,
    query,
    label,
    multiple,
    kept,
}: {
    proposalId: string;
    query: { relation: string } | { record: string };
    label: string;
    multiple: boolean;
    kept?: string[];
}) {
    const i18n = useExtracted();
    const labels = useVocabularyLabels();
    const search = new URLSearchParams(query).toString();
    const [shown, setShown] = useState(false);
    const [data, setData] = useState<{
        facts: RelationPageFact[];
        total: number;
    } | null>(null);
    const [failed, setFailed] = useState(false);
    function toggleLabel(): string {
        if (shown) {
            return multiple
                ? i18n("Hide the facts of {relation}", { relation: label })
                : i18n("Hide the facts");
        }
        return multiple
            ? i18n("Show the facts of {relation}", { relation: label })
            : i18n("Show the facts");
    }
    useEffect(() => {
        if (!shown || data) return;
        setFailed(false);
        const controller = new AbortController();
        void fetch(
            `/api/knowledge/change-proposals/${encodeURIComponent(proposalId)}/facts?${search}`,
            { signal: controller.signal },
        )
            .then(async (response) => {
                if (!response.ok) throw new Error();
                setData(await response.json());
            })
            .catch(() => {
                if (!controller.signal.aborted) setFailed(true);
            });
        return () => controller.abort();
    }, [shown, data, proposalId, search]);
    return (
        <div>
            <button
                type="button"
                aria-expanded={shown}
                onClick={() => setShown((value) => !value)}
                className="text-xs text-primary hover:underline"
            >
                {toggleLabel()}
            </button>
            {shown && (
                <div className="mt-1 space-y-1">
                    {failed && (
                        <p role="alert" className="text-xs">
                            {i18n("Could not load the facts")}
                        </p>
                    )}
                    {!failed && !data && (
                        <output className="text-xs text-muted-foreground">
                            {i18n("Loading…")}
                        </output>
                    )}
                    {data && (
                        <>
                            <ul className="space-y-1">
                                {data.facts.map((fact) => (
                                    <li
                                        key={fact.id}
                                        className="rounded border px-2 py-1 text-xs"
                                    >
                                        <span className="inline-flex flex-wrap items-center gap-1.5">
                                            <FactSideName side={fact.subject} />
                                            <span className="text-muted-foreground">
                                                {labels.relation(
                                                    fact.relation.key,
                                                    fact.relation.label,
                                                )}
                                            </span>
                                            <FactSideName side={fact.object} />
                                            {kept?.includes(fact.id) && (
                                                <span className="font-medium text-primary">
                                                    {i18n("stays")}
                                                </span>
                                            )}
                                        </span>
                                        <FactEvidenceLinks
                                            evidence={fact.evidence}
                                        />
                                    </li>
                                ))}
                            </ul>
                            {data.facts.length < data.total && (
                                <p className="text-xs text-muted-foreground">
                                    {i18n(
                                        "Showing {shown, number} of {total, number}. The others come from recordings or mail you cannot open, name a person or thing you cannot see, or there are more than fit here.",
                                        {
                                            shown: data.facts.length,
                                            total: data.total,
                                        },
                                    )}
                                </p>
                            )}
                        </>
                    )}
                </div>
            )}
        </div>
    );
}
