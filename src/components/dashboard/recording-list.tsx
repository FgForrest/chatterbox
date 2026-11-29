"use client";

import { MessagesSquare } from "lucide-react";
import { useExtracted, useLocale } from "next-intl";
import type * as React from "react";
import {
    useCallback,
    useEffect,
    useImperativeHandle,
    useMemo,
    useRef,
    useState,
} from "react";
import {
    type PendingUpload,
    PendingUploadRow,
} from "@/components/dashboard/pending-upload-row";
import {
    type KindFilter,
    RecordingListToolbar,
    type SearchScope,
    type SortOrder,
} from "@/components/dashboard/recording-list-toolbar";
import { RecordingRow } from "@/components/dashboard/recording-row";
import { MeetingRow } from "@/components/meetings/meeting-row";
import type { MeetingRowData } from "@/components/meetings/types";
import { Card, CardContent } from "@/components/ui/card";
import { useViewerTimeZone } from "@/hooks/use-date-time-formatter";
import { useFolderLabel } from "@/hooks/use-folder-label";
import { useLiveNow } from "@/hooks/use-live-now";
import { folderDisplayPath } from "@/lib/folders/labels";
import { createDateGroupLabel } from "@/lib/format-date";
import {
    fetchItemSearch,
    type SearchClient,
    searchItemsVersion,
} from "@/lib/search/client-search";
import type { ItemSearchHit, ItemSearchResult } from "@/lib/search/item-search";
import {
    MAX_SEARCH_ITEM_ID_LENGTH,
    MAX_SEARCH_ITEM_IDS,
} from "@/lib/search/types";
import type { DateTimeFormat } from "@/types/common";
import type {
    RecordingFolder,
    RecordingFolderAssignment,
} from "@/types/folder";
import type { Recording } from "@/types/recording";

export type { PendingUpload } from "@/components/dashboard/pending-upload-row";
export type {
    KindFilter,
    SearchScope,
    SortOrder,
} from "@/components/dashboard/recording-list-toolbar";

type SearchStatus = "pending" | "complete" | "error" | "incomplete";

interface RecordingListProps {
    recordings: Recording[];
    meetings?: MeetingRowData[];
    currentMeetingId?: string | null;
    onSelectMeeting?: (id: string) => void;
    /** Offers the Mail channel; it also shows once the pile holds mail. */
    mailEnabled?: boolean;
    currentRecording: Recording | null;
    pendingUploads: PendingUpload[];
    inFlightActions: Map<string, "transcribing" | "summarizing">;
    sharedItemIds?: ReadonlySet<string>;
    onSelect: (recording: Recording) => void;
    onItemHover?: (recording: Recording | null) => void;
    onDelete: (recording: Recording) => Promise<void>;
    initialDateTimeFormat: DateTimeFormat;
    initialSortOrder: SortOrder;
    initialKindFilter?: KindFilter;
    initialChunkSize: number;
    locationKey?: string;
    /** The location header, given how many items the list shows. */
    header?: (shownCount: number) => React.ReactNode;
    navigationContent?: React.ReactNode;
    canCurate?: boolean;
    isOrgAccount?: boolean;
    onFolderCreated?: (folder: RecordingFolder) => void;
    folder?: RecordingFolder | null;
    folders?: RecordingFolder[];
    rowLocations?: Map<string, RecordingFolder[]>;
    assignments?: RecordingFolderAssignment[];
    onAssignRecording?: (
        recordingId: string,
        folderId: string,
    ) => Promise<void>;
    onMoveRecording?: (
        recordingId: string,
        from: string,
        to: string,
    ) => Promise<void>;
    /** The library used to display folder labels. */
    searchView?: "private" | "org";
    emptyState?: React.ReactNode;
    resetToRecentKey?: number;
}

export interface RecordingListHandle {
    focusSearch: () => void;
    next: () => void;
    prev: () => void;
}

function persistSetting(field: string, value: unknown) {
    fetch("/api/settings/user", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [field]: value }),
    }).catch(() => {});
}

