import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/env", () => ({
    env: {
        ENCRYPTION_KEY:
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    },
}));

import { audioContentFrom } from "@/lib/content/audio-content";
import { encryptJsonField, encryptText } from "@/lib/encryption/fields";

describe("audio content", () => {
    it("reads timed turns as spoken segments under their speaker labels", () => {
        const content = audioContentFrom({
            id: "t1",
            recordingId: "r1",
            text: encryptText("speaker_0: Hello\nspeaker_1: Hi"),
            turns: encryptJsonField([
                { speaker: "speaker_0", startMs: 0, endMs: 900, text: "Hello" },
                { speaker: "speaker_1", startMs: 900, endMs: 1500, text: "Hi" },
            ]),
            revision: 3,
            detectedLanguage: "en",
        });
        expect(content).toMatchObject({
            itemId: "r1",
            kind: "audio",
            sourceId: "t1",
            revision: 3,
            language: "en",
            participants: [
                { ref: "speaker_0", roles: ["speaker"], displayName: null },
                { ref: "speaker_1", roles: ["speaker"], displayName: null },
            ],
        });
        expect(content.segments).toEqual([
            {
                index: 0,
                role: "spoken",
                participantRef: "speaker_0",
                depth: 0,
                at: null,
                startMs: 0,
                endMs: 900,
                text: "Hello",
            },
            {
                index: 1,
                role: "spoken",
                participantRef: "speaker_1",
                depth: 0,
                at: null,
                startMs: 900,
                endMs: 1500,
                text: "Hi",
            },
        ]);
    });

    it("splits a transcript without stored turns by its speaker lines, untimed", () => {
        const content = audioContentFrom({
            id: "t1",
            recordingId: "r1",
            text: encryptText("speaker_0: Hello\nspeaker_1: Hi"),
            turns: null,
            revision: 0,
            detectedLanguage: null,
        });
        expect(
            content.segments.map((s) => [s.participantRef, s.text, s.startMs]),
        ).toEqual([
            ["speaker_0", "Hello", undefined],
            ["speaker_1", "Hi", undefined],
        ]);
    });

    it("reads an unlabelled transcript as one segment by nobody known", () => {
        const content = audioContentFrom({
            id: "t1",
            recordingId: "r1",
            text: encryptText("Just a note to self."),
            turns: null,
            revision: 0,
            detectedLanguage: null,
        });
        expect(content.participants).toEqual([]);
        expect(content.segments).toHaveLength(1);
        expect(content.segments[0]?.participantRef).toBeNull();
    });
});
