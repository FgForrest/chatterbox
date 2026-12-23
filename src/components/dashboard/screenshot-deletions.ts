"use client";

import { invalidateItemProcessing } from "@/lib/pipeline/item-processing-events";
import { recordingScreenshotUrl } from "@/lib/recordings/screenshot-metadata";
import { startWork } from "@/lib/work-in-progress";

const pending = new Map<string, ReturnType<typeof setTimeout>>();
export const SCREENSHOT_UNDO_MS = 5000;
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
    {
        onDeadline,
        onDeleted,
        onFailure,
    }: {
        onDeadline: () => void;
        onDeleted: () => void;
        onFailure: () => void;
    },
) {
    const url = recordingScreenshotUrl(recordingId, screenshotId);
    if (pending.has(url)) return;
    const deadline = Date.now() + SCREENSHOT_UNDO_MS;
    const endWork = startWork();
    const timer = setTimeout(async () => {
        onDeadline();
        let deleted = false;
        try {
            const response = await fetch(url, {
                method: "DELETE",
                signal: AbortSignal.timeout(30_000),
            });
            deleted = response.status === 204;
        } catch {}
        endWork();
        if (deleted) {
            // The entry stays, so the set still on screen cannot bring the deleted one back. The
            // server announces the new set to every tab, this one included.
            onDeleted();
            return;
        }
        invalidateItemProcessing(recordingId, "screenshots");
        onFailure();
        pending.delete(url);
        changed();
    }, SCREENSHOT_UNDO_MS);
    pending.set(url, timer);
    changed();
    return () => {
        if (pending.get(url) !== timer || Date.now() >= deadline) return;
        clearTimeout(timer);
        endWork();
        pending.delete(url);
        changed();
    };
}
