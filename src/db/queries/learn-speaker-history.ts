import {
    and,
    countDistinct,
    eq,
    gte,
    isNotNull,
    isNull,
    lt,
    ne,
} from "drizzle-orm";
import { db } from "@/db";
import { recordings, transcriptions, transcriptSpeakers } from "@/db/schema";
import { sharedRecordingCondition } from "@/lib/sharing/shared";

const HISTORY_MS = 30 * 24 * 60 * 60 * 1000;

/** Counts distinct recordings in the owner's 30-day history, limited to published sources in the Organization view. */
export async function recentLearnSpeakers(
    ownerUserId: string,
    itemId: string,
    cutoff: Date,
    organizationUserId?: string,
    executor: Pick<typeof db, "select"> = db,
): Promise<Map<string, number>> {
    const rows = await executor
        .select({
            personId: transcriptSpeakers.personId,
            count: countDistinct(recordings.id),
        })
        .from(recordings)
        .innerJoin(
            transcriptions,
            and(
                eq(transcriptions.recordingId, recordings.id),
                eq(transcriptions.userId, ownerUserId),
            ),
        )
        .innerJoin(
            transcriptSpeakers,
            and(
                eq(transcriptSpeakers.transcriptionId, transcriptions.id),
                eq(transcriptSpeakers.userId, ownerUserId),
            ),
        )
        .where(
            and(
                eq(recordings.userId, ownerUserId),
                ne(recordings.id, itemId),
                isNull(recordings.deletedAt),
                organizationUserId
                    ? sharedRecordingCondition(organizationUserId)
                    : undefined,
                gte(
                    recordings.endTime,
                    new Date(cutoff.getTime() - HISTORY_MS),
                ),
                lt(recordings.endTime, cutoff),
                eq(transcriptSpeakers.status, "confirmed"),
                eq(transcriptSpeakers.markedUnknown, false),
                isNotNull(transcriptSpeakers.personId),
                lt(transcriptSpeakers.updatedAt, cutoff),
            ),
        )
        .groupBy(transcriptSpeakers.personId);
    return new Map(
        rows.flatMap(({ personId, count }) =>
            personId ? [[personId, count]] : [],
        ),
    );
}
