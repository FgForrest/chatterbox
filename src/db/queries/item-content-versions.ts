import { createHash } from "node:crypto";
import {
    and,
    count,
    eq,
    inArray,
    isNotNull,
    isNull,
    or,
    type SQL,
    sql,
} from "drizzle-orm";
import { db } from "@/db";
import {
    aiEnhancements,
    chatterItems,
    knowledgeEntities,
    people,
    recordingTaskRejections,
    recordingTasks,
    summaryRemarks,
    taskMentions,
    taskUpdateProposals,
    transcriptCorrections,
    transcriptions,
    transcriptSpeakers,
} from "@/db/schema";
import { orgOwnedCondition } from "@/lib/knowledge/org-people";

/** Read the same title marker for the dashboard and the processing projection. */
export function itemTitleVersion() {
    return sql<string>`md5(${chatterItems.title}::text)`;
}

/** Select summary IDs and revisions for each item's search version. */
export const summarySearchVersionColumns = {
    itemId: aiEnhancements.itemId,
    id: aiEnhancements.id,
    revision: aiEnhancements.revision,
};

/** Group stored summary content markers by item in stable order. */
export function summarySearchVersions(
    rows: readonly { itemId: string; id: string; revision: number }[],
): Map<string, string[]> {
    const versions = new Map<string, string[]>();
    for (const { itemId, id, revision } of rows) {
        const itemVersions = versions.get(itemId) ?? [];
        itemVersions.push(`${id}:${revision}`);
        versions.set(itemId, itemVersions);
    }
    for (const itemVersions of versions.values()) itemVersions.sort();
    return versions;
}

/**
 * Fingerprint what server search reads for one recording: its transcript
 * revisions, corrected read texts and summary versions. A dashboard refresh
 * restarts an open search only when this changes.
 */
export function audioSearchVersion(
    variants:
        | readonly {
              version: { transcriptionId: string; revision: number };
              readText?: string;
          }[]
        | undefined,
    summaries: readonly string[] | undefined,
): string {
    const hash = createHash("sha256");
    hash.update(JSON.stringify(summaries ?? []));
    for (const { version, readText } of [...(variants ?? [])].sort(
        (left, right) =>
            left.version.transcriptionId.localeCompare(
                right.version.transcriptionId,
            ),
    )) {
        hash.update(JSON.stringify([version, readText?.length]));
        if (readText !== undefined) hash.update(readText);
    }
    return hash.digest("base64url");
}

/** Read the stored topics marker without decrypting the topics. */
export function transcriptTopicsVersion() {
    return sql<string | null>`md5(${transcriptions.topics}::text)`;
}

/** Identify the text revision and persisted topics rendered by the dashboard. */
export function transcriptPartVersion(
    id: string,
    revision: number,
    topics: string | null,
) {
    return createHash("sha256")
        .update(JSON.stringify([id, revision, topics]))
        .digest("hex");
}

/** Version of the remarks on the current owner-scoped summary. */
export function summaryRemarksVersion() {
    return sql<string>`(
        select md5(coalesce(string_agg(concat_ws(':', ${summaryRemarks.id}, ${summaryRemarks.createdAt}), ',' order by ${summaryRemarks.id}), ''))
        from ${summaryRemarks}
        where ${summaryRemarks.itemId} = ${aiEnhancements.itemId}
          and ${summaryRemarks.userId} = ${aiEnhancements.userId}
    )`;
}

/** Fingerprint the item's own task rows without reading their text or other items' tasks. */
export function itemTaskRowsVersion(isOwner: boolean, view: SQL) {
    return sql<string>`(
        select md5(coalesce(string_agg(v, ',' order by v), ''))
        from (
            select concat_ws(':', 'task', ${recordingTasks.id}, ${recordingTasks.version}, ${recordingTasks.updatedAt}) as v
            from ${recordingTasks}
            where ${recordingTasks.itemId} = ${chatterItems.id}
              and ${recordingTasks.userId} = ${chatterItems.userId}
              and (${isOwner} or ${recordingTasks.status} <> 'proposed')
            union all
            select concat_ws(':', 'mention', ${taskMentions.id}, ${taskMentions.updatedAt})
            from ${taskMentions}
            where ${taskMentions.itemId} = ${chatterItems.id}
              and ${taskMentions.userId} = ${chatterItems.userId}
              and ${taskMentions.view} = ${view}
              and (${taskMentions.matchDecision} = 'accepted' or (${isOwner} and ${taskMentions.matchDecision} = 'suggested'))
            union all
            select concat_ws(':', 'proposal', ${taskUpdateProposals.id}, ${taskUpdateProposals.version}, ${taskUpdateProposals.updatedAt})
            from ${taskUpdateProposals}
            where ${isOwner}
              and ${taskUpdateProposals.itemId} = ${chatterItems.id}
              and ${taskUpdateProposals.userId} = ${chatterItems.userId}
              and (${taskUpdateProposals.state} = 'awaiting_source_review' or
                   (${taskUpdateProposals.state} = 'obsolete' and
                    ${taskUpdateProposals.obsoleteReason} = 'earlier_statement' and
                    ${taskUpdateProposals.decidedByUserId} is null))
            union all
            select concat_ws(':', 'rejection', ${recordingTaskRejections.id})
            from ${recordingTaskRejections}
            where ${recordingTaskRejections.itemId} = ${chatterItems.id}
              and ${recordingTaskRejections.userId} = ${chatterItems.userId}
        ) task_rows
    )`;
}

