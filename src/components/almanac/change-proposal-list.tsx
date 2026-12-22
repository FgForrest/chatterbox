"use client";

import { ArrowRight } from "lucide-react";
import { useRouter } from "next/navigation";
import { useExtracted, useFormatter } from "next-intl";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useConfirm } from "@/components/confirm-dialog";
import {
    FactEvidenceLinks,
    FactSideName,
} from "@/components/people/known-facts";
import { Button } from "@/components/ui/button";
import { getApiErrorMessage } from "@/lib/api-errors";
import type {
    ChangeOutcome,
    ChangeView,
    ProposalView,
} from "@/lib/knowledge/change-proposals";
import type { RelationPageFact } from "@/lib/knowledge/fact-page";
import { useVocabularyLabels } from "@/lib/knowledge/vocabulary-labels";

const GROUP_ORDER: readonly ChangeView["op"][] = [
    "merge_relations",
    "reject_relation",
    "rename_relation",
    "keep_relation",
];

/** Proposals a curator's agent sent, for a curator to apply or decline change by change. */
export function ChangeProposalList({
    proposals,
    focus,
}: {
    proposals: ProposalView[];
    focus?: string | null;
}) {
    return (
        <div className="space-y-4">
            {proposals.map((proposal) => (
                <ProposalCard
                    key={proposal.id}
                    proposal={proposal}
                    focused={proposal.id === focus}
                />
            ))}
        </div>
    );
}

function ProposalCard({
    proposal: initial,
    focused,
}: {
    proposal: ProposalView;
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
        () => new Set(open.map((change) => change.index)),
    );
    const [busy, setBusy] = useState(false);
    const card = useRef<HTMLElement>(null);
    useEffect(() => {
        if (focused) card.current?.scrollIntoView({ block: "start" });
    }, [focused]);

    const chosen = open.filter((change) => selected.has(change.index));
    function toggle(index: number) {
        setSelected((current) => {
            const next = new Set(current);
            if (!next.delete(index)) next.add(index);
            return next;
        });
    }

    async function decide(decision: "apply" | "decline") {
        if (chosen.length === 0 || busy) return;
        if (
            decision === "apply" &&
            chosen.some((change) => change.op === "reject_relation") &&
            !(await confirm({
                title: i18n(
                    "Apply {count, plural, one {# change} other {# changes}}?",
                    { count: chosen.length },
                ),
                description: i18n(
                    "Rejecting a relation deletes its facts, members' facts included. This cannot be undone.",
                ),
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
                        changes: chosen.map((change) => change.index),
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
                        disabled={busy || chosen.length === 0}
                        onClick={() => void decide("apply")}
                    >
                        {i18n("Apply selected ({count, number})", {
                            count: chosen.length,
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
                </footer>
            )}
        </article>
    );
}

function ChangeRow({
    proposalId,
    change,
    checked,
    onToggle,
}: {
    proposalId: string;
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
    const typeNames = (types: readonly { key: string; label: string }[]) =>
        types.map((type) => labels.entityType(type.key, type.label)).join(", ");
    const orgFacts = change.relations.reduce(
        (sum, relation) => sum + relation.orgFacts,
        0,
    );
    const inputId = `change-${proposalId}-${change.index}`;

    let summary: ReactNode;
    let impact: ReactNode = null;
    if (change.op === "merge_relations" && change.into) {
        const into = change.into;
        summary = (
            <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-1">
                {change.relations.map((relation, position) => (
                    <span key={relation.key}>
                        <RelationName
                            label={relationName(relation)}
                            gone={relation.layer === "gone" && open}
                        />
                        {position < change.relations.length - 1 && ","}
                    </span>
                ))}
                <ArrowRight
                    className="size-3.5 text-muted-foreground"
                    aria-label={i18n("into")}
                />
                <RelationName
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
            </span>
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
        const relation = change.relations[0];
        summary = relation && (
            <RelationName
                label={relationName(relation)}
                gone={relation.layer === "gone" && open}
            />
        );
        impact = (
            <p
                className={`text-xs ${open ? "font-medium text-destructive" : "text-muted-foreground"}`}
            >
                {i18n(
                    "Deletes the relation and {count, plural, =0 {no facts} one {# fact} other {# facts}} of the Organization. Members' facts with it are deleted too; a member whose own relation was adopted as this one gets it back, with their facts.",
                    { count: orgFacts },
                )}
            </p>
        );
    } else if (change.op === "rename_relation") {
        const relation = change.relations[0];
        summary = relation && (
            <span className="inline-flex flex-wrap items-center gap-1.5">
                <RelationName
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
        const relation = change.relations[0];
        summary = relation && (
            <RelationName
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
                    "Not applied: it no longer fits the vocabulary (a name is taken or a type is gone).",
                );
            default:
                return i18n(
                    "Not applied: the relations or their facts changed since the proposal.",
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
                    </p>
                )}
                {open &&
                    (change.op === "merge_relations" ||
                        change.op === "reject_relation") &&
                    change.relations
                        .filter(
                            (relation) =>
                                relation.layer !== "gone" &&
                                relation.orgFacts > 0,
                        )
                        .map((relation) => (
                            <RelationFacts
                                key={relation.key}
                                proposalId={proposalId}
                                relationKey={relation.key}
                                label={relationName(relation)}
                                multiple={change.relations.length > 1}
                            />
                        ))}
            </div>
        </li>
    );
}

function RelationName({ label, gone }: { label: string; gone: boolean }) {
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

/** The Organization's facts of one relation, loaded when unfolded. */
function RelationFacts({
    proposalId,
    relationKey,
    label,
    multiple,
}: {
    proposalId: string;
    relationKey: string;
    label: string;
    multiple: boolean;
}) {
    const i18n = useExtracted();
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
            `/api/knowledge/change-proposals/${encodeURIComponent(proposalId)}/facts?relation=${encodeURIComponent(relationKey)}`,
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
    }, [shown, data, proposalId, relationKey]);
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
                                                {label}
                                            </span>
                                            <FactSideName side={fact.object} />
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
