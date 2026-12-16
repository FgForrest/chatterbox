"use client";

import {
    ListChecks,
    Loader2,
    MessageSquareText,
    Pencil,
    RefreshCw,
    Sparkles,
    TriangleAlert,
} from "lucide-react";
import { useExtracted, useLocale } from "next-intl";
import {
    type ReactNode,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import { toast } from "sonner";
import { useTimeZone } from "use-intl/react";
import { MarkdownActions } from "@/components/dashboard/markdown-actions";
import { HelpLink } from "@/components/help/help-button";
import { useItemPartVersion } from "@/components/items/item-detail-store";
import { Markdown } from "@/components/markdown";
import { RecordingAgendaContext } from "@/components/meetings/recording-agenda-context";
import { ProvenanceLine } from "@/components/pipeline/provenance-line";
import {
    WorkflowWidget,
    WorkflowWidgetLine,
    WorkflowWidgetRunLine,
} from "@/components/pipeline/workflow-widget";
import { SourceSwitcher } from "@/components/source-switcher";
import { SummaryEditor } from "@/components/summary/summary-editor";
import { SummaryRemarksDialog } from "@/components/summary/summary-remarks-dialog";
import type { SpeakerChoice } from "@/components/tasks/assignee-picker";
import { RecordingTasks } from "@/components/tasks/recording-tasks";
import { TaskReviewLink } from "@/components/tasks/task-review-dialog";
import { useRecordingTasks } from "@/components/tasks/use-recording-tasks";
import { Button } from "@/components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import { InlineEditorTrigger } from "@/components/ui/inline-editor-trigger";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@/components/ui/select";
import { ActionTooltip } from "@/components/ui/tooltip";
import {
    type SummarySource,
    type SummaryVersion,
    useTranscriptionSummary,
} from "@/hooks/use-transcription-summary";
import type { SpeakerAttributions } from "@/lib/knowledge/speaker-references";
import {
    inferSummarySpeakerNumberOffset,
    storeEditedSpeakerReferences,
    summarySpeakerReferencesForEditor,
} from "@/lib/knowledge/speaker-references";
import {
    isWorkflowWidgetLineVisible,
    type WorkflowWidgetState,
} from "@/lib/pipeline/workflow-widgets";
import type { RecordingScreenshot } from "@/lib/recordings/screenshot-metadata";
import type { RecordingView } from "@/lib/sharing/view";
import { describeMultiPass } from "@/lib/summary/multi-pass";
import { formatElapsed } from "@/lib/summary/progress-stream";

export type SummaryLearnHold = "running" | "correcting" | "review" | null;

interface SummaryWidgetProps {
    itemId: string;
    kind: "audio" | "mail";
    canChange: boolean;
    contentText?: string | null;
    canSummarize?: boolean;
    showSummary?: boolean;
    view?: RecordingView;
    source?: SummarySource;
    canSwitchSource?: boolean;
    onSourceChange?: (source: SummarySource) => void;
    sourceLabel?: string;
    speakerAttributions?: SpeakerAttributions;
    speakerLabels?: readonly string[];
    screenshots?: readonly RecordingScreenshot[];
    onScreenshotUnavailable?: (id: string) => void;
    widget?: WorkflowWidgetState;
    taskWidget?: WorkflowWidgetState;
    workflowVisible: boolean;
    profileName?: string;
    widgetId: string;
    taskWidgetId: string;
    learnHold?: SummaryLearnHold;
    refreshKey?: string | number;
    transcriptPending?: boolean;
    onResummarizeReady?: (
        action: { run: () => void; disabled: boolean } | null,
    ) => void;
}

/** One summary body and action set for recordings and mail. */
export function SummaryWidget({
    itemId,
    kind,
    canChange,
    contentText,
    canSummarize = Boolean(contentText),
    showSummary = true,
    view,
    source = "riffado",
    canSwitchSource = false,
    onSourceChange,
    sourceLabel,
    speakerAttributions = {},
    speakerLabels = [],
    screenshots,
    onScreenshotUnavailable,
    widget,
    taskWidget,
    workflowVisible,
    profileName,
    widgetId,
    taskWidgetId,
    learnHold = null,
    refreshKey = 0,
    transcriptPending,
    onResummarizeReady,
}: SummaryWidgetProps) {
    const i18n = useExtracted();
    const locale = useLocale();
    const timeZone = useTimeZone();
    const [editing, setEditing] = useState<
        (SummaryVersion & { summary: string; keyPoints: string[] }) | null
    >(null);
    const editTrigger = useRef<HTMLButtonElement>(null);
    const closeEditor = () => {
        setEditing(null);
        editTrigger.current?.focus();
    };
    const [remarksOpen, setRemarksOpen] = useState(false);
    const [confirmRun, setConfirmRun] = useState<
        (SummaryVersion & { profileId?: string }) | null
    >(null);
    const version = useItemPartVersion("summaries", source);
    const {
        summaryData,
        agendaPresence,
        summaryLoaded = true,
        summaryStatus: summaryReadStatus,
        isSummarizing,
        summaryProgress,
        summaryElapsedMs,
        summaryExpanded,
        setSummaryExpanded,
        summaryProfileId = "",
        setSummaryProfileId,
        summaryProfileOptions = [],
        summaryProfilesLoading = false,
        handleSummarize,
        saveSummary,
        recheckSummary,
    } = useTranscriptionSummary({
        recordingId: itemId,
        summarySource: source,
        transcriptionText: contentText,
        view,
        version,
        transcriptPending,
        profileChannel: kind,
    });
    const contextKey = `${itemId}:${source}:${view ?? "private"}`;
    const previousContext = useRef(contextKey);
    useEffect(() => {
        if (previousContext.current === contextKey) return;
        previousContext.current = contextKey;
        setEditing(null);
        setRemarksOpen(false);
        setConfirmRun(null);
    }, [contextKey]);
    const [workflowExpanded, setWorkflowExpanded] = useState(false);
    const [profileEditing, setProfileEditing] = useState(false);
    const previousRefreshKey = useRef(refreshKey);
    useEffect(() => {
        if (previousRefreshKey.current === refreshKey) return;
        previousRefreshKey.current = refreshKey;
        recheckSummary();
    }, [recheckSummary, refreshKey]);

    const pipelineWorking = Boolean(
        widget?.active && widget.tone === "working",
    );
    const hasSummary = Boolean(summaryData?.summary);
    const working = isSummarizing || (pipelineWorking && !hasSummary);
    const showingProgress = working && !hasSummary;
    const summaryReadFailed = summaryReadStatus === "error";
    const summaryScreenshots = useMemo(
        () =>
            kind === "audio" &&
            summaryReadStatus === "ready" &&
            screenshots?.length
                ? {
                      recordingId: itemId,
                      view,
                      attached: screenshots,
                      onUnavailable: onScreenshotUnavailable,
                  }
                : undefined,
        [
            itemId,
            kind,
            onScreenshotUnavailable,
            screenshots,
            summaryReadStatus,
            view,
        ],
    );
    const summaryOpen =
        summaryReadFailed ||
        (workflowVisible
            ? !(widget?.collapsed ?? false) || workflowExpanded
            : summaryExpanded);
    const summaryLine =
        !summaryReadFailed &&
        isWorkflowWidgetLineVisible({
            workflowVisible,
            collapsed: widget?.collapsed ?? false,
            expanded: workflowExpanded,
            working: showingProgress,
            frame: widget?.frame ?? "inline",
        });
    const tone = widget?.tone ?? "quiet";
    const requestSummary = (profileId?: string) => {
        if (editing || !summaryLoaded) return;
        if (summaryData?.editedAt)
            setConfirmRun({
                profileId,
                summaryId: summaryData.summaryId ?? "",
                revision: summaryData.revision ?? 0,
            });
        else void handleSummarize(profileId);
    };
    const runSummary = () => requestSummary();
    const canCorrect =
        canChange &&
        view !== "received" &&
        source === "riffado" &&
        hasSummary &&
        summaryData?.canEditSummary !== false;

    const cannotSummarize =
        !canChange ||
        editing !== null ||
        working ||
        !summaryLoaded ||
        summaryProfilesLoading ||
        !summaryProfileId ||
        !canSummarize ||
        source !== "riffado";
    const reportAgendaSummary = useContext(RecordingAgendaContext);
    const summarize = useRef(runSummary);
    useEffect(() => {
        summarize.current = runSummary;
    });
    useEffect(() => {
        onResummarizeReady?.({
            run: () => void summarize.current(),
            disabled: cannotSummarize,
        });
        return () => onResummarizeReady?.(null);
    }, [cannotSummarize, onResummarizeReady]);

    useEffect(() => {
        if (!summaryLoaded || kind !== "audio") return;
        reportAgendaSummary?.({
            itemId,
            presence: agendaPresence,
            hasSummary,
            working,
            run: () => void summarize.current(),
            disabled: cannotSummarize,
        });
        return () => reportAgendaSummary?.(null);
    }, [
        reportAgendaSummary,
        summaryLoaded,
        kind,
        itemId,
        agendaPresence,
        hasSummary,
        working,
        cannotSummarize,
    ]);

    const summaryStatusLabel = !summaryProgress
        ? i18n("Generating summary…")
        : summaryProgress.phase === "merging"
          ? i18n("Merging {count, plural, one {# pass} other {# passes}}…", {
                count: summaryProgress.total,
            })
          : i18n("Summarizing — {completed}/{total} passes", {
                completed: String(summaryProgress.completed),
                total: String(summaryProgress.total),
            });
    const summaryStatus =
        summaryElapsedMs > 0
            ? `${summaryStatusLabel} · ${formatElapsed(summaryElapsedMs)}`
            : summaryStatusLabel;

    const baseMultiPassBadge = describeMultiPass(summaryData?.multiPass);
    const multiPassBadge = (() => {
        const provenance = summaryData?.multiPass;
        if (!baseMultiPassBadge || !provenance) return null;
        const { roundsRequested, passesUsed, merged } = provenance;
        let title: string;
        if (merged && passesUsed === roundsRequested) {
            title = i18n("{used} of {requested} passes merged", {
                used: String(passesUsed),
                requested: String(roundsRequested),
            });
        } else if (passesUsed === 0) {
            title = i18n(
                "No pass returned usable output; showing the raw reply of {requested}.",
                { requested: String(roundsRequested) },
            );
        } else if (!merged && passesUsed === 1) {
            title = i18n(
                "Only 1 of {requested} passes succeeded, so it is shown unmerged.",
                { requested: String(roundsRequested) },
            );
        } else if (!merged) {
            title = i18n(
                "{used} of {requested} passes succeeded, but the merge failed; showing the most complete single pass.",
                {
                    used: String(passesUsed),
                    requested: String(roundsRequested),
                },
            );
        } else {
            title = i18n(
                "{used} of {requested} passes succeeded and were merged.",
                {
                    used: String(passesUsed),
                    requested: String(roundsRequested),
                },
            );
        }
        return {
            ...baseMultiPassBadge,
            label: i18n("multi-pass · {passes}", {
                passes:
                    passesUsed === roundsRequested
                        ? String(roundsRequested)
                        : `${passesUsed}/${roundsRequested}`,
            }),
            title,
        };
    })();

    const summarySpeakerNumberOffset = useMemo(() => {
        if (!summaryData) return 0;
        return (
            summaryData.speakerNumberOffset ??
            inferSummarySpeakerNumberOffset(
                [
                    summaryData.summary,
                    ...(summaryData.keyPoints ?? []),
                    ...(summaryData.actionItems ?? []),
                ].join("\n"),
                speakerLabels,
            )
        );
    }, [speakerLabels, summaryData]);
    const taskSpeakers = useMemo<SpeakerChoice[]>(() => {
        const seen = new Map<string, SpeakerChoice>();
        for (const attribution of Object.values(speakerAttributions)) {
            seen.set(attribution.personId, {
                personId: attribution.personId,
                name: attribution.name,
            });
        }
        return [...seen.values()];
    }, [speakerAttributions]);

    const [summariesMade, setSummariesMade] = useState(0);
    const wasSummarizing = useRef(false);
    useEffect(() => {
        if (wasSummarizing.current && !isSummarizing) {
            setSummariesMade((count) => count + 1);
            recheckSummary();
        }
        wasSummarizing.current = isSummarizing;
    }, [isSummarizing, recheckSummary]);
    const taskState = useRecordingTasks(itemId, summariesMade);

    const selectedProfileName = summaryProfileOptions.find(
        (profile) => profile.id === summaryProfileId,
    )?.name;
    const profileHidden = summaryData?.profileVisibility === "hidden";
    const displayedProfileName =
        (profileHidden ? null : summaryData?.profileName) ??
        (canChange ? (selectedProfileName ?? profileName) : null);
    const lineFacts = showingProgress
        ? i18n("Generating the summary")
        : ((canChange && !profileHidden ? profileName : null) ??
          displayedProfileName ??
          (source === "plaud" ? "Plaud" : sourceLabel));
    const lineProps = {
        title: i18n("Summary"),
        facts: lineFacts,
        icon: <ListChecks className="size-4" />,
        tone,
    };

    const taskReview = taskWidget?.visible !== false && (
        <TaskReviewLink
            state={taskState}
            itemKind={kind}
            speakers={taskSpeakers}
            organizationOnly={view === "org"}
            frame={taskWidget?.frame ?? "dialog"}
            widgetId={taskWidgetId}
            showTrigger={false}
            allowAdd={hasSummary}
        />
    );

    const runsFromLine =
        summaryLine &&
        summaryLoaded &&
        canChange &&
        !working &&
        !hasSummary &&
        source === "riffado";
    const runFromLineDisabled = summaryProfilesLoading || !canSummarize;
    let line: ReactNode;
    if (runsFromLine) {
        line = (
            <WorkflowWidgetRunLine
                {...lineProps}
                runLabel={i18n("Summarize")}
                onRun={runSummary}
                disabled={runFromLineDisabled}
            />
        );
    } else if (summaryLine) {
        line = (
            <WorkflowWidgetLine
                {...lineProps}
                working={showingProgress}
                expanded={showingProgress ? undefined : false}
                onExpand={
                    showingProgress
                        ? undefined
                        : () => setWorkflowExpanded(true)
                }
                expandLabel={showingProgress ? undefined : i18n("View summary")}
                onOpen={() => setWorkflowExpanded(true)}
            />
        );
    }

    const headerActions = (
        <div className="flex shrink-0 items-center justify-end gap-1">
            {source === "riffado" &&
                canChange &&
                !editing &&
                (summaryLoaded || hasSummary || working) && (
                    <ActionTooltip
                        label={
                            working
                                ? i18n("Generating…")
                                : hasSummary
                                  ? i18n("Re-summarize")
                                  : i18n("Summarize")
                        }
                    >
                        <Button
                            aria-label={
                                working
                                    ? i18n("Generating…")
                                    : hasSummary
                                      ? i18n("Re-summarize")
                                      : i18n("Summarize")
                            }
                            onClick={runSummary}
                            size="icon-sm"
                            variant="ghost"
                            disabled={
                                working ||
                                !summaryLoaded ||
                                summaryProfilesLoading ||
                                !summaryProfileId ||
                                !canSummarize
                            }
                        >
                            {working ? (
                                <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
                            ) : hasSummary ? (
                                <RefreshCw className="size-4" />
                            ) : (
                                <Sparkles className="size-4" />
                            )}
                        </Button>
                    </ActionTooltip>
                )}
            {canCorrect && (
                <>
                    <ActionTooltip label={i18n("Edit summary")}>
                        <InlineEditorTrigger
                            ref={editTrigger}
                            open={editing !== null}
                            type="button"
                            size="icon-sm"
                            variant="ghost"
                            aria-label={i18n("Edit summary")}
                            disabled={working || !summaryLoaded}
                            onClick={() =>
                                setEditing({
                                    summaryId: summaryData?.summaryId ?? "",
                                    revision: summaryData?.revision ?? 0,
                                    summary: summarySpeakerReferencesForEditor(
                                        summaryData?.summary ?? "",
                                        speakerAttributions,
                                        summarySpeakerNumberOffset,
                                    ),
                                    keyPoints: (
                                        summaryData?.keyPoints ?? []
                                    ).map((point) =>
                                        summarySpeakerReferencesForEditor(
                                            point,
                                            speakerAttributions,
                                            summarySpeakerNumberOffset,
                                        ),
                                    ),
                                })
                            }
                        >
                            <Pencil className="size-4" />
                        </InlineEditorTrigger>
                    </ActionTooltip>
                    {!editing && (
                        <ActionTooltip label={i18n("Summary remarks")}>
                            <Button
                                type="button"
                                size="icon-sm"
                                variant="ghost"
                                aria-label={i18n("Summary remarks")}
                                disabled={working || !summaryLoaded}
                                onClick={() => setRemarksOpen(true)}
                            >
                                <MessageSquareText className="size-4" />
                            </Button>
                        </ActionTooltip>
                    )}
                </>
            )}
            {!editing && canSwitchSource && onSourceChange && (
                <SourceSwitcher
                    compact
                    ariaLabel={i18n("Summary source")}
                    sources={["plaud", "riffado"]}
                    value={source}
                    onSelect={(next) =>
                        onSourceChange(next === "plaud" ? "plaud" : "riffado")
                    }
                />
            )}
            {!editing && hasSummary && (
                <MarkdownActions
                    recordingId={itemId}
                    kind="summary"
                    source={source}
                    view={view}
                    disabled={!summaryLoaded}
                />
            )}
        </div>
    );

    let contentNote: string | null = null;
    if (summaryData?.olderContent) {
        contentNote =
            kind === "mail"
                ? i18n("Made from an earlier version of the message")
                : i18n("Made from an earlier transcript");
    } else if (summaryData?.stale) {
        contentNote = i18n("May contain stale names or terms");
    }

    let summaryContent: ReactNode;
    if (editing) {
        summaryContent = (
            <SummaryEditor
                key={contextKey}
                summary={editing.summary}
                keyPoints={editing.keyPoints}
                disabled={!summaryLoaded}
                onCancel={closeEditor}
                onSave={(text, points) =>
                    saveSummary(
                        storeEditedSpeakerReferences(text),
                        points.map(storeEditedSpeakerReferences),
                        {
                            summaryId: editing.summaryId,
                            revision: editing.revision,
                        },
                    )
                }
            />
        );
    } else if (!hasSummary && !summaryLoaded && !showingProgress) {
        summaryContent = summaryReadFailed ? null : (
            <p className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
                {i18n("Loading…")}
            </p>
        );
    } else if (showingProgress) {
        summaryContent = (
            <div className="flex flex-col items-center justify-center py-8">
                <Loader2 className="mb-4 size-8 animate-spin text-primary motion-reduce:animate-none" />
                <p className="text-sm text-muted-foreground">{summaryStatus}</p>
            </div>
        );
    } else if (hasSummary && summaryData) {
        summaryContent = (
            <div className="space-y-4">
                <section
                    aria-label={i18n("Summary content")}
                    className="max-h-96 space-y-4 overflow-y-auto rounded-lg bg-muted p-4 text-sm"
                >
                    <div>
                        <Markdown
                            speakerAttributions={speakerAttributions}
                            speakerNumberOffset={summarySpeakerNumberOffset}
                            screenshots={summaryScreenshots}
                        >
                            {summaryData.summary ?? ""}
                        </Markdown>
                    </div>
                    {(summaryData.keyPoints?.length ?? 0) > 0 && (
                        <div>
                            <h4 className="mb-2 font-semibold">
                                {i18n("Key Points")}
                            </h4>
                            <ul className="space-y-1">
                                {summaryData.keyPoints?.map((point) => (
                                    <li
                                        key={`kp-${point.slice(0, 32)}`}
                                        className="flex items-start gap-2 text-sm text-muted-foreground"
                                    >
                                        <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-primary" />
                                        <Markdown
                                            inline
                                            speakerAttributions={
                                                speakerAttributions
                                            }
                                            speakerNumberOffset={
                                                summarySpeakerNumberOffset
                                            }
                                            screenshots={summaryScreenshots}
                                        >
                                            {point}
                                        </Markdown>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    )}
                </section>
            </div>
        );
    } else {
        let empty = i18n("No summary yet.");
        if (canChange && source === "plaud") {
            empty = i18n(
                "No Plaud summary has been imported. It will appear after Plaud sync when available.",
            );
        } else if (canChange && contentText && learnHold === "running") {
            empty =
                kind === "mail"
                    ? i18n(
                          'The summary waits while Learn checks the message, then starts by itself. Click "Summarize" to make it now.',
                      )
                    : i18n(
                          'The summary waits while Learn checks the transcript, then starts by itself. Click "Summarize" to make it now.',
                      );
        } else if (canChange && contentText && learnHold === "correcting") {
            empty =
                kind === "mail"
                    ? i18n(
                          'The summary waits while Learn corrects names and terms in the message, then starts by itself. Click "Summarize" to make it now.',
                      )
                    : i18n(
                          'The summary waits while Learn corrects the transcript, then starts by itself. Click "Summarize" to make it now.',
                      );
        } else if (canChange && contentText && learnHold === "review") {
            empty =
                kind === "mail"
                    ? i18n(
                          'The summary waits for your Learn review, so it reads the corrected message. Finish the review, or click "Summarize" to make it now.',
                      )
                    : i18n(
                          'The summary waits for your Learn review, so it reads the corrected transcript. Finish the review, or click "Summarize" to make it now.',
                      );
        } else if (canChange && contentText) {
            empty = i18n(
                'No custom summary yet. Click "Summarize" to generate one.',
            );
        } else if (canChange && kind === "audio") {
            empty = i18n(
                "A custom transcript is required before generating a custom summary.",
            );
        }
        summaryContent = (
            <div className="flex flex-col items-center justify-center py-8 text-center">
                <ListChecks className="mb-3 size-10 text-muted-foreground" />
                <p className="text-sm text-muted-foreground">{empty}</p>
                {source === "riffado" && canChange && (
                    <Button
                        className="mt-4"
                        size="sm"
                        disabled={cannotSummarize}
                        onClick={runSummary}
                    >
                        <Sparkles className="size-4" />
                        {i18n("Summarize")}
                    </Button>
                )}
            </div>
        );
    }

    const actionItemFallback =
        summaryData?.actionItems && summaryData.actionItems.length > 0 ? (
            <div>
                <h4 className="mb-2 text-sm font-medium">
                    {i18n("Action Items")}
                </h4>
                <ul className="space-y-1">
                    {summaryData.actionItems.map((item) => (
                        <li
                            key={`ai-${item.slice(0, 32)}`}
                            className="flex items-start gap-2 text-sm text-muted-foreground"
                        >
                            <ListChecks className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                            <Markdown
                                inline
                                speakerAttributions={speakerAttributions}
                                speakerNumberOffset={summarySpeakerNumberOffset}
                            >
                                {item}
                            </Markdown>
                        </li>
                    ))}
                </ul>
            </div>
        ) : null;

    const provenanceItems = [
        {
            key: "source",
            content:
                source === "plaud" && kind === "audio" ? (
                    <span>Plaud</span>
                ) : (
                    source === "riffado" &&
                    displayedProfileName && (
                        <span className="inline-flex items-center gap-1">
                            {i18n("Profile")}
                            {profileEditing && canChange ? (
                                <Select
                                    open
                                    onOpenChange={(next) => {
                                        if (!next) setProfileEditing(false);
                                    }}
                                    value={
                                        summaryData?.profileId ??
                                        summaryProfileId
                                    }
                                    onValueChange={(next) => {
                                        setProfileEditing(false);
                                        if (
                                            next ===
                                            (summaryData?.profileId ??
                                                summaryProfileId)
                                        )
                                            return;
                                        setSummaryProfileId(next);
                                        if (hasSummary) requestSummary(next);
                                    }}
                                >
                                    <SelectTrigger
                                        className="h-7 w-auto text-xs"
                                        aria-label={i18n("Processing profile")}
                                    >
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {summaryProfileOptions.map(
                                            (profile) => (
                                                <SelectItem
                                                    key={profile.id}
                                                    value={profile.id}
                                                >
                                                    {profile.name}
                                                </SelectItem>
                                            ),
                                        )}
                                    </SelectContent>
                                </Select>
                            ) : (
                                <>
                                    {displayedProfileName && (
                                        <span>{displayedProfileName}</span>
                                    )}
                                    {canChange &&
                                        summaryProfileOptions.length > 0 && (
                                            <ActionTooltip
                                                label={i18n(
                                                    "Change summary profile",
                                                )}
                                            >
                                                <Button
                                                    type="button"
                                                    variant="ghost"
                                                    size="icon-xs"
                                                    disabled={
                                                        working ||
                                                        summaryProfilesLoading
                                                    }
                                                    aria-label={i18n(
                                                        "Change summary profile",
                                                    )}
                                                    onClick={() =>
                                                        setProfileEditing(true)
                                                    }
                                                >
                                                    <Pencil className="size-3" />
                                                </Button>
                                            </ActionTooltip>
                                        )}
                                </>
                            )}
                        </span>
                    )
                ),
        },
        {
            key: "provider",
            content: summaryData?.provider && (
                <span>{summaryData.provider}</span>
            ),
        },
        {
            key: "model",
            content: summaryData?.model && <span>{summaryData.model}</span>,
        },
        {
            key: "multi-pass",
            content: multiPassBadge && (
                <ActionTooltip label={multiPassBadge.title}>
                    <span
                        // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users reach the pass explanation
                        tabIndex={0}
                        className={`rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring${
                            multiPassBadge.degraded
                                ? " text-amber-600 dark:text-amber-400"
                                : ""
                        }`}
                    >
                        {multiPassBadge.label}
                    </span>
                </ActionTooltip>
            ),
        },
        {
            key: "hand-edited",
            content: summaryData?.editedAt && (
                <ActionTooltip
                    label={i18n("Edited by {name} on {date}", {
                        name:
                            summaryData.editedByName ?? i18n("Unknown author"),
                        date: new Date(summaryData.editedAt).toLocaleString(
                            locale,
                            { timeZone },
                        ),
                    })}
                >
                    <span
                        // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users reach the editor and date tooltip
                        tabIndex={0}
                        className="inline-flex items-center gap-1 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                        <Pencil className="size-3" />
                        {i18n("Hand-edited")}
                    </span>
                </ActionTooltip>
            ),
        },
        {
            key: "remarks",
            content:
                summaryData?.correctedWithRemarks &&
                (canCorrect ? (
                    <button
                        type="button"
                        disabled={working || !summaryLoaded}
                        className="inline-flex items-center gap-1 underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                        onClick={() => setRemarksOpen(true)}
                    >
                        <MessageSquareText className="size-3" />
                        {i18n("From remarks · {count}", {
                            count: String(summaryData.remarksAppliedCount ?? 0),
                        })}
                    </button>
                ) : (
                    <span className="inline-flex items-center gap-1">
                        <MessageSquareText className="size-3" />
                        {i18n("Corrected from remarks")}
                    </span>
                )),
        },
    ];

    if (!showSummary) return taskReview || null;

    return (
        <>
            <WorkflowWidget
                id={widgetId}
                frame="inline"
                collapsed={!editing && hasSummary && !summaryOpen}
                inlineLine={editing ? undefined : line}
                tone={tone}
                onOpenChange={(next, fromLink) => {
                    if (
                        next &&
                        !fromLink &&
                        runsFromLine &&
                        !runFromLineDisabled
                    ) {
                        runSummary();
                    }
                    if (workflowVisible) setWorkflowExpanded(next);
                    else setSummaryExpanded(next);
                }}
                title={i18n("Summary")}
                helpLink={
                    <HelpLink topic="summaries" label={i18n("summaries")} />
                }
                onCollapse={
                    hasSummary && !editing
                        ? () => {
                              if (workflowVisible) setWorkflowExpanded(false);
                              else setSummaryExpanded(!summaryExpanded);
                          }
                        : undefined
                }
                collapseLabel={i18n("Collapse summary")}
                expandLabel={i18n("Expand summary")}
                headerAction={
                    <div className="flex items-center gap-2">
                        {editing && (
                            <span className="text-sm text-muted-foreground">
                                {i18n("Editing summary")}
                            </span>
                        )}
                        {headerActions}
                    </div>
                }
                footer={
                    editing
                        ? undefined
                        : {
                              status: (
                                  <div className="flex flex-col gap-2">
                                      {source === "riffado" &&
                                          (contentNote ||
                                              summaryData?.scopeChanged) && (
                                              <div
                                                  data-testid="summary-attention"
                                                  className="space-y-1 rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-400"
                                              >
                                                  {contentNote && (
                                                      <div className="flex items-start gap-2">
                                                          <TriangleAlert
                                                              className="size-3.5 shrink-0"
                                                              aria-hidden="true"
                                                          />
                                                          <span>
                                                              {contentNote}{" "}
                                                              {canChange && (
                                                                  <button
                                                                      type="button"
                                                                      className="font-semibold underline decoration-current/40 underline-offset-2 hover:decoration-current focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                                                                      disabled={
                                                                          !summaryLoaded
                                                                      }
                                                                      onClick={
                                                                          runSummary
                                                                      }
                                                                  >
                                                                      {i18n(
                                                                          "Regenerate",
                                                                      )}
                                                                  </button>
                                                              )}
                                                          </span>
                                                      </div>
                                                  )}
                                                  {summaryData?.scopeChanged && (
                                                      <div className="flex items-start gap-2">
                                                          <TriangleAlert
                                                              className="size-3.5 shrink-0"
                                                              aria-hidden="true"
                                                          />
                                                          <span>
                                                              {i18n(
                                                                  "Folders changed since this summary:",
                                                              )}{" "}
                                                              {canChange && (
                                                                  <button
                                                                      type="button"
                                                                      className="font-semibold underline decoration-current/40 underline-offset-2 hover:decoration-current focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                                                                      disabled={
                                                                          !summaryLoaded
                                                                      }
                                                                      onClick={
                                                                          runSummary
                                                                      }
                                                                  >
                                                                      {i18n(
                                                                          "Match tasks again",
                                                                      )}
                                                                  </button>
                                                              )}
                                                          </span>
                                                      </div>
                                                  )}
                                              </div>
                                          )}
                                      <ProvenanceLine
                                          data-testid="summary-provenance"
                                          items={provenanceItems}
                                      />
                                  </div>
                              ),
                              actions: null,
                          }
                }
            >
                <div className="space-y-4">
                    {summaryReadFailed && (
                        <div className="flex flex-wrap items-center gap-2">
                            <output className="text-sm text-muted-foreground">
                                {hasSummary
                                    ? i18n(
                                          "The summary could not be refreshed.",
                                      )
                                    : i18n("The summary could not be loaded.")}
                            </output>
                            <Button
                                variant="outline"
                                size="sm"
                                onClick={recheckSummary}
                            >
                                {i18n("Try again")}
                            </Button>
                        </div>
                    )}
                    {summaryContent}
                    {!editing && (
                        <RecordingTasks
                            state={taskState}
                            itemKind={kind}
                            speakers={taskSpeakers}
                            organizationOnly={view === "org"}
                            fallback={actionItemFallback}
                            allowAdd={hasSummary}
                        />
                    )}
                </div>
            </WorkflowWidget>
            <Dialog
                open={confirmRun !== null}
                onOpenChange={(open) => {
                    if (!open) setConfirmRun(null);
                }}
            >
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>{i18n("Summarize again?")}</DialogTitle>
                        <DialogDescription>
                            {i18n(
                                "A new summary replaces the hand edits. Stored remarks apply only to runs by the owner.",
                            )}
                        </DialogDescription>
                    </DialogHeader>
                    {canCorrect && (
                        <p className="text-sm text-muted-foreground">
                            {i18n(
                                "To correct part of it, write a remark. The model revises the edited text and keeps the hand-edited marker.",
                            )}
                        </p>
                    )}
                    <DialogFooter className="sm:justify-between">
                        {canCorrect && (
                            <Button
                                type="button"
                                variant="link"
                                disabled={!summaryLoaded}
                                onClick={() => {
                                    setConfirmRun(null);
                                    setRemarksOpen(true);
                                }}
                            >
                                {i18n("Write a remark")}
                            </Button>
                        )}
                        <div className="flex gap-2">
                            <Button
                                type="button"
                                variant="outline"
                                onClick={() => setConfirmRun(null)}
                            >
                                {i18n("Cancel")}
                            </Button>
                            <Button
                                type="button"
                                disabled={!summaryLoaded}
                                onClick={() => {
                                    const confirmed = confirmRun;
                                    setConfirmRun(null);
                                    if (confirmed)
                                        void handleSummarize(
                                            confirmed.profileId,
                                            {
                                                replaceEdited: true,
                                                summaryId: confirmed.summaryId,
                                                revision: confirmed.revision,
                                            },
                                        );
                                }}
                            >
                                {i18n("Re-summarize")}
                            </Button>
                        </div>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
            {remarksOpen && canCorrect && (
                <SummaryRemarksDialog
                    key={itemId}
                    itemId={itemId}
                    view={view}
                    profileId={summaryProfileId}
                    disabled={!summaryLoaded}
                    onClose={() => setRemarksOpen(false)}
                    onRun={() =>
                        void handleSummarize(undefined, {
                            reviseWithRemarks: true,
                            summaryId: summaryData?.summaryId,
                            revision: summaryData?.revision ?? 0,
                            onSuccess: () =>
                                toast.success(
                                    i18n(
                                        "The summary is corrected from your remarks.",
                                    ),
                                ),
                        })
                    }
                />
            )}
            {taskReview}
        </>
    );
}
