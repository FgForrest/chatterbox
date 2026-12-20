/**
 * What the summary renderer must and must not do with model output.
 *
 * The text rendered here is written by a language model working from a
 * transcript, so it is not attacker-controlled in the usual sense -- but it is
 * not authored by us either, and it reaches the page as markup. These pin the
 * two things that matter: structure comes through, and nothing in the string
 * can introduce an element we did not choose.
 */

import {
    act,
    fireEvent,
    render as mount,
    screen,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "@/components/markdown";
import { messagesForLocale } from "@/lib/i18n/messages";
import {
    projectScreenshotReferences,
    summaryScreenshotOrdinals,
} from "@/lib/recordings/screenshot-references";

function render(markdown: string, inline = false): string {
    return renderToStaticMarkup(
        <Markdown inline={inline}>{markdown}</Markdown>,
    );
}

describe("markdown rendering", () => {
    it("turns a list into list elements rather than literal dashes", () => {
        const html = render("- one\n- two");
        expect(html).toContain("<ul");
        expect(html).toContain("<li");
        expect(html).not.toContain("- one");
    });

    it("renders headings, bold and numbered lists", () => {
        const html = render("## Topic\n\n1. first\n2. second\n\n**bold**");
        expect(html).toMatch(/<h\d/);
        expect(html).toContain("<ol");
        expect(html).toContain("<strong>bold</strong>");
    });

    it("renders GFM tables", () => {
        const html = render("| a | b |\n| - | - |\n| 1 | 2 |");
        expect(html).toContain("<table");
        expect(html).toContain("<td");
    });

    it("shows plain prose unchanged, which is what old summaries are", () => {
        // Every summary written before this feature is a bare paragraph.
        const html = render("A single paragraph with no formatting at all.");
        expect(html).toContain("A single paragraph with no formatting at all.");
    });
});

describe("meeting screenshots in a summary", () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    const screenshots = {
        recordingId: "project-notes",
        view: "received" as const,
        attached: [
            {
                id: "image-3",
                ordinal: 3,
                offsetMs: 12000,
                width: 1280,
                height: 720,
            },
        ],
    };

    function renderSummary(markdown: string, inline = false) {
        return renderToStaticMarkup(
            <NextIntlClientProvider
                locale="en"
                messages={messagesForLocale("en")}
                timeZone="UTC"
            >
                <Markdown inline={inline} screenshots={screenshots}>
                    {markdown}
                </Markdown>
            </NextIntlClientProvider>,
        );
    }

    it.each([
        false,
        true,
    ])("renders the authorized image in prose and key points (inline=%s)", (inline) => {
        const html = renderSummary("![Diagram](#screenshot-3)", inline);
        expect(html).toContain(
            '<img src="/api/recordings/project-notes/screenshots/image-3?view=received"',
        );
        expect(html).toContain('alt="Diagram"');
        if (inline) expect(html).not.toContain("<p");
    });

    it("keeps image alt text when a reference is missing, obfuscated, or resolved from a link definition", () => {
        const html = renderSummary(
            [
                "![Missing](#screenshot-4)",
                "![Entity](#screenshot-&#51;)",
                "![Remote](https://example.test/#screenshot-3)",
                "![Definition][diagram]",
                "",
                "[diagram]: #screenshot-3",
            ].join("\n\n"),
        );
        expect(html).not.toContain("<img");
        for (const alt of ["Missing", "Entity", "Remote", "Definition"])
            expect(html).toContain(`>${alt}</span>`);
    });

    it.each([
        ["![A](#screenshot-3) and ![B](#screenshot-3)", [3, 3]],
        ["- ![A](#screenshot-3)\n- ![Gone](#screenshot-4)", [3]],
        ["| View |\n| --- |\n| ![A](#screenshot-3) |", [3]],
        ["## Plan ![A](#screenshot-3)", [3]],
        ["> ~~![A](#screenshot-3)~~", [3]],
        ['![](<#screenshot-3> "Title")', [3]],
        ["![a ![b](#screenshot-4) c](#screenshot-3)", [3]],
        ["Speaker 1 ![Speaker 2](#screenshot-3) Speaker 3", [3]],
        ["<b>![A](#screenshot-3)</b>", [3]],
        ["<div>\n![A](#screenshot-3)\n</div>", []],
        ["`![A](#screenshot-3)`", []],
        ["\\![A](#screenshot-3)", []],
        ["![A][ref]\n\n[ref]: #screenshot-3", []],
        ["![A](#screenshot-&#51;)", []],
        ["[![A](#screenshot-3)](#speaker-1)", []],
        ["Seen[^note]\n\n[^note]: ![A](#screenshot-3)", []],
    ])("shows an image exactly where an export links one: %j", (source, expected) => {
        const ordinals = (text: string, pattern: RegExp) =>
            [...text.matchAll(pattern)].map(([, ordinal]) => Number(ordinal));
        for (const inline of [false, true])
            expect(
                ordinals(
                    renderSummary(source, inline),
                    /<img src="[^"]*\/image-(\d+)/g,
                ),
            ).toEqual(expected);
        const exported = projectScreenshotReferences(source, (ordinal) =>
            ordinal === 3 ? `{image ${ordinal}}` : undefined,
        );
        expect(ordinals(exported, /\{image (\d+)\}/g)).toEqual(expected);
        expect(summaryScreenshotOrdinals(source, []).has(3)).toBe(
            expected.length > 0,
        );
    });

    it("only exposes alt text inside links and displayed footnotes", () => {
        const html = renderSummary(
            [
                "Prose[^shown].",
                "[![Speaker chart](#screenshot-3)](#speaker-1)",
                "[![Chart beside speaker](#screenshot-3) Speaker 1](https://example.test)",
                "[![Linked diagram](#screenshot-3)][link]",
                "[link]: https://example.test",
                "[^shown]: ![Footnote diagram](#screenshot-3)",
                "[^unused]: ![Hidden](#screenshot-3)",
            ].join("\n\n"),
        );
        expect(html).not.toContain("<img");
        expect(html).not.toContain("Hidden");
        for (const alt of [
            "Speaker chart",
            "Chart beside speaker",
            "Linked diagram",
            "Footnote diagram",
        ])
            expect(html).toContain(`>${alt}</span>`);
    });

    it("keeps the image element across rerenders and shows its text only after the last retry failed", async () => {
        vi.useFakeTimers();
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response(null, { status: 500 })),
        );
        const summary = (className: string) => (
            <NextIntlClientProvider
                locale="en"
                messages={messagesForLocale("en")}
                timeZone="UTC"
            >
                <Markdown
                    className={className}
                    screenshots={{ ...screenshots }}
                >
                    {"![Diagram](#screenshot-3)"}
                </Markdown>
            </NextIntlClientProvider>
        );
        const { rerender, unmount } = mount(summary("before"));
        const image = screen.getByRole("img", { name: "Diagram" });
        rerender(summary("after"));
        expect(screen.getByRole("img", { name: "Diagram" })).toBe(image);
        for (const wait of [1000, 3000, 0]) {
            fireEvent.error(screen.getByRole("img", { name: "Diagram" }));
            await act(async () => vi.advanceTimersByTimeAsync(wait));
        }
        expect(screen.queryByRole("img")).toBeNull();
        rerender(summary("again"));
        expect(screen.queryByRole("img")).toBeNull();
        expect(screen.getByText("Diagram")).toBeDefined();
        unmount();
    });

    it("preserves alt-only rendering for Markdown with no recording context", () => {
        const html = render("![Diagram](#screenshot-3)");
        expect(html).toContain(">Diagram</span>");
        expect(html).not.toContain("<img");
    });
});

