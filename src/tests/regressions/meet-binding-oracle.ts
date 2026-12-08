import { sql } from "drizzle-orm";
import { db } from "@/db";
import {
    liveMeetEvidence,
    liveMeetSnapshot,
    type MeetScope,
    meetConferenceHash,
} from "@/db/queries/meet-identities";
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
} from "@/db/schema";

/** Finds links and all relevant competitors in one statement snapshot. */
export async function readMeetBindingOracle(
    scope: MeetScope,
    input: {
        hashes?: readonly string[];
        personId?: string;
        excludingConference?: string;
        now?: Date;
    },
    executor: Pick<typeof db, "execute"> = db,
) {
    if (input.hashes?.length === 0 || (!input.hashes && !input.personId))
        return [];
    const now = input.now ?? new Date();
    const since = new Date(now.getTime() - 180 * 24 * 60 * 60 * 1000);
    const scopeId = scope.userId;
    const excluded = input.excludingConference
        ? meetConferenceHash(scopeId, input.excludingConference)
        : null;
    const result = await executor.execute<{
        personId: string;
        googleIdHash: string;
        googleUserId: string;
    }>(sql`
        with sources as materialized (
            select ${meetRosterSnapshots.id} as id,
                ${meetRosterSnapshots.conferenceHash} as conference_hash,
                ${meetRosterSnapshots.state} as state
            from ${meetRosterSnapshots}
            join ${recordings} on ${recordings.id} = ${meetRosterSnapshots.recordingId}
            join ${chatterItems} on ${chatterItems.id} = ${recordings.id}
            where ${liveMeetSnapshot(scope)}
                and ${meetRosterSnapshots.conferenceEnd} >= ${since.toISOString()}::timestamp
                and ${meetRosterSnapshots.conferenceEnd} <= ${now.toISOString()}::timestamp
                ${excluded ? sql`and ${meetRosterSnapshots.conferenceHash} <> ${excluded}` : sql``}
        ), answers as materialized (
            select distinct s.conference_hash,
                ${meetSpeakerEvidence.personId} as person_id, ${meetSpeakerEvidence.recorder} as recorder
            from sources s
            join ${meetSpeakerEvidence} on ${meetSpeakerEvidence.snapshotId} = s.id
                and ${meetSpeakerEvidence.userId} = ${scopeId}
            join ${meetRosterSnapshots} on ${meetRosterSnapshots.id} = s.id
            join ${transcriptions} on ${transcriptions.id} = ${meetSpeakerEvidence.transcriptionId}
            join ${transcriptSpeakers}
                on ${transcriptSpeakers.transcriptionId} = ${meetSpeakerEvidence.transcriptionId}
                and ${transcriptSpeakers.label} = ${meetSpeakerEvidence.label}
            join ${people} on ${people.id} = ${meetSpeakerEvidence.personId}
            where ${liveMeetEvidence}
        ), requested as (
            ${
                input.hashes
                    ? sql`select jsonb_array_elements_text(${JSON.stringify(input.hashes)}::jsonb) as account`
                    : sql`select distinct m.google_id_hash as account
                        from answers a join sources s using (conference_hash)
                        join ${meetRosterMembers} m on m.snapshot_id = s.id and m.user_id = ${scopeId}
                        where a.person_id = ${input.personId} and not a.recorder`
            }
        ), candidates as (
            select distinct a.person_id
            from requested r
            join ${meetRosterMembers} m on m.google_id_hash = r.account and m.user_id = ${scopeId}
            join sources s on s.id = m.snapshot_id
            join answers a using (conference_hash)
            where not a.recorder
        ), candidate_answers as (
            select a.* from answers a join candidates using (person_id)
        ), snapshots as materialized (
            select s.*,
                array(select m.google_id_hash from ${meetRosterMembers} m
                      where m.user_id = ${scopeId} and m.snapshot_id = s.id
                      order by m.google_id_hash) as members
            from sources s
            where s.conference_hash in (select conference_hash from candidate_answers)
        ), conferences as (
            select distinct s.conference_hash, s.members
            from snapshots s
            join (
                select conference_hash from snapshots group by conference_hash
                having bool_and(state = 'valid') and count(distinct members) = 1
            ) valid using (conference_hash)
        ), attendance as materialized (
            select a.person_id, a.conference_hash, c.members
            from conferences c
            join candidate_answers a using (conference_hash)
            where not a.recorder and not exists (
                select 1 from candidate_answers excluded_recorder
                where excluded_recorder.conference_hash = a.conference_hash
                  and excluded_recorder.person_id = a.person_id and excluded_recorder.recorder
            )
        ), totals as (
            select a.person_id, count(*) as conferences
            from attendance a
            group by a.person_id
        ), account_totals as (
            select account, count(distinct conference_hash) as conferences
            from attendance cross join lateral unnest(members) as member(account)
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
        where c.account in (select account from requested)
            ${input.personId ? sql`and c.person_id = ${input.personId}` : sql``}
            and c.support >= 3 and c.support * 5 >= t.conferences * 4
            and c.support * 5 >= m.conferences * 4
            and not exists (
                select 1 from counts rival
                where rival.support > c.support - 2
                  and ((rival.person_id = c.person_id and rival.account <> c.account)
                    or (rival.account = c.account and rival.person_id <> c.person_id))
            )
            and not exists (
                select 1 from ${meetPersonUnlinks} u
                where u.user_id = ${scopeId} and u.person_id = c.person_id and u.google_id_hash = c.account
            )
    `);
    return result;
}
