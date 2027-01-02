import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ScreenshotFile } from "@/lib/recordings/screenshot-metadata";
import { summaryScreenshotOrdinals } from "@/lib/recordings/screenshot-references";
import type { SummaryPayload } from "@/lib/summary/payload";
import {
    keepAllowedScreenshots,
    MAX_SUMMARY_PICTURE_BYTES,
    MAX_SUMMARY_PICTURES,
    markScreenshots,
    pickSummaryScreenshots,
    unmarkQuotes,
} from "@/lib/summary/screenshot-prompt";
import { readSummaryPictures } from "@/lib/summary/summary-screenshots";

const { readStored } = vi.hoisted(() => ({ readStored: vi.fn() }));
vi.mock("@/db", () => ({ db: {} }));
vi.mock("@/lib/env", () => ({ env: {} }));
vi.mock("@/lib/recording-sessions/screenshot-storage", () => ({
    readStoredScreenshot: readStored,
}));

function shot(ordinal: number, offsetMs: number, byteSize = 10) {
    return {
        id: `shot-${ordinal}`,
        ordinal,
        offsetMs,
        width: 100,
        height: 100,
        mimeType: "image/webp",
        byteSize,
        contentDigest: "",
        storageKey: `key-${ordinal}`,
    } satisfies ScreenshotFile;
}

const turns = [
    {
        speaker: "A",
        startMs: 1_000,
        endMs: 9_000,
        text: "First sentence. Second sentence. Third.",
        sentenceStartsMs: [1_000, 4_000, 7_000],
    },
    { speaker: "B", startMs: 10_000, endMs: 12_000, text: "An answer." },
];

describe("markScreenshots", () => {
    it("returns the very same text for a recording without screenshots", () => {
        const text = "A: stored  text\n\nkept as it is ";
        expect(markScreenshots(text, turns, [])).toBe(text);
    });

    it("marks each picture ahead of speech, inside a turn, between turns and at the end", () => {
        expect(
            markScreenshots("ignored", turns, [
                shot(1, 0),
                shot(2, 3_500),
                shot(3, 5_000),
                shot(4, 9_500),
                shot(5, 3_661_000),
            ]),
        ).toBe(
            [
                "[Screenshot 1, 00:00]",
                "A: First sentence. [Screenshot 2, 00:03] Second sentence. [Screenshot 3, 00:05] Third.",
                "[Screenshot 4, 00:09]",
                "B: An answer.",
                "[Screenshot 5, 1:01:01]",
            ].join("\n"),
        );
    });

    it("lists the markers after a transcript without times", () => {
        const untimed = [{ speaker: "", startMs: 0, endMs: 0, text: "Plain." }];
        for (const list of [untimed, [], null])
            expect(
                markScreenshots("Plain.", list, [
                    shot(1, 5_000),
                    shot(2, 9_000),
                ]),
            ).toBe("Plain.\n\n[Screenshot 1, 00:05] [Screenshot 2, 00:09]");
    });
});

describe("corrected turns without sentence times", () => {
    it("places a marker by the words as heard", () => {
        const turn = {
            speaker: "A",
            startMs: 0,
            endMs: 10_000,
            text: `${"x".repeat(80)}. Second.`,
        };
        const at = [shot(1, 4_000)];
        expect(markScreenshots("", [turn], at)).toMatch(
            /\. \[Screenshot 1, 00:04\] Second\.$/,
        );
        // As heard, the second sentence began at 3 s: the picture came after it.
        expect(markScreenshots("", [turn], at, () => 0.3)).toMatch(
            /Second\.\n\[Screenshot 1, 00:04\]$/,
        );
    });
});

describe("unmarkQuotes", () => {
    it("takes a marker out of a quote that crosses it", () => {
        const result = unmarkQuotes({
            taskItems: [
                { quote: "I will send it [Screenshot 2, 00:03] by Friday" },
                { quote: null },
            ],
            taskUpdates: [{ quote: "[Screenshot 12, 1:02:03] Done." }],
        } as unknown as SummaryPayload);
        expect(result.taskItems.map(({ quote }) => quote)).toEqual([
            "I will send it by Friday",
            null,
        ]);
        expect(result.taskUpdates[0].quote).toBe("Done.");
    });
});

