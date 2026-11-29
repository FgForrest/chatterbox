"use client";

import { useExtracted } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { useItemPartVersion } from "@/components/items/item-detail-store";
import { useItemPartReadRevision } from "@/hooks/use-item-part-fetch";
import { getApiErrorMessage } from "@/lib/api-errors";
import { followJob } from "@/lib/jobs/client";
import { invalidateItemProcessing } from "@/lib/pipeline/item-processing-events";
import { type RecordingView, withRecordingView } from "@/lib/sharing/view";
import type { TranscriptTopic } from "@/lib/topics/timeline";

/** How often a job that outlived its request is checked on. */
const POLL_MS = 3_000;
/** Past the job's own ceiling; the job keeps running if we stop watching. */
const POLL_LIMIT_MS = 12 * 60 * 1000;

type TopicSource = "plaud" | "riffado";

function isTopicSource(source: string | undefined): source is TopicSource {
    return source === "plaud" || source === "riffado";
}

interface TopicRead {
    jobId?: string | null;
    jobKind?: string | null;
    topics?: TranscriptTopic[] | null;
    transcriptionId?: string;
    revision?: number;
}

/**
 * Topics of one transcript, and detecting them on demand.
 *
 * `stored` is the item store's topics for the loaded transcript. A completed
 * job supplies topics until the store revalidates that revision.
 *
 * When `enabled`, a topics job already running for the transcript -- queued
 * automatically, or by a click before the page was reloaded -- is picked up
 * on mount and followed as if this page had started it. Without that the
 * button looks idle while the job runs, and a click only joins it. A new
 * `probeRevision` checks again: a job queued since, by something the page
 * did not start (automatic Learn's release).
 */
