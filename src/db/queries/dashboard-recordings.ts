import {
    and,
    desc,
    eq,
    inArray,
    isNotNull,
    isNull,
    type SQL,
    sql,
} from "drizzle-orm";
import { db } from "@/db";
import { recordingItemJoin } from "@/db/items";
import { recordingHasAgenda } from "@/db/queries/agenda-presence";
import { itemTitleVersion } from "@/db/queries/item-content-versions";
import {
    aiEnhancements,
    chatterItems,
    knowledgeEntities,
    people,
    recordingScreenshots,
    recordings,
    transcriptCorrections,
    transcriptions,
    users,
} from "@/db/schema";
import {
    orgOwnedCondition,
    recordingSharedCondition,
} from "@/lib/knowledge/org-people";
import type { RecordingView } from "@/lib/sharing/view";
import { TRANSCRIPT_SOURCE_ORDER } from "@/lib/transcription/preferred-source";

const matchingTranscript = and(
    eq(transcriptions.recordingId, recordings.id),
    eq(transcriptions.userId, recordings.userId),
);
const matchingSummary = and(
    eq(aiEnhancements.itemId, recordings.id),
    eq(aiEnhancements.userId, recordings.userId),
    isNotNull(aiEnhancements.summary),
);

function correctionSearchVersion(
    view: RecordingView,
    orgUserId: string | null,
) {
    if (view === "received") return sql`null`;
    let shared = sql`false`;
    if (view === "org") shared = sql`true`;
    else if (orgUserId) shared = recordingSharedCondition(recordings.id);

    const correctionOwner = sql`case when ${shared}
        then ${orgOwnedCondition(transcriptCorrections.userId)}
        else ${eq(transcriptCorrections.userId, recordings.userId)} end`;
    const targetVisible = (
        userId: typeof people.userId | typeof knowledgeEntities.userId,
    ) =>
        sql`(${userId} = ${orgUserId} or (not (${shared}) and ${userId} = ${recordings.userId}))`;
    return sql`(
        select jsonb_agg(jsonb_build_array(
            ${transcriptCorrections.id}, ${transcriptCorrections.updatedAt},
            ${people.id} is not null or ${knowledgeEntities.id} is not null
        ) order by ${transcriptCorrections.id})
        from ${transcriptCorrections}
        left join ${people} on ${people.id} = ${transcriptCorrections.targetPersonId}
          and ${people.mergedIntoId} is null and ${targetVisible(people.userId)}
          and ${transcriptCorrections.replacement} is null
        left join ${knowledgeEntities} on ${knowledgeEntities.id} = ${transcriptCorrections.targetEntityId}
          and ${knowledgeEntities.mergedIntoId} is null and ${targetVisible(knowledgeEntities.userId)}
          and ${transcriptCorrections.replacement} is null
        where ${transcriptCorrections.transcriptionId} = ${transcriptions.id}
          and ${correctionOwner}
    )`;
}

function recordingSearchVersion(view: RecordingView, orgUserId: string | null) {
    // Mirrors item search's reads: every transcript source, and summary rows without a reap check.
    return sql<string>`md5(jsonb_build_array(
        (select jsonb_agg(jsonb_build_array(
            ${transcriptions.id}, ${transcriptions.revision}, ${correctionSearchVersion(view, orgUserId)}
        ) order by ${transcriptions.id})
         from ${transcriptions}
         where ${matchingTranscript} and ${chatterItems.contentReapedAt} is null),
        (select jsonb_agg(jsonb_build_array(${aiEnhancements.id}, ${aiEnhancements.revision})
            order by ${aiEnhancements.id})
         from ${aiEnhancements} where ${matchingSummary})
    )::text)`;
}

/** List metadata for a caller-filtered recording library. */
export function listDashboardRecordingRows(
    visibility: SQL,
    view: RecordingView,
    orgUserId: string | null,
    viewerId: string,
) {
    return db
        .select({
            id: recordings.id,
            hasAgenda: recordingHasAgenda(),
            userId: recordings.userId,
            filename: chatterItems.title,
            titleVersion: itemTitleVersion(),
            duration: recordings.duration,
            startTime: chatterItems.occurredAt,
            filesize: recordings.filesize,
            deviceSn: recordings.deviceSn,
            audioMd5: recordings.fileMd5,
            audioDownloadedAt: recordings.downloadedAt,
            audioReapedAt: recordings.audioReapedAt,
            cutAt: recordings.cutAt,
            transcriptReapedAt: chatterItems.contentReapedAt,
            summaryReapedAt: chatterItems.summaryReapedAt,
            ...(view === "private"
                ? {}
                : { ownerName: users.name, ownerEmail: users.email }),
            hasScreenshots: sql<boolean>`${eq(recordings.userId, viewerId)} and exists (
                select 1 from ${recordingScreenshots}
                where ${recordingScreenshots.recordingId} = ${recordings.id}
                  and ${eq(recordingScreenshots.userId, viewerId)}
                  and ${eq(recordingScreenshots.state, "attached")}
            )`,
            hasTranscript: sql<boolean>`${chatterItems.contentReapedAt} is null and exists (
                select 1 from ${transcriptions}
                where ${matchingTranscript}
                  and ${inArray(transcriptions.source, TRANSCRIPT_SOURCE_ORDER)}
            )`,
            // Reaping deletes the summary rows and a new summary clears summaryReapedAt in the same transaction.
            hasSummary: sql<boolean>`exists (select 1 from ${aiEnhancements} where ${matchingSummary})`,
            searchContentVersion: recordingSearchVersion(view, orgUserId),
        })
        .from(recordings)
        .innerJoin(chatterItems, recordingItemJoin)
        .innerJoin(users, eq(users.id, recordings.userId))
        .where(and(isNull(recordings.deletedAt), visibility))
        .orderBy(desc(chatterItems.occurredAt));
}
