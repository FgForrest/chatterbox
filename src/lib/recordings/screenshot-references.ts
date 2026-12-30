import type {
    Image,
    ImageReference,
    Paragraph,
    Root,
    RootContent,
} from "mdast";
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

function screenshotImageOrdinal(node: Image, source: string) {
    const ordinal = screenshotReferenceOrdinal(node.url);
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (ordinal === null || start === undefined || end === undefined)
        return null;

    const original = source.slice(start, end);
    if (node.title == null && original.endsWith(`](${node.url})`))
        return ordinal;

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
        ? ordinal
        : null;
}

/** Visit summary images with an ordinal only when they can render as screenshots. */
export function visitSummaryImages(
    tree: Root,
    source: string,
    visit: (image: Image | ImageReference, ordinal: number | null) => void,
) {
    function walk(
        node: Root | RootContent | Paragraph["children"][number],
        excluded: boolean,
    ) {
        if (node.type === "image" || node.type === "imageReference") {
            visit(
                node,
                !excluded && node.type === "image"
                    ? screenshotImageOrdinal(node, source)
                    : null,
            );
        } else if ("children" in node) {
            const excludeChildren =
                excluded ||
                node.type === "footnoteDefinition" ||
                node.type === "link" ||
                node.type === "linkReference";
            for (const child of node.children) walk(child, excludeChildren);
        }
    }
    walk(tree, false);
}

/** Distinct canonical screenshot ordinals mentioned in the displayed summary sections. */
export function summaryScreenshotOrdinals(
    summary: string | null,
    keyPoints: readonly string[],
) {
    const ordinals = new Set<number>();
    for (const section of [summary ?? "", ...keyPoints]) {
        if (typeof section !== "string" || !section.includes("#screenshot-"))
            continue;
        visitSummaryImages(parser.parse(section), section, (_, ordinal) => {
            if (ordinal !== null) ordinals.add(ordinal);
        });
    }
    return ordinals;
}

function plainDescription(image: Image | ImageReference) {
    return (image.alt ?? "")
        .replace(/\s+/g, " ")
        .replace(/[!-/:-@[-`{-~]/g, "\\$&");
}

function replaceSummaryImages(
    source: string,
    replacement: (
        image: Image | ImageReference,
        ordinal: number | null,
        original: string,
    ) => string,
) {
    if (!source.includes("![")) return source;
    let output = "";
    let cursor = 0;
    visitSummaryImages(parser.parse(source), source, (image, ordinal) => {
        const start = image.position?.start.offset;
        const end = image.position?.end.offset;
        if (start === undefined || end === undefined) return;
        output += source.slice(cursor, start);
        output += replacement(image, ordinal, source.slice(start, end));
        cursor = end;
    });
    return output + source.slice(cursor);
}

/** Project screenshot labels and plain image descriptions in a Markdown document. */
export function projectScreenshotReferences(
    source: string,
    label: (ordinal: number) => string | undefined,
) {
    return replaceSummaryImages(
        source,
        (image, ordinal) =>
            (ordinal === null ? undefined : label(ordinal)) ??
            plainDescription(image),
    );
}

/** Turn screenshot references that `keep` refuses into their plain descriptions, leaving the rest of the document as written. */
export function filterScreenshotReferences(
    source: string,
    keep: (ordinal: number) => boolean,
) {
    if (!source.includes("#screenshot-")) return source;
    return replaceSummaryImages(source, (image, ordinal, original) =>
        ordinal === null || keep(ordinal) ? original : plainDescription(image),
    );
}
