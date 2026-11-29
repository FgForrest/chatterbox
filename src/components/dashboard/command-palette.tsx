"use client";

import { Command, defaultFilter } from "cmdk";
import { Search, Users } from "lucide-react";
import { useRouter } from "next/navigation";
import { useExtracted } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocale } from "use-intl/react";
import {
    ActionsGroup,
    canTranscribeRecent,
    chatterPaletteValue,
    Kbd,
    PaletteFooter,
    RECORDING_CAP,
    RecordingsGroup,
    ThemeGroup,
} from "@/components/dashboard/command-palette-parts";
import { PaletteSearchResults } from "@/components/dashboard/palette-search-results";
import type { MeetingRowData } from "@/components/meetings/types";
import { SharedFolderIcon } from "@/components/sharing/shared-folder-icon";

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useFolderLabel } from "@/hooks/use-folder-label";
import { useLibraryPreferences } from "@/hooks/use-library-preferences";
import {
    type FolderMatch,
    matchFolderEntries,
    matchFolders,
} from "@/lib/folders/navigation";
import type { DateTimeFormat } from "@/lib/format-date";
import { getPasswordManagerAttributes } from "@/lib/password-manager";
import {
    fetchItemSearch,
    type SearchClient,
    searchItemsVersion,
} from "@/lib/search/client-search";
import {
    type AppSearchResults,
    type AppSearchScope,
    CHATTER_SEARCH_LIMIT,
    type ChatterSearchHit,
    type PageSearchScope,
} from "@/lib/search/types";
import { withRecordingView } from "@/lib/sharing/view";
import { cn } from "@/lib/utils";
import type { RecordingFolder } from "@/types/folder";
import type { Recording } from "@/types/recording";
import "@/components/dashboard/command-palette.css";

const EMPTY_RECORDINGS: Recording[] = [];
const EMPTY_MEETINGS: MeetingRowData[] = [];
const EMPTY_ACTIONS = new Map<string, "transcribing" | "summarizing">();
const EMPTY_RESULTS: AppSearchResults = {
    chatter: [],
    almanac: [],
    tasks: [],
    limited: false,
};
const noop = () => {};

interface CommandPaletteProps {
    folders?: RecordingFolder[];
    folderEntries?: FolderMatch[];
    onSelectFolder?: (folder: RecordingFolder) => void;
    pageScope?: PageSearchScope;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    recordings?: Recording[];
    organizationRecordings?: Recording[];
    meetings?: MeetingRowData[];
    currentRecording?: Recording | null;
    inFlightActions?: Map<string, "transcribing" | "summarizing">;
    currentTheme: "light" | "dark" | "system";
    dateTimeFormat: DateTimeFormat;
    onSelectRecording?: (r: Recording) => void;
    onOpenSearchHit?: (hit: ChatterSearchHit) => boolean;
    onItemHover?: (row: Recording | null) => void;
    onSync: () => void;
    onUpload: () => void;
    onOpenSettings: () => void;
    onOpenShortcuts: () => void;
    onSetTheme: (t: "light" | "dark" | "system") => void;
    onTranscribeRecording?: (id: string) => void;
}

async function readSearchResponse<Result>(response: Response): Promise<Result> {
    if (!response.ok) throw new Error();
    return response.json() as Promise<Result>;
}

async function fetchPaletteSections(
    scope: "almanac-tasks" | "almanac" | "tasks",
    query: string,
    signal: AbortSignal,
): Promise<AppSearchResults> {
    const params = new URLSearchParams({ scope, q: query });
    return readSearchResponse(
        await fetch(`/api/app-search?${params}`, { signal }),
    );
}

