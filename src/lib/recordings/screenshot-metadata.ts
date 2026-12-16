import { type RecordingView, withRecordingView } from "@/lib/sharing/view";

export interface RecordingScreenshot {
    id: string;
    ordinal: number;
    offsetMs: number;
    width: number;
    height: number;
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
