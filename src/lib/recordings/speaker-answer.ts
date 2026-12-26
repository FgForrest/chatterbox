import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { recordings } from "@/db/schema";
import { refreshExistingRecordingSidecars } from "@/lib/export/document-sidecars";
import {
    changeTranscriptSpeaker,
    type SpeakerChangeArgs,
} from "@/lib/knowledge/speaker-changes";
import { notifyItemChanged } from "@/lib/sharing/notify";

/**
 * Write a person's answer about a speaker of a recording, and tell everyone
 * who reads it. The caller checked that the actor may see the recording;
 * whether they may change it is checked under its lock.
 */
export async function answerRecordingSpeaker({
    recordingId,
    origin,
    ...change
}: SpeakerChangeArgs & {
    recordingId: string;
    /** The tab that asked for it. */
    origin?: string;
}): Promise<void> {
    await changeTranscriptSpeaker(change);
    // Neither a thing added nor a suggestion taken back, which is never shown
    // outside the speaker panel, changes what anyone else reads.
    const { kind } = change.answer;
    if (kind === "entity" || kind === "reject") return;
    // `GET /api/v1/recordings` pages on `updatedAt`: without it a client
    // syncing incrementally would never learn the new name.
    await db
        .update(recordings)
        .set({ updatedAt: new Date() })
        .where(
            and(
                eq(recordings.id, recordingId),
                eq(recordings.userId, change.userId),
            ),
        );
    await refreshExistingRecordingSidecars(change.userId, recordingId);
    await notifyItemChanged(recordingId, origin);
}
