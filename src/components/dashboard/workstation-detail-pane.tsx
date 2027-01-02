"use client";

import { ArrowLeft } from "lucide-react";
import { useExtracted } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import { KnowledgePanel } from "@/components/dashboard/folder-knowledge-panel";
import {
    RecordingPlayer,
    type RecordingPlayerHandle,
    transcriptPlayback,
} from "@/components/dashboard/recording-player";
import { RecordingPlayerHeader } from "@/components/dashboard/recording-player-header";
import { TranscriptionPanel } from "@/components/dashboard/transcription-panel";
import {
    ItemDetailProvider,
    useItemDetail,
} from "@/components/items/item-detail-store";
import type { ItemOperationQueue } from "@/components/items/item-operation-queue";
import type { RecordingPartLoader } from "@/components/items/recording-part-loader";
import { RecordingAgenda } from "@/components/meetings/recording-agenda";
import { ItemWorkflow } from "@/components/pipeline/item-workflow";
import type { CreatedFolder } from "@/components/pipeline/new-folder-form";
import { openWidget } from "@/components/pipeline/workflow-widget";
import { PlaybackProvider } from "@/components/playback/playback-context";
import { EraseRecordingMenu } from "@/components/recordings/erase-recording-menu";
import { RecordingCutProvider } from "@/components/recordings/recording-cut";
import { RecordingFolderTags } from "@/components/recordings/recording-folder-tags";
import { TrimProposalCard } from "@/components/recordings/trim-proposal-card";
import {
    hasRestrictedPlacement,
    ItemAccessProvider,
} from "@/components/sharing/item-access";
import { ReceivedItemBanner } from "@/components/sharing/person-sharing";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { isUntimed } from "@/lib/knowledge/correction-anchors";
import { invalidateItemProcessing } from "@/lib/pipeline/item-processing-events";
import { deriveWorkflowWidgets } from "@/lib/pipeline/workflow-widgets";
import { hasAudio } from "@/lib/recordings/audio-availability";
import {
    preferredLearnTranscript,
    preferredTranscript,
} from "@/lib/transcription/preferred-source";
import { cn } from "@/lib/utils";
import type {
    RecordingFolder,
    RecordingFolderAssignment,
} from "@/types/folder";
import type { Recording } from "@/types/recording";

interface Props {
    operationQueue?: ItemOperationQueue;
    organizationEventRevision?: number;
    currentRecording: Recording | null;
    userId?: string;
    itemLinkQuery?: string;
    partLoader?: RecordingPartLoader;
    isCurrentTranscribing: boolean;
    visibleRecordings: Recording[];
    onTranscribe: (
        attributionSource?: string,
        retranscribe?: boolean,
        language?: string,
        profileId?: string,
    ) => void;
    /** Called after a browser-side transcription completes (refresh data). */
    onTranscribeComplete?: () => void;
    onFolderCreated?: (folder: CreatedFolder) => void;
    canCurate?: boolean;
    /** The transcript is not the viewer's to change; see `TranscriptionPanel`. */
    transcriptReadOnly?: boolean;
    /** Whether the recording is in the Organization: erasing it withdraws it. */
    recordingShared?: boolean;
    onSelectRecording: (r: Recording) => void;
    onRenamed?: (filename: string) => void;
    onDelete: (recording: Recording) => Promise<void>;
    onArtifactsChanged: () => void;
    onBackToList: () => void;
    backLabel?: string;
    /** When true, the pane is hidden (mobile list view active). */
    hiddenOnMobile: boolean;
    detailVisible?: boolean;
    initialPlaybackSpeed: number | undefined;
    initialVolume: number | undefined;
    initialAutoPlayNext: boolean | undefined;
    scrubberStyle: "waveform" | "slider" | undefined;
    folders: RecordingFolder[];
    folderAssignments: RecordingFolderAssignment[];
    onSelectFolder: (folder: RecordingFolder) => void;
    onAddToFolder: (recordingId: string, folderId: string) => Promise<void>;
    onRemoveFromFolder: (
        recordingId: string,
        folderId: string,
        withdraw?: boolean,
    ) => Promise<void>;
    onMoveBetweenFolders?: (
        recordingId: string,
        fromFolderId: string,
        toFolderId: string,
    ) => Promise<void>;
}

