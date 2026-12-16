import { describe, expect, it } from "vitest";
import {
    placeScreenshots,
    screenshotTurn,
} from "@/lib/recordings/screenshot-placement";
import { sentenceStarts } from "@/lib/topics/timeline";

const turns = [
    {
        startMs: 100,
        endMs: 300,
        text: "First. Second.",
        speaker: "A",
        sentenceStartsMs: [100, 200],
    },
    { startMs: 200, endMs: 350, text: "Overlap.", speaker: "B" },
    { startMs: 350, endMs: 400, text: "Boundary.", speaker: "B" },
    { startMs: 500, endMs: 600, text: "Last.", speaker: "A" },
];

function shot(offsetMs: number, ordinal: number) {
    return { id: String(ordinal), width: 100, height: 100, offsetMs, ordinal };
}

describe("screenshot placement", () => {
    it("uses the earlier active turn and the ending turn at an adjacent boundary", () => {
        expect(screenshotTurn(turns, 200)).toEqual({
            index: 0,
            speaking: true,
        });
        expect(screenshotTurn(turns, 300)).toEqual({
            index: 1,
            speaking: true,
        });
        expect(screenshotTurn(turns, 350)).toEqual({
            index: 1,
            speaking: true,
        });
        expect(screenshotTurn(turns, 450)).toEqual({
            index: 2,
            speaking: false,
        });
        expect(screenshotTurn([turns[0], turns[0]], 200).index).toBe(0);
    });

    it("orders ties by ordinal and places leading, gap and trailing images without a speaker", () => {
        const shots = [
            shot(0, 1),
            shot(190, 3),
            shot(190, 2),
            shot(200, 4),
            shot(450, 5),
            shot(700, 6),
        ];
        const placement = placeScreenshots(turns, shots, (index) =>
            sentenceStarts(turns[index]).map(({ ms }) => ms),
        );
        expect(placement.leading).toEqual([shots[0]]);
        expect(placement.turns.get(0)?.get(1)).toEqual([shots[2], shots[1]]);
        expect(placement.turns.get(0)?.get(-1)).toEqual([shots[3]]);
        expect(placement.turns.get(2)?.get(-1)).toEqual([shots[4]]);
        expect(placement.turns.get(3)?.get(-1)).toEqual([shots[5]]);
    });

    it("uses legacy interpolated sentence time without the playback preroll", () => {
        const turn = {
            startMs: 0,
            endMs: 4000,
            speaker: "A",
            text: "First. Second.",
        };
        const starts = sentenceStarts(turn).map(({ ms }) => ms);
        const at = starts[1];
        expect(at).toBeGreaterThan(0);
        const placement = placeScreenshots(
            [turn],
            [shot(at - 1, 1), shot(at, 2)],
            () => starts,
        );
        expect(placement.turns.get(0)?.get(1)?.[0].ordinal).toBe(1);
        expect(placement.turns.get(0)?.get(-1)?.[0].ordinal).toBe(2);
    });

    it("keeps leading and trailing shots outside the speech of overlapping turns", () => {
        const early = shot(0, 1);
        const late = shot(11000, 2);
        const placement = placeScreenshots(
            [
                { startMs: 1000, endMs: 10000 },
                { startMs: 5000, endMs: 6000 },
            ],
            [early, late],
            () => [],
        );
        expect(placement.leading).toEqual([early]);
        expect(placement.turns.has(0)).toBe(false);
        expect(placement.turns.get(1)?.get(-1)).toEqual([late]);
    });
});
