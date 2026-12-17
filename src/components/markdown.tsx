"use client";

import type {
    Text as MdastText,
    PhrasingContent,
    Root,
    RootContent,
} from "mdast";
import { useExtracted } from "next-intl";
import { createContext, useContext, useState } from "react";
import type { Components, ExtraProps } from "react-markdown";
import ReactMarkdown from "react-markdown";
import type { Plugin } from "unified";
import { IntentLink } from "@/components/intent-link";
import {
    offsetSpeakerLabel,
    resolveSpeakerAttribution,
    type SpeakerAttributions,
    speakerAnchorId,
    speakerLabelFromSummaryHref,
} from "@/lib/knowledge/speaker-references";
import {
    type RecordingScreenshot,
    recordingScreenshotUrl,
} from "@/lib/recordings/screenshot-metadata";
import {
    summaryRemarkGfm,
    visitSummaryImages,
} from "@/lib/recordings/screenshot-references";
import type { RecordingView } from "@/lib/sharing/view";
import { formatClock } from "@/lib/topics/timeline";
import { cn } from "@/lib/utils";

const blockComponents: Components = {
    h1: ({ children }) => (
        <h3 className="text-base font-semibold mt-4 first:mt-0 mb-2">
            {children}
        </h3>
    ),
    h2: ({ children }) => (
        <h4 className="text-sm font-semibold mt-4 first:mt-0 mb-2">
            {children}
        </h4>
    ),
    // `###` is the level the summary prompts ask for, so it has to read as a
    // section heading rather than as the weakest one available.
    h3: ({ children }) => (
        <h5 className="text-sm font-semibold mt-4 first:mt-0 mb-2">
            {children}
        </h5>
    ),
    h4: ({ children }) => (
        <h6 className="text-sm font-medium mt-3 first:mt-0 mb-1">{children}</h6>
    ),
    h5: ({ children }) => (
        <h6 className="text-sm font-medium mt-3 first:mt-0 mb-1">{children}</h6>
    ),
    h6: ({ children }) => (
        <h6 className="text-sm font-medium mt-3 first:mt-0 mb-1">{children}</h6>
    ),
    p: ({ children }) => (
        <p className="leading-relaxed mb-3 last:mb-0">{children}</p>
    ),
    ul: ({ children }) => (
        <ul className="list-disc pl-5 mb-3 last:mb-0 space-y-1">{children}</ul>
    ),
    ol: ({ children }) => (
        <ol className="list-decimal pl-5 mb-3 last:mb-0 space-y-1">
            {children}
        </ol>
    ),
    li: ({ children }) => <li className="leading-relaxed">{children}</li>,
    blockquote: ({ children }) => (
        <blockquote className="border-l-2 border-primary/40 pl-3 italic text-muted-foreground mb-3 last:mb-0">
            {children}
        </blockquote>
    ),
    a: ({ href, children }) => (
        <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary underline underline-offset-2 hover:no-underline break-words"
        >
            {children}
        </a>
    ),
    code: ({ className, children }) => {
        const isBlock = Boolean(className?.startsWith("language-"));
        if (isBlock) {
            return <code className="font-mono text-xs block">{children}</code>;
        }
        return (
            <code className="font-mono text-[0.85em] bg-muted-foreground/15 rounded px-1 py-0.5">
                {children}
            </code>
        );
    },
    pre: ({ children }) => (
        <pre className="bg-muted-foreground/10 rounded-md p-3 mb-3 last:mb-0 overflow-x-auto">
            {children}
        </pre>
    ),
    table: ({ children }) => (
        <div className="overflow-x-auto mb-3 last:mb-0">
            <table className="w-full text-left border-collapse">
                {children}
            </table>
        </div>
    ),
    th: ({ children }) => (
        <th className="border-b px-2 py-1 font-medium align-top">{children}</th>
    ),
    td: ({ children }) => (
        <td className="border-b px-2 py-1 align-top">{children}</td>
    ),
    hr: () => <hr className="my-4 border-t" />,
    img: ({ alt }) => <span className="text-muted-foreground">{alt}</span>,
};

/**
 * Inline variant: no paragraph wrapper, no block spacing. Used where the
 * surrounding element already owns the layout, such as a single key point
 * inside a flex row.
 */
const inlineComponents: Components = {
    ...blockComponents,
    p: ({ children }) => <>{children}</>,
    ul: ({ children }) => <>{children}</>,
    ol: ({ children }) => <>{children}</>,
    li: ({ children }) => <>{children}</>,
};

/** Split one text node into text and `#speaker-N` links, or null when it names no speaker. */
function speakerLinks(text: MdastText): PhrasingContent[] | null {
    const parts: PhrasingContent[] = [];
    let offset = 0;
    for (const match of text.value.matchAll(/\bSpeaker ([0-9]+)\b/g)) {
        if (match.index > offset) {
            parts.push({
                type: "text",
                value: text.value.slice(offset, match.index),
            });
        }
        parts.push({
            type: "link",
            url: `#speaker-${match[1]}`,
            children: [{ type: "text", value: match[0] }],
        });
        offset = match.index + match[0].length;
    }
    if (offset === 0) return null;
    if (offset < text.value.length) {
        parts.push({ type: "text", value: text.value.slice(offset) });
    }
    return parts;
}

function linkSpeakers(node: Root | RootContent | PhrasingContent): void {
    switch (node.type) {
        case "paragraph":
        case "heading":
        case "emphasis":
        case "strong":
        case "delete":
        case "tableCell":
            node.children = node.children.flatMap((child) => {
                if (child.type === "text") return speakerLinks(child) ?? child;
                linkSpeakers(child);
                return child;
            });
            break;
        case "link":
        case "linkReference":
            break;
        default:
            if ("children" in node) node.children.forEach(linkSpeakers);
    }
}

