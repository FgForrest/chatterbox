"use client";

import { useExtracted } from "next-intl";
import { Button } from "@/components/ui/button";
import {
    isPresetId,
    type PromptTemplate,
    type TemplateConfiguration,
    type TemplateKind,
} from "@/lib/ai/prompt-templates";

interface LegacyTemplateListProps {
    kind: TemplateKind;
    /** Localized names of the built-ins, by preset id. */
    presetNames: Record<string, string>;
    config: TemplateConfiguration;
    heading: string;
    copyingId: string | null;
    onCopy: (template: PromptTemplate) => void;
}

/** Customized legacy prompt templates that can be copied into profiles. */
export function LegacyTemplateList({
    kind,
    presetNames,
    config,
    heading,
    copyingId,
    onCopy,
}: LegacyTemplateListProps) {
    const i18n = useExtracted();
    const templates = config.templates.filter(
        (template) =>
            !isPresetId(kind, template.id) ||
            template.name !== null ||
            template.prompt !== null,
    );

    if (templates.length === 0) return null;

    return (
        <div className="space-y-3">
            <h3 className="text-base font-medium">{heading}</h3>
            <ul className="divide-y rounded-lg border">
                {templates.map((template) => {
                    const name =
                        template.name ??
                        presetNames[template.id] ??
                        template.id;
                    const builtin = isPresetId(kind, template.id);
                    const origin = builtin
                        ? i18n("Built-in, edited")
                        : i18n("Custom");
                    return (
                        <li
                            key={template.id}
                            className="flex items-center gap-3 px-4 py-3"
                        >
                            <div className="min-w-0 flex-1">
                                <p className="font-medium">{name}</p>
                                <p className="text-xs text-muted-foreground">
                                    {origin}
                                </p>
                            </div>
                            <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                aria-label={i18n("Copy {name} into a profile", {
                                    name,
                                })}
                                disabled={copyingId !== null}
                                onClick={() => onCopy(template)}
                            >
                                {copyingId === template.id
                                    ? i18n("Copying…")
                                    : i18n("Copy into a profile")}
                            </Button>
                        </li>
                    );
                })}
            </ul>
        </div>
    );
}
