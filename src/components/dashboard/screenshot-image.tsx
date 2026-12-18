"use client";

import { type ComponentProps, useState, useSyncExternalStore } from "react";
import {
    screenshotImageFailed,
    screenshotImageGeneration,
    subscribeScreenshotImages,
} from "@/components/dashboard/screenshot-image-retries";

/**
 * A screenshot's original at `url`. When one fails, all copies that have not loaded load again
 * together.
 */
export function ScreenshotImage({
    url,
    alt,
    ...props
}: Omit<ComponentProps<"img">, "src" | "onLoad" | "onError"> & {
    url: string;
    alt: string;
}) {
    const generation = useSyncExternalStore(
        subscribeScreenshotImages,
        () => screenshotImageGeneration(url),
        () => 0,
    );
    const [loaded, setLoaded] = useState<{ url: string; generation: number }>();
    const shown = loaded?.url === url ? loaded.generation : generation;
    return (
        // biome-ignore lint/performance/noImgElement: authenticated originals use the recording route
        <img
            key={shown}
            src={url}
            alt={alt}
            {...props}
            onLoad={() => setLoaded({ url, generation: shown })}
            onError={() => screenshotImageFailed(url, shown)}
        />
    );
}