/**
 * Right-hand detail pane: player + transcription. On lg+ this is a column
 * next to the recording list and shares the page scrollbar; on <lg the list
 * and detail toggle via `mobileView` -- both stay mounted so list scroll
 * position / search query / selection survive a back-navigation.
 *
 * Auto-advance on player ended (when `autoPlayNext` is on) moves to
 * the next recording in `visibleRecordings`; the back-affordance is
 * mobile-only because desktop has both panes visible at once.
 */
export function WorkstationDetailPane(props: Props) {
    const { currentRecording: recording } = props;
    if (!recording) return <WorkstationDetailContent {...props} />;
    const isOwn = recording.isOwn !== false;
    const demo =
        process.env.NODE_ENV !== "production" &&
        recording.id.startsWith("demo-");
    return (
        <ItemDetailProvider
            operationQueue={props.operationQueue}
            itemId={recording.id}
            kind="audio"
            view={recording.view}
            isOwn={isOwn}
            enabled={!demo && (isOwn || recording.view === "org")}
            initialShared={props.recordingShared}
            recording={recording}
            partLoader={props.partLoader}
            refreshDashboard={props.onArtifactsChanged}
            detailVisible={props.detailVisible ?? !props.hiddenOnMobile}
        >
            <WorkstationDetailContent {...props} />
        </ItemDetailProvider>
    );
}

type TranscriptWidget = "learn-review" | "summary";