export function useTranscriptTopics(
    recordingId: string,
    source: string | undefined,
    stored: TranscriptTopic[] | null | undefined,
    enabled: boolean,
    view?: RecordingView,
    probeRevision = 0,
    paused = false,
    transcriptIdentity = source,
    shownVersion?: { transcriptionId: string; revision: number },
) {
    const i18n = useExtracted();
    // `i18n` is a new function every render. The callbacks the mount check
    // depends on read these through a ref, so they keep their identity.
    const messagesRef = useRef({ failed: "", detected: "", slow: "" });
    messagesRef.current = {
        failed: i18n("Topic detection failed"),
        detected: i18n("Topics detected"),
        slow: i18n(
            "Topic detection is taking unusually long. It continues in the background.",
        ),
    };
    const version = useItemPartVersion("transcripts", source);
    const identity = `${recordingId}:${view ?? "private"}:${transcriptIdentity}`;
    const topicUrl = withRecordingView(
        `/api/recordings/${recordingId}/topics?source=${source}`,
        view,
    );
    const shownId = shownVersion?.transcriptionId;
    const shownRevision = shownVersion?.revision;
    const matchesTranscript = useCallback(
        (read: TopicRead) =>
            shownId === undefined ||
            read.transcriptionId === undefined ||
            (read.transcriptionId === shownId &&
                read.revision === shownRevision),
        [shownId, shownRevision],
    );
    const revision = useItemPartReadRevision(topicUrl, identity, version);
    const scope = useMemo(() => ({ identity, topicUrl }), [identity, topicUrl]);
    const currentScope = useRef(scope);
    currentScope.current = scope;
    const waitingForTranscript = useRef(paused);
    waitingForTranscript.current = paused;
    const [detected, setDetected] = useState<{
        identity: string;
        topics: TranscriptTopic[] | null;
    }>();
    const [detecting, setDetecting] = useState<string | null>(null);
    const abortRef = useRef<AbortController | null>(null);
    const detectionEpoch = useRef(0);

    useEffect(() => () => abortRef.current?.abort(), []);

    let topics: TranscriptTopic[] | null = null;
    if (source) {
        if (detected?.identity === identity) {
            topics = detected.topics;
        } else {
            topics = stored ?? null;
        }
    }

    /** Stops whatever this hook is following and starts over. */
    const restart = useCallback((topicSource: TopicSource) => {
        abortRef.current?.abort();
        detectionEpoch.current++;
        const controller = new AbortController();
        abortRef.current = controller;
        setDetecting(topicSource);
        return controller;
    }, []);

    /**
     * Done following. `abortRef` holds only work still in progress, which is
     * how the mount check knows a click already owns the job.
     */
    const release = useCallback((controller: AbortController) => {
        if (abortRef.current !== controller) return;
        abortRef.current = null;
        setDetecting(null);
    }, []);

    /** Reads back the topics a completed job stored, and shows them. */
    const showStored = useCallback(
        async (
            signal: AbortSignal,
            announce: boolean,
        ): Promise<{ jobId: string; jobKind?: string | null } | null> => {
            const response = await fetch(topicUrl, { signal });
            if (!response.ok) {
                toast.error(
                    await getApiErrorMessage(
                        response,
                        messagesRef.current.failed,
                    ),
                );
                return null;
            }
            const body = (await response.json()) as TopicRead;
            if (!matchesTranscript(body)) return null;
            if (body.jobId) {
                return { jobId: body.jobId, jobKind: body.jobKind };
            }
            const next: TranscriptTopic[] = body.topics ?? [];
            if (
                !signal.aborted &&
                !waitingForTranscript.current &&
                currentScope.current === scope
            )
                setDetected({ identity, topics: next });
            if (announce) toast.success(messagesRef.current.detected);
            return null;
        },
        [identity, scope, topicUrl, matchesTranscript],
    );

    /** Follows a job to its end and says how it went. */
    const settle = useCallback(
        async (jobId: string, signal: AbortSignal, jobKind?: string | null) => {
            invalidateItemProcessing(recordingId);
            const deadline = new AbortController();
            const stop = () => deadline.abort();
            signal.addEventListener("abort", stop);
            const timer = setTimeout(stop, POLL_LIMIT_MS);
            try {
                let currentJobId = jobId;
                let currentJobKind = jobKind;
                while (!signal.aborted) {
                    const job = await followJob(currentJobId, {
                        pollMs: POLL_MS,
                        signal: deadline.signal,
                    });
                    if (signal.aborted) return;
                    if (!job) {
                        if (deadline.signal.aborted) {
                            toast.error(messagesRef.current.slow);
                        }
                        return;
                    }
                    if (job.status === "failed") {
                        if (currentJobKind !== "pipeline.advance") {
                            toast.error(
                                job.error || messagesRef.current.failed,
                            );
                        }
                        return;
                    }
                    const next = await showStored(
                        signal,
                        currentJobKind !== "pipeline.advance",
                    );
                    if (!next || next.jobId === currentJobId) return;
                    currentJobId = next.jobId;
                    currentJobKind = next.jobKind;
                }
            } finally {
                invalidateItemProcessing(recordingId);
                clearTimeout(timer);
                signal.removeEventListener("abort", stop);
            }
        },
        [recordingId, showStored],
    );

    useEffect(() => {
        void revision;
        void probeRevision;
        if (!enabled || paused || !isTopicSource(source)) return;
        const topicSource = source;
        const probe = new AbortController();
        const epoch = detectionEpoch.current;
        let following: AbortController | null = null;
        (async () => {
            const response = await fetch(topicUrl, { signal: probe.signal });
            if (!response.ok || probe.signal.aborted) return;
            const body = (await response.json()) as TopicRead;
            if (!matchesTranscript(body)) return;
            const { jobId, jobKind, topics: saved } = body;
            // A click that came first owns the job already.
            if (
                probe.signal.aborted ||
                abortRef.current ||
                epoch !== detectionEpoch.current
            )
                return;
            if (!jobId) {
                if (Array.isArray(saved) || saved === null) {
                    setDetected({ identity, topics: saved });
                }
                return;
            }
            following = restart(topicSource);
            try {
                await settle(jobId, following.signal, jobKind);
            } finally {
                release(following);
            }
        })().catch((error) => {
            if (probe.signal.aborted || following?.signal.aborted) return;
            console.error("Could not check for topic detection:", error);
            if (following) release(following);
        });
        return () => {
            probe.abort();
            following?.abort();
        };
    }, [
        source,
        enabled,
        topicUrl,
        restart,
        release,
        settle,
        probeRevision,
        revision,
        identity,
        paused,
        matchesTranscript,
    ]);

    const detect = useCallback(async () => {
        if (paused || !isTopicSource(source)) return;
        const topicSource = source;
        const controller = restart(topicSource);
        const { signal } = controller;
        const { failed, detected } = messagesRef.current;
        let followed = false;

        try {
            const response = await fetch(topicUrl, { method: "POST", signal });
            if (!response.ok) {
                toast.error(await getApiErrorMessage(response, failed));
                return;
            }
            const body = (await response.json()) as TopicRead;
            if (!matchesTranscript(body)) return;
            if (response.status !== 202) {
                const next: TranscriptTopic[] = body.topics ?? [];
                if (
                    !signal.aborted &&
                    !waitingForTranscript.current &&
                    currentScope.current === scope
                )
                    setDetected({ identity, topics: next });
                toast.success(detected);
                return;
            }
            // The job outlived the request; follow it until it settles.
            if (body.jobId) {
                followed = true;
                await settle(body.jobId, signal);
            }
        } catch (error) {
            if (signal.aborted) return;
            console.error("Topic detection failed:", error);
            toast.error(failed);
        } finally {
            if (!followed) invalidateItemProcessing(recordingId);
            release(controller);
        }
    }, [
        identity,
        matchesTranscript,
        paused,
        recordingId,
        scope,
        source,
        topicUrl,
        restart,
        release,
        settle,
    ]);

    return {
        topics,
        detecting: source !== undefined && detecting === source,
        detect,
    };
}
