"use client";

import { Plus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useExtracted } from "next-intl";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { InlineEditorTrigger } from "@/components/ui/inline-editor-trigger";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { getApiErrorMessage } from "@/lib/api-errors";
import { relationObject, TEXT_OBJECT } from "@/lib/knowledge/relation-object";
import type { TypeKind } from "@/lib/knowledge/vocabulary";

const MAX_LABEL_LENGTH = 80;

/**
 * Create a kind of thing or a relation: one of the viewer's own, or the
 * Organization's for its curator (`organization`).
 */
export function TypeCreator({
    organization,
    entityTypes,
    names,
}: {
    organization: boolean;
    /** What a relation may relate, people first, named for the viewer. */
    entityTypes: { key: string; label: string }[];
    /**
     * The names in use as the viewer reads them: the server knows the
     * built-in ones in English only.
     */
    names: { kind: TypeKind; label: string }[];
}) {
    const i18n = useExtracted();
    const router = useRouter();
    const [kind, setKind] = useState<TypeKind | null>(null);
    const [label, setLabel] = useState("");
    // Neither is preselected: what a relation relates cannot be changed later.
    const [subject, setSubject] = useState("");
    // An entity type, or `TEXT_OBJECT`.
    const [object, setObject] = useState("");
    const [cardinality, setCardinality] = useState<"one" | "many">("many");
    const [saving, setSaving] = useState(false);
    const triggers = {
        entity: useRef<HTMLButtonElement>(null),
        relation: useRef<HTMLButtonElement>(null),
    };

    const name = label.trim();
    const complete =
        name !== "" && (kind === "entity" || (subject !== "" && object !== ""));
    const nameOf = (key: string) =>
        entityTypes.find((type) => type.key === key)?.label ?? "";
    const objectName = object === TEXT_OBJECT ? i18n("a text") : nameOf(object);

    function close() {
        if (kind) triggers[kind].current?.focus();
        setKind(null);
        setLabel("");
        setSubject("");
        setObject("");
        setCardinality("many");
    }

    async function create() {
        if (!kind || !complete || saving) return;
        const taken = names.some(
            (type) =>
                type.kind === kind &&
                type.label.toLocaleLowerCase() === name.toLocaleLowerCase(),
        );
        if (taken) {
            toast.error(i18n("A type with this name already exists"));
            return;
        }
        setSaving(true);
        try {
            const response = await fetch("/api/knowledge/types", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    organization,
                    type:
                        kind === "entity"
                            ? { kind, label: name }
                            : {
                                  kind,
                                  label: name,
                                  subjectTypes: [subject],
                                  ...relationObject(object),
                                  cardinality,
                              },
                }),
            });
            if (!response.ok) {
                toast.error(
                    await getApiErrorMessage(
                        response,
                        i18n("Could not create this type"),
                    ),
                );
                return;
            }
            toast.success(i18n("{name} added", { name }));
            close();
            router.refresh();
        } catch {
            toast.error(i18n("Could not reach the server"));
        } finally {
            setSaving(false);
        }
    }

    const options = [
        <option key="" value="" disabled>
            {i18n("Choose…")}
        </option>,
        ...entityTypes.map((type) => (
            <option key={type.key} value={type.key}>
                {type.label}
            </option>
        )),
    ];

    return (
        <div className="space-y-3">
            <div className="flex flex-wrap gap-2">
                <InlineEditorTrigger
                    ref={triggers.entity}
                    open={kind === "entity"}
                    disabled={kind === "relation"}
                    variant="outline"
                    onClick={() => setKind("entity")}
                >
                    <Plus className="size-4" />
                    {i18n("Add a kind of thing")}
                </InlineEditorTrigger>
                <InlineEditorTrigger
                    ref={triggers.relation}
                    open={kind === "relation"}
                    disabled={kind === "entity"}
                    variant="outline"
                    onClick={() => setKind("relation")}
                >
                    <Plus className="size-4" />
                    {i18n("Add a relation")}
                </InlineEditorTrigger>
            </div>
            {kind && (
                <form
                    className="grid gap-3 rounded-xl border border-primary/20 bg-primary/[0.04] p-4 shadow-sm sm:grid-cols-2"
                    onSubmit={(event) => {
                        event.preventDefault();
                        void create();
                    }}
                >
                    <label
                        className="space-y-1.5 text-sm sm:col-span-2"
                        htmlFor="type-label"
                    >
                        <span className="font-medium">
                            {kind === "entity"
                                ? i18n("Name of the kind, such as “Supplier”")
                                : i18n(
                                      "Name of the relation, as it reads between the two sides, such as “mentors”",
                                  )}
                        </span>
                        <Input
                            id="type-label"
                            autoFocus
                            value={label}
                            maxLength={MAX_LABEL_LENGTH}
                            onChange={(event) => setLabel(event.target.value)}
                            className="bg-background"
                        />
                    </label>
                    {kind === "relation" && (
                        <>
                            <label
                                className="space-y-1.5 text-sm"
                                htmlFor="type-subject"
                            >
                                <span className="font-medium">
                                    {i18n("Who or what it is about")}
                                </span>
                                <NativeSelect
                                    id="type-subject"
                                    value={subject}
                                    onChange={(event) =>
                                        setSubject(event.target.value)
                                    }
                                    className="w-full"
                                >
                                    {options}
                                </NativeSelect>
                            </label>
                            <label
                                className="space-y-1.5 text-sm"
                                htmlFor="type-object"
                            >
                                <span className="font-medium">
                                    {i18n("What it relates to")}
                                </span>
                                <NativeSelect
                                    id="type-object"
                                    value={object}
                                    onChange={(event) =>
                                        setObject(event.target.value)
                                    }
                                    className="w-full"
                                >
                                    {options}
                                    <option value={TEXT_OBJECT}>
                                        {i18n("a text")}
                                    </option>
                                </NativeSelect>
                            </label>
                            <label
                                className="space-y-1.5 text-sm sm:col-span-2"
                                htmlFor="type-cardinality"
                            >
                                <span className="font-medium">
                                    {i18n("How many values")}
                                </span>
                                <NativeSelect
                                    id="type-cardinality"
                                    value={cardinality}
                                    onChange={(event) =>
                                        setCardinality(
                                            event.target.value === "one"
                                                ? "one"
                                                : "many",
                                        )
                                    }
                                    className="w-full"
                                >
                                    <option value="many">
                                        {i18n("Many values")}
                                    </option>
                                    <option value="one">
                                        {i18n(
                                            "One value at a time, a new one replaces it",
                                        )}
                                    </option>
                                </NativeSelect>
                            </label>
                            <div className="space-y-1 text-sm sm:col-span-2">
                                {complete && (
                                    <p>
                                        {i18n("It reads: {sentence}", {
                                            sentence: `${nameOf(subject)} ${name} ${objectName}`,
                                        })}
                                    </p>
                                )}
                                <p className="text-muted-foreground">
                                    {i18n(
                                        "Only the name can be changed later, not what it relates or how many values it holds.",
                                    )}
                                </p>
                            </div>
                        </>
                    )}
                    <div className="flex justify-end gap-2 sm:col-span-2">
                        <Button
                            type="button"
                            variant="ghost"
                            disabled={saving}
                            onClick={close}
                        >
                            {i18n("Cancel")}
                        </Button>
                        <Button type="submit" disabled={!complete || saving}>
                            {i18n("Add")}
                        </Button>
                    </div>
                </form>
            )}
        </div>
    );
}
