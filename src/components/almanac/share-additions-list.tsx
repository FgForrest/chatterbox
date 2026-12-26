"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useExtracted, useFormatter } from "next-intl";
import { useState } from "react";
import { toast } from "sonner";
import { useConfirm } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import type {
    KeptReason,
    ShareAddition,
    SharedAdditionsGroup,
    ShareUndoResult,
} from "@/lib/knowledge/share-review";
import { useVocabularyLabels } from "@/lib/knowledge/vocabulary-labels";

/** What kinds of additions and the reasons to keep one are called. */
export function useAdditionNames(): {
    kind: (kind: ShareAddition["kind"]) => string;
    /** The addition itself; of a fact also its relation. */
    label: (addition: Pick<ShareAddition, "label" | "relation">) => string;
    reason: (reason: KeptReason) => string;
} {
    const i18n = useExtracted();
    const vocabulary = useVocabularyLabels();
    return {
        label: ({ label, relation }) => {
            if (!label) return i18n("No longer present");
            return relation
                ? i18n("{name} ({type})", {
                      name: label,
                      type: vocabulary.relation(relation.key, relation.label),
                  })
                : label;
        },
        kind: (kind) => {
            switch (kind) {
                case "person":
                    return i18n("Person");
                case "entity":
                    return i18n("Thing");
                case "fact":
                    return i18n("Fact");
                case "correction":
                    return i18n("Correction");
                case "alias":
                    return i18n("Alias");
                case "email":
                    return i18n("E-mail");
            }
        },
        reason: (reason) => {
            switch (reason) {
                case "changed":
                    return i18n("Kept: edited or confirmed since sharing");
                case "merged":
                    return i18n("Kept: involved in a merge");
                case "later_share":
                    return i18n("Kept: used by a later share");
                case "other_source":
                    return i18n("Kept: other knowledge depends on it");
                case "gone":
                    return i18n(
                        "No longer present in the Organization Almanac",
                    );
            }
        },
    };
}

export function ShareAdditionsGroupCard({
    group,
    onChanged,
}: {
    group: SharedAdditionsGroup;
    onChanged: () => void;
}) {
    const i18n = useExtracted();
    const formatter = useFormatter();
    const router = useRouter();
    const confirm = useConfirm();
    const [data, setData] = useState(group);
    const [busy, setBusy] = useState(false);
    const [result, setResult] = useState<ShareUndoResult | null>(null);
    const names = useAdditionNames();
    async function act(action: "undo" | "delete", additionId?: string) {
        if (busy) return;
        setBusy(true);
        const previous = data;
        setData((current) => ({
            ...current,
            additions: current.additions.map((row) =>
                !additionId || row.id === additionId
                    ? { ...row, removedAt: new Date().toISOString() }
                    : row,
            ),
        }));
        try {
            const response = await fetch("/api/knowledge/care/shares", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ eventId: group.id, action, additionId }),
            });
            if (!response.ok) throw new Error();
            const outcome: ShareUndoResult = await response.json();
            setResult(outcome);
            setData((current) => ({
                ...current,
                undoneAt:
                    action === "undo"
                        ? new Date().toISOString()
                        : current.undoneAt,
                additions: previous.additions.map((row) => {
                    if (outcome.removed.includes(row.id))
                        return { ...row, removedAt: new Date().toISOString() };
                    const kept = outcome.kept.find(
                        (kept) => kept.id === row.id,
                    );
                    return kept ? { ...row, keptReason: kept.reason } : row;
                }),
            }));
            onChanged();
            router.refresh();
        } catch {
            setData(previous);
            toast.error(i18n("Could not update this share's additions"));
        } finally {
            setBusy(false);
        }
    }
    async function remove(additionId?: string) {
        if (
            await confirm({
                title: additionId
                    ? i18n("Delete this addition?")
                    : i18n("Undo all additions from this share?"),
                description: additionId
                    ? i18n(
                          "It is removed from the Organization Almanac unless other knowledge depends on it. This cannot be undone.",
                      )
                    : i18n(
                          "Untouched additions are removed from the Organization Almanac. The item stays shared. This cannot be undone.",
                      ),
                confirmLabel: additionId
                    ? i18n("Delete addition")
                    : i18n("Undo additions"),
                destructive: true,
                onConfirm: () => {},
            })
        )
            await act(additionId ? "delete" : "undo", additionId);
    }
    async function more() {
        if (data.nextOffset === null || busy) return;
        setBusy(true);
        try {
            const response = await fetch(
                `/api/knowledge/care/shares?eventId=${encodeURIComponent(group.id)}&additionOffset=${data.nextOffset}`,
            );
            if (!response.ok) throw new Error();
            const page: SharedAdditionsGroup = await response.json();
            setData((current) => ({
                ...page,
                additions: [...current.additions, ...page.additions],
            }));
        } catch {
            toast.error(i18n("Could not load Organization care"));
        } finally {
            setBusy(false);
        }
    }
    return (
        <article className="space-y-3 rounded-lg border bg-card p-4">
            <h3 className="text-sm font-semibold">
                {data.item ? (
                    <Link
                        href={`/dashboard?recording=${encodeURIComponent(data.item.id)}&view=org`}
                        className="hover:underline"
                    >
                        {data.item.title}
                    </Link>
                ) : (
                    i18n("Item no longer shared")
                )}
            </h3>
            <p className="text-xs text-muted-foreground">
                {data.sharer ?? i18n("Member")} ·{" "}
                {formatter.dateTime(new Date(data.createdAt), {
                    dateStyle: "medium",
                    timeStyle: "short",
                })}
            </p>
            <ul className="space-y-2">
                {data.additions.map((addition) => {
                    const href = addition.personId
                        ? `/almanac/${addition.personId}`
                        : addition.entityId
                          ? `/almanac/things/${addition.entityId}`
                          : null;
                    return (
                        <li
                            key={addition.id}
                            className="flex flex-wrap items-center gap-2 text-sm"
                        >
                            <span>
                                {names.kind(addition.kind)}:{" "}
                                {names.label(addition)}
                            </span>
                            {href && (
                                <Link
                                    href={href}
                                    className="text-primary hover:underline"
                                >
                                    {i18n("Review record")}
                                </Link>
                            )}
                            {addition.removedAt ? (
                                <span className="text-xs text-muted-foreground">
                                    {i18n("Removed")}
                                </span>
                            ) : addition.keptReason ? (
                                <span className="text-xs text-muted-foreground">
                                    {names.reason(addition.keptReason)}
                                </span>
                            ) : (
                                <Button
                                    size="sm"
                                    variant="ghost"
                                    disabled={busy || Boolean(data.undoneAt)}
                                    onClick={() => void remove(addition.id)}
                                >
                                    {i18n("Delete addition")}
                                </Button>
                            )}
                        </li>
                    );
                })}
            </ul>
            {data.nextOffset !== null && (
                <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() => void more()}
                >
                    {i18n("More additions")}
                </Button>
            )}
            {result && (
                <output className="block text-sm">
                    {i18n("Removed {removed, number}; kept {kept, number}.", {
                        removed: result.removed.length,
                        kept: result.kept.length,
                    })}
                </output>
            )}
            <Button
                size="sm"
                variant="outline"
                disabled={busy || Boolean(data.undoneAt)}
                onClick={() => void remove()}
            >
                {i18n("Undo all additions from this share")}
            </Button>
            <p className="text-xs text-muted-foreground">
                {i18n(
                    "Undo leaves the item shared. Changed additions and data from other sources are kept.",
                )}
            </p>
        </article>
    );
}
