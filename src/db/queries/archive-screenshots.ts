import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { recordingItemJoin } from "@/db/items";
import { chatterItems, recordingScreenshots, recordings } from "@/db/schema";
import {
    type ArchiveScope,
    archivedRecordingCondition,
} from "@/lib/export/archive-scope";

export interface ArchivedScreenshot {
    id: string;
    ordinal: number;
    offsetMs: number;
    capturedAt: string;
    width: number;
    height: number;
    mimeType: "image/jpeg" | "image/webp";
    byteSize: number;
    storageKey: string;
}

/** Select attached screenshot metadata in the same snapshot as its recording. */
export function archiveScreenshotProjection() {
    return sql<ArchivedScreenshot[]>`coalesce((
        select jsonb_agg(jsonb_build_object(
            'id', ${recordingScreenshots.id}, 'ordinal', ${recordingScreenshots.ordinal},
            'offsetMs', ${recordingScreenshots.offsetMs}, 'capturedAt', ${recordingScreenshots.capturedAt},
            'width', ${recordingScreenshots.width}, 'height', ${recordingScreenshots.height},
            'mimeType', ${recordingScreenshots.mimeType}, 'byteSize', ${recordingScreenshots.byteSize},
            'storageKey', ${recordingScreenshots.storageKey}
        ) order by ${recordingScreenshots.ordinal})
        from ${recordingScreenshots}
        where ${recordingScreenshots.recordingId} = ${recordings.id}
          and ${recordingScreenshots.userId} = ${recordings.userId}
          and ${recordingScreenshots.state} = 'attached'
          and ${chatterItems.deletedAt} is null
    ), '[]'::jsonb)`;
}

/** Check both archive scope and the recorded revision before egress. */
export async function archiveScreenshotIsCurrent(
    scope: ArchiveScope,
    recording: {
        id: string;
        userId: string;
        duration: number;
        cutAt: string | null;
    },
    shot: ArchivedScreenshot,
): Promise<boolean> {
    const [current] = await db
        .select({ id: recordingScreenshots.id })
        .from(recordingScreenshots)
        .innerJoin(
            recordings,
            and(
                eq(recordings.id, recordingScreenshots.recordingId),
                eq(recordings.userId, recordingScreenshots.userId),
            ),
        )
        .innerJoin(chatterItems, recordingItemJoin)
        .where(
            and(
                archivedRecordingCondition(scope),
                isNull(chatterItems.deletedAt),
                eq(recordings.id, recording.id),
                eq(recordings.userId, recording.userId),
                eq(recordings.duration, recording.duration),
                sql`${recordings.cutAt} is not distinct from ${recording.cutAt}::timestamp`,
                eq(recordingScreenshots.state, "attached"),
                eq(recordingScreenshots.id, shot.id),
                eq(recordingScreenshots.storageKey, shot.storageKey),
                eq(recordingScreenshots.ordinal, shot.ordinal),
                eq(recordingScreenshots.offsetMs, shot.offsetMs),
            ),
        )
        .limit(1);
    return current !== undefined;
}