function WorkstationDetailContent({
    currentRecording,
    userId,
    itemLinkQuery,
    isCurrentTranscribing,
    visibleRecordings,
    onTranscribe,
    onTranscribeComplete,
    onFolderCreated,
    canCurate,
    transcriptReadOnly,
    recordingShared: sharedOnOpen = false,
    onSelectRecording,
    onRenamed,
    onDelete,
    onArtifactsChanged,
    onBackToList,
    backLabel,
    hiddenOnMobile,
    initialPlaybackSpeed,
    initialVolume,
    initialAutoPlayNext,
    scrubberStyle,
    folders,
    folderAssignments,
    onSelectFolder,
    onAddToFolder,
    onRemoveFromFolder,
    onMoveBetweenFolders,
    organizationEventRevision,
}: Props) {
    const i18n = useExtracted();
    const [knowledgeItem, setKnowledgeItem] = useState<string | null>(null);
    const playerRef = useRef<RecordingPlayerHandle>(null);
    const paneRef = useRef<HTMLDivElement>(null);
    const detail = useItemDetail();
    const parts = detail?.recordingParts;
    const unavailable = parts?.contentStatus === "unavailable";
    const audioAvailable =
        hasAudio(currentRecording) && !parts?.audioReaped && !unavailable;
    let playbackRecording = currentRecording;
    if (
        currentRecording &&
        parts &&
        (parts.cutAt !== (currentRecording.cutAt ?? null) ||
            (parts.audioReaped && !currentRecording.audioReaped))
    ) {
        playbackRecording = {
            ...currentRecording,
            cutAt: parts.cutAt,
            audioReaped: parts.audioReaped,
        };
    }
    const playback = useMemo(
        () => (audioAvailable ? transcriptPlayback(playerRef) : null),
        [audioAvailable],
    );
    const playedLink = useRef<string | null>(null);
    const processing = detail?.data ?? null;
    const recordingShared = detail?.shared ?? sharedOnOpen;
    useEffect(() => {
        if (!currentRecording || !playback) return;
        const params = new URLSearchParams(
            itemLinkQuery ?? window.location.search,
        );
        if (params.get("recording") !== currentRecording.id) return;
        if (
            (params.get("view") === "org") !==
            (currentRecording.view === "org")
        )
            return;
        const raw = params.get("playFrom");
        if (raw === null) {
            playedLink.current = null;
            return;
        }
        if (!/^\d+$/.test(raw)) return;
        const startMs = Number(raw);
        if (!Number.isSafeInteger(startMs)) return;
        const link = `${currentRecording.id}:${currentRecording.view}:${raw}`;
        if (playedLink.current === link) return;
        if (!playerRef.current) return;
        playedLink.current = link;
        playback.play(startMs);
    }, [currentRecording, itemLinkQuery, playback]);
    const workflowTranscripts = parts?.variants ?? [];
    const workflowTranscript = preferredTranscript(workflowTranscripts)?.source;
    const learnTranscript = preferredLearnTranscript(
        workflowTranscripts,
        processing?.phases.learn?.inputs?.contentSourceId,
    );
    const hasTranscript =
        parts?.contentStatus === "ready"
            ? workflowTranscripts.some(({ text }) => text)
            : currentRecording?.hasTranscript || processing?.outputs.transcript;

    const itemId = currentRecording?.id;
    const knowledgeOpen = knowledgeItem === itemId;
    const hasSummary =
        processing?.outputs.summary ?? currentRecording?.hasSummary;
    const showTranscriptionPanel =
        !unavailable &&
        (!parts?.audioReaped ||
            hasTranscript ||
            hasSummary ||
            Boolean(parts?.screenshots?.length));
    const pendingTranscriptReason =
        parts?.contentStatus === "loading"
            ? i18n("Loading…")
            : i18n("Unavailable");
    const widgets = processing ? deriveWorkflowWidgets(processing) : null;
    const learnAvailable =
        parts?.variantsReady &&
        learnTranscript &&
        (learnTranscript.source === "plaud" ||
            learnTranscript.source === "riffado") &&
        !isUntimed(learnTranscript.turns ?? []) &&
        !transcriptReadOnly &&
        widgets?.learn.visible !== false;
    const summaryAvailable =
        (hasSummary && parts?.contentStatus !== "loading") ||
        (parts?.variantsReady &&
            hasTranscript &&
            widgets?.summary.visible !== false);
    const openTranscriptWidget = (widget: TranscriptWidget) => {
        if (!itemId) return;
        openWidget(
            `recording-${widget}-${itemId}`,
            widget === "summary" ? workflowTranscript : learnTranscript?.source,
        );
    };
    const openLearnReview = () => openTranscriptWidget("learn-review");
    const playNextRecording = () => {
        const index = visibleRecordings.findIndex(({ id }) => id === itemId);
        if (index < 0) return;
        const next = visibleRecordings[index + 1];
        if (next) onSelectRecording(next);
    };

    return (
        <PlaybackProvider playback={playback}>
            <RecordingCutProvider
                recording={
                    playbackRecording ?? {
                        id: "",
                        filename: "",
                        duration: 0,
                        filesize: 0,
                        startTime: "",
                        deviceSn: "local",
                        isOwn: false,
                    }
                }
                transcripts={workflowTranscripts}
                transcriptsReady={Boolean(
                    parts?.variantsReady &&
                        parts.cutAt === (currentRecording?.cutAt ?? null),
                )}
                transcribing={
                    isCurrentTranscribing ||
                    processing?.jobs.transcription != null
                }
                shared={recordingShared}
                onChanged={onArtifactsChanged}
            >
                <div
                    ref={paneRef}
                    tabIndex={-1}
                    className={cn(
                        "min-w-0 space-y-6 lg:block lg:self-start",
                        hiddenOnMobile && "hidden",
                    )}
                >
                    <Button
                        variant="ghost"
                        size="sm"
                        onClick={onBackToList}
                        className="-ml-2 h-9 gap-1 px-2 lg:hidden"
                    >
                        <ArrowLeft className="size-4" />{" "}
                        {backLabel ?? i18n("Recent")}
                    </Button>
                    {currentRecording ? (
                        <ItemAccessProvider
                            value={{
                                view: currentRecording.view,
                                ownerName: currentRecording.ownerName,
                                isOwner: currentRecording.isOwn !== false,
                                restrictedPlacement: hasRestrictedPlacement(
                                    currentRecording.id,
                                    folders,
                                    folderAssignments,
                                ),
                            }}
                        >
                            <RecordingPlayerHeader
                                recording={currentRecording}
                                onRenamed={onRenamed}
                                shared={recordingShared}
                                titleReadOnly={transcriptReadOnly}
                                knowledgeOpen={knowledgeOpen}
                                onKnowledge={() =>
                                    setKnowledgeItem((open) =>
                                        open === currentRecording.id
                                            ? null
                                            : currentRecording.id,
                                    )
                                }
                                pendingLearnCount={
                                    transcriptReadOnly
                                        ? 0
                                        : (processing?.learnFindingsWaiting ??
                                          0)
                                }
                                action={
                                    currentRecording.view === "org" ||
                                    currentRecording.view ===
                                        "received" ? undefined : (
                                        <EraseRecordingMenu
                                            recording={currentRecording}
                                            shared={recordingShared}
                                            onDeleteLocal={onDelete}
                                            onChanged={onArtifactsChanged}
                                        />
                                    )
                                }
                            />
                            {knowledgeOpen && (
                                <KnowledgePanel
                                    key={`${currentRecording.id}:${currentRecording.view}`}
                                    scope={{
                                        kind: "item",
                                        itemId: currentRecording.id,
                                        itemKind: "audio",
                                        title: currentRecording.filename,
                                        view: currentRecording.view,
                                    }}
                                    organizationEventRevision={
                                        organizationEventRevision
                                    }
                                    onBack={() => setKnowledgeItem(null)}
                                    onReview={(source) => {
                                        setKnowledgeItem(null);
                                        window.requestAnimationFrame(() =>
                                            openWidget(
                                                `recording-learn-review-${currentRecording.id}`,
                                                source,
                                            ),
                                        );
                                    }}
                                />
                            )}
                            <div
                                hidden={knowledgeOpen}
                                className={
                                    knowledgeOpen
                                        ? "hidden"
                                        : "flex flex-col gap-6"
                                }
                            >
                                {currentRecording.view === "received" ? (
                                    <>
                                        <ReceivedItemBanner
                                            recording={currentRecording}
                                            folders={folders}
                                            onFolderCreated={onFolderCreated}
                                            shared={recordingShared}
                                        />
                                        <RecordingFolderTags
                                            recordingId={currentRecording.id}
                                            kind="audio"
                                            folders={folders.filter(
                                                (folder) =>
                                                    (folder.scope ===
                                                        "personal" &&
                                                        !folder.receivedFolder) ||
                                                    (folder.scope === "org" &&
                                                        folder.access !==
                                                            false),
                                            )}
                                            assignments={folderAssignments}
                                            isOwn={false}
                                            canUnfilePersonal
                                            onSelectFolder={onSelectFolder}
                                            onAdd={onAddToFolder}
                                            onRemove={onRemoveFromFolder}
                                        />
                                    </>
                                ) : (
                                    <ItemWorkflow
                                        itemId={currentRecording.id}
                                        kind="audio"
                                        folders={folders}
                                        folderAssignments={folderAssignments}
                                        onSelectFolder={onSelectFolder}
                                        onAddToFolder={onAddToFolder}
                                        onRemoveFromFolder={onRemoveFromFolder}
                                        isOwn={currentRecording.isOwn !== false}
                                        canWithdraw={
                                            currentRecording.isOwn !== false ||
                                            (currentRecording.view === "org" &&
                                                transcriptReadOnly === false)
                                        }
                                        view={
                                            currentRecording.view === "org"
                                                ? "org"
                                                : "private"
                                        }
                                        onMoveBetweenFolders={
                                            onMoveBetweenFolders
                                        }
                                        onChanged={onArtifactsChanged}
                                        onFolderCreated={onFolderCreated}
                                        canCurate={canCurate}
                                        onTranscribe={(
                                            retranscribe,
                                            profileId,
                                        ) =>
                                            onTranscribe(
                                                undefined,
                                                retranscribe,
                                                undefined,
                                                profileId,
                                            )
                                        }
                                        onLearn={openLearnReview}
                                        onSummary={() =>
                                            openTranscriptWidget("summary")
                                        }
                                        onReviewLearn={openLearnReview}
                                        transcriptActionDisabled={{
                                            learn: learnAvailable
                                                ? undefined
                                                : pendingTranscriptReason,
                                            summary: summaryAvailable
                                                ? undefined
                                                : pendingTranscriptReason,
                                            busy:
                                                parts?.contentStatus ===
                                                "loading",
                                        }}
                                        onReviewTasks={() =>
                                            openWidget(
                                                `recording-task-review-${currentRecording.id}`,
                                            )
                                        }
                                    />
                                )}
                                <RecordingAgenda
                                    recording={currentRecording}
                                    folders={folders}
                                    folderId={
                                        folderAssignments.find(
                                            (assignment) =>
                                                assignment.recordingId ===
                                                currentRecording.id,
                                        )?.folderId
                                    }
                                    userId={userId}
                                    onChanged={onArtifactsChanged}
                                >
                                    {({ agenda, nextMeeting }) => (
                                        <>
                                            {agenda}
                                            {audioAvailable &&
                                                playbackRecording && (
                                                    <RecordingPlayer
                                                        ref={playerRef}
                                                        recording={
                                                            playbackRecording
                                                        }
                                                        cachedPeaks={
                                                            parts?.peaks
                                                        }
                                                        peaksIdentity={
                                                            parts?.peaksIdentity
                                                        }
                                                        initialPlaybackSpeed={
                                                            initialPlaybackSpeed
                                                        }
                                                        initialVolume={
                                                            initialVolume
                                                        }
                                                        initialAutoPlayNext={
                                                            initialAutoPlayNext
                                                        }
                                                        scrubberStyle={
                                                            scrubberStyle
                                                        }
                                                        onEnded={
                                                            playNextRecording
                                                        }
                                                    />
                                                )}
                                            <TrimProposalCard
                                                processing={processing}
                                                userId={userId}
                                            />
                                            {showTranscriptionPanel && (
                                                <TranscriptionPanel
                                                    key={currentRecording.id}
                                                    recording={
                                                        playbackRecording ??
                                                        currentRecording
                                                    }
                                                    itemLinkQuery={
                                                        itemLinkQuery
                                                    }
                                                    isTranscribing={
                                                        isCurrentTranscribing
                                                    }
                                                    onTranscribe={onTranscribe}
                                                    onTranscribeComplete={
                                                        onTranscribeComplete
                                                    }
                                                    onTranscriptStale={() => {
                                                        invalidateItemProcessing(
                                                            currentRecording.id,
                                                            "reload",
                                                        );
                                                        onArtifactsChanged();
                                                    }}
                                                    readOnly={
                                                        transcriptReadOnly
                                                    }
                                                    shared={recordingShared}
                                                    processing={processing}
                                                    screenshotFocusFallback={
                                                        paneRef
                                                    }
                                                />
                                            )}
                                            {nextMeeting}
                                        </>
                                    )}
                                </RecordingAgenda>
                            </div>
                        </ItemAccessProvider>
                    ) : (
                        <Card>
                            <CardContent className="py-16 text-center">
                                <p className="text-muted-foreground">
                                    {i18n("Select an item to view its details")}
                                </p>
                            </CardContent>
                        </Card>
                    )}
                </div>
            </RecordingCutProvider>
        </PlaybackProvider>
    );
}
