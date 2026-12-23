import { type RecordingView, withRecordingView } from "@/lib/sharing/view";

export interface RecordingScreenshot {
    id: string;
    ordinal: number;
    offsetMs: number;
    width: number;
    height: number;
}

/** What an export needs to know of an attached original. */
export interface ScreenshotFile extends RecordingScreenshot {
    mimeType: "image/jpeg" | "image/webp";
    byteSize: number;
    contentDigest: string;
    storageKey: string;
}

/** Where backups and folder exports keep an original, below its recording's directory. */
export function screenshotFilePath({
    ordinal,
    offsetMs,
    mimeType,
}: Pick<ScreenshotFile, "ordinal" | "offsetMs" | "mimeType">): string {
    const pad = (value: number) => String(value).padStart(2, "0");
    const seconds = Math.floor(offsetMs / 1000);
    const time = `${pad(Math.floor(seconds / 60))}m${pad(seconds % 60)}s`;
    const extension = mimeType === "image/webp" ? "webp" : "jpg";
    return `screenshots/${pad(ordinal)}-${time}.${extension}`;
}

/** URL for an original in the current recording view. */
export function recordingScreenshotUrl(
    recordingId: string,
    screenshotId: string,
    view: RecordingView = "private",
    download = false,
) {
    const path = `/api/recordings/${encodeURIComponent(recordingId)}/screenshots/${encodeURIComponent(screenshotId)}`;
    const url =
        view === "private"
            ? `${path}?view=private`
            : withRecordingView(path, view);
    return download ? `${url}&download=1` : url;
}
