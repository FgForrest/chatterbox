"use client";

import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import {
    type RecordingContent,
    RecordingPartLoader,
    type RecordingPeaks,
    recordingPartIdentity,
    recordingPartUrl,
} from "@/components/items/recording-part-loader";
import {
    type ScreenshotRevalidation,
    useScreenshotEvents,
} from "@/components/items/use-screenshot-events";
import { useItemPartFetch } from "@/hooks/use-item-part-fetch";
import { onItemProcessingInvalidated } from "@/lib/pipeline/item-processing-events";
import type { ItemProcessingPresentation } from "@/lib/pipeline/presentation";
import { recordingCorrectionScope } from "@/lib/recordings/read-identity";
import type { RecordingScreenshot } from "@/lib/recordings/screenshot-metadata";
import type { TranscriptVariant } from "@/lib/recordings/transcript-variants";
import type { Recording } from "@/types/recording";

const EMPTY_VARIANTS: readonly TranscriptVariant[] = [];
const EMPTY_SCREENSHOTS: readonly RecordingScreenshot[] = [];
const RECORDING_READ_OPTIONS = {
    retainOnPause: true,
    reuseCached: true,
    clearOnAccessLoss: true,
};

function matchesVersions(
    content: RecordingContent,
    versions: ItemProcessingPresentation["versions"],
) {
    if (!versions) return true;
    return (
        Object.keys(versions.transcripts).length === content.variants.length &&
        content.variants.every(
            ({ source, contentVersion }) =>
                versions.transcripts[source] === contentVersion &&
                (versions.corrections[source] === undefined ||
                    versions.corrections[source] ===
                        content.correctionVersions?.[source]),
        )
    );
}

function versionKey(
    versions: NonNullable<ItemProcessingPresentation["versions"]>,
) {
    return JSON.stringify(
        Object.keys(versions.transcripts)
            .sort()
            .map((source) => [
                source,
                versions.transcripts[source],
                versions.corrections[source],
            ]),
    );
}

function latestMarker(...markers: (string | null | undefined)[]) {
    let latest: string | null = null;
    for (const marker of markers) {
        if (marker && (!latest || marker > latest)) latest = marker;
    }
    return latest;
}

