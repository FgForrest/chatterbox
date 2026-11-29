import { transcriptPartVersion } from "@/db/queries/item-content-versions";
import { decryptText } from "@/lib/encryption/fields";
import { type OverlayCorrection, readTextOf } from "@/lib/learn/render";
import { readTranscriptTopics } from "@/lib/topics/stored-topics";
import { readTranscriptTurns } from "@/lib/transcription/read-turns";

type TranscriptRow = {
    id: string;
    revision: number;
    recordingId: string;
    text: string;
    detectedLanguage: string | null;
    source: string;
    provider: string | null;
    model: string | null;
    turns: unknown;
    topics: unknown;
    topicsVersion: string | null;
};

export type TranscriptVariant = {
    source: string;
    text: string;
    version: { transcriptionId: string; revision: number };
    contentVersion: string;
    language?: string;
    provider?: string;
    model?: string;
    turns: ReturnType<typeof readTranscriptTurns>;
    topics: ReturnType<typeof readTranscriptTopics>;
    readText?: string;
};

/** Render every stored source for each recording in the viewer's preferred order. */
export function buildTranscriptVariants(
    rows: readonly TranscriptRow[],
    preferredSource: string,
    overlays?: ReadonlyMap<string, OverlayCorrection[]>,
    onVariant?: (variant: TranscriptVariant) => void,
): Map<string, TranscriptVariant[]> {
    const variantsByRecording = new Map<string, TranscriptVariant[]>();
    for (const transcript of rows) {
        const turns = readTranscriptTurns(transcript);
        const readText = readTextOf(turns, overlays?.get(transcript.id));
        const variant = {
            source: transcript.source,
            text: decryptText(transcript.text),
            version: {
                transcriptionId: transcript.id,
                revision: transcript.revision,
            },
            contentVersion: transcriptPartVersion(
                transcript.id,
                transcript.revision,
                transcript.topicsVersion,
            ),
            language: transcript.detectedLanguage || undefined,
            provider: transcript.provider ?? undefined,
            model: transcript.model ?? undefined,
            turns,
            topics: readTranscriptTopics(transcript),
            ...(readText !== null ? { readText } : {}),
        };
        onVariant?.(variant);
        const variants = variantsByRecording.get(transcript.recordingId) ?? [];
        variants.push(variant);
        variantsByRecording.set(transcript.recordingId, variants);
    }
    for (const variants of variantsByRecording.values()) {
        variants.sort((left, right) => {
            if (left.source === preferredSource) return -1;
            if (right.source === preferredSource) return 1;
            return left.source.localeCompare(right.source);
        });
    }
    return variantsByRecording;
}
