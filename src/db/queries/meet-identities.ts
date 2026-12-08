import { and, eq, getTableName, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import {
    chatterItems,
    meetPersonUnlinks,
    meetRosterMembers,
    meetRosterSnapshots,
    meetSpeakerEvidence,
    people,
    recordings,
    transcriptions,
    transcriptSpeakers,
    users,
} from "@/db/schema";
import { domainLookupHash } from "@/lib/knowledge/lookup-hash";
import { sharedItemCondition } from "@/lib/sharing/shared";

export type MeetTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type MeetScope = { userId: string; organization: boolean };
export const MEET_CAPTURED_CONFERENCE_PREFIX = "google:";

function scopedHash(domain: string, scope: string, value: string) {
    return domainLookupHash(
        domain,
        [scope, value]
            .map((part) => Buffer.from(part).toString("hex"))
            .join(":"),
    );
}

/** Hashes exact opaque Google user resources inside one Almanac scope. */
export function googleMeetAccountHash(scope: string, resource: string) {
    return scopedHash("meet-account-v1", scope, resource);
}

/** Hashes exact opaque Google conference resources inside one Almanac scope. */
export function meetConferenceHash(scope: string, resource: string) {
    return scopedHash("meet-conference-v1", scope, resource);
}

/** Applies publication and live source checks to a joined snapshot, recording and item. */
export function liveMeetSnapshot(scope: MeetScope) {
    return and(
        eq(meetRosterSnapshots.userId, scope.userId),
        eq(meetRosterSnapshots.recordingOwnerId, recordings.userId),
        eq(recordings.userId, chatterItems.userId),
        eq(chatterItems.kind, "audio"),
        isNull(recordings.deletedAt),
        isNull(recordings.audioReapedAt),
        isNull(chatterItems.deletedAt),
        isNull(chatterItems.contentReapedAt),
        eq(meetRosterSnapshots.generation, recordings.meetRosterGeneration),
        eq(meetRosterSnapshots.audioMd5, recordings.fileMd5),
        eq(meetRosterSnapshots.recordingStart, chatterItems.occurredAt),
        eq(meetRosterSnapshots.recordingEnd, recordings.endTime),
        scope.organization
            ? sharedItemCondition(scope.userId, recordings.id, true)
            : eq(recordings.userId, scope.userId),
        sql`exists (
            select 1 from ${users} where ${users.id} = ${scope.userId}
            and (${users.role} = 'org') = ${scope.organization}
        )`,
    );
}

/** Checks the actual confirmed row against the snapshot and current transcript. */
export const liveMeetEvidence = and(
    eq(meetSpeakerEvidence.userId, meetRosterSnapshots.userId),
    eq(transcriptions.recordingId, meetRosterSnapshots.recordingId),
    eq(transcriptSpeakers.status, "confirmed"),
    eq(transcriptSpeakers.markedUnknown, false),
    eq(transcriptSpeakers.personId, meetSpeakerEvidence.personId),
    eq(transcriptSpeakers.userId, meetRosterSnapshots.recordingOwnerId),
    eq(transcriptions.userId, meetRosterSnapshots.recordingOwnerId),
    eq(transcriptions.revision, meetSpeakerEvidence.transcriptRevision),
    eq(
        transcriptSpeakers.meetConfirmationRevision,
        meetSpeakerEvidence.transcriptRevision,
    ),
    eq(
        transcriptSpeakers.meetConfirmationGeneration,
        meetRosterSnapshots.generation,
    ),
    eq(people.userId, meetRosterSnapshots.userId),
    isNull(people.mergedIntoId),
);

function meetWindowStart(now: Date) {
    return new Date(now.getTime() - 180 * 24 * 60 * 60 * 1000);
}

function liveMeetSource(
    scope: MeetScope,
    since: Date,
    now: Date,
    excluded: string | null = null,
) {
    return sql`${liveMeetSnapshot(scope)}
        and ${meetRosterSnapshots.conferenceEnd} >= ${since.toISOString()}::timestamp
        and ${meetRosterSnapshots.conferenceEnd} <= ${now.toISOString()}::timestamp
        ${excluded ? sql`and ${meetRosterSnapshots.conferenceHash} <> ${excluded}` : sql``}`;
}

function meetSnapshotMemberHashes(scopeId: string) {
    return sql`array(select m.google_id_hash from ${meetRosterMembers} m
                      where m.user_id = ${scopeId} and m.snapshot_id = ${meetRosterSnapshots.id}
                      order by m.google_id_hash)`;
}

/** Finds disagreements that depend on the membership lists of valid, live copies. */
export async function findDisagreeingMeetSnapshots(
    tx: MeetTx,
    scope: MeetScope,
    conferenceHashes: string[],
    now: Date,
) {
    const rows = await tx.execute<{ id: string }>(sql`
        with copies as materialized (
            select ${meetRosterSnapshots.id} as id,
                ${meetRosterSnapshots.conferenceHash} as conference_hash,
                ${meetRosterSnapshots.state} as state,
                ${meetSnapshotMemberHashes(scope.userId)} as members
            from ${meetRosterSnapshots}
            join ${recordings} on ${recordings.id} = ${meetRosterSnapshots.recordingId}
            join ${chatterItems} on ${chatterItems.id} = ${recordings.id}
            where ${inArray(meetRosterSnapshots.conferenceHash, conferenceHashes)}
                and ${liveMeetSource(scope, meetWindowStart(now), now)}
        ), disagreements as (
            select conference_hash from copies
            group by conference_hash
            having bool_and(state = 'valid') and count(distinct members) > 1
        )
        select id from copies join disagreements using (conference_hash)
    `);
    return rows.map(({ id }) => id);
}

/** Finds links and all relevant competitors in one statement snapshot. */
export async function readMeetBindings(
    scope: MeetScope,
    input: {
        hashes?: readonly string[];
        personId?: string;
        excludingConference?: string;
        capturedOnly?: boolean;
        now?: Date;
    },
    executor: Pick<typeof db, "execute"> = db,
) {
    if (input.hashes?.length === 0 || (!input.hashes && !input.personId))
        return [];
    const now = input.now ?? new Date();
    const since = meetWindowStart(now);
    const scopeId = scope.userId;
    const excluded = input.excludingConference
        ? meetConferenceHash(scopeId, input.excludingConference)
        : null;
    const capturedConferencePattern = `${MEET_CAPTURED_CONFERENCE_PREFIX}%`;
    const result = await executor.execute<{
        personId: string;
        googleIdHash: string;
        googleUserId: string;
    }>(sql`
        with window_snapshots as not materialized (
            select id, user_id, conference_hash
            from ${meetRosterSnapshots}
            where user_id = ${scopeId}
                and conference_end between ${since.toISOString()}::timestamp and ${now.toISOString()}::timestamp
                ${excluded ? sql`and conference_hash <> ${excluded}` : sql``}
                ${input.capturedOnly ? sql`and conference_name like ${capturedConferencePattern}` : sql``}
        ), requested as materialized (
            ${
                input.hashes
                    ? sql`select jsonb_array_elements_text(${JSON.stringify(input.hashes)}::jsonb) as account`
                    : sql`select distinct m.google_id_hash as account
                        from ${meetSpeakerEvidence} e
                        join window_snapshots s on s.id = e.snapshot_id and s.user_id = e.user_id
                        join ${meetRosterMembers} m on m.snapshot_id = e.snapshot_id and m.user_id = e.user_id
                        where e.user_id = ${scopeId} and e.person_id = ${input.personId} and not e.recorder`
            }
        ), matched_conferences as materialized (
            select distinct s.conference_hash
            from requested r
            cross join lateral (
                select m.snapshot_id from ${meetRosterMembers} m
                where m.user_id = ${scopeId} and m.google_id_hash = r.account
                offset 0
            ) m
            join window_snapshots s on s.id = m.snapshot_id
        ), candidates as materialized (
            select distinct e.person_id
            from matched_conferences m
            join window_snapshots s on s.conference_hash = m.conference_hash
            join ${meetSpeakerEvidence} e on e.snapshot_id = s.id and e.user_id = s.user_id
            where not e.recorder
        ), candidate_votes as materialized (
            select e.*, s.conference_hash
            from candidates c
            join ${meetSpeakerEvidence} e on e.user_id = ${scopeId} and e.person_id = c.person_id
            join window_snapshots s on s.id = e.snapshot_id and s.user_id = e.user_id
        ), affected_conferences as (
            select distinct conference_hash from candidate_votes
        ), snapshots as materialized (
            select ${meetRosterSnapshots.id} as id,
                ${meetRosterSnapshots.userId} as user_id,
                ${meetRosterSnapshots.recordingId} as recording_id,
                ${meetRosterSnapshots.recordingOwnerId} as recording_owner_id,
                ${meetRosterSnapshots.generation} as generation,
                ${meetRosterSnapshots.conferenceHash} as conference_hash,
                ${meetRosterSnapshots.state} as state,
                ${meetSnapshotMemberHashes(scopeId)} as members
            from affected_conferences c
            join ${meetRosterSnapshots} on ${meetRosterSnapshots.userId} = ${scopeId}
                and ${meetRosterSnapshots.conferenceHash} = c.conference_hash
            join ${recordings} on ${recordings.id} = ${meetRosterSnapshots.recordingId}
            join ${chatterItems} on ${chatterItems.id} = ${recordings.id}
            where ${liveMeetSource(scope, since, now, excluded)}
                ${input.capturedOnly ? sql`and ${meetRosterSnapshots.conferenceName} like ${capturedConferencePattern}` : sql``}
        ), candidate_answers as materialized (
            select ${meetRosterSnapshots.conferenceHash} as conference_hash,
                ${meetSpeakerEvidence.personId} as person_id
            from candidate_votes as ${sql.identifier(getTableName(meetSpeakerEvidence))}
            join snapshots as ${sql.identifier(getTableName(meetRosterSnapshots))}
                on ${meetRosterSnapshots.id} = ${meetSpeakerEvidence.snapshotId}
            join ${transcriptions} on ${transcriptions.id} = ${meetSpeakerEvidence.transcriptionId}
            join ${transcriptSpeakers}
                on ${transcriptSpeakers.transcriptionId} = ${meetSpeakerEvidence.transcriptionId}
                and ${transcriptSpeakers.label} = ${meetSpeakerEvidence.label}
            join ${people} on ${people.id} = ${meetSpeakerEvidence.personId}
            where ${liveMeetEvidence}
            group by 1, 2
            having not bool_or(${meetSpeakerEvidence.recorder})
        ), conferences as (
            select conference_hash, min(members) as members
            from snapshots
            group by conference_hash
            having bool_and(state = 'valid') and count(distinct members) = 1
        ), attendance as materialized (
            select c.conference_hash, a.person_id, c.members
            from conferences c join candidate_answers a using (conference_hash)
        ), totals as (
            select a.person_id, count(*) as conferences
            from attendance a
            group by a.person_id
        ), account_totals as (
            select account, count(distinct a.conference_hash) as conferences
            from attendance a cross join lateral unnest(a.members) member(account)
            join requested using (account)
            group by account
        ), counts as materialized (
            select a.person_id, member.account, count(*) as support
            from attendance a
            cross join lateral unnest(a.members) member(account)
            group by a.person_id, member.account
        )
        select c.person_id as "personId", c.account as "googleIdHash",
            (select m.google_user_id from ${meetRosterMembers} m
             join snapshots s on s.id = m.snapshot_id and s.state = 'valid'
             where m.user_id = ${scopeId} and m.google_id_hash = c.account limit 1) as "googleUserId"
        from counts c join totals t using (person_id)
        join account_totals m on m.account = c.account
        where c.support >= 3 and c.support * 5 >= t.conferences * 4
            and c.support * 5 >= m.conferences * 4
            ${input.personId ? sql`and c.person_id = ${input.personId}` : sql``}
            and not exists (
                select 1 from counts rival
                where rival.person_id = c.person_id and rival.account <> c.account
                  and rival.support > c.support - 2
            )
            and not exists (
                select 1 from counts rival
                where rival.account = c.account and rival.person_id <> c.person_id
                  and rival.support > c.support - 2
            )
            and not exists (
                select 1 from ${meetPersonUnlinks} u
                where u.user_id = ${scopeId} and u.person_id = c.person_id and u.google_id_hash = c.account
            )
    `);
    return result;
}

/** Skips the sidecar transaction for scopes without any possible archive data. */
export async function hasScopedMeetArchiveData(
    userId: string,
    hasRecordings: boolean,
) {
    const [row] = await db.execute<{ present: boolean }>(sql`
        select exists (
            select 1 from ${meetPersonUnlinks}
            where ${meetPersonUnlinks.userId} = ${userId}
        ) ${
            hasRecordings
                ? sql`or exists (
                select 1 from ${meetRosterSnapshots}
                where ${meetRosterSnapshots.userId} = ${userId}
            )`
                : sql``
        } as present
    `);
    return !!row?.present;
}

/** Tests the role of a source owner using the current database snapshot. */
export async function isMeetOrgOwner(tx: MeetTx, ownerId: string) {
    const [owner] = await tx
        .select({ role: users.role })
        .from(users)
        .where(eq(users.id, ownerId));
    return owner?.role === "org";
}

/** Removes evidence and vetoes before changing the scope of its person. */
export async function dropMeetPersonInTx(
    tx: MeetTx,
    scopeId: string,
    personId: string,
) {
    await tx
        .delete(meetSpeakerEvidence)
        .where(
            and(
                eq(meetSpeakerEvidence.userId, scopeId),
                eq(meetSpeakerEvidence.personId, personId),
            ),
        );
    await tx
        .delete(meetPersonUnlinks)
        .where(
            and(
                eq(meetPersonUnlinks.userId, scopeId),
                eq(meetPersonUnlinks.personId, personId),
            ),
        );
}
