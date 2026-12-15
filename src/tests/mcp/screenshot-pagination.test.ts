import { describe, expect, it } from "vitest";
import { screenshotsOnTranscriptPage } from "@/lib/mcp/screenshot-pagination";

const paragraphs = [
    { startMs: 100, endMs: 400, label: "A", text: "First" },
    { startMs: 200, endMs: 300, label: "B", text: "Overlap" },
    { startMs: 500, endMs: 700, label: "B", text: "End" },
];
const shots = [0, 150, 200, 450, 550, 750].map((offsetMs, index) => ({
    id: String(index),
    ordinal: index + 1,
    offsetMs,
    width: 320,
    height: 180,
}));

function page(
    emitted: number[],
    options: Partial<Parameters<typeof screenshotsOnTranscriptPage>[2]> = {},
) {
    return screenshotsOnTranscriptPage(shots, paragraphs, {
        window: {},
        chapterStart: 0,
        chapterEnd: paragraphs.length,
        firstChapter: true,
        firstPage: true,
        emittedFirstPieces: new Set(emitted),
        timed: true,
        ...options,
    }).map(({ offsetMs }) => offsetMs);
}

describe("MCP screenshot ownership", () => {
    it("gives leading and trailing silence to the first and last chapters even when their paragraphs overlap", () => {
        const overlap = [
            { startMs: 1000, endMs: 10000, label: "A", text: "First" },
            { startMs: 5000, endMs: 6000, label: "B", text: "Last" },
        ];
        const images = [0, 5500, 11000].map((offsetMs, index) => ({
            ...shots[index],
            offsetMs,
        }));
        const offsets = (chapter: number) =>
            screenshotsOnTranscriptPage(images, overlap, {
                window: {},
                chapterStart: chapter,
                chapterEnd: chapter + 1,
                firstChapter: chapter === 0,
                firstPage: true,
                emittedFirstPieces: new Set([chapter]),
                timed: true,
            }).map(({ offsetMs }) => offsetMs);
        expect(offsets(0)).toEqual([0, 5500]);
        expect(offsets(1)).toEqual([11000]);
    });

    it("assigns overlaps and speech gaps to their original paragraph, once across pages", () => {
        expect(page([0])).toEqual([0, 150, 200, 450]);
        expect(page([], { firstPage: false })).toEqual([]);
        expect(page([1], { firstPage: false })).toEqual([]);
        expect(page([2], { firstPage: false })).toEqual([550, 750]);
    });

    it("moves an image to a surviving paragraph and applies inclusive image bounds", () => {
        expect(page([1], { window: { fromMs: 200, toMs: 200 } })).toEqual([]);
        expect(page([0], { window: { fromMs: 200, toMs: 450 } })).toEqual([
            200, 450,
        ]);
        expect(page([2], { window: { fromMs: 450, toMs: 600 } })).toEqual([
            450, 550,
        ]);
    });

    it("gives a chapter disjoint ownership and includes the silence before and after the outline", () => {
        expect(page([1], { chapterStart: 1, chapterEnd: 2 })).toEqual([
            0, 150, 200, 450,
        ]);
        expect(page([2], { chapterStart: 2, firstChapter: false })).toEqual([
            550, 750,
        ]);
    });

    it("returns metadata once for empty text windows and untimed transcripts", () => {
        const window = { fromMs: 450, toMs: 450 };
        expect(page([], { window })).toEqual([450]);
        expect(page([], { window, firstPage: false })).toEqual([]);
        expect(page([], { window, timed: false })).toEqual([450]);
        expect(page([], { window, timed: false, firstPage: false })).toEqual(
            [],
        );
    });
});
