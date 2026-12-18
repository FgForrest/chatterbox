"use client";

import { type ComponentProps, useSyncExternalStore } from "react";
import {
    screenshotImageFailed,
    screenshotImageGeneration,
    subscribeScreenshotImages,
} from "@/components/dashboard/screenshot-image-retries";

/** A screenshot's original at `url`, loaded again together with its other copies when one fails. */
export function ScreenshotImage({
    url,
    alt,
    ...props
}: Omit<ComponentProps<"img">, "src" | "onError"> & {
    url: string;
    alt: string;
}) {
    const generation = useSyncExternalStore(
        subscribeScreenshotImages,
        () => screenshotImageGeneration(url),
        () => 0,
    );
    return (
        // biome-ignore lint/performance/noImgElement: authenticated originals use the recording route
        <img
            key={generation}
            src={url}
            alt={alt}
            {...props}
            onError={() => screenshotImageFailed(url, generation)}
        />
    );
}
