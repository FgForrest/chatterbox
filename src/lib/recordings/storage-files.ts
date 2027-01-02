import { StorageObjectMissingError } from "@/lib/storage/errors";
import type { StorageProvider } from "@/lib/storage/types";
import { getAudioMimeType } from "@/lib/utils";

/** Storage key for a document placed beside its recording audio. */
export function sidecarKey(
    audioPath: string,
    kind: "transcript" | "summary",
    source?: string,
): string {
    const slash = audioPath.lastIndexOf("/");
    const dir = slash === -1 ? "" : audioPath.slice(0, slash + 1);
    const base = audioPath.slice(slash + 1);
    const dot = base.lastIndexOf(".");
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const sourceSegment = source ? `.${sidecarSourceSegment(source)}` : "";
    return `${dir}${stem}${sourceSegment}.${kind}.md`;
}

function sidecarSourceSegment(source: string): string {
    if (source === "riffado") return "custom";
    return source.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "unknown";
}

/** Every file a recording may have when its audio is stored at `audioPath`. */
export function recordingFileKeys(audioPath: string): string[] {
    return [
        ...[undefined, "plaud", "riffado"].flatMap((source) =>
            (["transcript", "summary"] as const).map((kind) =>
                sidecarKey(audioPath, kind, source),
            ),
        ),
        audioPath,
    ];
}

/** Copy every present audio/sidecar file to another storage stem. Returns the keys copied. */
export async function copyExistingRecordingFiles(
    storage: StorageProvider,
    oldAudioPath: string,
    newAudioPath: string,
): Promise<string[]> {
    const destinations = recordingFileKeys(newAudioPath);
    const copied: string[] = [];

    for (const [index, source] of recordingFileKeys(oldAudioPath).entries()) {
        if (!(await storage.exists(source))) continue;
        const destination = destinations[index];
        if (storage.copyFile) {
            await storage.copyFile(source, destination);
        } else {
            const stream = await storage.downloadStream(source);
            await storage.uploadStream(
                destination,
                stream,
                source === oldAudioPath
                    ? getAudioMimeType(newAudioPath)
                    : "text/markdown; charset=utf-8",
            );
        }
        copied.push(source);
    }

    return copied;
}

/**
 * Remove files a recording no longer uses; one already gone counts as removed. Never throws, and
 * returns whether all are gone.
 */
export async function deleteOldRecordingFiles(
    storage: StorageProvider,
    sourceKeys: readonly string[],
    recordingId: string,
): Promise<boolean> {
    let removed = true;
    const deletions = await Promise.allSettled(
        sourceKeys.map((key) => storage.deleteFile(key)),
    );
    for (const deletion of deletions) {
        if (
            deletion.status === "rejected" &&
            !(deletion.reason instanceof StorageObjectMissingError)
        ) {
            removed = false;
            console.error(
                `Failed to remove an old storage file for recording ${recordingId}:`,
                deletion.reason,
            );
        }
    }
    return removed;
}
