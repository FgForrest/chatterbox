import { expect, it, vi } from "vitest";
import { buildTranscriptVariants } from "@/lib/recordings/transcript-variants";
import { mayBeDiarized } from "@/lib/transcription/diarization";

vi.mock("@/db", () => ({ db: {} }));

vi.mock("@/lib/encryption/fields", () => ({
    decryptText: (value: string) => value,
    decryptJsonField: (value: unknown) => value,
}));

it("keeps stored provenance and timed turns in the recording content variant", () => {
    const turns = [
        { speaker: "speaker_0", startMs: 0, endMs: 1_000, text: "Hello." },
        { speaker: "speaker_1", startMs: 1_000, endMs: 2_000, text: "Hi." },
    ];
    const variants = buildTranscriptVariants(
        [
            {
                id: "transcript",
                recordingId: "recording",
                text: "speaker_0: Hello.\nspeaker_1: Hi.",
                source: "riffado",
                model: "scribe_v2+diarize",
                provider: "provider",
                detectedLanguage: "en",
                revision: 1,
                turns,
                topics: null,
                topicsVersion: null,
            },
        ],
        "riffado",
    );
    const option = variants.get("recording")?.[0];
    expect(option).toMatchObject({
        source: "riffado",
        model: "scribe_v2+diarize",
        turns,
    });
    expect(option && mayBeDiarized(option)).toBe(true);
});
