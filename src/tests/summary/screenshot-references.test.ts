import { describe, expect, it } from "vitest";
import {
    projectScreenshotReferences,
    screenshotReferenceOrdinal,
    summaryScreenshotOrdinals,
} from "@/lib/recordings/screenshot-references";

describe("canonical screenshot token", () => {
    it("accepts a positive decimal ordinal with the exact prefix", () => {
        expect(screenshotReferenceOrdinal("#screenshot-3")).toBe(3);
        expect(screenshotReferenceOrdinal("#screenshot-9007199254740991")).toBe(
            Number.MAX_SAFE_INTEGER,
        );
    });

    it.each([
        "#screenshot-0",
        "#screenshot-03",
        "#screenshot-٣",
        "#screenshot-+3",
        "#screenshot-3.0",
        "#screenshot-3\n",
        "#screenshot-9007199254740992",
        "#screenshot-%33",
        "%23screenshot-3",
        "./#screenshot-3",
        "https://example.test/#screenshot-3",
        "![diagram](#screenshot-3)",
    ])("rejects %j as a screenshot token", (value) => {
        expect(screenshotReferenceOrdinal(value)).toBeNull();
    });
});

describe("summary screenshot references", () => {
    it("reads only literal inline image destinations, deduping across prose and key points", () => {
        const summary = [
            "![Prose](#screenshot-3)",
            "",
            "| View |",
            "| --- |",
            "| ![Table](#screenshot-4) |",
            "",
            '![Titled](<#screenshot-5> "Triangle")',
        ].join("\n");
        expect([
            ...summaryScreenshotOrdinals(summary, [
                "![Repeated](#screenshot-3)",
                "![Key point](#screenshot-6)",
            ]),
        ]).toEqual([3, 4, 5, 6]);
    });

    it.each([
        "Use #screenshot-3",
        "[a link](#screenshot-3)",
        "`![code](#screenshot-3)`",
        "```md\n![block](#screenshot-3)\n```",
        "    ![indented](#screenshot-3)",
        '<img src="#screenshot-3" />',
        "![Reference][ref]\n\n[ref]: #screenshot-3",
        "![Shortcut]\n\n[Shortcut]: #screenshot-3",
        "![External](https://example.test/#screenshot-3)",
        "![Relative](./#screenshot-3)",
        "![Encoded](#screenshot-%33)",
        "![Entity](#screenshot-&#51; 'a literal (#screenshot-3) in the title')",
        "![Escaped](\\#screenshot-3)",
        "![Zero padded](#screenshot-03)",
        "![Unsafe integer](#screenshot-9007199254740992)",
        "Prose.\n\n[^unused]: ![Diagram](#screenshot-3)",
        "Visible[^note]\n\n[^note]: ![Diagram](#screenshot-3)",
        "[![Diagram](#screenshot-3)](#speaker-1)",
        "[![Diagram](#screenshot-3)][link]\n\n[link]: https://example.test",
    ])("does not grant a screenshot for %j", (source) => {
        expect(summaryScreenshotOrdinals(source, []).size).toBe(0);
    });

    it("replaces parsed images with labels or escaped alt text", () => {
        const input = [
            "![Chart](#screenshot-3)",
            "`![Chart](#screenshot-3)`",
            "![<i>Gone</i> *plot*](#screenshot-4)",
            "![Ref][label]\n\n[label]: #screenshot-3",
            "[![Nested](#screenshot-3)](#speaker-1)",
            "Prose.\n\n[^unused]: ![Footnote](#screenshot-3)",
        ].join("\n\n");
        const project = (number: number) =>
            number === 3 ? "(screenshot 3, 12:34)" : undefined;
        const output = projectScreenshotReferences(input, project);
        expect(output).toContain("(screenshot 3, 12:34)");
        expect(output).toContain("`![Chart](#screenshot-3)`");
        expect(output).toContain("Gone");
        expect(output).not.toContain("](#screenshot-4)");
        expect(output).toContain("\n\nRef\n\n[label]:");
        expect(output).toContain("[Nested](#speaker-1)");
        expect(output).toContain("[^unused]: Footnote");
        expect(output.match(/\(screenshot 3, 12:34\)/g)).toHaveLength(1);
    });
});