export function CommandPalette({
    folders = [],
    folderEntries,
    onSelectFolder,
    pageScope = "chatter",
    open,
    onOpenChange,
    recordings = EMPTY_RECORDINGS,
    organizationRecordings = EMPTY_RECORDINGS,
    meetings = EMPTY_MEETINGS,
    currentRecording = null,
    inFlightActions = EMPTY_ACTIONS,
    currentTheme,
    dateTimeFormat,
    onSelectRecording = noop,
    onOpenSearchHit,
    onItemHover,
    onSync,
    onUpload,
    onOpenSettings,
    onOpenShortcuts,
    onSetTheme,
    onTranscribeRecording = noop,
}: CommandPaletteProps) {
    const i18n = useExtracted();
    const { push } = useRouter();
    const locale = useLocale();
    const folderLabel = useFolderLabel();
    const { recentFolders } = useLibraryPreferences();
    const [scope, setScope] = useState<AppSearchScope>(pageScope);
    const [query, setQuery] = useState("");
    const searchClient = useRef<SearchClient>(null);
    const indexedFolders = useMemo(
        () => folderEntries ?? matchFolders(folders, "", folderLabel, locale),
        [folderEntries, folders, folderLabel, locale],
    );
    const folderResults = useMemo(() => {
        const entries = matchFolderEntries(indexedFolders, query, folderLabel);
        return query.trim()
            ? entries.slice(0, 8)
            : recentFolders.flatMap(
                  (folder) =>
                      entries.find((entry) => entry.folder.id === folder.id) ??
                      [],
              );
    }, [indexedFolders, query, folderLabel, recentFolders]);

    const [response, setResponse] = useState<{
        key: string;
        results: AppSearchResults;
        failed: boolean;
    } | null>(null);
    const searchQuery = query.trim();
    const itemsVersion = useMemo(
        () => searchItemsVersion([...recordings, ...organizationRecordings]),
        [recordings, organizationRecordings],
    );
    const meetingsVersion = useMemo(
        () =>
            JSON.stringify(
                meetings
                    .map(({ id, meetingItemId, title, received }) =>
                        JSON.stringify([id, meetingItemId, title, received]),
                    )
                    .sort(),
            ),
        [meetings],
    );
    const showChatter = scope === "chatter" || scope === "all";
    const searchChatter = showChatter && searchQuery.length >= 2;
    const requestKey = JSON.stringify([
        scope,
        searchQuery,
        searchChatter ? itemsVersion : null,
        searchChatter ? meetingsVersion : null,
    ]);
    const currentResponse = response?.key === requestKey ? response : null;
    const results = currentResponse?.results ?? EMPTY_RESULTS;
    const shortQuery = searchQuery.length === 1;
    let otherScope: "almanac-tasks" | "almanac" | "tasks" | null = null;
    if (!shortQuery && scope !== "chatter")
        otherScope = scope === "all" ? "almanac-tasks" : scope;
    const loading = Boolean(searchChatter || otherScope) && !currentResponse;
    const failed = currentResponse?.failed ?? false;
    let scopeLabel: string;
    let placeholder: string;
    switch (pageScope) {
        case "almanac":
            scopeLabel = i18n("Almanac");
            placeholder = i18n("Search people, things, or terms…");
            break;
        case "tasks":
            scopeLabel = i18n("Tasks");
            placeholder = i18n("Search tasks…");
            break;
        default:
            scopeLabel = i18n("Chatter");
            placeholder = i18n("Search recordings, transcripts, or actions…");
    }
    if (scope === "all") placeholder = i18n("Search everywhere…");

    useEffect(() => {
        if (!open) return;
        setScope(pageScope);
        setQuery("");
        setActiveValue("");
        setResponse(null);
    }, [open, pageScope]);
    useEffect(() => {
        setResponse(null);
        if (!open || (!searchChatter && !otherScope)) return;
        const controller = new AbortController();
        const timer = setTimeout(async () => {
            const [chatter, other] = await Promise.allSettled([
                searchChatter
                    ? fetchItemSearch(
                          searchClient,
                          new URLSearchParams({
                              mode: "palette",
                              q: searchQuery,
                          }),
                          controller.signal,
                      ).then(
                          readSearchResponse<
                              Pick<AppSearchResults, "chatter" | "limited">
                          >,
                      )
                    : null,
                otherScope
                    ? fetchPaletteSections(
                          otherScope,
                          searchQuery,
                          controller.signal,
                      )
                    : null,
            ]);
            if (controller.signal.aborted) return;
            const chatterResults =
                chatter.status === "fulfilled" ? chatter.value : null;
            const otherResults =
                other.status === "fulfilled" ? other.value : null;
            setResponse({
                key: requestKey,
                failed:
                    chatter.status === "rejected" ||
                    other.status === "rejected",
                results: {
                    chatter: chatterResults?.chatter ?? [],
                    almanac: otherResults?.almanac ?? [],
                    tasks: otherResults?.tasks ?? [],
                    limited: Boolean(
                        chatterResults?.limited || otherResults?.limited,
                    ),
                },
            });
        }, 180);
        return () => {
            clearTimeout(timer);
            controller.abort();
        };
    }, [open, searchChatter, otherScope, searchQuery, requestKey]);

    const handleOpenChange = (next: boolean) => {
        if (!next) onItemHover?.(null);
        onOpenChange(next);
    };
    const runAction = (fn: () => void) => () => {
        handleOpenChange(false);
        setTimeout(fn, 0);
    };

    const hoverSearchHit = (hit: ChatterSearchHit | null) => {
        if (!onItemHover) return;
        if (!hit) {
            onItemHover(null);
            return;
        }
        const view = hit.view ?? "private";
        const rows =
            view === "org" && organizationRecordings.length > 0
                ? organizationRecordings
                : recordings;
        const row = rows.find(
            (row) => row.id === hit.id && (row.view ?? "private") === view,
        );
        onItemHover(row ?? null);
    };

    const visibleRecordings = useMemo(
        () => recordings.slice(0, RECORDING_CAP),
        [recordings],
    );

    const [activeValue, setActiveValue] = useState("");

    const localTitleMatches = useMemo(() => {
        if (!showChatter || !searchQuery) return [];
        return recordings
            .flatMap((recording) => {
                const score = defaultFilter(recording.filename, searchQuery);
                return score > 0 ? [{ recording, score }] : [];
            })
            .sort((a, b) => b.score - a.score)
            .map(({ recording }) => recording);
    }, [showChatter, searchQuery, recordings]);
    const { hits: chatterResults, limited: localTitlesLimited } =
        useMemo(() => {
            const hits = new Map(results.chatter.map((hit) => [hit.id, hit]));
            let limited = false;
            for (const recording of localTitleMatches) {
                if (hits.has(recording.id)) continue;
                if (hits.size >= CHATTER_SEARCH_LIMIT) {
                    limited = true;
                    break;
                }
                const view = recording.view ?? "private";
                hits.set(recording.id, {
                    id: recording.id,
                    title: recording.filename,
                    snippet: null,
                    view,
                    href: withRecordingView(
                        `/dashboard?recording=${encodeURIComponent(recording.id)}`,
                        view,
                    ),
                });
            }
            return { hits: [...hits.values()], limited };
        }, [localTitleMatches, results.chatter]);

    let searchMessage = null;
    if (shortQuery) {
        searchMessage = i18n("Enter at least 2 characters to search content.");
    } else if (loading) {
        searchMessage = i18n("Searching…");
    } else if (failed) {
        searchMessage = i18n("Could not search. Try again.");
    } else if (results.limited || localTitlesLimited) {
        searchMessage = i18n(
            "More results may be available. Refine your search.",
        );
    }

    const transcribeTargets = useMemo(() => {
        const hits = new Set(
            chatterResults.map((hit) => chatterPaletteValue(hit.id, hit.view)),
        );
        const targets = new Map<string, string>();
        const candidates = searchQuery ? recordings : visibleRecordings;
        for (const recording of candidates) {
            if (
                !canTranscribeRecent(recording) ||
                inFlightActions.has(recording.id)
            )
                continue;
            const value = chatterPaletteValue(recording.id, recording.view);
            if (!searchQuery || hits.has(value))
                targets.set(value, recording.id);
        }
        return targets;
    }, [
        recordings,
        visibleRecordings,
        inFlightActions,
        chatterResults,
        searchQuery,
    ]);
    const handleKeyDownCapture = (e: React.KeyboardEvent<HTMLDivElement>) => {
        if (e.key === "Tab") {
            e.preventDefault();
            setScope((current) => (current === "all" ? pageScope : "all"));
            setActiveValue("");
            return;
        }
        if (!showChatter) return;
        if (e.key !== "Enter" || (!e.metaKey && !e.ctrlKey)) return;
        const id = transcribeTargets.get(activeValue);
        if (!id) return;
        e.preventDefault();
        e.stopPropagation();
        onTranscribeRecording(id);
    };

    return (
        <Dialog open={open} onOpenChange={handleOpenChange}>
            <DialogContent
                className="top-[15vh] max-h-[80dvh] -translate-y-0 max-w-xl gap-0 overflow-hidden p-0"
                showCloseButton={false}
                aria-describedby={undefined}
            >
                <DialogTitle className="sr-only">
                    {i18n("Command palette")}
                </DialogTitle>
                <Command
                    className="command-palette"
                    filter={(value, search, keywords) =>
                        keywords?.includes("server-match")
                            ? 1
                            : defaultFilter(value, search, keywords)
                    }
                    label={i18n("Command palette")}
                    value={activeValue}
                    onValueChange={setActiveValue}
                    onKeyDownCapture={handleKeyDownCapture}
                >
                    <div className="cmd-input-row">
                        <Search
                            className="cmd-input-icon size-4"
                            aria-hidden="true"
                        />
                        <Command.Input
                            asChild
                            {...getPasswordManagerAttributes()}
                            value={query}
                            onValueChange={setQuery}
                            maxLength={200}
                            aria-label={i18n("Search")}
                            placeholder={placeholder}
                        >
                            <input type="search" />
                        </Command.Input>
                        <Kbd>{i18n("⌘K")}</Kbd>
                    </div>

                    <fieldset
                        className="flex items-center gap-2 border-b px-3 py-2"
                        aria-label={i18n("Search scope")}
                    >
                        {[
                            { value: pageScope, label: scopeLabel },
                            {
                                value: "all" as const,
                                label: i18n("Everywhere"),
                            },
                        ].map((entry) => (
                            <button
                                key={entry.value}
                                type="button"
                                aria-pressed={scope === entry.value}
                                className={cn(
                                    "rounded-full px-3 py-1 text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring",
                                    scope === entry.value
                                        ? "bg-primary/15 text-primary"
                                        : "bg-muted text-muted-foreground",
                                )}
                                onClick={() => {
                                    setScope(entry.value);
                                    setActiveValue("");
                                }}
                            >
                                {entry.label}
                            </button>
                        ))}
                        <span className="ml-auto text-xs text-muted-foreground">
                            <Kbd>Tab</Kbd> {i18n("switch scope")}
                        </span>
                        <span className="sr-only" aria-live="polite">
                            {i18n("Search scope")}:{" "}
                            {scope === "all" ? i18n("Everywhere") : scopeLabel}
                        </span>
                    </fieldset>
                    <Command.List className="max-h-[60vh] overflow-y-auto p-2">
                        <output className="px-3 text-xs text-muted-foreground">
                            {searchMessage}
                        </output>
                        {!loading &&
                            !shortQuery &&
                            !failed &&
                            !results.limited && (
                                <Command.Empty>
                                    {i18n("No matches.")}{" "}
                                    <div className="cmd-empty-hint">
                                        {i18n(
                                            "Try searching by something you talked about.",
                                        )}
                                    </div>
                                </Command.Empty>
                            )}

                        {showChatter && (
                            <>
                                {onSelectFolder && (
                                    <Command.Group heading={i18n("Folders")}>
                                        {folderResults.map((entry) => (
                                            <Command.Item
                                                key={entry.folder.id}
                                                value={`folder:${entry.folder.id}`}
                                                keywords={["server-match"]}
                                                onSelect={runAction(() =>
                                                    onSelectFolder(
                                                        entry.folder,
                                                    ),
                                                )}
                                            >
                                                {entry.folder.scope === "org" &&
                                                !entry.folder.restricted &&
                                                !entry.folder.restricting ? (
                                                    <Users className="size-4 text-organization" />
                                                ) : (
                                                    <SharedFolderIcon
                                                        folder={entry.folder}
                                                    />
                                                )}
                                                <span className="cmd-body">
                                                    <span className="cmd-title">
                                                        {folderLabel(
                                                            entry.folder,
                                                        )}
                                                    </span>
                                                    <span className="cmd-subtitle">
                                                        {entry.path}
                                                    </span>
                                                </span>
                                            </Command.Item>
                                        ))}
                                    </Command.Group>
                                )}
                                {!searchQuery && (
                                    <RecordingsGroup
                                        recordings={visibleRecordings}
                                        currentRecording={currentRecording}
                                        inFlightActions={inFlightActions}
                                        dateTimeFormat={dateTimeFormat}
                                        onSelectRecording={onSelectRecording}
                                        onTranscribeRecording={
                                            onTranscribeRecording
                                        }
                                        runAction={runAction}
                                        onItemHover={onItemHover}
                                    />
                                )}
                            </>
                        )}
                        <PaletteSearchResults
                            results={{ ...results, chatter: chatterResults }}
                            scope={scope}
                            transcribeTargets={transcribeTargets}
                            onTranscribe={onTranscribeRecording}
                            onHoverChatter={hoverSearchHit}
                            onSelectChatter={(hit) =>
                                runAction(() => {
                                    if (!onOpenSearchHit?.(hit)) push(hit.href);
                                })()
                            }
                            onSelect={(href) => runAction(() => push(href))()}
                        />
                        {showChatter && (
                            <>
                                <ActionsGroup
                                    onSync={onSync}
                                    onUpload={onUpload}
                                    onOpenSettings={onOpenSettings}
                                    onOpenShortcuts={onOpenShortcuts}
                                    runAction={runAction}
                                />

                                <ThemeGroup
                                    currentTheme={currentTheme}
                                    onSetTheme={onSetTheme}
                                    runAction={runAction}
                                />
                            </>
                        )}
                    </Command.List>

                    <PaletteFooter
                        showTranscribeHint={
                            showChatter && transcribeTargets.size > 0
                        }
                    />
                </Command>
            </DialogContent>
        </Dialog>
    );
}
