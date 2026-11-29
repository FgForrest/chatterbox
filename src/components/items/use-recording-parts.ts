"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
    type RecordingContent,
    RecordingPartLoader,
    type RecordingPeaks,
    recordingPartIdentity,
    recordingPartUrl,
} from "@/components/items/recording-part-loader";
import { useItemPartFetch } from "@/hooks/use-item-part-fetch";
import { onItemProcessingInvalidated } from "@/lib/pipeline/item-processing-events";
import type { ItemProcessingPresentation } from "@/lib/pipeline/presentation";
import { recordingCorrectionScope } from "@/lib/recordings/read-identity";
import type { TranscriptVariant } from "@/lib/recordings/transcript-variants";
import type { Recording } from "@/types/recording";

const EMPTY_VARIANTS: readonly TranscriptVariant[] = [];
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
    const knownAudioReap = markers?.audioReapedAt ?? row?.audioReapedAt ?? null;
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
    const contentIdentity = JSON.stringify([contentKey, invalidation.clear]);
    const peaksIdentity = JSON.stringify([peaksKey, invalidation.clear]);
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
    const peaks = useItemPartFetch<RecordingPeaks>(
        row ? recordingPartUrl(row, "peaks") : null,
        undefined,
        peaksIdentity,
        {
            ...RECORDING_READ_OPTIONS,
            paused: !shouldRead,
            cachedData: loader.getRetained(peaksKey, "peaks"),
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
    }, [denied, discardContent, discardPeaks, itemId, loader]);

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
    const audioReaped = Boolean(
        row?.audioReaped || knownAudioReap || peaks.data?.audioReapedAt,
    );
    const expected = versions && versionKey(versions);
    const preferredSource = versions?.transcriptPreference;
    const matchesMarkers =
        candidate !== null &&
        (candidate.cutAt ?? null) === cutAt &&
        (candidate.transcriptReapedAt ?? null) === transcriptReapedAt;
    const matches =
        matchesMarkers &&
        Array.isArray(candidate.variants) &&
        matchesVersions(candidate, versions) &&
        (preferredSource === undefined ||
            candidate.preferredSource === preferredSource);
    const mismatchRead = useRef<string | undefined>(undefined);
    const mismatch = JSON.stringify([
        contentIdentity,
        invalidation.refresh,
        expected,
        preferredSource,
        cutAt,
        transcriptReapedAt,
    ]);
    useEffect(() => {
        if (
            !shouldRead ||
            denied ||
            content.status !== "ready" ||
            matches ||
            mismatchRead.current === mismatch
        )
            return;
        mismatchRead.current = mismatch;
        void content.reload();
    }, [content.reload, content.status, denied, matches, mismatch, shouldRead]);

    const refreshedCut = useRef<string | undefined>(undefined);
    const peaksCut = peaks.data?.cutAt ?? null;
    const peaksCutMismatch = JSON.stringify([peaksIdentity, cutAt]);
    useEffect(() => {
        if (
            !shouldRead ||
            denied ||
            audioReaped ||
            !peaks.data ||
            peaks.status !== "ready" ||
            peaksCut === cutAt ||
            refreshedCut.current === peaksCutMismatch
        )
            return;
        refreshedCut.current = peaksCutMismatch;
        void peaks.reload();
    }, [
        shouldRead,
        denied,
        audioReaped,
        peaks.data,
        peaks.status,
        peaks.reload,
        peaksCut,
        cutAt,
        peaksCutMismatch,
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
    let contentStatus: "unavailable" | "ready" | "error" | "loading" =
        "loading";
    if (denied) contentStatus = "unavailable";
    else if (variantsReady || transcriptReapedAt) contentStatus = "ready";
    else if (content.status === "error") contentStatus = "error";
    const peaksData = peaks.data;
    const cachedPeaks =
        !denied &&
        !audioReaped &&
        peaksData &&
        (peaksData.cutAt ?? null) === cutAt &&
        (row?.audioMd5 === undefined || peaksData.audioMd5 === row.audioMd5)
            ? peaksData.peaks
            : undefined;

    useLayoutEffect(() => {
        if (!shouldRead || denied || !itemId) return;
        if (
            variantsReady &&
            candidate &&
            cutAt === knownCut &&
            transcriptReapedAt === knownTranscriptReap
        )
            loader.remember(itemId, contentKey, "content", candidate);
        if (
            peaks.status === "ready" &&
            peaksData &&
            cachedPeaks !== undefined &&
            cutAt === knownCut &&
            !knownAudioReap
        )
            loader.remember(itemId, peaksKey, "peaks", peaksData);
    }, [
        shouldRead,
        denied,
        itemId,
        variantsReady,
        candidate,
        cutAt,
        knownCut,
        transcriptReapedAt,
        knownTranscriptReap,
        loader,
        contentKey,
        peaks.status,
        peaksData,
        cachedPeaks,
        knownAudioReap,
        peaksKey,
    ]);
    return useMemo(
        () => ({
            variants,
            variantsReady,
            pendingTranscripts: new Set(
                variantsReady ? [] : variants.map(({ source }) => source),
            ),
            contentStatus,
            cutAt,
            audioReaped,
            peaks: cachedPeaks,
            peaksIdentity: JSON.stringify([peaksIdentity, cutAt]),
        }),
        [
            variants,
            variantsReady,
            contentStatus,
            cutAt,
            audioReaped,
            cachedPeaks,
            peaksIdentity,
        ],
    );
}
