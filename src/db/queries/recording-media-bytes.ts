import { type SQLWrapper, sql } from "drizzle-orm";
import { recordingScreenshots, recordings } from "@/db/schema";

/** Bytes of a live recording and its attached screenshots, correlated to its owner. */
export function recordingMediaBytes(
    recording: {
        id: SQLWrapper;
        userId: SQLWrapper;
        filesize: SQLWrapper;
    } = recordings,
) {
    return sql<number>`${recording.filesize}::bigint + coalesce((
        select sum(${recordingScreenshots.byteSize})
        from ${recordingScreenshots}
        where ${recordingScreenshots.recordingId} = ${recording.id}
          and ${recordingScreenshots.userId} = ${recording.userId}
          and ${recordingScreenshots.state} = 'attached'
    ), 0)`.mapWith(Number);
}
