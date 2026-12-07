import type { CaptureResult } from "posthog-js";

const METADATA = [
    "distinct_id",
    "token",
    "$anon_distinct_id",
    "$device_id",
    "$session_id",
    "$window_id",
    "$pageview_id",
    "$prev_pageview_id",
    "$process_person_profile",
    "$is_identified",
    "$lib",
    "$lib_version",
    "$insert_id",
    "$time",
    "$event_type",
    "$browser",
    "$browser_version",
    "$browser_language",
    "$os",
    "$device_type",
    "$viewport_width",
    "$viewport_height",
    "$screen_width",
    "$screen_height",
    "$prev_pageview_duration",
    "$prev_pageview_max_scroll_percentage",
    "$exception_level",
];

const PAGE_PROPERTIES = [
    "$current_url",
    "$session_entry_url",
    "$pathname",
    "$prev_pageview_pathname",
];
const ERROR_TYPES = new Set([
    "Error",
    "TypeError",
    "RangeError",
    "ReferenceError",
    "SyntaxError",
    "URIError",
    "DOMException",
]);

function parseSameOriginUrl(value: unknown): URL | undefined {
    if (typeof value !== "string") return undefined;
    try {
        const url = new URL(value, window.location.origin);
        if (
            url.origin === window.location.origin &&
            /^https?:$/.test(url.protocol)
        )
            return url;
    } catch {
        return undefined;
    }
}

function safeFrames(exception: object) {
    const stack = "stacktrace" in exception ? exception.stacktrace : undefined;
    if (
        typeof stack !== "object" ||
        !stack ||
        !("frames" in stack) ||
        !Array.isArray(stack.frames)
    )
        return [];

    return stack.frames.slice(-20).flatMap((frame: unknown) => {
        if (typeof frame !== "object" || !frame || !("filename" in frame))
            return [];
        const url = parseSameOriginUrl(frame.filename);
        if (
            !url ||
            url.pathname.length > 256 ||
            !/^\/_next\/static\/[\w/.-]+\.js$/.test(url.pathname)
        )
            return [];
        return [
            {
                platform: "web:javascript",
                filename: `${url.origin}${url.pathname}`,
                lineno:
                    "lineno" in frame && typeof frame.lineno === "number"
                        ? frame.lineno
                        : undefined,
                colno:
                    "colno" in frame && typeof frame.colno === "number"
                        ? frame.colno
                        : undefined,
                chunk_id:
                    "chunk_id" in frame &&
                    typeof frame.chunk_id === "string" &&
                    /^[\da-f-]{36}$/i.test(frame.chunk_id)
                        ? frame.chunk_id
                        : undefined,
            },
        ];
    });
}

function safeExceptions(value: unknown) {
    if (!Array.isArray(value)) return [];
    return value.slice(-3).flatMap((exception: unknown) => {
        if (typeof exception !== "object" || !exception) return [];
        const type =
            "type" in exception &&
            typeof exception.type === "string" &&
            ERROR_TYPES.has(exception.type)
                ? exception.type
                : "Error";
        const frames = safeFrames(exception);
        return [
            {
                type,
                value: "Browser exception",
                stacktrace: frames.length ? { type: "raw", frames } : undefined,
            },
        ];
    });
}

/** Limit hosted browser analytics to known metadata and sanitized diagnostics. */
export function sanitizeAnalyticsEvent(
    event: CaptureResult | null,
): CaptureResult | null {
    if (
        !event ||
        event.event === "$snapshot" ||
        event.event === "$copy_autocapture"
    )
        return null;

    const properties: Record<string, unknown> = {};
    for (const key of METADATA) {
        const value: unknown = event.properties[key];
        if (typeof value === "string") properties[key] = value.slice(0, 256);
        else if (typeof value === "number" || typeof value === "boolean")
            properties[key] = value;
    }
    for (const key of PAGE_PROPERTIES) {
        const url = parseSameOriginUrl(event.properties[key]);
        if (!url || url.pathname.length > 512) continue;
        properties[key] = key.endsWith("url")
            ? `${url.origin}${url.pathname}`
            : url.pathname;
    }
    if (event.event === "$exception")
        properties.$exception_list = safeExceptions(
            event.properties.$exception_list,
        );
    if (
        event.event === "checkout_started" &&
        (event.properties.interval === "month" ||
            event.properties.interval === "year")
    )
        properties.interval = event.properties.interval;

    return {
        uuid: event.uuid,
        event: event.event,
        timestamp: event.timestamp,
        properties,
    };
}