/** Fingerprint the visible corrections associated with a transcript revision. */
export function transcriptCorrectionVersion(
    id: string,
    revision: number,
    corrections?: { fingerprint: string },
) {
    return createHash("sha256")
        .update(JSON.stringify([id, revision, corrections?.fingerprint]))
        .digest("hex");
}

/** Read correction markers for already authorized transcript IDs. */
export async function loadTranscriptCorrectionVersions(
    ownerUserId: string,
    transcriptIds: string[],
    shared: boolean,
    orgUserId: string | null,
    executor: Pick<typeof db, "select"> = db,
) {
    if (transcriptIds.length === 0) return [];
    const scopes =
        shared && orgUserId
            ? [orgUserId]
            : [ownerUserId, ...(orgUserId ? [orgUserId] : [])];
    return executor
        .select({
            id: transcriptCorrections.transcriptionId,
            fingerprint: sql<string>`md5(string_agg(
                concat_ws(':', ${transcriptCorrections.id}, ${transcriptCorrections.updatedAt},
                    ${people.id} is not null or ${knowledgeEntities.id} is not null),
                ',' order by ${transcriptCorrections.id}
            ))`,
        })
        .from(transcriptCorrections)
        .leftJoin(
            people,
            and(
                eq(people.id, transcriptCorrections.targetPersonId),
                inArray(people.userId, scopes),
                isNull(people.mergedIntoId),
                isNull(transcriptCorrections.replacement),
            ),
        )
        .leftJoin(
            knowledgeEntities,
            and(
                eq(knowledgeEntities.id, transcriptCorrections.targetEntityId),
                inArray(knowledgeEntities.userId, scopes),
                isNull(knowledgeEntities.mergedIntoId),
                isNull(transcriptCorrections.replacement),
            ),
        )
        .where(
            and(
                inArray(transcriptCorrections.transcriptionId, transcriptIds),
                shared
                    ? orgOwnedCondition(transcriptCorrections.userId)
                    : eq(transcriptCorrections.userId, ownerUserId),
            ),
        )
        .groupBy(transcriptCorrections.transcriptionId);
}

/** Count and newest change among the item's visible rows, grouped by transcript. */
export async function loadTranscriptOverlayVersions(
    ownerUserId: string,
    transcriptIds: string[],
    shared: boolean,
    canSeeSuggestions: boolean,
    orgUserId: string | null,
) {
    if (transcriptIds.length === 0) return { corrections: [], speakers: [] };
    const [corrections, speakers] = await Promise.all([
        loadTranscriptCorrectionVersions(
            ownerUserId,
            transcriptIds,
            shared,
            orgUserId,
        ),
        db
            .select({
                id: transcriptSpeakers.transcriptionId,
                count: count(),
                updatedAt: sql<
                    string | null
                >`max(${transcriptSpeakers.updatedAt})::text`,
            })
            .from(transcriptSpeakers)
            .leftJoin(
                people,
                and(
                    eq(people.id, transcriptSpeakers.personId),
                    orgOwnedCondition(people.userId),
                ),
            )
            .where(
                and(
                    eq(transcriptSpeakers.userId, ownerUserId),
                    inArray(transcriptSpeakers.transcriptionId, transcriptIds),
                    shared
                        ? or(
                              isNull(transcriptSpeakers.personId),
                              isNotNull(people.id),
                          )
                        : undefined,
                    shared && !canSeeSuggestions
                        ? eq(transcriptSpeakers.status, "confirmed")
                        : undefined,
                ),
            )
            .groupBy(transcriptSpeakers.transcriptionId),
    ]);
    return { corrections, speakers };
}
