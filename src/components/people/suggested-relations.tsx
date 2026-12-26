"use client";

import { useRouter } from "next/navigation";
import { useExtracted } from "next-intl";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { getApiErrorMessage } from "@/lib/api-errors";
import { relationObject, TEXT_OBJECT } from "@/lib/knowledge/relation-object";
import { useVocabularyLabels } from "@/lib/knowledge/vocabulary-labels";

export interface SuggestedPhrase {
    id: string;
    phrase: string;
    count: number;
    status: "open" | "adopted" | "rejected";
}

interface TypeChoice {
    key: string;
    label: string;
}

/** What {@link SuggestedRelations} shows. */
export interface SuggestedRelationsProps {
    phrases: SuggestedPhrase[];
    /** Phrase ids, alike ones together (`groupPhrases`). */
    groups: string[][];
    entityTypes: TypeChoice[];
    relationTypes: TypeChoice[];
}

/**
 * The relation phrases members suggested, for a curator to
 * decide: alike ones grouped, each made an Organization
 * relation, pointed at one the Organization or the core has, or declined.
 */
export function SuggestedRelations({
    phrases,
    groups,
    entityTypes,
    relationTypes,
}: SuggestedRelationsProps) {
    const i18n = useExtracted();
    const byId = new Map(phrases.map((phrase) => [phrase.id, phrase]));
    if (phrases.length === 0) {
        return (
            <p className="text-sm text-muted-foreground">
                {i18n("No suggestions yet.")}
            </p>
        );
    }
    const isOpen = (id: string) => byId.get(id)?.status === "open";
    const waiting = groups
        .map((group) => group.filter(isOpen))
        .filter((group) => group.length > 0);
    const decided = groups
        .flat()
        .flatMap((id) => byId.get(id) ?? [])
        .filter((phrase) => phrase.status !== "open");
    return (
        <div className="space-y-3">
            {waiting.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                    {i18n("No suggestion is waiting.")}
                </p>
            ) : (
                <ul className="divide-y rounded-lg border">
                    {waiting.map((group) => (
                        <li key={group.join(",")} className="space-y-3 p-3">
                            {group.length > 1 && (
                                <p className="text-xs text-muted-foreground">
                                    {i18n("Alike: decide them together")}
                                </p>
                            )}
                            {group.map((id) => {
                                const phrase = byId.get(id);
                                return phrase ? (
                                    <PhraseRow
                                        key={id}
                                        phrase={phrase}
                                        entityTypes={entityTypes}
                                        relationTypes={relationTypes}
                                    />
                                ) : null;
                            })}
                        </li>
                    ))}
                </ul>
            )}
            {decided.length > 0 && (
                <details className="rounded-lg border px-3 py-2 text-sm">
                    <summary className="cursor-pointer text-muted-foreground">
                        {i18n("Decided earlier ({count, number})", {
                            count: decided.length,
                        })}
                    </summary>
                    <ul className="mt-2 space-y-1">
                        {decided.map((phrase) => (
                            <li
                                key={phrase.id}
                                className="flex items-center justify-between gap-4"
                            >
                                <span>{phrase.phrase}</span>
                                <span className="text-muted-foreground">
                                    {phrase.status === "adopted"
                                        ? i18n("Adopted")
                                        : i18n("Declined")}
                                </span>
                            </li>
                        ))}
                    </ul>
                </details>
            )}
        </div>
    );
}

function PhraseRow({
    phrase,
    entityTypes,
    relationTypes,
}: {
    phrase: SuggestedPhrase;
    entityTypes: TypeChoice[];
    relationTypes: TypeChoice[];
}) {
    const i18n = useExtracted();
    const labels = useVocabularyLabels();
    const router = useRouter();
    const [busy, setBusy] = useState(false);
    // Neither this nor the types below are preselected: a decision cannot be changed later.
    const [mapTo, setMapTo] = useState("");
    const [label, setLabel] = useState(phrase.phrase);
    const [subject, setSubject] = useState("");
    // An entity type, or `TEXT_OBJECT`.
    const [object, setObject] = useState("");
    const [cardinality, setCardinality] = useState<"one" | "many">("many");

    const decide = async (body: Record<string, unknown>) => {
        setBusy(true);
        try {
            const response = await fetch(
                `/api/knowledge/proposals/${phrase.id}`,
                {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(body),
                },
            );
            if (!response.ok) {
                toast.error(
                    await getApiErrorMessage(
                        response,
                        i18n("Could not decide the suggestion"),
                    ),
                );
                return;
            }
            router.refresh();
        } finally {
            setBusy(false);
        }
    };

    const members = i18n("{count, plural, one {# member} other {# members}}", {
        count: phrase.count,
    });
    return (
        <div className="space-y-2 text-sm">
            <div className="flex items-center justify-between gap-4">
                <span className="font-medium">"{phrase.phrase}"</span>
                <span className="text-muted-foreground">{members}</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
                <NativeSelect
                    className="h-8"
                    aria-label={i18n("Relation it means")}
                    value={mapTo}
                    onChange={(event) => setMapTo(event.target.value)}
                >
                    <option value="" disabled>
                        {i18n("Choose…")}
                    </option>
                    {relationTypes.map((type) => (
                        <option key={type.key} value={type.key}>
                            {labels.relation(type.key, type.label)}
                        </option>
                    ))}
                </NativeSelect>
                <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || !mapTo}
                    onClick={() => void decide({ action: "map", key: mapTo })}
                >
                    {i18n("Means this relation")}
                </Button>
                <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void decide({ action: "reject" })}
                >
                    {i18n("Decline")}
                </Button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
                <Input
                    className="h-8 w-48"
                    value={label}
                    aria-label={i18n("Name of the relation")}
                    onChange={(event) => setLabel(event.target.value)}
                />
                <NativeSelect
                    className="h-8"
                    aria-label={i18n("Who or what it is about")}
                    value={subject}
                    onChange={(event) => setSubject(event.target.value)}
                >
                    <option value="" disabled>
                        {i18n("Choose…")}
                    </option>
                    {entityTypes.map((type) => (
                        <option key={type.key} value={type.key}>
                            {labels.entityType(type.key, type.label)}
                        </option>
                    ))}
                </NativeSelect>
                <span aria-hidden>→</span>
                <NativeSelect
                    className="h-8"
                    aria-label={i18n("What it relates to")}
                    value={object}
                    onChange={(event) => setObject(event.target.value)}
                >
                    <option value="" disabled>
                        {i18n("Choose…")}
                    </option>
                    <option value={TEXT_OBJECT}>{i18n("a text")}</option>
                    {entityTypes.map((type) => (
                        <option key={type.key} value={type.key}>
                            {labels.entityType(type.key, type.label)}
                        </option>
                    ))}
                </NativeSelect>
                <NativeSelect
                    className="h-8"
                    aria-label={i18n("How many values")}
                    value={cardinality}
                    onChange={(event) =>
                        setCardinality(
                            event.target.value === "one" ? "one" : "many",
                        )
                    }
                >
                    <option value="many">{i18n("Many values")}</option>
                    <option value="one">{i18n("One value at a time")}</option>
                </NativeSelect>
                <Button
                    size="sm"
                    disabled={busy || !label.trim() || !subject || !object}
                    onClick={() =>
                        void decide({
                            action: "create",
                            spec: {
                                label: label.trim(),
                                subjectTypes: [subject],
                                ...relationObject(object),
                                cardinality,
                            },
                        })
                    }
                >
                    {i18n("Create as an Organization relation")}
                </Button>
            </div>
        </div>
    );
}
