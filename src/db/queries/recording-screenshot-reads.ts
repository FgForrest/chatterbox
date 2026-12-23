import { and, asc, eq, isNull, type SQL, sql } from "drizzle-orm";
import { db } from "@/db";
import { recordingItemJoin } from "@/db/items";
import { chatterItems, recordingScreenshots, recordings } from "@/db/schema";
import type {
    RecordingScreenshot,
    ScreenshotFile,
} from "@/lib/recordings/screenshot-metadata";

export const liveScreenshotRecordingItem = and(
    recordingItemJoin,
    eq(chatterItems.userId, recordings.userId),
    eq(chatterItems.kind, "audio"),
    isNull(chatterItems.deletedAt),
);

const screenshotRecording = and(
    eq(recordingScreenshots.recordingId, recordings.id),
    eq(recordingScreenshots.userId, recordings.userId),
);

/** Read the compact attached image list using the enclosing recording read scope. */
export async function listRecordingScreenshots(
    executor: Pick<typeof db, "select">,
    scope: SQL | undefined,
): Promise<RecordingScreenshot[]> {
    const files = await listScreenshotFiles(executor, scope);
    return files.map(({ id, ordinal, offsetMs, width, height }) => ({
        id,
        ordinal,
        offsetMs,
        width,
        height,
    }));
}

/** Read the attached images as an export writes them, using the enclosing recording read scope. */
export async function listScreenshotFiles(
    executor: Pick<typeof db, "select">,
    scope: SQL | undefined,
): Promise<ScreenshotFile[]> {
    const rows = await executor
        .select({
            id: recordingScreenshots.id,
            ordinal: recordingScreenshots.ordinal,
            offsetMs: recordingScreenshots.offsetMs,
            width: recordingScreenshots.width,
            height: recordingScreenshots.height,
            mimeType: recordingScreenshots.mimeType,
            byteSize: recordingScreenshots.byteSize,
            contentDigest: recordingScreenshots.contentDigest,
            storageKey: recordingScreenshots.storageKey,
        })
        .from(recordingScreenshots)
        .innerJoin(recordings, screenshotRecording)
        .innerJoin(chatterItems, liveScreenshotRecordingItem)
        .where(
            and(
                scope ?? sql`false`,
                isNull(recordings.deletedAt),
                eq(recordingScreenshots.state, "attached"),
            ),
        )
        .orderBy(
            asc(recordingScreenshots.offsetMs),
            asc(recordingScreenshots.ordinal),
        );
    return rows.flatMap((row) =>
        row.ordinal === null ? [] : [{ ...row, ordinal: row.ordinal }],
    );
}

/** Read one attached image using the enclosing recording read scope. */
export async function findRecordingScreenshot(
    scope: SQL | undefined,
    identity: { id: string } | { ordinal: number },
    executor: Pick<typeof db, "select"> = db,
) {
    const [row] = await executor
        .select({ shot: recordingScreenshots, cutAt: recordings.cutAt })
        .from(recordingScreenshots)
        .innerJoin(recordings, screenshotRecording)
        .innerJoin(chatterItems, liveScreenshotRecordingItem)
        .where(
            and(
                scope ?? sql`false`,
                isNull(recordings.deletedAt),
                eq(recordingScreenshots.state, "attached"),
                "id" in identity
                    ? eq(recordingScreenshots.id, identity.id)
                    : eq(recordingScreenshots.ordinal, identity.ordinal),
            ),
        );
    return row ?? null;
}

/** Match the attached image and its recording revision across a storage read. */
export function sameRecordingScreenshot(
    previous: NonNullable<Awaited<ReturnType<typeof findRecordingScreenshot>>>,
    current: Awaited<ReturnType<typeof findRecordingScreenshot>>,
) {
    return (
        current !== null &&
        previous.cutAt?.getTime() === current.cutAt?.getTime() &&
        previous.shot.id === current.shot.id &&
        previous.shot.userId === current.shot.userId &&
        previous.shot.storageKey === current.shot.storageKey &&
        previous.shot.ordinal === current.shot.ordinal &&
        previous.shot.offsetMs === current.shot.offsetMs
    );
}