describe("markdown safety", () => {
    it("does not emit raw HTML from the model", () => {
        const html = render(
            'Before <img src="x" onerror="alert(1)"> after\n\n<script>alert(2)</script>',
        );
        expect(html).not.toContain("<script");
        expect(html).not.toContain("onerror");
        expect(html).not.toContain('<img src="x"');
    });

    it("neutralises a javascript: link", () => {
        const html = render("[click](javascript:alert(1))");
        expect(html).not.toContain("javascript:");
    });

    it("opens links without handing over the opener", () => {
        const html = render("[docs](https://example.com)");
        expect(html).toContain('rel="noopener noreferrer"');
        expect(html).toContain('target="_blank"');
    });
});

describe("the bracket convention the merge prompt enforces", () => {
    it("keeps [Topic] prefixes as literal text", () => {
        // The merge prompt groups entries by a leading [bracket]. Markdown
        // only treats those as links when a matching definition exists, and
        // none ever does -- but if that ever changed the prefixes would
        // silently vanish from every merged summary.
        const html = render("[Recording] Long-press the button", true);
        expect(html).toContain("[Recording] Long-press the button");
        expect(html).not.toContain("<a");
    });

    it("keeps nested [A] [B] prefixes as literal text", () => {
        const html = render("[Feedback] [John] wants shorter syncs", true);
        expect(html).toContain("[Feedback] [John] wants shorter syncs");
        expect(html).not.toContain("<a");
    });
});

describe("inline mode", () => {
    it("does not wrap a key point in its own paragraph or bullet", () => {
        // The list item around it already supplies the bullet and spacing.
        const html = render("a single key point", true);
        expect(html).not.toContain("<p");
        expect(html).not.toContain("<li");
    });

    it("still renders emphasis inside a key point", () => {
        const html = render("an **important** point", true);
        expect(html).toContain("<strong>important</strong>");
    });
});
// @vitest-environment jsdom