const remarkSummary: Plugin<[], Root> = () => (tree, file) => {
    const source = file.toString();
    if (source.includes("#screenshot-")) {
        visitSummaryImages(tree, source, (image, ordinal) => {
            if (ordinal !== null) {
                image.data = {
                    ...image.data,
                    hProperties: { "data-summary-screenshot": ordinal },
                };
            }
        });
    }
    if (source.includes("Speaker ")) {
        linkSpeakers(tree);
    }
};

interface MarkdownScreenshots {
    recordingId: string;
    view?: RecordingView;
    attached: readonly RecordingScreenshot[];
    onUnavailable?: (id: string) => void;
}

const ScreenshotContext = createContext<MarkdownScreenshots | undefined>(
    undefined,
);

function SummaryScreenshotImage({
    alt,
    url,
    shot,
    onUnavailable,
}: {
    alt?: string;
    url: string;
    shot: RecordingScreenshot;
    onUnavailable?: (id: string) => void;
}) {
    const i18n = useExtracted();
    const [failed, setFailed] = useState(false);
    if (failed) return <span className="text-muted-foreground">{alt}</span>;
    return (
        // biome-ignore lint/performance/noImgElement: authenticated originals use the recording route
        <img
            src={url}
            alt={
                alt ||
                i18n("(screenshot {number}, {time})", {
                    number: String(shot.ordinal),
                    time: formatClock(shot.offsetMs),
                })
            }
            width={shot.width}
            height={shot.height}
            loading="lazy"
            className="my-2 aspect-video w-full max-w-80 rounded-md border bg-background object-contain"
            onError={() => {
                setFailed(true);
                onUnavailable?.(shot.id);
            }}
        />
    );
}

const MarkdownImage: NonNullable<Components["img"]> = ({ node, alt }) => {
    const screenshots = useContext(ScreenshotContext);
    const ordinal = node?.properties["data-summary-screenshot"];
    const shot = screenshots?.attached.find((item) => item.ordinal === ordinal);
    if (!screenshots || !shot)
        return <span className="text-muted-foreground">{alt}</span>;
    const url = recordingScreenshotUrl(
        screenshots.recordingId,
        shot.id,
        screenshots.view,
    );
    return (
        <SummaryScreenshotImage
            key={url}
            alt={alt}
            url={url}
            shot={shot}
            onUnavailable={screenshots.onUnavailable}
        />
    );
};

function containsImage(node: NonNullable<ExtraProps["node"]>): boolean {
    return (
        node.tagName === "img" ||
        node.children.some(
            (child) => child.type === "element" && containsImage(child),
        )
    );
}

export interface MarkdownProps {
    children: string;
    /** Render without block wrappers, for text inside an existing row. */
    inline?: boolean;
    className?: string;
    /** Confirmed names used to project stable summary speaker placeholders. */
    speakerAttributions?: SpeakerAttributions;
    /** Numeric correction for a summary that used one-based speaker labels. */
    speakerNumberOffset?: number;
    screenshots?: MarkdownScreenshots;
}

/**
 * Render model-authored Markdown.
 *
 * Raw HTML is dropped rather than parsed: this text comes back from a
 * language model, and there is no case where a summary needs to inject
 * markup. `react-markdown` builds React elements, so nothing here reaches
 * `dangerouslySetInnerHTML`.
 */
export function Markdown({
    children,
    inline,
    className,
    speakerAttributions,
    speakerNumberOffset = 0,
    screenshots,
}: MarkdownProps) {
    const Wrapper = inline ? "span" : "div";
    const components: Components = {
        ...(inline ? inlineComponents : blockComponents),
        img: MarkdownImage,
        a: ({ href, children: linkChildren, node }) => {
            const speaker = speakerLabelFromSummaryHref(href);
            const projectedSpeaker = speaker
                ? offsetSpeakerLabel(speaker, speakerNumberOffset)
                : null;
            const attribution = projectedSpeaker
                ? resolveSpeakerAttribution(
                      speakerAttributions,
                      projectedSpeaker,
                  )
                : undefined;
            const imageDescription = node && containsImage(node);
            if (attribution) {
                return (
                    <IntentLink
                        href={`/almanac/${attribution.personId}`}
                        className="text-primary underline underline-offset-2 hover:no-underline"
                    >
                        {imageDescription ? linkChildren : attribution.name}
                    </IntentLink>
                );
            }
            if (href?.startsWith("#")) {
                const projectedAnchor = projectedSpeaker
                    ? speakerAnchorId(projectedSpeaker)
                    : null;
                return (
                    <a
                        href={projectedAnchor ? `#${projectedAnchor}` : href}
                        className="text-primary underline underline-offset-2 hover:no-underline"
                    >
                        {projectedAnchor && !imageDescription
                            ? `Speaker ${projectedAnchor.slice("speaker-".length)}`
                            : linkChildren}
                    </a>
                );
            }
            return (
                <a
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-primary underline underline-offset-2 hover:no-underline break-words"
                >
                    {linkChildren}
                </a>
            );
        },
    };
    return (
        <Wrapper className={cn(inline && "min-w-0", className)}>
            <ScreenshotContext value={screenshots}>
                <ReactMarkdown
                    skipHtml
                    remarkPlugins={[summaryRemarkGfm, remarkSummary]}
                    components={components}
                >
                    {children}
                </ReactMarkdown>
            </ScreenshotContext>
        </Wrapper>
    );
}
