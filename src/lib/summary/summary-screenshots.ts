import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { listScreenshotFiles } from "@/db/queries/recording-screenshot-reads";
import { recordings } from "@/db/schema";
import { readStoredScreenshot } from "@/lib/recording-sessions/screenshot-storage";
import type { ScreenshotFile } from "@/lib/recordings/screenshot-metadata";
import {
    pickSummaryScreenshots,
    type SummaryPicture,
} from "./screenshot-prompt";

/** The recording's attached pictures; the caller has authorized the recording. */
export function listSummaryScreenshots(
    recordingId: string,
    ownerUserId: string,
): Promise<ScreenshotFile[]> {
    return listScreenshotFiles(
        db,
        and(eq(recordings.id, recordingId), eq(recordings.userId, ownerUserId)),
    );
}

const READ_TIMEOUT_MS = 60_000;

/** Read the pictures for one request; one that cannot be read is left out. */
export async function readSummaryPictures(
    ownerUserId: string,
    screenshots: readonly ScreenshotFile[],
): Promise<SummaryPicture[]> {
    const pictures: SummaryPicture[] = [];
    const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
    for (const shot of pickSummaryScreenshots(screenshots)) {
        try {
            const bytes = await readStoredScreenshot(
                { ...shot, userId: ownerUserId },
                signal,
            );
            pictures.push({
                ordinal: shot.ordinal,
                offsetMs: shot.offsetMs,
                dataUrl: `data:${shot.mimeType};base64,${bytes.toString("base64")}`,
            });
        } catch {
            console.warn(
                `[summary] screenshot ${shot.id} could not be read; the model does not get it`,
            );
        }
    }
    return pictures;
}
