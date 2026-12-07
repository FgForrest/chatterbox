"use client";

import { Combine, Loader2, Search } from "lucide-react";
import { useExtracted } from "next-intl";
import {
    Fragment,
    useCallback,
    useEffect,
    useId,
    useRef,
    useState,
} from "react";
import { toast } from "sonner";
import {
    previewTaskMerge,
    type TaskMergeOptions,
    TaskRequestError,
} from "@/components/tasks/task-api";
import { Button } from "@/components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "@/components/ui/dialog";
import { ActionTooltip } from "@/components/ui/tooltip";
import { getPasswordManagerAttributes } from "@/lib/password-manager";
import type {
    MergeCandidatePage,
    MergeCandidateRef,
    MergeCandidateView,
} from "@/lib/tasks/proposals";
import type { TaskMergePreview } from "@/lib/tasks/tasks";
import { cn } from "@/lib/utils";

const PAGE_SIZE = 20;

export interface TaskMergeResult {
    ownerNotified?: boolean;
}

/** Search and keyboard-select an eligible open task to merge into. */
export function MergeTaskPicker({
    itemId,
    sourceTaskId,
    taskVersion,
    label,
    searchLabel,
    inlineTrigger = false,
    onMerge,
}: {
    itemId: string | null;
    sourceTaskId: string;
    taskVersion?: number;
    label?: string;
    searchLabel?: string;
    inlineTrigger?: boolean;
    onMerge: (
        targetTaskId: string,
        options?: TaskMergeOptions,
    ) => Promise<TaskMergeResult | boolean>;
}) {
    const i18n = useExtracted();
    const searchError = i18n("Could not search tasks");
    const searchErrorRef = useRef(searchError);
    searchErrorRef.current = searchError;
    const listId = useId();
    const request = useRef<AbortController | null>(null);
    const lastConsumedId = useRef<string | undefined>(undefined);
    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState("");
    const [lexical, setLexical] = useState<MergeCandidateView[]>([]);
    const [similar, setSimilar] = useState<MergeCandidateView[]>([]);
    const [similarLoading, setSimilarLoading] = useState(false);
    const [showAllSimilar, setShowAllSimilar] = useState(false);
    const [nextOffset, setNextOffset] = useState<number | null>(null);
    const [remaining, setRemaining] = useState<MergeCandidateRef[]>();
    const [nextWindowOffset, setNextWindowOffset] = useState<number | null>(
        null,
    );
    const [hasFolderScope, setHasFolderScope] = useState(true);
    const [active, setActive] = useState(0);
    const [selected, setSelected] = useState<string | null>(null);
    const [loading, setLoading] = useState(false);
    const [merging, setMerging] = useState(false);
    const [loadedPreview, setLoadedPreview] = useState<{
        targetId: string;
        afterRefusal: boolean;
        value: TaskMergePreview;
    } | null>(null);
    const [previewFailure, setPreviewFailure] = useState<{
        targetId: string;
        afterRefusal: boolean;
    } | null>(null);
    const [previewAttempt, setPreviewAttempt] = useState(0);
    const [confirmed, setConfirmed] = useState(false);
    const [confirmation, setConfirmation] = useState<{
        id: string;
        field: NonNullable<TaskRequestError["requiredMergeConfirmation"]>;
    }>();
    const requiredConfirmation =
        confirmation?.id === selected ? confirmation.field : undefined;
    const retryPreview = requiredConfirmation === "confirmPrivateToShared";
    const preview =
        loadedPreview?.targetId === selected &&
        loadedPreview.afterRefusal === retryPreview
            ? loadedPreview.value
            : null;
    const previewFailed =
        !preview &&
        previewFailure?.targetId === selected &&
        previewFailure.afterRefusal === retryPreview;

    useEffect(() => {
        void previewAttempt;
        setLoadedPreview(null);
        setPreviewFailure(null);
        setConfirmed(false);
        if (!open || !selected || taskVersion === undefined) return;
        let current = true;
        void previewTaskMerge(sourceTaskId, selected)
            .then((value) => {
                if (current)
                    setLoadedPreview({
                        targetId: selected,
                        afterRefusal: retryPreview,
                        value,
                    });
            })
            .catch(() => {
                if (current)
                    setPreviewFailure({
                        targetId: selected,
                        afterRefusal: retryPreview,
                    });
            });
        return () => {
            current = false;
        };
    }, [
        open,
        selected,
        sourceTaskId,
        taskVersion,
        retryPreview,
        previewAttempt,
    ]);

    const queryText = query.trim();
    const searchPage = useCallback(
        async (
            offset: number,
            signal: AbortSignal,
            similarOnly = false,
            refs?: readonly MergeCandidateRef[],
            afterId?: string,
        ) => {
            const params = new URLSearchParams({
                q: queryText,
                offset: String(offset),
                limit: String(PAGE_SIZE),
                sourceTaskId,
            });
            if (similarOnly) params.set("similar", "1");
            if (afterId) params.set("after", afterId);
            for (const ref of refs ?? []) params.append("id", ref.id);
            const response = await fetch(
                taskVersion !== undefined
                    ? `/api/tasks/${encodeURIComponent(sourceTaskId)}/merge?${params}`
                    : `/api/recordings/${encodeURIComponent(itemId ?? "")}/tasks/merge?${params}`,
                { signal },
            );
            if (!response.ok) throw new Error();
            return (await response.json()) as MergeCandidatePage;
        },
        [itemId, queryText, sourceTaskId, taskVersion],
    );

    const loadPage = useCallback(
        async (
            offset: number,
            signal: AbortSignal,
            refs?: MergeCandidateRef[],
            windowOffset: number | null = null,
        ) => {
            setLoading(true);
            try {
                const requested = refs?.length
                    ? refs.slice(0, PAGE_SIZE)
                    : undefined;
                const page = await searchPage(
                    offset,
                    signal,
                    false,
                    requested,
                    !requested && offset > 0
                        ? lastConsumedId.current
                        : undefined,
                );
                const groups = new Map(
                    requested?.map(({ id, group }) => [id, group]),
                );
                const rows = page.candidates.map((candidate) => ({
                    ...candidate,
                    group: groups.get(candidate.id) ?? candidate.group,
                }));
                const pending = requested
                    ? refs?.slice(requested.length)
                    : page.remaining;
                if (signal.aborted) return;
                lastConsumedId.current =
                    requested?.at(-1)?.id ?? rows.at(-1)?.id;
                setLexical((current) => {
                    if (offset === 0) return rows;
                    const known = new Set(current.map(({ id }) => id));
                    return [
                        ...current,
                        ...rows.filter(({ id }) => !known.has(id)),
                    ];
                });
                setRemaining(pending);
                if (requested) {
                    setNextOffset(
                        pending?.length
                            ? offset + requested.length
                            : windowOffset,
                    );
                } else {
                    setNextWindowOffset(page.nextWindowOffset ?? null);
                    setNextOffset(page.nextOffset ?? null);
                }
                if (offset === 0)
                    setHasFolderScope(page.hasFolderScope ?? true);
            } catch {
                if (!signal.aborted) toast.error(searchErrorRef.current);
            } finally {
                if (!signal.aborted) setLoading(false);
            }
        },
        [searchPage],
    );

    useEffect(() => {
        if (!open) return;
        const controller = new AbortController();
        request.current = controller;
        const { signal } = controller;
        lastConsumedId.current = undefined;
        setLexical([]);
        setSimilar([]);
        setShowAllSimilar(false);
        setNextOffset(null);
        setRemaining(undefined);
        setNextWindowOffset(null);
        setConfirmation(undefined);
        setActive(0);
        setSelected(null);
        setLoading(true);
        setSimilarLoading(queryText.length >= 2);
        const timer = window.setTimeout(
            () => {
                const lexicalPage = loadPage(0, signal);
                if (queryText.length >= 2) {
                    const similarPage = searchPage(0, signal, true).catch(
                        () => null,
                    );
                    void Promise.all([lexicalPage, similarPage]).then(
                        ([, page]) => {
                            if (signal.aborted) return;
                            setSimilar(page?.candidates ?? []);
                            setSimilarLoading(false);
                        },
                    );
                }
            },
            queryText ? 250 : 0,
        );
        return () => {
            window.clearTimeout(timer);
            controller.abort();
        };
    }, [loadPage, open, queryText, searchPage]);

    const lexicalIds = new Set(lexical.map(({ id }) => id));
    const similarOnly = similar.filter(({ id }) => !lexicalIds.has(id));
    const similarLimit = showAllSimilar
        ? similarOnly.length
        : (PAGE_SIZE - (lexical.length % PAGE_SIZE)) % PAGE_SIZE;
    const visibleSimilar =
        nextOffset === null && !loading
            ? similarOnly.slice(
                  0,
                  lexical.length === 0 ? PAGE_SIZE : similarLimit,
              )
            : [];
    const candidates = [...lexical, ...visibleSimilar];
    const hasMoreSimilar =
        nextOffset === null && visibleSimilar.length < similarOnly.length;
    const losses = preview?.losses ?? [];
    const privateConfirmation =
        preview?.privateToShared || losses.length > 0 || retryPreview;
    const proposalConfirmation =
        !privateConfirmation &&
        (requiredConfirmation === "confirmProposalDisclosure" ||
            candidates.find(({ id }) => id === selected)
                ?.requiresDisclosureConfirmation);
    const select = (id: string) => {
        if (selected !== id) {
            setConfirmed(false);
            setConfirmation(undefined);
        }
        setSelected(id);
    };

    const merge = async () => {
        if (!selected) return;
        setMerging(true);
        try {
            const options: TaskMergeOptions | undefined = preview
                ? {
                      sourceVersion:
                          preview.keepId === sourceTaskId
                              ? preview.keepVersion
                              : preview.mergeVersion,
                      targetVersion:
                          preview.keepId === sourceTaskId
                              ? preview.mergeVersion
                              : preview.keepVersion,
                      confirmPrivateToShared:
                          confirmed && Boolean(privateConfirmation),
                  }
                : privateConfirmation
                  ? { confirmPrivateToShared: confirmed }
                  : proposalConfirmation
                    ? { confirmProposalDisclosure: confirmed }
                    : undefined;
            const result = await onMerge(selected, options);
            if (result === false) return;
            setOpen(false);
            if (typeof result === "object" && result.ownerNotified) {
                toast.success(
                    i18n(
                        "Merged. The target's owner was notified, and differences were sent to them.",
                    ),
                );
            } else {
                toast.success(i18n("Tasks merged"));
            }
        } catch (error) {
            if (
                error instanceof TaskRequestError &&
                error.requiredMergeConfirmation
            ) {
                setConfirmation({
                    id: selected,
                    field: error.requiredMergeConfirmation,
                });
                setConfirmed(false);
            } else {
                toast.error(i18n("Could not save the task"));
            }
        } finally {
            setMerging(false);
        }
    };

    return (
        <Dialog open={open} onOpenChange={setOpen}>
            {inlineTrigger ? (
                <ActionTooltip label={label ?? i18n("Merge into another task")}>
                    <DialogTrigger asChild>
                        <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            aria-label={
                                label ?? i18n("Merge into another task")
                            }
                            className="text-muted-foreground hover:text-foreground"
                        >
                            <Combine className="size-3" aria-hidden="true" />
                        </Button>
                    </DialogTrigger>
                </ActionTooltip>
            ) : (
                <DialogTrigger asChild>
                    <Button type="button" size="sm" variant="ghost">
                        <Combine className="size-3.5" aria-hidden="true" />
                        {label ?? i18n("Merge into another task")}
                    </Button>
                </DialogTrigger>
            )}
            <DialogContent className="sm:max-w-xl">
                <DialogHeader>
                    <DialogTitle>{i18n("Merge into another task")}</DialogTitle>
                    <DialogDescription>
                        {i18n("Choose the open task that should remain.")}
                    </DialogDescription>
                </DialogHeader>
                <div className="space-y-2">
                    <label className="relative block">
                        <span className="sr-only">
                            {searchLabel ?? i18n("Search tasks")}
                        </span>
                        <Search
                            className="absolute top-2.5 left-2.5 size-4 text-muted-foreground"
                            aria-hidden="true"
                        />
                        <input
                            type="search"
                            {...getPasswordManagerAttributes()}
                            value={query}
                            onChange={(event) => setQuery(event.target.value)}
                            onKeyDown={(event) => {
                                if (candidates.length === 0) return;
                                if (event.key === "ArrowDown") {
                                    event.preventDefault();
                                    setActive((value) =>
                                        Math.min(
                                            value + 1,
                                            candidates.length - 1,
                                        ),
                                    );
                                } else if (event.key === "ArrowUp") {
                                    event.preventDefault();
                                    setActive((value) =>
                                        Math.max(value - 1, 0),
                                    );
                                } else if (
                                    event.key === "Enter" &&
                                    candidates[active]
                                ) {
                                    event.preventDefault();
                                    select(candidates[active].id);
                                }
                            }}
                            role="combobox"
                            aria-expanded="true"
                            aria-controls={listId}
                            aria-activedescendant={
                                candidates[active]
                                    ? `${listId}-${candidates[active].id}`
                                    : undefined
                            }
                            placeholder={searchLabel ?? i18n("Search tasks")}
                            className="h-9 w-full rounded-md border bg-background pr-3 pl-9 text-sm"
                        />
                    </label>
                    <div
                        id={listId}
                        role="listbox"
                        aria-label={i18n("Merge targets")}
                        className="max-h-72 space-y-1 overflow-y-auto"
                    >
                        {(loading ||
                            (similarLoading && !candidates.length)) && (
                            <p
                                role="presentation"
                                className="flex items-center gap-2 p-3 text-sm text-muted-foreground"
                            >
                                <Loader2
                                    className="size-4 animate-spin"
                                    aria-hidden="true"
                                />
                                {i18n("Searching tasks…")}
                            </p>
                        )}
                        {!loading &&
                            !similarLoading &&
                            candidates.length === 0 && (
                                <p
                                    role="presentation"
                                    className="p-3 text-sm text-muted-foreground"
                                >
                                    {i18n("No matching open tasks")}
                                </p>
                            )}
                        {(["folder", "other", "similar"] as const).map(
                            (group) => {
                                const rows = candidates.flatMap(
                                    (candidate, index) =>
                                        candidate.group === group
                                            ? [{ candidate, index }]
                                            : [],
                                );
                                if (!rows.length) return null;
                                const options = rows.map(
                                    ({ candidate, index }) => (
                                        <button
                                            key={candidate.id}
                                            id={`${listId}-${candidate.id}`}
                                            type="button"
                                            role="option"
                                            aria-selected={
                                                selected === candidate.id
                                            }
                                            onMouseMove={() => setActive(index)}
                                            onClick={() => select(candidate.id)}
                                            className={cn(
                                                "block w-full rounded-md border p-2 text-left text-sm",
                                                active === index &&
                                                    "border-primary",
                                                selected === candidate.id &&
                                                    "bg-primary/10 ring-1 ring-primary",
                                            )}
                                        >
                                            <span className="block font-medium">
                                                {candidate.text}
                                            </span>
                                            <span className="block text-xs text-muted-foreground">
                                                {candidate.assignee?.name ??
                                                    i18n("Unassigned")}{" "}
                                                ·{" "}
                                                {candidate.dueDate ??
                                                    candidate.duePhrase ??
                                                    i18n("No due date")}{" "}
                                                ·{" "}
                                                {candidate.homeItem?.title ??
                                                    (candidate.direct
                                                        ? i18n("Direct task")
                                                        : i18n("Own task"))}
                                            </span>
                                        </button>
                                    ),
                                );
                                if (!hasFolderScope && group !== "similar")
                                    return (
                                        <Fragment key={group}>
                                            {options}
                                        </Fragment>
                                    );
                                const labelId = `${listId}-${group}-label`;
                                const hintId =
                                    group === "similar"
                                        ? `${listId}-similar-hint`
                                        : undefined;
                                return (
                                    <fieldset
                                        key={group}
                                        aria-labelledby={labelId}
                                        aria-describedby={hintId}
                                        className="min-w-0 space-y-1"
                                    >
                                        <legend
                                            id={labelId}
                                            className={
                                                group === "folder"
                                                    ? "sr-only"
                                                    : "px-2 pt-2 text-xs font-medium text-muted-foreground"
                                            }
                                        >
                                            {group === "folder"
                                                ? i18n("In this folder")
                                                : group === "other"
                                                  ? i18n("Outside this folder")
                                                  : i18n("Similar tasks")}
                                        </legend>
                                        {hintId && (
                                            <p
                                                id={hintId}
                                                className="px-2 text-xs text-muted-foreground"
                                            >
                                                {i18n(
                                                    "These don't contain “{query}”",
                                                    { query: queryText },
                                                )}
                                            </p>
                                        )}
                                        {options}
                                    </fieldset>
                                );
                            },
                        )}
                    </div>
                    {(nextOffset !== null || hasMoreSimilar) && (
                        <Button
                            type="button"
                            variant="ghost"
                            className="w-full"
                            disabled={loading}
                            onClick={() => {
                                if (nextOffset === null)
                                    setShowAllSimilar(true);
                                else if (request.current)
                                    void loadPage(
                                        nextOffset,
                                        request.current.signal,
                                        remaining,
                                        nextWindowOffset,
                                    );
                            }}
                        >
                            {loading
                                ? i18n("Searching tasks…")
                                : i18n("Show more tasks")}
                        </Button>
                    )}
                </div>
                {previewFailed && (
                    <div
                        role="alert"
                        className="flex items-center justify-between gap-2 rounded-md border border-destructive/40 p-2 text-sm"
                    >
                        <span>{i18n("Could not load the merge result.")}</span>
                        <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() =>
                                setPreviewAttempt((attempt) => attempt + 1)
                            }
                        >
                            {i18n("Try again")}
                        </Button>
                    </div>
                )}
                {preview && (
                    <div className="space-y-2 rounded-md border border-dashed p-3 text-sm">
                        <p className="font-medium">{i18n("Result")}</p>
                        <p className="whitespace-pre-wrap">{preview.text}</p>
                        {preview.note && (
                            <p className="whitespace-pre-wrap border-l-2 pl-2">
                                {preview.note}
                            </p>
                        )}
                        <p>
                            {i18n("Due date")}:{" "}
                            {preview.dueDate ?? i18n("No due date")}
                        </p>
                        <p className="text-xs text-muted-foreground">
                            {i18n(
                                "Links and followers of both tasks stay. This cannot be undone.",
                            )}
                        </p>
                    </div>
                )}
                {(privateConfirmation || proposalConfirmation) && (
                    <label className="flex gap-2 rounded-md bg-amber-500/10 p-2 text-sm">
                        <input
                            type="checkbox"
                            checked={confirmed}
                            onChange={(event) =>
                                setConfirmed(event.target.checked)
                            }
                        />
                        <span className="space-y-1">
                            {losses.map((loss, index) => (
                                <span
                                    className="block"
                                    key={
                                        loss.kind === "person"
                                            ? `${loss.name}-${index}`
                                            : loss.kind
                                    }
                                >
                                    {loss.kind === "person"
                                        ? i18n(
                                              "{name} will lose access to the task.",
                                              { name: loss.name },
                                          )
                                        : loss.kind === "itemShares"
                                          ? i18n(
                                                "Some people with whom the item is shared will lose access to the task.",
                                            )
                                          : i18n(
                                                "Some restricted folder members will lose access to the task.",
                                            )}
                                </span>
                            ))}
                            <span className="block">
                                {privateConfirmation
                                    ? preview?.audience?.kind === "person"
                                        ? i18n(
                                              "{name} will see the moved text and note. Confirm to merge.",
                                              { name: preview.audience.name },
                                          )
                                        : preview?.audience?.kind === "item"
                                          ? i18n(
                                                "People who can see the item will see the moved text and note. Confirm to merge.",
                                            )
                                          : preview?.audience?.kind ===
                                              "organization"
                                            ? i18n(
                                                  "The Organization task will remain. Your private text and note will be visible to everyone who can see it. Confirm to merge.",
                                              )
                                            : losses.length
                                              ? i18n(
                                                    "Confirm who will gain or lose access to the task when you merge.",
                                                )
                                              : i18n(
                                                    "People who can see the remaining task will see the moved text and note. Confirm to merge.",
                                                )
                                    : i18n(
                                          "Merging may reveal the proposal’s source or evidence to people who can see the Organization task. Confirm to merge.",
                                      )}
                            </span>
                        </span>
                    </label>
                )}
                <DialogFooter>
                    <Button
                        type="button"
                        disabled={
                            !selected ||
                            merging ||
                            ((privateConfirmation || proposalConfirmation) &&
                                !confirmed) ||
                            (taskVersion !== undefined && !preview)
                        }
                        onClick={() => void merge()}
                    >
                        {merging && (
                            <Loader2
                                className="size-4 animate-spin"
                                aria-hidden="true"
                            />
                        )}
                        {i18n("Merge task")}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
