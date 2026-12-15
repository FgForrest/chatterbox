import type { Image, Paragraph, Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

export { remarkGfm as summaryRemarkGfm };

const parser = unified().use(remarkParse).use(remarkGfm).freeze();

/** Ordinal in an exact, canonical screenshot fragment token. */
export function screenshotReferenceOrdinal(destination: string): number | null {
    const match = /^#screenshot-([1-9][0-9]*)$/.exec(destination);
    if (!match || match[0] !== destination) return null;
    const ordinal = Number(match[1]);
    return Number.isSafeInteger(ordinal) ? ordinal : null;
}

/** Match an inline image with a literal screenshot destination in its source. */
export function screenshotImageReference(node: Image, source: string) {
    const ordinal = screenshotReferenceOrdinal(node.url);
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (ordinal === null || start === undefined || end === undefined)
        return null;

    const original = source.slice(start, end);
    if (node.title == null && original.endsWith(`](${node.url})`))
        return { ordinal, alt: node.alt ?? "", start, end };

    const marker = "#screenshot-literal-check";
    const probe = original.replace(
        /([(<\s])#screenshot-[1-9][0-9]*(?=[)>\s])/g,
        (match, prefix: string) =>
            match === prefix + node.url ? prefix + marker : match,
    );
    if (probe === original) return null;
    const [paragraph] = parser.parse(probe).children;
    const image =
        paragraph?.type === "paragraph" ? paragraph.children[0] : undefined;
    return image?.type === "image" &&
        image.url === marker &&
        image.position?.start.offset === 0 &&
        image.position.end.offset === probe.length
        ? { ordinal, alt: node.alt ?? "", start, end }
        : null;
}

/** Visit inline images before Markdown reference definitions become image elements. */
export function visitSummaryImages(tree: Root, visit: (image: Image) => void) {
    function walk(node: Root | RootContent | Paragraph["children"][number]) {
        if (node.type === "image") visit(node);
        else if ("children" in node) node.children.forEach(walk);
    }
    walk(tree);
}

function referencesIn(source: string) {
    const references: NonNullable<
        ReturnType<typeof screenshotImageReference>
    >[] = [];
    if (!source.includes("#screenshot-")) return references;
    visitSummaryImages(parser.parse(source), (node) => {
        const reference = screenshotImageReference(node, source);
        if (reference) references.push(reference);
    });
    return references;
}

/** Distinct canonical screenshot ordinals mentioned in the displayed summary sections. */
export function summaryScreenshotOrdinals(
    summary: string | null,
    keyPoints: readonly string[],
) {
    const ordinals = new Set<number>();
    for (const section of [summary ?? "", ...keyPoints]) {
        if (typeof section !== "string") continue;
        for (const { ordinal } of referencesIn(section)) ordinals.add(ordinal);
    }
    return ordinals;
}

/** Substitute canonical references at their parsed positions in a Markdown document. */
export function projectScreenshotReferences(
    source: string,
    label: (ordinal: number) => string | undefined,
) {
    let output = "";
    let cursor = 0;
    for (const { ordinal, alt, start, end } of referencesIn(source)) {
        output += source.slice(cursor, start);
        output +=
            label(ordinal) ??
            alt.replace(/\s+/g, " ").replace(/[!-/:-@[-`{-~]/g, "\\$&");
        cursor = end;
    }
    return output + source.slice(cursor);
}
