"use client";

import { invalidateItemProcessing } from "@/lib/pipeline/item-processing-events";
import { recordingScreenshotUrl } from "@/lib/recordings/screenshot-metadata";

const pending = new Map<string, ReturnType<typeof setTimeout>>();
const subscribers = new Set<() => void>();
let revision = 0;

function changed() {
    revision++;
    for (const listener of subscribers) listener();
}

export function subscribeScreenshotDeletions(listener: () => void) {
    subscribers.add(listener);
    return () => {
        subscribers.delete(listener);
    };
}

export function screenshotDeletionRevision() {
    return revision;
}

export function screenshotIsPending(recordingId: string, screenshotId: string) {
    return pending.has(recordingScreenshotUrl(recordingId, screenshotId));
}

/** Hide the selected target until its undo deadline, then submit it once. */
export function queueScreenshotDelete(
    recordingId: string,
    screenshotId: string,
    failed: () => void,
) {
    const url = recordingScreenshotUrl(recordingId, screenshotId);
    if (pending.has(url)) return;
    const deadline = Date.now() + 5000;
    const timer = setTimeout(async () => {
        try {
            const response = await fetch(url, {
                method: "DELETE",
                signal: AbortSignal.timeout(30_000),
            });
            if (response.status !== 204) failed();
        } catch {
            failed();
        } finally {
            invalidateItemProcessing(recordingId, "screenshots");
            pending.delete(url);
            changed();
        }
    }, 5000);
    pending.set(url, timer);
    changed();
    return () => {
        if (pending.get(url) !== timer || Date.now() >= deadline) return;
        clearTimeout(timer);
        invalidateItemProcessing(recordingId, "screenshots");
        pending.delete(url);
        changed();
    };
}
