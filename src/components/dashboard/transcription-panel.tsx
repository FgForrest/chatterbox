"use client";

import { FileText, Loader2, RefreshCw, Sparkles } from "lucide-react";
import { useExtracted } from "next-intl";
import {
    type RefObject,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import { toast } from "sonner";
import { MarkdownActions } from "@/components/dashboard/markdown-actions";
import { RecordingLanguage } from "@/components/dashboard/recording-language";
import { TranscribeInBrowserButton } from "@/components/dashboard/transcribe-in-browser-button";
import { TranscriptChapterBar } from "@/components/dashboard/transcript-chapter-bar";
import { TranscriptView } from "@/components/dashboard/transcript-view";
import { HelpLink } from "@/components/help/help-button";
import {
    useItemContentView,
    useItemDetail,
    useItemPartVersion,
} from "@/components/items/item-detail-store";
import type { LearnMarks } from "@/components/learn/learn-marks";
import { LearnReview } from "@/components/learn/learn-review";
import { SpeakerAccentContext } from "@/components/people/speaker-accent-context";
import {
    confirmedAttributions,
    type SpeakersResponse,
    SpeakerTags,
    type TranscriptSpeakerTag,
} from "@/components/people/speaker-tags";
import { ProvenanceLine } from "@/components/pipeline/provenance-line";
import {
    useLinkedRecordingWidget,
    useWorkflowWidgetOpen,
    WorkflowWidget,
    WorkflowWidgetLine,
} from "@/components/pipeline/workflow-widget";
import type { PlayAtTarget } from "@/components/playback/play-at-button";
import { usePlayback } from "@/components/playback/playback-context";
import { useProductName } from "@/components/product-name-provider";
import {
    RecordingCutButton,
    RecordingCutPanel,
    useRecordingCut,
} from "@/components/recordings/recording-cut";
import { SourceSwitcher } from "@/components/source-switcher";
import { SummaryWidget } from "@/components/summary/summary-widget";
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
    AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ActionTooltip } from "@/components/ui/tooltip";
import { useItemPartFetch } from "@/hooks/use-item-part-fetch";
import { useLearnFollowUps } from "@/hooks/use-learn-follow-ups";
import type { TranscriptJump } from "@/hooks/use-transcript-follow";
import { useTranscriptTopics } from "@/hooks/use-transcript-topics";
import type { SummarySource } from "@/hooks/use-transcription-summary";
import { getApiErrorMessage } from "@/lib/api-errors";
import { isUntimed } from "@/lib/knowledge/correction-anchors";
import { speakerPositions } from "@/lib/knowledge/speaker-groups";
import {
    speakerKey,
    speakerLabelsForTranscript,
} from "@/lib/knowledge/speaker-label-rules";
import type { SpeakerAttributions } from "@/lib/knowledge/speaker-references";
import type { OverlayCorrection } from "@/lib/learn/render";
import type { ItemProcessingPresentation } from "@/lib/pipeline/presentation";
import { deriveWorkflowWidgets } from "@/lib/pipeline/workflow-widgets";
import { screenshotTurn } from "@/lib/recordings/screenshot-placement";
import { type RecordingView, withRecordingView } from "@/lib/sharing/view";
import type { TranscriptTopic } from "@/lib/topics/timeline";
import { formatSpeakerLabel } from "@/lib/transcription/diarization";
import {
    preferredLearnTranscript,
    preferredTranscript,
} from "@/lib/transcription/preferred-source";
import type { TranscriptTurn } from "@/lib/transcription/turns";
import { cn } from "@/lib/utils";
import type { Recording } from "@/types/recording";
import { useRecordingScreenshotGallery } from "./recording-screenshots";

/** A transcript variant for a single source (Plaud, the user's own, etc.). */
export interface TranscriptOption {
    source: string;
    text: string;
    /**
     * Which stored transcript this text is, and its revision. A speaker
     * change names it, so it is refused if the text on screen is no longer
     * the stored one.
     */
    version?: { transcriptionId: string; revision: number };
    contentVersion?: string;
    language?: string;
    provider?: string;
    model?: string;
    /** Provider-reported turns, when the transcript was stored with them. */
    turns?: TranscriptTurn[] | null;
    /** Topics detected on this transcript, anchored to `turns`. */
    topics?: TranscriptTopic[] | null;
}

interface TranscriptionPanelProps {
    recording: Recording;
    itemLinkQuery?: string;
    /** All transcripts for the recording, one per source, primary first. When
     * more than one is present a source switcher is shown. */
    transcripts?: TranscriptOption[];
    isTranscribing: boolean;
    onTranscribe: (
        attributionSource?: string,
        retranscribe?: boolean,
        language?: string,
    ) => void;
    /** Refresh handler called after a browser-side transcription completes. */
    onTranscribeComplete?: () => void;
    onTranscriptStale?: () => void;
    /**
     * The viewer is neither the owner nor a curator of the shared recording.
     * Speakers are shown read-only, and no transcription, summary or topic
     * detection is offered.
     */
    readOnly?: boolean;
    shared?: boolean;
    processing?: ItemProcessingPresentation | null;
    screenshotFocusFallback?: RefObject<HTMLElement | null>;
}

const EMPTY_TRANSCRIPTS: readonly TranscriptOption[] = [];

function transcriptFingerprint(
    transcript: TranscriptOption | undefined,
): string {
    if (!transcript) return "";
    const turns = (transcript.turns ?? [])
        .map((turn) => `${turn.speaker}|${turn.startMs}|${turn.endMs}`)
        .join("\n");
    // FNV-1a, 32 bits: collisions only cost a missed reload.
    let hash = 0x811c9dc5;
    for (const part of [transcript.text, turns]) {
        for (let index = 0; index < part.length; index++) {
            hash ^= part.charCodeAt(index);
            hash = Math.imul(hash, 0x01000193);
        }
    }
    return (hash >>> 0).toString(36);
}

