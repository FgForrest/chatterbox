import { createHash } from "node:crypto";
import {
    type ScreenshotFile,
    screenshotFilePath,
} from "@/lib/recordings/screenshot-metadata";

/**
 * The version of an exported screenshot. It covers the path as well as the
 * image: a cut changes only the time the path carries, and an unchanged
 * version would leave the file planned as written at a path it is not at.
 */
export function screenshotVersion(
    shot: Pick<
        ScreenshotFile,
        "contentDigest" | "ordinal" | "offsetMs" | "mimeType"
    >,
): string {
    return createHash("sha256")
        .update(`${shot.contentDigest}:${screenshotFilePath(shot)}`)
        .digest("hex");
}