/** Load audio detail parts and keep dependent reads on the displayed transcript revision. */
export function useRecordingParts(
    row: Recording | undefined,
    shared: boolean,
    visible: boolean,
    projection: ItemProcessingPresentation | null,
    unavailable: boolean,
    sharedLoader?: RecordingPartLoader,
) {
    const localLoader = useMemo(() => new RecordingPartLoader(undefined), []);
    const loader = sharedLoader ?? localLoader;
    const { viewerId } = loader;
    const itemId = row?.id;
    const received = row?.view === "received";
    const versions = received ? undefined : projection?.versions;
    const markers = received ? undefined : projection?.recordingMarkers;
    const [invalidation, setInvalidation] = useState({
        itemId,
        refresh: 0,
        clear: 0,
    });
    if (invalidation.itemId !== itemId)
        setInvalidation({ itemId, refresh: 0, clear: 0 });

    useLayoutEffect(() => {
        if (!itemId) return;
        return onItemProcessingInvalidated(itemId, (_, content) => {
            if (content === "screenshots") return;
            if (!received && !content) return;
            if (content === "clear") loader.invalidate(itemId);
            else loader.invalidate(itemId, "content", received);
            setInvalidation((current) => ({
                itemId,
                refresh: current.refresh + 1,
                clear: current.clear + Number(content === "clear"),
            }));
        });
    }, [itemId, loader, received]);

    const knownCut = latestMarker(row?.cutAt, markers?.cutAt);
    const knownTranscriptReap = latestMarker(
        row?.transcriptReapedAt,
        markers?.transcriptReapedAt,
    );
    const latestAudioReap = latestMarker(
        row?.audioReapedAt,
        markers?.audioReapedAt,
    );
    const audioDownloadedAt = row?.audioDownloadedAt;
    const knownAudioReap =
        latestAudioReap &&
        audioDownloadedAt &&
        audioDownloadedAt > latestAudioReap
            ? null
            : latestAudioReap;
    const readRow = row && {
        ...row,
        cutAt: knownCut,
        transcriptReapedAt: knownTranscriptReap,
        audioReapedAt: knownAudioReap,
    };
    const contentKey = readRow
        ? recordingPartIdentity(viewerId, readRow, shared, "content")
        : "";
    const peaksKey = readRow
        ? recordingPartIdentity(viewerId, readRow, shared, "peaks")
        : "";
    const selection =
        row && visible
            ? JSON.stringify([contentKey, invalidation.clear, unavailable])
            : null;
    const [accessLoss, setAccessLoss] = useState({
        selection: null as string | null,
        generation: 0,
    });
    if (accessLoss.selection !== null && accessLoss.selection !== selection)
        setAccessLoss({
            selection: null,
            generation: accessLoss.generation + 1,
        });
    const contentIdentity = JSON.stringify([
        contentKey,
        invalidation.clear,
        accessLoss.generation,
    ]);
    const peaksIdentity = JSON.stringify([
        peaksKey,
        invalidation.clear,
        accessLoss.generation,
    ]);
    const shouldRead = Boolean(row && visible && !unavailable);
    const correctionScope = recordingCorrectionScope(row?.view, shared);
    const retainedContent = loader.getRetained(contentKey, "content");
    const content = useItemPartFetch<RecordingContent>(
        row ? recordingPartUrl(row, "content") : null,
        undefined,
        contentIdentity,
        {
            ...RECORDING_READ_OPTIONS,
            paused: !shouldRead,
            revalidateOnResume: received,
            cachedData: retainedContent,
            refreshKey: invalidation.refresh,
            warmDeadline: received
                ? undefined
                : () => loader.warmDeadline(contentKey),
            load: (url, signal, showWarm) =>
                loader.read(
                    contentKey,
                    "content",
                    url,
                    signal,
                    received ? showWarm : undefined,
                ),
        },
    );
    const reconciledPeaksKey = useRef<string | null>(null);
    const peaks = useItemPartFetch<RecordingPeaks>(
        row ? recordingPartUrl(row, "peaks") : null,
        undefined,
        peaksIdentity,
        {
            ...RECORDING_READ_OPTIONS,
            paused: !shouldRead,
            cachedData: loader.getRetained(peaksKey, "peaks"),
            adoptCachedOnIdentityChange:
                reconciledPeaksKey.current === peaksKey,
            warmDeadline: () => loader.warmDeadline(peaksKey),
            load: (url, signal) => loader.read(peaksKey, "peaks", url, signal),
        },
    );

    const denied = Boolean(
        row && (unavailable || content.denied || peaks.denied),
    );
    const { discard: discardContent } = content;
    const { discard: discardPeaks } = peaks;
    useLayoutEffect(() => {
        if (!denied) return;
        loader.invalidate(itemId);
        discardContent();
        discardPeaks();
        if (selection) setAccessLoss((current) => ({ ...current, selection }));
    }, [denied, discardContent, discardPeaks, itemId, loader, selection]);

    const returnedScope = content.data?.correctionScope;
    const candidate =
        returnedScope === undefined || returnedScope === correctionScope
            ? content.data
            : null;
    const cutAt = latestMarker(knownCut, candidate?.cutAt, peaks.data?.cutAt);
    const transcriptReapedAt = latestMarker(
        knownTranscriptReap,
        candidate?.transcriptReapedAt,
    );
    const peaksData = peaks.data;
    const peaksReap = peaksData?.audioReapedAt;
    const stalePeaksReap = Boolean(
        peaksReap && audioDownloadedAt && audioDownloadedAt > peaksReap,
    );
    const audioReaped = Boolean(
        (row?.audioReapedAt === undefined && row?.audioReaped) ||
            knownAudioReap ||
            (peaksReap && !stalePeaksReap),
    );
    const expected = versions && versionKey(versions);
    const preferredSource = versions?.transcriptPreference;
    const matchesMarkers =
        candidate !== null &&
        (candidate.cutAt ?? null) === cutAt &&
        (candidate.transcriptReapedAt ?? null) === transcriptReapedAt;
    const [clearedScreenshots, setClearedScreenshots] = useState<{
        key: string;
        content: RecordingContent | null;
    } | null>(null);
    const {
        getData: getCurrentContent,
        reload: reloadContent,
        reading: contentReading,
    } = content;
    const revalidateScreenshots = useCallback(
        (reason: ScreenshotRevalidation = "hint") => {
            if (!itemId) return;
            if (reason === "hint")
                setClearedScreenshots({
                    key: contentIdentity,
                    content: getCurrentContent() ?? null,
                });
            else if (reason === "background" && contentReading()) return;
            loader.invalidate(itemId, "content");
            void reloadContent();
        },
        [
            contentIdentity,
            contentReading,
            getCurrentContent,
            itemId,
            loader,
            reloadContent,
        ],
    );
    const screenshotsCleared =
        clearedScreenshots?.key === contentIdentity &&
        clearedScreenshots.content === candidate;
    const screenshotContent =
        !denied && matchesMarkers && !screenshotsCleared ? candidate : null;
    const screenshotVersion = screenshotContent?.screenshotsVersion;
    const screenshots = screenshotVersion
        ? (screenshotContent?.screenshots ?? EMPTY_SCREENSHOTS)
        : EMPTY_SCREENSHOTS;
    useScreenshotEvents(
        itemId,
        row?.view,
        shouldRead && !denied && Boolean(candidate?.screenshots?.length),
        revalidateScreenshots,
    );
    useLayoutEffect(() => {
        if (!itemId) return;
        return onItemProcessingInvalidated(itemId, (_, kind) => {
            if (kind !== "screenshots") return;
            revalidateScreenshots();
            if (!shouldRead)
                setInvalidation((current) => ({
                    ...current,
                    refresh: current.refresh + 1,
                }));
        });
    }, [itemId, revalidateScreenshots, shouldRead]);
    const matches =
        matchesMarkers &&
        Array.isArray(candidate.variants) &&
        matchesVersions(candidate, versions) &&
        (preferredSource === undefined ||
            candidate.preferredSource === preferredSource);
    const mismatchRead = useRef<string | undefined>(undefined);
    const lastProjection = useRef({
        identity: contentIdentity,
        expected,
        preferredSource,
    });
    const mismatch = JSON.stringify([
        contentIdentity,
        invalidation.refresh,
        expected,
        preferredSource,
        cutAt,
        transcriptReapedAt,
    ]);
    useEffect(() => {
        if (lastProjection.current.identity !== contentIdentity)
            lastProjection.current = {
                identity: contentIdentity,
                expected,
                preferredSource,
            };
        if (!shouldRead || denied || content.status === "loading") return;
        const previous = lastProjection.current;
        lastProjection.current = {
            identity: contentIdentity,
            expected,
            preferredSource,
        };
        const newerProjection =
            expected !== undefined &&
            (previous.expected !== expected ||
                previous.preferredSource !== preferredSource);
        if (content.status === "error") {
            if (!newerProjection) return;
        } else if (matches || mismatchRead.current === mismatch) return;
        mismatchRead.current = mismatch;
        void content.reload();
    }, [
        content.reload,
        content.status,
        contentIdentity,
        denied,
        expected,
        matches,
        mismatch,
        preferredSource,
        shouldRead,
    ]);

    const refreshedPeaks = useRef<string | undefined>(undefined);
    const peaksCut = peaksData?.cutAt ?? null;
    const stalePeaksCut =
        cutAt !== null && (peaksCut === null || peaksCut < cutAt);
    const peaksMismatch = JSON.stringify([
        peaksIdentity,
        cutAt,
        stalePeaksReap ? audioDownloadedAt : null,
    ]);
    useEffect(() => {
        if (
            !shouldRead ||
            denied ||
            audioReaped ||
            !peaksData ||
            peaks.status !== "ready" ||
            (!stalePeaksCut && !stalePeaksReap) ||
            refreshedPeaks.current === peaksMismatch
        )
            return;
        refreshedPeaks.current = peaksMismatch;
        void peaks.reload();
    }, [
        shouldRead,
        denied,
        audioReaped,
        peaksData,
        peaks.status,
        peaks.reload,
        stalePeaksCut,
        stalePeaksReap,
        peaksMismatch,
    ]);

    useEffect(() => {
        if (!shouldRead || !itemId) return;
        const onFocus = () => {
            if (
                (received ||
                    content.status === "error" ||
                    !matches ||
                    content.pastDeadline()) &&
                !content.reading() &&
                (!received || loader.allowFocusRead(itemId))
            )
                void content.reload();
            if (peaks.pastDeadline() && !denied) void peaks.reload();
        };
        window.addEventListener("focus", onFocus);
        return () => window.removeEventListener("focus", onFocus);
    }, [
        content.reading,
        content.pastDeadline,
        content.reload,
        content.status,
        denied,
        itemId,
        matches,
        loader,
        peaks.pastDeadline,
        peaks.reload,
        shouldRead,
        received,
    ]);

    const [accepted, setAccepted] = useState<{
        identity: string;
        content: RecordingContent;
    } | null>(null);
    const displayIdentity = JSON.stringify([
        contentIdentity,
        cutAt,
        transcriptReapedAt,
    ]);
    if (denied || (accepted && accepted.identity !== displayIdentity)) {
        if (accepted) setAccepted(null);
    } else if (
        candidate &&
        (matches || (matchesMarkers && candidate === retainedContent)) &&
        candidate !== accepted?.content
    ) {
        setAccepted({ identity: displayIdentity, content: candidate });
    }
    const variants =
        !denied && !transcriptReapedAt && accepted?.identity === displayIdentity
            ? accepted.content.variants
            : EMPTY_VARIANTS;
    const variantsReady = !denied && content.status === "ready" && matches;
    const receivedCorrectionScope =
        !denied && accepted?.identity === displayIdentity
            ? accepted.content.receivedCorrectionScope
            : undefined;
    let contentStatus: "unavailable" | "ready" | "error" | "loading" =
        "loading";
    if (denied) contentStatus = "unavailable";
    else if (variantsReady || transcriptReapedAt) contentStatus = "ready";
    else if (
        content.status === "error" ||
        (content.status === "ready" && mismatchRead.current === mismatch)
    )
        contentStatus = "error";
    const peaksMatchRow =
        !row ||
        !peaksData ||
        ((row.audioMd5 === undefined || peaksData.audioMd5 === row.audioMd5) &&
            peaksCut === (row.cutAt ?? null) &&
            (peaksData.audioReapedAt ?? null) === (row.audioReapedAt ?? null));
    const reportedPeaksKey =
        row && peaksData && !peaksMatchRow
            ? recordingPartIdentity(
                  viewerId,
                  {
                      ...row,
                      audioMd5: peaksData.audioMd5 ?? undefined,
                      cutAt: peaksCut,
                      audioReapedAt: peaksData.audioReapedAt,
                  },
                  shared,
                  "peaks",
              )
            : null;
    const reportedAudio = denied || stalePeaksReap ? null : peaksData;
    const cachedPeaks =
        !denied &&
        !audioReaped &&
        peaksData &&
        peaksMatchRow &&
        (peaksData.cutAt ?? null) === cutAt &&
        (peaksData.audioReapedAt ?? null) === knownAudioReap
            ? peaksData.peaks
            : undefined;

    useLayoutEffect(() => {
        if (!shouldRead || denied || !itemId) return;
        if (
            variantsReady &&
            candidate &&
            !screenshotsCleared &&
            cutAt === knownCut &&
            transcriptReapedAt === knownTranscriptReap
        )
            loader.remember(itemId, contentKey, "content", candidate);
        if (peaks.status === "ready" && reportedAudio) {
            if (reportedPeaksKey) {
                reconciledPeaksKey.current = reportedPeaksKey;
                loader.remember(
                    itemId,
                    reportedPeaksKey,
                    "peaks",
                    reportedAudio,
                );
            } else if (cachedPeaks !== undefined && cutAt === knownCut) {
                loader.remember(itemId, peaksKey, "peaks", reportedAudio);
            }
        }
    }, [
        shouldRead,
        denied,
        itemId,
        variantsReady,
        candidate,
        screenshotsCleared,
        cutAt,
        knownCut,
        transcriptReapedAt,
        knownTranscriptReap,
        loader,
        contentKey,
        peaks.status,
        reportedAudio,
        cachedPeaks,
        peaksKey,
        reportedPeaksKey,
    ]);
    return useMemo(
        () => ({
            variants,
            variantsReady,
            pendingTranscripts: new Set(
                variantsReady ? [] : variants.map(({ source }) => source),
            ),
            contentStatus,
            screenshots,
            screenshotVersion,
            canDeleteScreenshots:
                screenshotContent?.canDeleteScreenshots === true,
            revalidateScreenshots,
            receivedCorrectionScope,
            cutAt,
            audioReaped,
            reportedAudio,
            peaks: cachedPeaks,
            peaksIdentity: JSON.stringify([peaksIdentity, cutAt]),
        }),
        [
            variants,
            variantsReady,
            contentStatus,
            screenshots,
            screenshotVersion,
            screenshotContent?.canDeleteScreenshots,
            revalidateScreenshots,
            receivedCorrectionScope,
            cutAt,
            audioReaped,
            reportedAudio,
            cachedPeaks,
            peaksIdentity,
        ],
    );
}
