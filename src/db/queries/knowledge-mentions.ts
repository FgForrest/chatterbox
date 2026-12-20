import { type SQL, sql } from "drizzle-orm";
import { db } from "@/db";
import {
    chatterItems,
    knowledgeFactEvidence,
    knowledgeFacts,
    mailParticipants,
    transcriptCorrections,
    transcriptions,
    transcriptSpeakers,
} from "@/db/schema";

/** The recordings and mails that name one person or thing. */
export interface KnowledgeMentions {
    recordings: number;
    mails: number;
    /** When the newest of them was held or sent, as an ISO time. */
    lastAt: string;
}

/** Which items and knowledge a count may draw on. */
export interface KnowledgeMentionsInput {
    /** The people and things to count. */
    ids: readonly string[];
    /** The caller's condition over `chatter_items`. */
    readable: SQL;
    /** Over `chatter_items`: the item is shared with the Organization. */
    shared: SQL;
    orgUserId: string | null;
    /** The person counting; null for a service. */
    viewerUserId: string | null;
    /** The knowledge scopes the caller reads: no fact of another one counts. */
    scopes: readonly string[];
    /** People's mail addresses, by `participantAddressHash`. */
    addresses: readonly { personId: string; hash: string }[];
    /** Address hashes a link to a person must not show in. */
    hiddenAddresses: readonly string[];
}

/**
 * How many readable items name each person or thing, by its id: confirmed
 * speakers, corrections, supported evidence and mail participants, every item
 * once. A shared recording counts the Organization's corrections, a private one
 * the viewer's own, and one a person received none: the received view does not
 * say what its owner's corrections point at.
 */
export async function countKnowledgeMentions(
    input: KnowledgeMentionsInput,
): Promise<Map<string, KnowledgeMentions>> {
    if (input.ids.length === 0) return new Map();
    const known = sql.param(input.addresses.map((row) => row.personId));
    const hashes = sql.param(input.addresses.map((row) => row.hash));
    const evidenceOf = (person: SQL, entity: SQL) => sql`
        select coalesce(${person}, ${entity}), items.id
        from items
        join ${knowledgeFactEvidence} on ${knowledgeFactEvidence.itemId} = items.id
        join ${knowledgeFacts} on ${knowledgeFacts.id} = ${knowledgeFactEvidence.factId}
         and ${knowledgeFacts.userId} = ${knowledgeFactEvidence.userId}
        where ${knowledgeFactEvidence.status} = 'supported'
          and ${knowledgeFacts.userId} = any(${sql.param([...input.scopes])}::text[])`;
    const rows = await db.execute<{
        id: string;
        recordings: number;
        mails: number;
        last_at: string;
    }>(sql`
        with items as (
            select ${chatterItems.id}, ${chatterItems.userId} as owner_id,
                   ${chatterItems.kind}, ${chatterItems.occurredAt} as at,
                   case when ${input.shared} then ${input.orgUserId}::text
                        when ${chatterItems.userId} = ${input.viewerUserId}::text
                        then ${chatterItems.userId} end as corrected_by
            from ${chatterItems}
            where ${input.readable}
        ), mentions (id, item_id) as (
            select ${transcriptSpeakers.personId}, items.id
            from items
            join ${transcriptions} on ${transcriptions.recordingId} = items.id
             and ${transcriptions.userId} = items.owner_id
            join ${transcriptSpeakers} on ${transcriptSpeakers.transcriptionId} = ${transcriptions.id}
             and ${transcriptSpeakers.userId} = items.owner_id
            where ${transcriptSpeakers.status} = 'confirmed'
            union
            select coalesce(${transcriptCorrections.targetPersonId}, ${transcriptCorrections.targetEntityId}),
                   items.id
            from items
            join ${transcriptions} on ${transcriptions.recordingId} = items.id
             and ${transcriptions.userId} = items.owner_id
            join ${transcriptCorrections} on ${transcriptCorrections.transcriptionId} = ${transcriptions.id}
             and ${transcriptCorrections.userId} = items.corrected_by
            union
            ${evidenceOf(sql`${knowledgeFacts.subjectPersonId}`, sql`${knowledgeFacts.subjectEntityId}`)}
            union
            ${evidenceOf(sql`${knowledgeFacts.objectPersonId}`, sql`${knowledgeFacts.objectEntityId}`)}
            union
            select ${mailParticipants.personId}, items.id
            from items
            join ${mailParticipants} on ${mailParticipants.itemId} = items.id
             and ${mailParticipants.userId} = items.owner_id
            where ${mailParticipants.addressHash} is null
               or ${mailParticipants.addressHash} <> all(${sql.param([...input.hiddenAddresses])}::text[])
            union
            select known.person_id, items.id
            from items
            join ${mailParticipants} on ${mailParticipants.itemId} = items.id
             and ${mailParticipants.userId} = items.owner_id
            join unnest(${known}::text[], ${hashes}::text[]) as known (person_id, hash)
              on known.hash = ${mailParticipants.addressHash}
        )
        select mentions.id,
               count(*) filter (where items.kind = 'audio')::int as recordings,
               count(*) filter (where items.kind = 'mail')::int as mails,
               to_char(max(items.at), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as last_at
        from mentions
        join items on items.id = mentions.item_id
        where mentions.id = any(${sql.param([...input.ids])}::text[])
        group by mentions.id
    `);
    return new Map(
        rows.map((row) => [
            row.id,
            {
                recordings: Number(row.recordings),
                mails: Number(row.mails),
                lastAt: row.last_at,
            },
        ]),
    );
}