describe("pictures for one request", () => {
    beforeEach(() => readStored.mockReset());

    it("spreads a limited number evenly from the first to the last", () => {
        const picked = pickSummaryScreenshots(
            Array.from({ length: 100 }, (_, index) => shot(index + 1, index)),
        );
        expect(picked).toHaveLength(MAX_SUMMARY_PICTURES);
        expect(picked[0].ordinal).toBe(1);
        expect(picked.at(-1)?.ordinal).toBe(100);
        expect(new Set(picked).size).toBe(MAX_SUMMARY_PICTURES);
    });

    it("sends fewer when they would be too large together", () => {
        const picked = pickSummaryScreenshots(
            Array.from({ length: 10 }, (_, index) =>
                shot(index + 1, index, 3 * 1024 * 1024),
            ),
        );
        expect(picked).toHaveLength(4);
        expect(
            picked.reduce((sum, { byteSize }) => sum + byteSize, 0),
        ).toBeLessThanOrEqual(MAX_SUMMARY_PICTURE_BYTES);
    });

    it("leaves out a picture that cannot be read", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        readStored
            .mockRejectedValueOnce(new Error("gone"))
            .mockResolvedValueOnce(Buffer.from("picture"));
        expect(
            await readSummaryPictures("owner", [shot(1, 0), shot(2, 5)]),
        ).toEqual([
            {
                ordinal: 2,
                offsetMs: 5,
                dataUrl: `data:image/webp;base64,${Buffer.from("picture").toString("base64")}`,
            },
        ]);
        expect(readStored).toHaveBeenLastCalledWith(
            expect.objectContaining({ id: "shot-2", userId: "owner" }),
            expect.any(AbortSignal),
        );
        warn.mockRestore();
    });
});

describe("keepAllowedScreenshots", () => {
    const payload = (summary: string, keyPoints: string[] = []) =>
        ({ summary, keyPoints }) as SummaryPayload;
    const run = (
        value: SummaryPayload,
        offered: number[],
        existing: number[] = [],
    ) =>
        keepAllowedScreenshots(value, {
            offered: new Set(offered),
            existing: new Set(existing),
        });

    it("turns an embed of a picture the model did not get into its description", () => {
        const result = run(
            payload(
                "Plan\n\n![Chart](#screenshot-1)\n\n![Salary](#screenshot-9)",
                ["Price ![Table](#screenshot-9)"],
            ),
            [1],
        );
        expect(result.summary).toBe(
            "Plan\n\n![Chart](#screenshot-1)\n\nSalary",
        );
        expect(result.keyPoints).toEqual(["Price Table"]);
    });

    it("lets a model without pictures embed nothing new but keeps what was there", () => {
        const text = "![Old](#screenshot-2) ![New](#screenshot-3)";
        expect(run(payload(text), [], [2]).summary).toBe(
            "![Old](#screenshot-2) New",
        );
    });

    it("keeps five new embeds, each picture once", () => {
        const all = [1, 1, 2, 3, 4, 5, 6];
        const result = run(
            payload(all.map((n) => `![p${n}](#screenshot-${n})`).join("\n")),
            all,
        );
        expect(result.summary.match(/#screenshot-\d/g)).toEqual(
            [1, 2, 3, 4, 5].map((n) => `#screenshot-${n}`),
        );
    });

    it.each([
        "!![](#screenshot-9)[slide](#screenshot-3)",
        "![a](#screenshot-1) !![](#screenshot-1)[slide](#screenshot-3)",
        "!!![](#screenshot-9)[](#screenshot-8)[slide](#screenshot-3)",
        "!!!!!![](#screenshot-9)[](#screenshot-9)[](#screenshot-9)[](#screenshot-9)[](#screenshot-9)[x](#screenshot-3)",
    ])("does not let a removed embed form another: %s", (text) => {
        const result = run(payload(text, [text]), [1]);
        for (const ordinal of summaryScreenshotOrdinals(
            result.summary,
            result.keyPoints,
        ))
            expect(ordinal).toBe(1);
    });

    it("leaves other text byte for byte", () => {
        const text =
            "Mentions #screenshot-9 and ![web](https://example.com/a.png)  \n`![x](#screenshot-9)`";
        expect(run(payload(text), []).summary).toBe(text);
    });
});
