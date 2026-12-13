import { describe, expect, it } from "vitest";
import { piecesByParagraph } from "@/lib/learn/render";

describe("piecesByParagraph", () => {
    it("keeps a length-changing correction whole and returns offsets in the rendered turn", () => {
        const correction = {
            text: "replacement",
            correction: {
                kind: "correct" as const,
                heard: "raw. Word",
                meaning: "",
            },
        };
        expect(
            piecesByParagraph(
                [{ text: "  Intro " }, correction, { text: " follow. Last." }],
                [13, 26],
            ),
        ).toEqual([
            { pieces: [{ text: "Intro " }, correction], endOffset: 19 },
            { pieces: [{ text: "follow. " }], endOffset: 28 },
            { pieces: [{ text: "Last." }], endOffset: 33 },
        ]);
    });

    it("keeps a review mark whole when the cut falls inside it", () => {
        const mark = { text: "marked words", mark: { id: "proposal" } };
        expect(piecesByParagraph([mark, { text: " later" }], [7])).toEqual([
            { pieces: [mark], endOffset: 12 },
            { pieces: [{ text: "later" }], endOffset: 18 },
        ]);
    });
});