function transcriptReadKey(transcript: TranscriptOption | undefined) {
    if (!transcript?.version) return transcriptFingerprint(transcript);
    const { transcriptionId, revision } = transcript.version;
    return `${transcriptionId}@${revision}`;
}

function scrollToTranscriptElement(
    section: HTMLElement | null,
    selector: string,
) {
    const target = section?.querySelector(selector);
    if (!section || !(target instanceof HTMLElement)) return;
    const chapterBar = section.querySelector<HTMLElement>("[data-chapter-bar]");
    section.scrollTo({
        top:
            section.scrollTop +
            target.getBoundingClientRect().top -
            section.getBoundingClientRect().top -
            (chapterBar?.offsetHeight ?? 0) -
            8,
        behavior: "smooth",
    });
}

/** Distinct speaker tags in first-appearance order for one transcript. */
export function transcriptSpeakerTags(
    transcript: TranscriptOption | undefined,
): TranscriptSpeakerTag[] {
    if (!transcript) return [];
    return speakerLabelsForTranscript(transcript).map((speaker) => ({
        speaker,
        label: formatSpeakerLabel(speaker),
    }));
}

export function TranscriptionPanel({
    recording,
    itemLinkQuery,
    transcripts,
    isTranscribing,
    onTranscribe,
    onTranscribeComplete,
    onTranscriptStale,
    readOnly = false,
    shared = false,
    processing = null,
    screenshotFocusFallback,
}: TranscriptionPanelProps) {
    const playback = usePlayback();
    const cut = useRecordingCut();
    const i18n = useExtracted();
    const name = useProductName();
    const detail = useItemDetail();
    const parts = detail?.recordingParts;
    const transcriptList = parts?.variants ?? transcripts ?? EMPTY_TRANSCRIPTS;
    const contentLoading = parts?.contentStatus === "loading";
    const contentError = parts?.contentStatus === "error";
    const linkedWidget = useLinkedRecordingWidget(recording.id, itemLinkQuery);
    const linkedTaskReview =
        linkedWidget === "tasks" && (processing?.taskReviewWaiting ?? 0) > 0;
    const serverTranscriptionJob = processing?.jobs.transcription ?? null;
    const serverHasTranscript = processing?.outputs.transcript === true;
    const transcriptionRunning =
        isTranscribing || serverTranscriptionJob !== null;
    const knownTranscriptExists =
        parts?.contentStatus === "ready"
            ? transcriptList.length > 0
            : serverHasTranscript || recording.hasTranscript === true;
    const widgets = processing ? deriveWorkflowWidgets(processing) : null;
    const view = useItemContentView(recording.view, shared);
    const expectedScope = view ?? "private";
    const expectedCorrectionScope =
        view === "received" ? parts?.receivedCorrectionScope : expectedScope;
    const refreshPartScope = () => {
        if (detail) return detail.refresh({ afterPending: true });
        onTranscriptStale?.();
    };
    const orgView = view === "org";

    const usesItemStore = detail !== null;
    const [localSource, setLocalSource] = useState<string>();
    const selectSource = detail?.selectTranscript ?? setLocalSource;
    const activeSource = detail?.transcriptSource ?? localSource;
    useEffect(() => {
        if (cut?.open && cut.proposalSource) selectSource(cut.proposalSource);
    }, [cut?.open, cut?.proposalSource, selectSource]);
    const [openingReviewSource, setOpeningReviewSource] = useState<
        string | null
    >(null);
    const [transcriptExpanded, setTranscriptExpanded] = useState(true);
    const [workflowTranscriptExpanded, setWorkflowTranscriptExpanded] =
        useState(false);
    const learnTranscript = preferredLearnTranscript(
        transcriptList,
        processing?.phases.learn?.inputs?.contentSourceId,
    );
    let activeTranscript = transcriptList.find(
        (t) => t.source === activeSource,
    );
    if (linkedWidget === "learn") activeTranscript ??= learnTranscript;
    activeTranscript ??= transcriptList[0];
    const hasSavedSummary = processing?.outputs.summary ?? recording.hasSummary;
    const [shownSummaryItem, setShownSummaryItem] = useState<string>();
    const showSummary =
        (hasSavedSummary &&
            (!contentLoading || shownSummaryItem === recording.id)) ||
        (Boolean(activeTranscript?.text) &&
            (!widgets ||
                widgets.summary.visible ||
                linkedWidget === "summary"));
    if (showSummary && shownSummaryItem !== recording.id)
        setShownSummaryItem(recording.id);
    useEffect(() => {
        cut?.setActiveTurns(activeTranscript?.turns ?? null);
    }, [cut?.setActiveTurns, activeTranscript?.turns]);
    useWorkflowWidgetOpen(
        `recording-learn-review-${recording.id}`,
        (source, fromLink) => {
            let target = source;
            if (fromLink) target ??= learnTranscript?.source;
            if (!target || target === activeTranscript?.source) return;
            if (
                transcriptList.some(
                    (transcript) => transcript.source === target,
                )
            ) {
                selectSource(target);
                setOpeningReviewSource(target);
            }
        },
    );
    useEffect(() => {
        if (
            openingReviewSource &&
            activeTranscript?.source === openingReviewSource
        )
            setOpeningReviewSource(null);
    }, [activeTranscript?.source, openingReviewSource]);
    const transcriptOpen =
        contentError ||
        (widgets?.workflowVisible
            ? !widgets.transcript.collapsed || workflowTranscriptExpanded
            : transcriptExpanded);
    const transcriptQuiet = Boolean(
        !contentError &&
            widgets?.workflowVisible &&
            widgets.transcript.collapsed &&
            !workflowTranscriptExpanded,
    );
    const transcriptLine =
        transcriptQuiet ||
        Boolean(transcriptionRunning && widgets?.transcript.frame === "dialog");
    const transcriptWidgetId = `recording-transcription-${recording.id}`;
    const transcriptSourceLabel =
        activeTranscript?.source === "plaud" ? "Plaud" : name;
    const folderName =
        processing?.placements[0]?.name ?? processing?.intents[0]?.name;
    const startTranscription = (source?: string, retranscribe = false) => {
        onTranscribe(source, retranscribe);
    };
    const previousServerTranscriptionJob = useRef(serverTranscriptionJob);
    const requestedServerTranscriptReload = useRef(false);
    const transcriptMissing = !transcriptList.some(
        (candidate) => candidate.text,
    );
    useEffect(() => {
        if (usesItemStore) return;
        const serverJobFinished =
            previousServerTranscriptionJob.current !== null &&
            serverTranscriptionJob === null;
        previousServerTranscriptionJob.current = serverTranscriptionJob;
        if (serverTranscriptionJob !== null) {
            requestedServerTranscriptReload.current = false;
        }
        const shouldReload =
            !isTranscribing &&
            serverTranscriptionJob === null &&
            (serverJobFinished || (serverHasTranscript && transcriptMissing));
        if (shouldReload && !requestedServerTranscriptReload.current) {
            requestedServerTranscriptReload.current = true;
            onTranscriptStale?.();
        }
        if (!transcriptMissing) {
            requestedServerTranscriptReload.current = false;
        }
    }, [
        isTranscribing,
        onTranscriptStale,
        serverHasTranscript,
        serverTranscriptionJob,
        transcriptMissing,
        usesItemStore,
    ]);
    const canHavePlaudSummary =
        recording.view !== "org" &&
        (recording.deviceSn !== "local" ||
            transcriptList.some((candidate) => candidate.source === "plaud"));
    const speakerTags = useMemo(
        () => transcriptSpeakerTags(activeTranscript),
        [activeTranscript],
    );
    const activeTranscriptKey = useMemo(
        () => transcriptReadKey(activeTranscript),
        [activeTranscript],
    );
    const activeTranscriptPending =
        parts?.pendingTranscripts.has(activeTranscript?.source ?? "") ?? false;
    const timedTranscriptSource =
        (activeTranscript?.source === "plaud" ||
            activeTranscript?.source === "riffado") &&
        (activeTranscript.turns?.length ?? 0) > 0
            ? activeTranscript.source
            : null;
    const canDetectTopics = !readOnly && timedTranscriptSource !== null;
    const canLearn =
        canDetectTopics && !isUntimed(activeTranscript?.turns ?? []);
    const [followUpRevision, setFollowUpRevision] = useState(0);
    const {
        topics,
        detecting: detectingTopics,
        detect: detectTopics,
    } = useTranscriptTopics(
        recording.id,
        activeTranscript?.source,
        activeTranscript?.topics,
        canDetectTopics,
        view,
        followUpRevision,
        activeTranscriptPending,
        activeTranscriptKey,
        activeTranscript?.version,
    );
    const transcriptSectionRef = useRef<HTMLElement>(null);
    const speakerCursorRef = useRef<{
        transcript: string;
        speaker: string;
        index: number;
    } | null>(null);
    const [jump, setJump] = useState<TranscriptJump | null>(null);
    const reviewKey = `${recording.id}:${activeTranscript?.source}:${activeTranscriptKey}`;
    const [learnMarks, setLearnMarks] = useState<{
        key: string;
        marks: LearnMarks;
    } | null>(null);
    const handleLearnMarks = useCallback(
        (marks: LearnMarks | null) => {
            setLearnMarks((current) => {
                if (marks) return { key: reviewKey, marks };
                if (current?.key === reviewKey) return null;
                return current;
            });
        },
        [reviewKey],
    );
    // Reviews finished here: a review names speakers without a new
    // revision, so the speaker tags mount afresh to read them again.
    const [reviewsFinished, setReviewsFinished] = useState(0);

    const correctionsUrl =
        timedTranscriptSource && expectedCorrectionScope
            ? withRecordingView(
                  `/api/recordings/${recording.id}/corrections?source=${timedTranscriptSource}`,
                  view,
              )
            : null;
    const [correctionsRead, setCorrectionsRead] = useState(0);
    const [showOriginal, setShowOriginal] = useState(false);
    const correctionsVersion = useItemPartVersion(
        "corrections",
        timedTranscriptSource,
    );
    const { data: correctionRead } = useItemPartFetch<{
        correctionScope: RecordingView;
        corrections?: OverlayCorrection[];
        canUndo?: boolean;
        transcriptionId?: string;
        revision?: number;
    }>(
        correctionsUrl,
        correctionsVersion,
        `${reviewKey}:${view}:${expectedCorrectionScope}:corrections`,
        {
            paused: activeTranscriptPending,
            refreshKey: `${reviewsFinished}:${correctionsRead}`,
            acceptScope: (body) =>
                body.correctionScope === expectedCorrectionScope,
            refreshScope: () => {
                if (view === "received" && detail)
                    detail.revalidateTranscript();
                else return refreshPartScope();
            },
        },
    );
    const shownCorrections =
        !correctionRead ||
        correctionRead.correctionScope !== expectedCorrectionScope ||
        (activeTranscript?.version &&
            correctionRead.transcriptionId !== undefined &&
            (correctionRead.transcriptionId !==
                activeTranscript.version.transcriptionId ||
                correctionRead.revision !== activeTranscript.version.revision))
            ? null
            : correctionRead;
    const undoCorrection = useCallback(
        async (correctionId: string) => {
            const response = await fetch(
                withRecordingView(
                    `/api/recordings/${recording.id}/corrections/${correctionId}`,
                    view,
                ),
                { method: "DELETE" },
            );
            if (!response.ok) {
                toast.error(
                    await getApiErrorMessage(
                        response,
                        i18n("Could not undo the correction"),
                    ),
                );
            }
            setCorrectionsRead((count) => count + 1);
            onTranscriptStale?.();
        },
        [recording.id, view, i18n, onTranscriptStale],
    );
    const handleSelectTopic = (index: number) => {
        const topic = topics?.[index];
        if (!topic) return;
        playback?.seek(topic.fromMs);
        setTranscriptExpanded(true);
        setJump({ kind: "topic", index });
    };
    useEffect(() => {
        if (!jump || !transcriptExpanded) return;
        scrollToTranscriptElement(
            transcriptSectionRef.current,
            jump.kind === "topic"
                ? `[data-topic-index="${jump.index}"]`
                : `[data-turn-index="${jump.index}"]`,
        );
        const timer = setTimeout(() => setJump(null), 2000);
        return () => clearTimeout(timer);
    }, [jump, transcriptExpanded]);
    const attributionKey = activeTranscript
        ? `${expectedScope}:${reviewKey}`
        : "";
    const [attributionsByKey, setAttributionsByKey] = useState<
        Record<string, SpeakerAttributions>
    >({});
    const speakerAttributions = attributionsByKey[attributionKey] ?? {};
    const [unknownByKey, setUnknownByKey] = useState<
        Record<string, ReadonlySet<string>>
    >({});
    const handleUnknownLabelsChange = useCallback(
        (labels: ReadonlySet<string>) => {
            setUnknownByKey((current) => ({
                ...current,
                [attributionKey]: labels,
            }));
        },
        [attributionKey],
    );
    const nextSpeakerTurn = (
        voices: string | readonly string[],
        once = false,
    ): PlayAtTarget | null => {
        const turns = activeTranscript?.turns;
        if (!turns?.length) return null;
        const labels = new Set(
            (typeof voices === "string" ? [voices] : voices).map(speakerKey),
        );
        const speaker = JSON.stringify([...labels].sort());
        const matching = turns.flatMap((turn, index) =>
            labels.has(speakerKey(turn.speaker)) &&
            Number.isFinite(turn.startMs) &&
            turn.startMs >= 0
                ? [index]
                : [],
        );
        matching.sort((a, b) => turns[a].startMs - turns[b].startMs || a - b);
        if (matching.length === 0) return null;
        const transcript = `${attributionKey}:${activeTranscriptKey}`;
        const cursor = speakerCursorRef.current;
        const nextPosition =
            cursor?.transcript === transcript && cursor.speaker === speaker
                ? (matching.indexOf(cursor.index) + 1) % matching.length
                : 0;
        const index = matching[nextPosition];
        speakerCursorRef.current = { transcript, speaker, index };
        const { startMs, endMs } = turns[index];
        if (!once) setTranscriptExpanded(true);
        if (!once || transcriptOpen) setJump({ kind: "speaker", index });
        return {
            ms: startMs,
            endMs:
                Number.isFinite(endMs) && endMs > startMs ? endMs : undefined,
            untilMs:
                once && Number.isFinite(endMs) && endMs > startMs
                    ? endMs
                    : undefined,
        };
    };
    const accentPositions = useMemo(
        () =>
            speakerPositions(
                speakerTags.map(({ speaker }) => speaker),
                speakerAttributions,
            ),
        [speakerTags, speakerAttributions],
    );
    const handleAttributionsChange = useCallback(
        (values: SpeakerAttributions) => {
            setAttributionsByKey((current) => ({
                ...current,
                [attributionKey]: values,
            }));
        },
        [attributionKey],
    );
    const defaultSummarySource: SummarySource =
        activeTranscript?.source === "plaud" && linkedWidget !== "summary"
            ? "plaud"
            : "riffado";
    const [summarySelection, setSummarySelection] = useState<{
        recordingId: string;
        source: SummarySource;
    }>({ recordingId: "", source: "riffado" });
    const selectedSummarySource =
        summarySelection.recordingId === recording.id
            ? summarySelection.source
            : undefined;
    const summarySource =
        selectedSummarySource === "plaud" && !canHavePlaudSummary
            ? defaultSummarySource
            : (selectedSummarySource ?? defaultSummarySource);
    const summaryTranscript =
        summarySource === "riffado"
            ? preferredTranscript(transcriptList)
            : transcriptList.find((candidate) => candidate.source === "plaud");
    useWorkflowWidgetOpen(`recording-summary-${recording.id}`, (source) => {
        if (source && transcriptList.some((t) => t.source === source)) {
            selectSource(source);
            setSummarySelection({
                recordingId: recording.id,
                source: "riffado",
            });
        }
    });
    const summarySpeakerTags = useMemo(
        () => transcriptSpeakerTags(summaryTranscript),
        [summaryTranscript],
    );
    const summaryAttributionKey = summaryTranscript
        ? `${expectedScope}:${recording.id}:${summaryTranscript.source}:${transcriptReadKey(summaryTranscript)}`
        : "";
    const summaryTranscriptPending =
        !(contentError && hasSavedSummary) &&
        (parts?.pendingTranscripts.has(summaryTranscript?.source ?? "") ??
            false);
    const summarySpeakersVersion = useItemPartVersion(
        "speakers",
        summaryTranscript?.source,
    );
    useItemPartFetch<SpeakersResponse>(
        summaryTranscript && summaryAttributionKey !== attributionKey
            ? withRecordingView(
                  `/api/recordings/${recording.id}/speakers?source=${encodeURIComponent(summaryTranscript.source)}`,
                  view,
              )
            : null,
        summarySpeakersVersion,
        summaryAttributionKey,
        {
            paused: summaryTranscriptPending,
            acceptScope: (body) => body.speakerScope === expectedScope,
            refreshScope: refreshPartScope,
            onLoad: (body) => {
                const shown = summaryTranscript?.version;
                if (
                    shown &&
                    body.transcriptionId !== undefined &&
                    body.revision !== undefined &&
                    (body.transcriptionId !== shown.transcriptionId ||
                        body.revision !== shown.revision)
                )
                    return;
                setAttributionsByKey((current) => ({
                    ...current,
                    [summaryAttributionKey]: confirmedAttributions(
                        body.speakers,
                    ),
                }));
            },
        },
    );
    const summarySpeakerAttributions =
        attributionsByKey[summaryAttributionKey] ?? {};

    const {
        held: heldForReview,
        correcting,
        follow: followReleased,
    } = useLearnFollowUps({
        recordingId: recording.id,
        enabled: canLearn && recording.isOwn !== false,
        onChange: () => {
            setFollowUpRevision((count) => count + 1);
            setCorrectionsRead((count) => count + 1);
            if (!usesItemStore) onTranscriptStale?.();
        },
    });
    let learnSummaryHold: "running" | "correcting" | "review" | null = null;
    if (heldForReview) {
        const runStatus = processing?.latestLearnRun?.status;
        const learn = processing?.phases.learn;
        if (runStatus === "queued" || runStatus === "running") {
            learnSummaryHold = "running";
        } else if (
            correcting ||
            (learn?.state === "running" && learn.reason === "correcting")
        ) {
            learnSummaryHold = "correcting";
        } else if ((processing?.learnFindingsWaiting ?? 0) > 0) {
            learnSummaryHold = "review";
        }
    }
    const handleReviewFinished = useCallback(() => {
        setReviewsFinished((count) => count + 1);
        followReleased();
        if (!usesItemStore) onTranscriptStale?.();
    }, [followReleased, onTranscriptStale, usesItemStore]);

    useWorkflowWidgetOpen(
        !widgets || widgets.transcript.visible ? transcriptWidgetId : undefined,
        (source) => {
            if (source && transcriptList.some((t) => t.source === source))
                selectSource(source);
            setWorkflowTranscriptExpanded(true);
            setTranscriptExpanded(true);
        },
    );
    const [resummarizeAction, setResummarizeAction] = useState<{
        run: () => void;
        disabled: boolean;
    } | null>(null);
    const transcriptFooter = activeTranscript
        ? {
              status: (
                  <ProvenanceLine
                      data-testid="transcript-provenance"
                      items={[
                          {
                              key: "source",
                              content: activeTranscript.source === "plaud" && (
                                  <span>Plaud</span>
                              ),
                          },
                          {
                              key: "provider",
                              content: activeTranscript.provider && (
                                  <span>{activeTranscript.provider}</span>
                              ),
                          },
                          {
                              key: "model",
                              content: activeTranscript.model && (
                                  <span>{activeTranscript.model}</span>
                              ),
                          },
                          {
                              key: "language",
                              content: (
                                  <RecordingLanguage
                                      recordingId={recording.id}
                                      detectedLanguage={
                                          activeTranscript.language
                                      }
                                      readOnly={readOnly}
                                      view={view}
                                      source={activeTranscript.source}
                                      refreshKey={
                                          reviewsFinished + followUpRevision
                                      }
                                      onReload={() => {
                                          setFollowUpRevision(
                                              (count) => count + 1,
                                          );
                                          if (!usesItemStore)
                                              onTranscriptStale?.();
                                      }}
                                      onTranscribe={onTranscribe}
                                      onResummarize={() => {
                                          if (
                                              summarySource === "riffado" &&
                                              resummarizeAction &&
                                              !resummarizeAction.disabled
                                          ) {
                                              resummarizeAction.run();
                                          }
                                      }}
                                      resummarizeDisabled={
                                          summarySource !== "riffado" ||
                                          (resummarizeAction?.disabled ?? true)
                                      }
                                      transcriptionDisabled={
                                          transcriptionRunning ||
                                          Boolean(recording.audioReaped)
                                      }
                                  />
                              ),
                          },
                          {
                              key: "words",
                              content: (
                                  <span>
                                      {activeTranscript.text.trim()
                                          ? activeTranscript.text
                                                .trim()
                                                .split(/\s+/).length
                                          : 0}{" "}
                                      {i18n("words")}
                                  </span>
                              ),
                          },
                          {
                              key: "characters",
                              content: (
                                  <span>
                                      {activeTranscript.text.length}{" "}
                                      {i18n("characters")}
                                  </span>
                              ),
                          },
                      ]}
                  />
              ),
              actions: null,
          }
        : undefined;

    const storedTurns = activeTranscript?.turns ?? [];
    const timedScreenshots =
        Boolean(storedTurns.length) && !isUntimed(storedTurns);
    const gallery = useRecordingScreenshotGallery({
        recordingId: recording.id,
        view: recording.view,
        screenshots: parts?.screenshots,
        version: parts?.screenshotVersion,
        canDelete: parts?.canDeleteScreenshots,
        onInvalidated: parts?.revalidateScreenshots,
        focusFallback: screenshotFocusFallback,
        play: playback?.play,
        speakerAt: (ms) => {
            if (!timedScreenshots) return undefined;
            const { index, speaking } = screenshotTurn(storedTurns, ms);
            return speaking
                ? speakerAttributions[speakerKey(storedTurns[index].speaker)]
                      ?.name
                : undefined;
        },
    });
    const hasScreenshots = gallery.shots.length > 0;
    const inlineScreenshots =
        timedScreenshots &&
        Boolean(activeTranscript?.text) &&
        (!transcriptionRunning || activeTranscript?.source === "plaud");

    return (
        <div className="@container/transcription min-w-0 flex flex-col gap-4">
            {gallery.lightbox}
            {correcting && (
                <p className="flex items-center gap-2 text-sm text-muted-foreground">
                    <Loader2 className="size-4 animate-spin" />
                    {i18n(
                        "Learn is reading the transcript again with the Almanac to correct misheard words.",
                    )}
                </p>
            )}
            {(!widgets ||
                widgets.transcript.visible ||
                contentError ||
                hasScreenshots ||
                gallery.unavailable) && (
                <div className="flex flex-col gap-3">
                    <RecordingCutPanel />
                    <WorkflowWidget
                        id={transcriptWidgetId}
                        frame="inline"
                        collapsed={
                            Boolean(activeTranscript?.text) &&
                            !transcriptOpen &&
                            !transcriptionRunning
                        }
                        onOpenChange={(next) => {
                            if (widgets?.workflowVisible)
                                setWorkflowTranscriptExpanded(next);
                            else setTranscriptExpanded(next);
                        }}
                        inlineLine={
                            transcriptLine &&
                            (!hasScreenshots || inlineScreenshots) ? (
                                <WorkflowWidgetLine
                                    title={i18n("Transcription")}
                                    facts={
                                        transcriptionRunning
                                            ? i18n("Transcribing audio…")
                                            : transcriptSourceLabel
                                    }
                                    icon={<FileText className="size-4" />}
                                    tone={widgets?.transcript.tone ?? "quiet"}
                                    working={transcriptionRunning}
                                    action={gallery.renderCount(true)}
                                    expanded={
                                        transcriptionRunning ? undefined : false
                                    }
                                    onExpand={
                                        transcriptionRunning
                                            ? undefined
                                            : () =>
                                                  setWorkflowTranscriptExpanded(
                                                      true,
                                                  )
                                    }
                                    expandLabel={
                                        transcriptionRunning
                                            ? undefined
                                            : i18n("View transcript")
                                    }
                                    onOpen={() => {
                                        setWorkflowTranscriptExpanded(true);
                                    }}
                                />
                            ) : undefined
                        }
                        tone={widgets?.transcript.tone ?? "quiet"}
                        bodyClassName="space-y-3"
                        title={i18n("Transcription")}
                        helpLink={
                            <HelpLink
                                topic="transcripts"
                                label={i18n("reading a transcript")}
                            />
                        }
                        onCollapse={
                            activeTranscript?.text
                                ? () => {
                                      if (widgets?.workflowVisible)
                                          setWorkflowTranscriptExpanded(false);
                                      else
                                          setTranscriptExpanded(
                                              !transcriptExpanded,
                                          );
                                  }
                                : undefined
                        }
                        collapseLabel={i18n("Collapse transcript")}
                        expandLabel={i18n("Expand transcript")}
                        footer={transcriptFooter}
                        headerAction={
                            <div
                                className={cn(
                                    "flex shrink-0 flex-col items-end gap-1",
                                    transcriptList.length > 1
                                        ? "@min-[720px]/transcription:flex-row @min-[720px]/transcription:items-center"
                                        : "@min-[560px]/transcription:flex-row @min-[560px]/transcription:items-center",
                                )}
                            >
                                {gallery.renderCount()}
                                <div className="flex shrink-0 items-center justify-end gap-1">
                                    {activeTranscript?.text && !readOnly && (
                                        <AlertDialog>
                                            <ActionTooltip
                                                label={i18n("Re-transcribe")}
                                            >
                                                <AlertDialogTrigger asChild>
                                                    <Button
                                                        size="icon-sm"
                                                        variant="ghost"
                                                        aria-label={i18n(
                                                            "Re-transcribe",
                                                        )}
                                                        disabled={
                                                            transcriptionRunning ||
                                                            cut?.cutting ||
                                                            recording.audioReaped
                                                        }
                                                        title={
                                                            recording.audioReaped
                                                                ? i18n(
                                                                      "Audio was removed by your retention policy",
                                                                  )
                                                                : i18n(
                                                                      "Re-transcribe",
                                                                  )
                                                        }
                                                    >
                                                        {transcriptionRunning ? (
                                                            <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
                                                        ) : (
                                                            <RefreshCw className="size-4" />
                                                        )}
                                                    </Button>
                                                </AlertDialogTrigger>
                                            </ActionTooltip>
                                            <AlertDialogContent>
                                                <AlertDialogHeader>
                                                    <AlertDialogTitle>
                                                        {i18n(
                                                            "Re-transcribe this recording?",
                                                        )}
                                                    </AlertDialogTitle>
                                                    <AlertDialogDescription>
                                                        {i18n(
                                                            "This replaces the transcript, then regenerates the summary, title, and topics, and runs Learn again. It also makes a paid call to your transcription provider.",
                                                        )}
                                                    </AlertDialogDescription>
                                                </AlertDialogHeader>
                                                <AlertDialogFooter>
                                                    <AlertDialogCancel>
                                                        {i18n("Cancel")}
                                                    </AlertDialogCancel>
                                                    <AlertDialogAction
                                                        onClick={() =>
                                                            startTranscription(
                                                                activeTranscript.source,
                                                                true,
                                                            )
                                                        }
                                                    >
                                                        {i18n("Re-transcribe")}
                                                    </AlertDialogAction>
                                                </AlertDialogFooter>
                                            </AlertDialogContent>
                                        </AlertDialog>
                                    )}
                                    <RecordingCutButton />
                                    {transcriptList.length > 1 &&
                                        activeTranscript && (
                                            <>
                                                <div className="hidden @min-[560px]/transcription:block">
                                                    <SourceSwitcher
                                                        ariaLabel={i18n(
                                                            "Transcript source",
                                                        )}
                                                        sources={transcriptList.map(
                                                            (candidate) =>
                                                                candidate.source,
                                                        )}
                                                        value={
                                                            activeTranscript.source
                                                        }
                                                        onSelect={selectSource}
                                                    />
                                                </div>
                                                <div className="@min-[560px]/transcription:hidden">
                                                    <DropdownMenu>
                                                        <DropdownMenuTrigger
                                                            asChild
                                                        >
                                                            <Button
                                                                size="icon-sm"
                                                                variant="ghost"
                                                                aria-label={i18n(
                                                                    "Transcript source",
                                                                )}
                                                                title={i18n(
                                                                    "Transcript source",
                                                                )}
                                                            >
                                                                <FileText className="size-4" />
                                                            </Button>
                                                        </DropdownMenuTrigger>
                                                        <DropdownMenuContent align="end">
                                                            <DropdownMenuRadioGroup
                                                                value={
                                                                    activeTranscript.source
                                                                }
                                                                onValueChange={
                                                                    selectSource
                                                                }
                                                            >
                                                                {transcriptList.map(
                                                                    (
                                                                        candidate,
                                                                    ) => (
                                                                        <DropdownMenuRadioItem
                                                                            key={
                                                                                candidate.source
                                                                            }
                                                                            value={
                                                                                candidate.source
                                                                            }
                                                                        >
                                                                            {candidate.source ===
                                                                            "plaud"
                                                                                ? "Plaud"
                                                                                : i18n(
                                                                                      "Custom",
                                                                                  )}
                                                                        </DropdownMenuRadioItem>
                                                                    ),
                                                                )}
                                                            </DropdownMenuRadioGroup>
                                                        </DropdownMenuContent>
                                                    </DropdownMenu>
                                                </div>
                                            </>
                                        )}
                                    {activeTranscript?.text && (
                                        <MarkdownActions
                                            recordingId={recording.id}
                                            kind="transcript"
                                            source={activeTranscript.source}
                                            view={view}
                                        />
                                    )}
                                </div>
                            </div>
                        }
                    >
                        {!inlineScreenshots &&
                            gallery.renderShots(gallery.shots)}
                        {gallery.unavailable && (
                            <output className="text-sm text-muted-foreground">
                                {gallery.unavailable}
                            </output>
                        )}
                        {!activeTranscript?.text &&
                            !transcriptionRunning &&
                            contentLoading && (
                                <output className="flex flex-col items-center justify-center py-12">
                                    <span className="animate-spin size-8 border-2 border-primary border-t-transparent rounded-full mb-4" />
                                    <span className="text-sm text-muted-foreground">
                                        {i18n("Loading…")}
                                    </span>
                                </output>
                            )}
                        {contentError && (
                            <div
                                role="alert"
                                className="flex items-center gap-3"
                            >
                                <span className="text-sm text-muted-foreground">
                                    {i18n("Unavailable")}
                                </span>
                                <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={detail?.revalidateTranscript}
                                >
                                    {i18n("Retry")}
                                </Button>
                            </div>
                        )}
                        {!activeTranscript?.text &&
                            !contentLoading &&
                            !contentError &&
                            !knownTranscriptExists &&
                            !transcriptionRunning &&
                            !readOnly && (
                                <div className="flex flex-wrap items-center gap-2">
                                    {" "}
                                    <Button
                                        onClick={() => startTranscription()}
                                        size="sm"
                                        disabled={
                                            transcriptionRunning ||
                                            cut?.cutting ||
                                            recording.audioReaped
                                        }
                                        title={
                                            recording.audioReaped
                                                ? i18n(
                                                      "Audio was removed by your retention policy",
                                                  )
                                                : undefined
                                        }
                                    >
                                        <Sparkles className="size-4 mr-2" />{" "}
                                        {i18n("Transcribe")}
                                    </Button>
                                    {recording.isOwn !== false && (
                                        <TranscribeInBrowserButton
                                            recordingId={recording.id}
                                            disabled={
                                                transcriptionRunning ||
                                                cut?.cutting ||
                                                recording.audioReaped
                                            }
                                            onComplete={
                                                onTranscribeComplete ??
                                                (() => {})
                                            }
                                        />
                                    )}
                                </div>
                            )}
                        {activeTranscript && speakerTags.length > 0 && (
                            <SpeakerTags
                                transcriptIdentity={reviewKey}
                                transcriptPending={activeTranscriptPending}
                                refreshKey={reviewsFinished}
                                recordingId={recording.id}
                                source={activeTranscript.source}
                                speakers={speakerTags}
                                attributions={speakerAttributions}
                                onAttributionsChange={handleAttributionsChange}
                                onUnknownLabelsChange={
                                    handleUnknownLabelsChange
                                }
                                view={view}
                                nextSpeakerTurn={
                                    activeTranscript.turns?.length
                                        ? nextSpeakerTurn
                                        : undefined
                                }
                                shownVersion={activeTranscript.version}
                                onStale={(reason) => {
                                    if (reason === "scope")
                                        return refreshPartScope();
                                    else if (reason === "sharing" || !detail)
                                        onTranscriptStale?.();
                                    else detail.revalidateTranscript();
                                }}
                                readOnly={readOnly}
                            />
                        )}
                        {transcriptionRunning && (
                            <div className="flex flex-col items-center justify-center py-12">
                                <div className="animate-spin size-8 border-2 border-primary border-t-transparent rounded-full mb-4" />
                                <p className="text-sm text-muted-foreground">
                                    {i18n("Transcribing audio…")}
                                </p>
                            </div>
                        )}
                        {activeTranscript?.text && (
                            <div
                                className="space-y-4"
                                hidden={
                                    transcriptionRunning &&
                                    activeTranscript.source !== "plaud"
                                }
                            >
                                <section
                                    ref={transcriptSectionRef}
                                    aria-label={i18n("Transcript content")}
                                    className="relative max-h-96 overflow-y-auto rounded-lg bg-muted"
                                >
                                    <TranscriptChapterBar
                                        transcriptIdentity={reviewKey}
                                        widgetId={`recording-topics-${recording.id}`}
                                        topics={topics}
                                        expanded={transcriptOpen}
                                        scrollRef={transcriptSectionRef}
                                        canDetect={canDetectTopics}
                                        waitingForReview={heldForReview}
                                        detecting={detectingTopics}
                                        onDetect={() => void detectTopics()}
                                        onSelect={handleSelectTopic}
                                        hasCorrections={
                                            (shownCorrections?.corrections
                                                ?.length ?? 0) > 0
                                        }
                                        showOriginal={showOriginal}
                                        onShowOriginalChange={setShowOriginal}
                                    />
                                    <div className="p-4">
                                        <TranscriptView
                                            text={activeTranscript.text}
                                            source={activeTranscript.source}
                                            model={activeTranscript.model}
                                            storedTurns={activeTranscript.turns}
                                            speakerAttributions={
                                                speakerAttributions
                                            }
                                            scrollRef={transcriptSectionRef}
                                            topics={topics}
                                            jump={jump}
                                            screenshots={
                                                inlineScreenshots
                                                    ? gallery.shots
                                                    : undefined
                                            }
                                            renderScreenshots={
                                                gallery.renderShots
                                            }
                                            // A mix is not the transcript
                                            // Learn read.
                                            corrections={
                                                shownCorrections &&
                                                !showOriginal
                                                    ? {
                                                          list:
                                                              shownCorrections.corrections ??
                                                              [],
                                                          canUndo:
                                                              shownCorrections.canUndo ===
                                                                  true &&
                                                              !readOnly,
                                                          onUndo: (id) =>
                                                              void undoCorrection(
                                                                  id,
                                                              ),
                                                      }
                                                    : null
                                            }
                                            learnMarks={
                                                canLearn &&
                                                learnMarks?.key === reviewKey
                                                    ? learnMarks.marks
                                                    : null
                                            }
                                        />
                                    </div>
                                </section>
                            </div>
                        )}
                    </WorkflowWidget>
                </div>
            )}

            {canLearn &&
                activeTranscript &&
                (!widgets || widgets.learn.visible) && (
                    <SpeakerAccentContext value={accentPositions}>
                        <LearnReview
                            transcriptIdentity={reviewKey}
                            transcriptPending={activeTranscriptPending}
                            recordingId={recording.id}
                            view={view}
                            source={
                                activeTranscript.source === "plaud"
                                    ? "plaud"
                                    : "riffado"
                            }
                            turns={activeTranscript.turns ?? []}
                            durationMs={recording.duration}
                            confirmedAttributions={speakerAttributions}
                            unknownLabels={unknownByKey[attributionKey]}
                            nextSpeakerTurn={
                                playback
                                    ? (label) => nextSpeakerTurn(label, true)
                                    : undefined
                            }
                            onFinished={handleReviewFinished}
                            onMarks={handleLearnMarks}
                            frame={widgets?.learn.frame ?? "inline"}
                            widgetId={`recording-learn-review-${recording.id}`}
                            folderName={folderName}
                            showTrigger={false}
                            collapseReady
                            initialOpen={
                                openingReviewSource === activeTranscript.source
                            }
                        />
                    </SpeakerAccentContext>
                )}

            {(showSummary || linkedTaskReview) && (
                <div className="contents">
                    <SummaryWidget
                        itemId={recording.id}
                        onResummarizeReady={
                            showSummary ? setResummarizeAction : undefined
                        }
                        kind="audio"
                        canChange={!readOnly}
                        contentText={summaryTranscript?.text}
                        canSummarize={
                            !contentError &&
                            Boolean(
                                summaryTranscript ||
                                    (orgView && transcriptList.length > 0),
                            )
                        }
                        view={view}
                        source={summarySource}
                        canSwitchSource={canHavePlaudSummary}
                        onSourceChange={(source) =>
                            setSummarySelection({
                                recordingId: recording.id,
                                source,
                            })
                        }
                        sourceLabel={name}
                        speakerAttributions={summarySpeakerAttributions}
                        screenshots={gallery.shots}
                        onScreenshotUnavailable={gallery.imageError}
                        speakerLabels={summarySpeakerTags.map(
                            (speaker) => speaker.speaker,
                        )}
                        widget={widgets?.summary}
                        showSummary={showSummary}
                        taskWidget={
                            linkedTaskReview && widgets
                                ? { ...widgets.taskReview, visible: true }
                                : widgets?.taskReview
                        }
                        workflowVisible={widgets?.workflowVisible ?? false}
                        profileName={processing?.profile?.name}
                        widgetId={`recording-summary-${recording.id}`}
                        taskWidgetId={`recording-task-review-${recording.id}`}
                        learnHold={learnSummaryHold}
                        refreshKey={followUpRevision}
                        transcriptPending={summaryTranscriptPending}
                    />
                </div>
            )}
        </div>
    );
}