export function RecordingList({
    recordings,
    meetings = [],
    currentMeetingId,
    onSelectMeeting,
    mailEnabled = false,
    currentRecording,
    pendingUploads,
    inFlightActions,
    sharedItemIds,
    onSelect,
    onItemHover,
    onDelete,
    initialDateTimeFormat,
    initialSortOrder,
    initialKindFilter = "all",
    initialChunkSize,
    locationKey = "recent",
    header,
    navigationContent,
    canCurate,
    isOrgAccount = false,
    onFolderCreated,
    folder = null,
    folders = [],
    rowLocations = new Map(),
    assignments = [],
    onAssignRecording,
    onMoveRecording,
    searchView = "private",
    emptyState,
    resetToRecentKey = 0,
    ref,
}: RecordingListProps & { ref?: React.Ref<RecordingListHandle> }) {
    const i18n = useExtracted();
    const locale = useLocale();
    const timeZone = useViewerTimeZone();
    const now = useLiveNow();
    const collator = useMemo(() => new Intl.Collator(locale), [locale]);
    const folderLabel = useFolderLabel();
    const [dateTimeFormat] = useState<DateTimeFormat>(initialDateTimeFormat);
    const [sortOrder, setSortOrder] = useState<SortOrder>(initialSortOrder);
    const [kindFilter, setKindFilter] = useState<KindFilter>(initialKindFilter);
    const [searchScopes, setSearchScopes] = useState<Set<SearchScope>>(
        () => new Set(["title", "content", "summary"]),
    );
    const searchScopeKey = [...searchScopes].sort().join(",");
    const channelCounts = useMemo(
        () => ({
            audio: recordings.filter((recording) => recording.kind !== "mail")
                .length,
            mail: recordings.filter((recording) => recording.kind === "mail")
                .length,
        }),
        [recordings],
    );
    const showMail = mailEnabled || channelCounts.mail > 0;
    const kindShown = showMail ? kindFilter : "all";
    const [query, setQuery] = useState("");
    const searchClient = useRef<SearchClient>(null);
    const searchQuery = query.trim();
    const scopedToFolder = folder !== null;
    const searchViewKey = useMemo(
        () =>
            [...new Set(recordings.map((row) => row.view ?? "private"))]
                .sort()
                .join(","),
        [recordings],
    );
    const itemsVersion = useMemo(
        () => searchItemsVersion(recordings),
        [recordings],
    );
    const folderItemParams = useMemo(() => {
        if (
            !scopedToFolder ||
            recordings.length > MAX_SEARCH_ITEM_IDS ||
            recordings.some(({ id }) => id.length > MAX_SEARCH_ITEM_ID_LENGTH)
        )
            return "";
        const params = new URLSearchParams();
        for (const id of [...new Set(recordings.map((row) => row.id))].sort())
            params.append("itemId", id);
        return params.toString();
    }, [recordings, scopedToFolder]);
    const minQuery = searchScopes.has("content") ? 2 : 1;
    const requestKey =
        searchQuery.length >= minQuery && searchViewKey
            ? JSON.stringify([
                  searchQuery,
                  searchScopeKey,
                  searchViewKey,
                  searchView,
                  locationKey,
                  itemsVersion,
                  folderItemParams,
              ])
            : null;
    const [serverSearch, setServerSearch] = useState<{
        key: string;
        status: SearchStatus;
        hits: ReadonlyMap<string, ItemSearchHit["matches"]>;
    } | null>(null);
    const currentSearch =
        serverSearch?.key === requestKey ? serverSearch : null;
    const searchStatus =
        currentSearch?.status ?? (requestKey ? "pending" : null);
    const searchHits = currentSearch?.hits;
    useEffect(() => {
        setServerSearch(null);
        if (!requestKey) return;
        const controller = new AbortController();
        const timer = setTimeout(async () => {
            const hits = new Map<string, ItemSearchHit["matches"]>();
            const params = new URLSearchParams(folderItemParams);
            params.set("q", searchQuery);
            params.set("scope", searchScopeKey);
            for (const view of searchViewKey.split(","))
                params.append("view", view);
            const publish = (status: SearchStatus) => {
                if (controller.signal.aborted) return;
                setServerSearch({
                    key: requestKey,
                    status,
                    hits: new Map(hits),
                });
            };
            try {
                for (;;) {
                    const response = await fetchItemSearch(
                        searchClient,
                        params,
                        controller.signal,
                    );
                    if (!response.ok) throw new Error();
                    const data: ItemSearchResult = await response.json();
                    controller.signal.throwIfAborted();
                    for (const hit of data.hits) hits.set(hit.id, hit.matches);
                    if (data.complete) {
                        publish("complete");
                        return;
                    }
                    if (
                        !data.continueBefore ||
                        data.continueBefore === params.get("before")
                    ) {
                        publish("incomplete");
                        return;
                    }
                    params.set("before", data.continueBefore);
                    publish("pending");
                }
            } catch {
                publish("error");
            }
        }, 300);
        return () => {
            clearTimeout(timer);
            controller.abort();
        };
    }, [
        requestKey,
        searchScopeKey,
        searchQuery,
        searchViewKey,
        folderItemParams,
    ]);
    // Only the recordings a Learn review waits on.
    const [needsReviewOnly, setNeedsReviewOnly] = useState(false);
    const reviewCount = useMemo(
        () => recordings.filter((r) => r.needsReview).length,
        [recordings],
    );
    const [visibleCount, setVisibleCount] = useState(initialChunkSize);
    const searchRef = useRef<HTMLInputElement>(null);
    const previousLocation = useRef(locationKey);
    const scrollRef = useRef<HTMLDivElement>(null);
    const sentinelRef = useRef<HTMLDivElement>(null);
    const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

    const setSortOrderPersisted = useCallback((next: SortOrder) => {
        setSortOrder(next);
        persistSetting("recordingListSortOrder", next);
    }, []);
    const setKindFilterPersisted = useCallback((next: KindFilter) => {
        setKindFilter(next);
        persistSetting("chatterKindFilter", next);
    }, []);

    const registerRowRef = useCallback(
        (id: string, el: HTMLButtonElement | null) => {
            if (el) rowRefs.current.set(id, el);
            else rowRefs.current.delete(id);
        },
        [],
    );

    const assignedByRecording = useMemo(() => {
        const result = new Map<string, Set<string>>();
        for (const assignment of assignments) {
            const ids = result.get(assignment.recordingId) ?? new Set<string>();
            ids.add(assignment.folderId);
            result.set(assignment.recordingId, ids);
        }
        return result;
    }, [assignments]);

    const foldersById = useMemo(
        () => new Map(folders.map((folder) => [folder.id, folder])),
        [folders],
    );
    const firstFolders = useMemo(() => {
        const result = new Map<
            string,
            { folder: RecordingFolder; path: string }
        >();
        for (const assignment of assignments) {
            if (result.has(assignment.recordingId)) continue;
            const assigned = foldersById.get(assignment.folderId);
            if (
                !assigned ||
                assigned.access === false ||
                (searchView === "org" && assigned.scope !== "org")
            )
                continue;
            result.set(assignment.recordingId, {
                folder: assigned,
                path: folderDisplayPath(assigned, foldersById, folderLabel),
            });
        }
        return result;
    }, [assignments, foldersById, folderLabel, searchView]);

    const filtered = useMemo(() => {
        const q = query.trim().toLowerCase();
        const ofKind =
            kindShown === "all"
                ? recordings
                : recordings.filter((r) => (r.kind ?? "audio") === kindShown);
        const pool =
            needsReviewOnly && reviewCount > 0
                ? ofKind.filter((r) => r.needsReview)
                : ofKind;
        const base = q
            ? pool.filter((r) => {
                  const matches = searchHits?.get(r.id);
                  return (
                      (matches &&
                          Object.hasOwn(matches, r.view ?? "private")) ||
                      (searchScopes.has("title") &&
                          r.filename.toLowerCase().includes(q))
                  );
              })
            : pool;

        const sorted = [...base];
        switch (sortOrder) {
            case "newest":
                sorted.sort(
                    (a, b) =>
                        new Date(b.startTime).getTime() -
                        new Date(a.startTime).getTime(),
                );
                break;
            case "oldest":
                sorted.sort(
                    (a, b) =>
                        new Date(a.startTime).getTime() -
                        new Date(b.startTime).getTime(),
                );
                break;
            case "duration":
                sorted.sort(
                    (a, b) =>
                        b.duration - a.duration || a.id.localeCompare(b.id),
                );
                break;
            case "size":
                sorted.sort(
                    (a, b) =>
                        b.filesize - a.filesize || a.id.localeCompare(b.id),
                );
                break;
            case "name":
                sorted.sort((a, b) => collator.compare(a.filename, b.filename));
                break;
        }
        return sorted;
    }, [
        recordings,
        query,
        searchHits,
        sortOrder,
        needsReviewOnly,
        reviewCount,
        kindShown,
        searchScopes,
        collator,
    ]);

    const visibleMeetings = useMemo(
        () =>
            meetings.filter(
                (meeting) =>
                    kindShown === "all" &&
                    !needsReviewOnly &&
                    meeting.title
                        .toLocaleLowerCase()
                        .includes(query.trim().toLocaleLowerCase()),
            ),
        [meetings, kindShown, needsReviewOnly, query],
    );
    const entries = useMemo(
        () =>
            [
                ...filtered.map((recording) => ({
                    id: recording.id,
                    startTime: recording.startTime,
                    filename: recording.filename,
                    duration: recording.duration,
                    filesize: recording.filesize,
                    recording,
                    meeting: null as MeetingRowData | null,
                })),
                ...visibleMeetings.map((meeting) => ({
                    id: meeting.id,
                    startTime: meeting.start ?? meeting.createdAt,
                    filename: meeting.title,
                    duration: 0,
                    filesize: 0,
                    recording: null as Recording | null,
                    meeting,
                })),
            ].sort((a, b) => {
                const aFuture = Boolean(
                    a.meeting?.timeSet &&
                        Date.parse(a.startTime) > now.getTime(),
                );
                const bFuture = Boolean(
                    b.meeting?.timeSet &&
                        Date.parse(b.startTime) > now.getTime(),
                );
                if (aFuture !== bFuture) return aFuture ? -1 : 1;
                if (aFuture)
                    return Date.parse(a.startTime) - Date.parse(b.startTime);
                if (sortOrder === "name")
                    return collator.compare(a.filename, b.filename);
                if (sortOrder === "duration")
                    return b.duration - a.duration || a.id.localeCompare(b.id);
                if (sortOrder === "size")
                    return b.filesize - a.filesize || a.id.localeCompare(b.id);
                return (
                    (sortOrder === "oldest" ? 1 : -1) *
                    (Date.parse(a.startTime) - Date.parse(b.startTime))
                );
            }),
        [filtered, visibleMeetings, sortOrder, collator, now],
    );
    const selectEntry = useCallback(
        (entry: (typeof entries)[number]) => {
            if (entry.meeting) onSelectMeeting?.(entry.id);
            else if (entry.recording) onSelect(entry.recording);
        },
        [onSelectMeeting, onSelect],
    );
    const visible = entries.slice(0, visibleCount);

    const grouped = useMemo(() => {
        const dateGroupLabel = createDateGroupLabel(
            {
                today: i18n("Today"),
                yesterday: i18n("Yesterday"),
                thisWeek: i18n("This week"),
                earlierThisMonth: i18n("Earlier this month"),
            },
            locale,
            timeZone,
            now,
        );
        const groups: { label: string | null; items: typeof entries }[] = [];
        for (const r of visible) {
            const label =
                r.meeting?.timeSet && Date.parse(r.startTime) > now.getTime()
                    ? i18n("Upcoming")
                    : sortOrder === "name" ||
                        sortOrder === "duration" ||
                        sortOrder === "size"
                      ? null
                      : dateGroupLabel(r.startTime);
            const last = groups[groups.length - 1];
            if (last && last.label === label) {
                last.items.push(r);
            } else {
                groups.push({ label, items: [r] });
            }
        }
        return groups;
    }, [i18n, locale, now, sortOrder, timeZone, visible]);

    // Reset visibleCount when the filter changes so search results
    // aren't accidentally truncated.
    useEffect(() => {
        if (previousLocation.current !== locationKey)
            scrollRef.current?.scrollTo?.({ top: 0 });
        previousLocation.current = locationKey;
        setVisibleCount(initialChunkSize);
    }, [initialChunkSize, locationKey]);
    useEffect(() => {
        if (resetToRecentKey === 0) return;
        setQuery("");
        setSortOrder("newest");
        setKindFilter("all");
        setSearchScopes(new Set(["title", "content", "summary"]));
        setNeedsReviewOnly(false);
        setVisibleCount(initialChunkSize);
    }, [initialChunkSize, resetToRecentKey]);
    useEffect(() => {
        setVisibleCount((c) =>
            c > entries.length ? Math.max(initialChunkSize, entries.length) : c,
        );
    }, [entries.length, initialChunkSize]);

    useEffect(() => {
        const el = sentinelRef.current;
        if (!el) return;
        const media = window.matchMedia?.("(min-width: 1024px)");
        let observer: IntersectionObserver;
        const observe = () => {
            observer?.disconnect();
            observer = new IntersectionObserver(
                (observed) => {
                    if (observed.some((entry) => entry.isIntersecting))
                        setVisibleCount((count) =>
                            Math.min(count + initialChunkSize, entries.length),
                        );
                },
                {
                    root: media?.matches ? scrollRef.current : null,
                    rootMargin: "200px",
                },
            );
            observer.observe(el);
        };
        observe();
        media?.addEventListener("change", observe);
        return () => {
            observer.disconnect();
            media?.removeEventListener("change", observe);
        };
    }, [entries.length, initialChunkSize]);

    useImperativeHandle(
        ref,
        () => ({
            focusSearch: () => searchRef.current?.focus(),
            next: () => {
                const list = entries;
                if (list.length === 0) return;
                const selectedId = currentMeetingId ?? currentRecording?.id;
                const idx = selectedId
                    ? list.findIndex(
                          (r) =>
                              r.id === selectedId ||
                              r.meeting?.meetingItemId === selectedId,
                      )
                    : -1;
                const nextIdx = Math.min(idx + 1, list.length - 1);
                const target = list[Math.max(0, nextIdx)];
                if (target) {
                    setVisibleCount((count) =>
                        Math.max(count, list.indexOf(target) + 1),
                    );
                    selectEntry(target);
                    rowRefs.current
                        .get(target.id)
                        ?.scrollIntoView({ block: "nearest" });
                }
            },
            prev: () => {
                const list = entries;
                if (list.length === 0) return;
                const selectedId = currentMeetingId ?? currentRecording?.id;
                const idx = selectedId
                    ? list.findIndex(
                          (r) =>
                              r.id === selectedId ||
                              r.meeting?.meetingItemId === selectedId,
                      )
                    : 0;
                const prevIdx = Math.max(0, idx - 1);
                const target = list[prevIdx];
                if (target) {
                    setVisibleCount((count) =>
                        Math.max(count, list.indexOf(target) + 1),
                    );
                    selectEntry(target);
                    rowRefs.current
                        .get(target.id)
                        ?.scrollIntoView({ block: "nearest" });
                }
            },
        }),
        [entries, currentMeetingId, currentRecording, selectEntry],
    );

    let searchMessage = null;
    if (searchQuery.length === 1 && searchScopes.has("content")) {
        searchMessage = i18n("Enter at least 2 characters to search content.");
    } else if (searchStatus === "pending") {
        searchMessage = i18n("Searching…");
    } else if (searchStatus === "error") {
        searchMessage = i18n("Could not search. Try again.");
    } else if (searchStatus === "incomplete") {
        searchMessage = i18n(
            "More results may be available. Refine your search.",
        );
    }

    const rowPadding = "px-4 py-3";

    let emptyMessage = i18n("No recordings yet.");
    if (folder) emptyMessage = i18n("This folder is empty");
    if (query) emptyMessage = i18n("No recordings match your search.");

    return (
        <Card
            hasNoPadding
            className="flex h-full min-h-0 flex-col overflow-hidden"
        >
            <div className="shrink-0">
                {header?.(filtered.length + visibleMeetings.length)}
                <RecordingListToolbar
                    query={query}
                    onQueryChange={setQuery}
                    onEnterSelectFirst={() => {
                        if (entries.length > 0) selectEntry(entries[0]);
                    }}
                    searchRef={searchRef}
                    channelCounts={channelCounts}
                    sortOrder={sortOrder}
                    onSortOrderChange={setSortOrderPersisted}
                    reviewCount={reviewCount}
                    needsReviewOnly={needsReviewOnly && reviewCount > 0}
                    onNeedsReviewOnlyChange={setNeedsReviewOnly}
                    showMail={showMail}
                    kindFilter={kindShown}
                    onKindFilterChange={setKindFilterPersisted}
                    searchScopes={searchScopes}
                    onSearchScopesChange={setSearchScopes}
                />
                {searchMessage && (
                    <output className="block px-4 py-2 text-xs text-muted-foreground">
                        {searchMessage}
                    </output>
                )}
            </div>
            <CardContent
                ref={scrollRef}
                className="min-h-0 flex-1 p-0 lg:overflow-y-auto"
                data-library-scroll="true"
            >
                {navigationContent}

                {pendingUploads.length > 0 && (
                    <div className="divide-y bg-muted/30">
                        {pendingUploads.map((p) => (
                            <PendingUploadRow
                                key={p.id}
                                upload={p}
                                rowPadding={rowPadding}
                            />
                        ))}
                    </div>
                )}

                <div>
                    {grouped.map((group, gi) => (
                        <div
                            key={group.label ?? `__ungrouped-${gi.toString()}`}
                        >
                            {group.label && (
                                <div className="sticky top-0 z-10 bg-background/85 px-4 pt-2 pb-0.5 text-[10px] font-semibold uppercase leading-none tracking-wider text-muted-foreground/70 backdrop-blur supports-[backdrop-filter]:bg-background/60">
                                    {group.label}
                                </div>
                            )}
                            <div className="divide-y">
                                {group.items.map((entry) => {
                                    if (entry.meeting && onSelectMeeting)
                                        return (
                                            <MeetingRow
                                                key={entry.id}
                                                meeting={entry.meeting}
                                                folders={entry.meeting.folders.flatMap(
                                                    (placement) => {
                                                        const candidate =
                                                            foldersById.get(
                                                                placement.id,
                                                            );
                                                        return candidate &&
                                                            candidate.access !==
                                                                false &&
                                                            candidate.id !==
                                                                folder?.id
                                                            ? [candidate]
                                                            : [];
                                                    },
                                                )}
                                                selected={
                                                    currentMeetingId ===
                                                        entry.id ||
                                                    currentMeetingId ===
                                                        entry.meeting
                                                            .meetingItemId
                                                }
                                                onSelect={onSelectMeeting}
                                                registerRef={registerRowRef}
                                            />
                                        );
                                    const recording = entry.recording;
                                    if (!recording) return null;
                                    return (
                                        <RecordingRow
                                            key={recording.id}
                                            recording={recording}
                                            isSelected={
                                                currentRecording?.id ===
                                                recording.id
                                            }
                                            inFlight={inFlightActions.get(
                                                recording.id,
                                            )}
                                            snippet={
                                                searchHits?.get(recording.id)?.[
                                                    recording.view ?? "private"
                                                ] ?? null
                                            }
                                            firstFolder={firstFolders.get(
                                                recording.id,
                                            )}
                                            isCompact={false}
                                            rowPadding={rowPadding}
                                            dateTimeFormat={dateTimeFormat}
                                            now={now}
                                            onSelect={onSelect}
                                            onItemHover={onItemHover}
                                            onDelete={onDelete}
                                            shared={sharedItemIds?.has(
                                                recording.id,
                                            )}
                                            registerRef={registerRowRef}
                                            folderLocations={rowLocations.get(
                                                recording.id,
                                            )}
                                            sourceFolder={folder}
                                            folders={folders}
                                            assignedIds={assignedByRecording.get(
                                                recording.id,
                                            )}
                                            canCurate={canCurate}
                                            isOrgAccount={isOrgAccount}
                                            onFolderCreated={onFolderCreated}
                                            onAssignRecording={
                                                onAssignRecording
                                            }
                                            onMoveRecording={onMoveRecording}
                                        />
                                    );
                                })}
                            </div>
                        </div>
                    ))}

                    {!searchMessage &&
                        filtered.length === 0 &&
                        visibleMeetings.length === 0 &&
                        pendingUploads.length === 0 && (
                            <div className="flex flex-col items-center justify-center py-10 text-center">
                                <MessagesSquare className="mb-2 size-8 text-muted-foreground" />
                                <p className="text-sm text-muted-foreground">
                                    {emptyMessage}
                                </p>
                                {folder && !query && (
                                    <p className="mt-2 px-4 text-xs text-muted-foreground">
                                        {i18n(
                                            "Drag a recording onto this folder, or add it from its detail view. Recordings can appear in more than one folder.",
                                        )}
                                    </p>
                                )}
                                {emptyState}
                            </div>
                        )}

                    <div ref={sentinelRef} className="h-4" aria-hidden="true" />
                </div>
            </CardContent>
        </Card>
    );
}
