"use client";

import { Command } from "cmdk";
import {
    BookOpenText,
    Check,
    FileText,
    ListChecks,
    UserRound,
} from "lucide-react";
import { useExtracted, useFormatter } from "next-intl";
import {
    chatterPaletteValue,
    Row,
    TranscribeAction,
} from "@/components/dashboard/command-palette-parts";
import { useVocabularyLabels } from "@/lib/knowledge/vocabulary-labels";
import type {
    AppSearchResults,
    AppSearchScope,
    ChatterSearchHit,
} from "@/lib/search/types";

/** Page search hits, with translated vocabulary and server-defined task order. */
export function PaletteSearchResults({
    results,
    scope,
    transcribeTargets,
    onTranscribe,
    onSelect,
    onSelectChatter,
    onHoverChatter,
}: {
    results: AppSearchResults;
    scope: AppSearchScope;
    transcribeTargets: ReadonlyMap<string, string>;
    onTranscribe: (id: string) => void;
    onSelect: (href: string) => void;
    onSelectChatter: (hit: ChatterSearchHit) => void;
    onHoverChatter?: (hit: ChatterSearchHit | null) => void;
}) {
    const i18n = useExtracted();
    const format = useFormatter();
    const labels = useVocabularyLabels();
    const heading = (section: string, group: string) =>
        scope === "all" ? `${section} · ${group}` : group;
    const almanacGroups = [
        { kind: "person", title: i18n("People") },
        { kind: "entity", title: i18n("Things") },
        { kind: "glossary", title: i18n("Glossary") },
    ] as const;
    return (
        <>
            {results.chatter.length > 0 && (
                <Command.Group heading={i18n("Chatter")}>
                    {results.chatter.map((hit) => {
                        const value = chatterPaletteValue(hit.id, hit.view);
                        return (
                            <Command.Item
                                keywords={["server-match"]}
                                key={value}
                                value={value}
                                onPointerEnter={(event) => {
                                    if (event.pointerType !== "touch")
                                        onHoverChatter?.(hit);
                                }}
                                onPointerLeave={() => onHoverChatter?.(null)}
                                onSelect={() => onSelectChatter(hit)}
                            >
                                <Row
                                    icon={<FileText className="size-4" />}
                                    title={hit.title}
                                    subtitle={hit.snippet}
                                    accessory={
                                        transcribeTargets.has(value) && (
                                            <TranscribeAction
                                                title={hit.title}
                                                onTranscribe={() =>
                                                    onTranscribe(hit.id)
                                                }
                                            />
                                        )
                                    }
                                />
                            </Command.Item>
                        );
                    })}
                </Command.Group>
            )}
            {almanacGroups.map(({ kind, title }) => {
                const hits = results.almanac.filter((hit) => hit.kind === kind);
                return (
                    hits.length > 0 && (
                        <Command.Group
                            key={kind}
                            heading={heading(i18n("Almanac"), title)}
                        >
                            {hits.map((hit) => {
                                const value = `${kind}:${hit.id}:${hit.heard ?? ""}`;
                                const typeLabel = labels.entityType(
                                    hit.typeKey,
                                    hit.typeLabel,
                                );
                                const subtitle = hit.heard
                                    ? typeLabel
                                    : [typeLabel, hit.description]
                                          .filter(Boolean)
                                          .join(" · ");
                                return (
                                    <Command.Item
                                        keywords={["server-match"]}
                                        key={value}
                                        value={value}
                                        onSelect={() => onSelect(hit.href)}
                                    >
                                        <Row
                                            icon={
                                                kind === "person" ? (
                                                    <UserRound className="size-4" />
                                                ) : (
                                                    <BookOpenText className="size-4" />
                                                )
                                            }
                                            title={
                                                hit.heard
                                                    ? `${hit.heard} → ${hit.name}`
                                                    : hit.name
                                            }
                                            subtitle={subtitle}
                                            accessory={
                                                hit.scope === "org"
                                                    ? i18n("Organization")
                                                    : null
                                            }
                                        />
                                    </Command.Item>
                                );
                            })}
                        </Command.Group>
                    )
                );
            })}
            {(["open", "done"] as const).map((status) => {
                const hits = results.tasks.filter(
                    (hit) => hit.status === status,
                );
                return (
                    hits.length > 0 && (
                        <Command.Group
                            key={status}
                            heading={heading(
                                i18n("Tasks"),
                                status === "open"
                                    ? i18n("Open tasks")
                                    : i18n("Done"),
                            )}
                        >
                            {hits.map((hit) => (
                                <Command.Item
                                    keywords={["server-match"]}
                                    key={hit.id}
                                    value={`task:${hit.id}`}
                                    onSelect={() => onSelect(hit.href)}
                                >
                                    <Row
                                        icon={
                                            status === "done" ? (
                                                <Check className="size-4" />
                                            ) : (
                                                <ListChecks className="size-4" />
                                            )
                                        }
                                        title={hit.text}
                                        subtitle={
                                            hit.recording?.title ??
                                            [i18n("Own task"), hit.folder?.name]
                                                .filter(Boolean)
                                                .join(" · ")
                                        }
                                        accessory={
                                            hit.dueDate
                                                ? format.dateTime(
                                                      new Date(
                                                          `${hit.dueDate}T00:00:00Z`,
                                                      ),
                                                      {
                                                          day: "numeric",
                                                          month: "short",
                                                          timeZone: "UTC",
                                                      },
                                                  )
                                                : i18n("No due date")
                                        }
                                    />
                                </Command.Item>
                            ))}
                        </Command.Group>
                    )
                );
            })}
        </>
    );
}
