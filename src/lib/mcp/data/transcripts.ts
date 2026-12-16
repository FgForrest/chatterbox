import { and, asc, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { recordingItemJoin } from "@/db/items";
import { chatterItems, recordings, transcriptions } from "@/db/schema";
import { decryptText } from "@/lib/encryption/fields";
import { AppError } from "@/lib/errors";
import { buildNameResolver } from "@/lib/knowledge/attribution";
import { isUntimed } from "@/lib/knowledge/correction-anchors";
import { correctionOverlay } from "@/lib/learn/llm-input";
import { type RenderedSegment, renderTurnsForPeople } from "@/lib/learn/render";
import type { McpCaller } from "@/lib/mcp/caller";
import {
    listMcpScreenshots,
    mcpScreenshotScope,
} from "@/lib/mcp/data/screenshots";
import { notFound } from "@/lib/mcp/errors";
import { mcpRecordingCondition } from "@/lib/mcp/scope";
import { sharedRecordingCondition } from "@/lib/sharing/shared";
import type { RecordingView } from "@/lib/sharing/view";
import { readTranscriptTopics } from "@/lib/topics/stored-topics";
import type { TranscriptTopic } from "@/lib/topics/timeline";
import {
    formatSpeakerLabel,
    parseSpeakerTurns,
} from "@/lib/transcription/diarization";
import { readTranscriptTurns } from "@/lib/transcription/read-turns";
import type { TranscriptTurn } from "@/lib/transcription/turns";
import {
    getPreferredTranscriptSource,
    resolvePrimaryTranscript,
} from "@/lib/v1/serialize";

/** One turn of a transcript as people read it. */
export interface ReadableTurn {
    /** The provider's speaker label (identity, not display); "" for none. */
    label: string;
    /** Milliseconds from the start of the audio; null when untimed. */
    startMs: number | null;
    endMs: number | null;
    text: string;
}

interface TranscriptMetadata {
    id: string;
    /** The recording's owner, who owns the transcript and names its speakers. */
    ownerUserId: string;
    /** The view the caller reads it in. */
    view: RecordingView;
    language: string | null;
    confirmedLanguage?: string | null;
    detectedLanguage?: string | null;
}

interface TimedReadableTurn extends ReadableTurn {
    startMs: number;
    endMs: number;
    segments: RenderedSegment[];
}

/** A recording's primary transcript, its confirmed corrections applied. */
export type ReadableTranscript = TranscriptMetadata &
    (
        | { timed: false; turns: ReadableTurn[] }
        | {
              timed: true;
              turns: TimedReadableTurn[];
              storedTurns: TranscriptTurn[];
              readTopics: () => TranscriptTopic[];
          }
    );

/** The recording a transcript is loaded for, already checked readable. */
export interface TranscriptRecording {
    id: string;
    ownerUserId: string;
    view: RecordingView;
    confirmedLanguage?: string | null;
}

/**
 * The transcript source a caller prefers: a user's own setting, the
 * Organization account's for a service caller.
 */
export function preferredSourceFor(caller: McpCaller): Promise<string> {
    return getPreferredTranscriptSource(
        caller.kind === "user" ? caller.userId : caller.orgUserId,
    );
}

const transcriptOrder = [asc(transcriptions.createdAt), asc(transcriptions.id)];

/** Read the selected transcript and attached screenshots in the same cut snapshot. */
export async function loadTranscriptWithScreenshots(
    caller: McpCaller,
    recording: TranscriptRecording,
) {
    const preferredSource = await preferredSourceFor(caller);
    return db.transaction(
        async (executor) => {
            const [live] = await executor
                .select({
                    reapedAt: chatterItems.contentReapedAt,
                    confirmedLanguage: recordings.confirmedLanguage,
                })
                .from(recordings)
                .innerJoin(
                    chatterItems,
                    and(
                        recordingItemJoin,
                        eq(chatterItems.userId, recordings.userId),
                        eq(chatterItems.kind, "audio"),
                        isNull(chatterItems.deletedAt),
                    ),
                )
                .where(
                    and(
                        mcpScreenshotScope(caller, recording),
                        recording.view === "org" && caller.orgUserId
                            ? sharedRecordingCondition(caller.orgUserId)
                            : undefined,
                    ),
                );
            if (!live) throw notFound();
            const screenshots = await listMcpScreenshots(
                executor,
                caller,
                recording,
            );
            const transcript = live.reapedAt
                ? null
                : await loadReadableTranscript(
                      caller,
                      {
                          ...recording,
                          confirmedLanguage: live.confirmedLanguage,
                      },
                      { executor, preferredSource },
                  );
            return { transcript, screenshots };
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
    );
}

function transcriptRowsFor(recording: TranscriptRecording) {
    return and(
        eq(transcriptions.recordingId, recording.id),
        eq(transcriptions.userId, recording.ownerUserId),
    );
}

function readableTopics(
    row: Pick<
        typeof transcriptions.$inferSelect,
        "id" | "recordingId" | "topics" | "turns"
    >,
    turns?: readonly TranscriptTurn[],
): TranscriptTopic[] {
    if (row.topics === null || row.topics === undefined) return [];
    const stored = turns ?? readTranscriptTurns(row);
    if (!stored || isUntimed(stored)) return [];
    try {
        return readTranscriptTopics(row) ?? [];
    } catch {
        console.warn("[mcp] could not read transcript topics", {
            transcriptionId: row.id,
            recordingId: row.recordingId,
        });
        return [];
    }
}

/** Chapters of the primary transcript of an already resolved recording. */
export async function loadTranscriptTopics(
    caller: McpCaller,
    recording: TranscriptRecording,
): Promise<TranscriptTopic[]> {
    const [rows, preferred] = await Promise.all([
        db
            .select({
                transcript: {
                    id: transcriptions.id,
                    recordingId: transcriptions.recordingId,
                    source: transcriptions.source,
                    topics: transcriptions.topics,
                    turns: transcriptions.turns,
                },
            })
            .from(recordings)
            .leftJoin(
                transcriptions,
                and(
                    eq(transcriptions.recordingId, recordings.id),
                    eq(transcriptions.userId, recordings.userId),
                ),
            )
            .where(
                and(
                    eq(recordings.id, recording.id),
                    eq(recordings.userId, recording.ownerUserId),
                    mcpRecordingCondition(caller),
                ),
            )
            .orderBy(...transcriptOrder),
        preferredSourceFor(caller),
    ]);
    if (rows.length === 0) throw notFound();
    const primary = resolvePrimaryTranscript(
        rows.flatMap(({ transcript }) => (transcript ? [transcript] : [])),
        preferred,
    );
    return primary ? readableTopics(primary) : [];
}

function untimedTurns(text: string): ReadableTurn[] {
    const parsed = parseSpeakerTurns(text);
    if (parsed) {
        return parsed.map((turn) => ({
            label: turn.speaker,
            startMs: null,
            endMs: null,
            text: turn.text,
        }));
    }
    return text
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => ({ label: "", startMs: null, endMs: null, text: line }));
}

/**
 * The primary transcript of a recording the caller reads (resolved by
 * `resolveRecording` or filtered by `mcpRecordingCondition`), as people
 * read it in the caller's view: the owner's transcript rows, the caller's
 * preferred source first, the confirmed corrections in effect (the
 * Organization's while the recording is shared, the owner's otherwise;
 * never those of a review not yet finished). A transcript without stored
 * turns is read from its text, untimed and uncorrected. Null when the
 * recording has no transcript; `McpToolError` "Not found" when an
 * Organization reader's recording stopped being shared meanwhile.
 */
export async function loadReadableTranscript(
    caller: McpCaller,
    recording: TranscriptRecording,
    options: {
        preferredSource?: string;
        executor?: Pick<typeof db, "select">;
    } = {},
): Promise<ReadableTranscript | null> {
    const executor = options.executor ?? db;
    let confirmedLanguage = recording.confirmedLanguage;
    if (confirmedLanguage === undefined) {
        const [metadata] = await executor
            .select({ confirmedLanguage: recordings.confirmedLanguage })
            .from(recordings)
            .where(
                and(
                    eq(recordings.id, recording.id),
                    eq(recordings.userId, recording.ownerUserId),
                ),
            )
            .limit(1);
        confirmedLanguage = metadata?.confirmedLanguage ?? null;
    }
    const rows = await executor
        .select()
        .from(transcriptions)
        .where(transcriptRowsFor(recording))
        .orderBy(...transcriptOrder);
    const primary = resolvePrimaryTranscript(
        rows,
        options.preferredSource ?? (await preferredSourceFor(caller)),
    );
    if (!primary) return null;
    const base = {
        id: primary.id,
        ownerUserId: recording.ownerUserId,
        view: recording.view,
        language: primary.detectedLanguage,
        confirmedLanguage,
        detectedLanguage: primary.detectedLanguage,
    };

    const stored = readTranscriptTurns(primary);
    if (!stored) {
        return {
            ...base,
            timed: false,
            turns: untimedTurns(decryptText(primary.text) ?? ""),
        };
    }
    let overlay: Awaited<ReturnType<typeof correctionOverlay>>;
    try {
        overlay = await correctionOverlay(
            {
                id: primary.id,
                userId: primary.userId,
                recordingId: recording.id,
                revision: primary.revision,
            },
            {
                pending: false,
                turns: stored,
                sharedAs:
                    !options.executor && recording.view === "org"
                        ? true
                        : undefined,
                executor,
            },
        );
    } catch (error) {
        if (error instanceof AppError && error.statusCode === 404) {
            throw notFound();
        }
        throw error;
    }
    return {
        ...base,
        timed: true,
        storedTurns: stored,
        readTopics: () => readableTopics(primary, stored),
        turns: renderTurnsForPeople(stored, overlay).map((turn) => ({
            label: turn.speaker,
            startMs: turn.startMs,
            endMs: turn.endMs,
            text: turn.text,
            segments: turn.segments,
        })),
    };
}

/**
 * How a transcript's speakers read to the caller: confirmed names as the
 * owner gave them (Organization people only in the Organization view), any
 * other label in its generic form ("Speaker 1"); null for a turn without a
 * label.
 */
export async function speakerNamer(
    transcript: ReadableTranscript,
): Promise<(label: string) => string | null> {
    const resolve = await buildNameResolver(
        transcript.ownerUserId,
        transcript.id,
        { orgPeopleOnly: transcript.view === "org" },
    );
    return (label) => {
        if (!label.trim()) return null;
        return resolve?.(label) ?? (formatSpeakerLabel(label) || null);
    };
}
