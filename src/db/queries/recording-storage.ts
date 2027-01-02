import { and, eq, isNull, ne } from "drizzle-orm";
import type { db } from "@/db";
import { recordings } from "@/db/schema";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Where the files of a locked recording may be: at its path and, while a move
 * to the name reserved for it is not finished, at that name too.
 */
export async function recordingAudioPathsInTx(
    tx: Tx,
    recording: {
        id: string;
        userId: string;
        storagePath: string;
        storageFilename: string | null;
    },
): Promise<string[]> {
    const { id, userId, storagePath, storageFilename } = recording;
    const reserved = `${userId}/${storageFilename}`;
    if (!storageFilename || reserved === storagePath) return [storagePath];
    const [holder] = await tx
        .select({ id: recordings.id })
        .from(recordings)
        .where(
            and(
                eq(recordings.userId, userId),
                eq(recordings.storagePath, reserved),
                ne(recordings.id, id),
                isNull(recordings.deletedAt),
            ),
        )
        .limit(1);
    return holder ? [storagePath] : [storagePath, reserved];
}
