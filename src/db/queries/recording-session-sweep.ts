import { and, eq, inArray, lt, or, sql } from "drizzle-orm";
import { db } from "@/db";
import {
    asyncJobs,
    recordingScreenshots,
    recordingSessionChunks,
    recordingSessions,
    storageDeletions,
} from "@/db/schema";
import {
    FAILED_SESSION_RETENTION_MS,
    OPEN_SESSION_TTL_MS,
} from "@/lib/recording-sessions/constants";
import {
    RECORDING_SESSION_FINALIZE_JOB_KIND,
    RECORDING_SESSION_FINALIZE_TIMEOUT_MS,
} from "@/lib/recording-sessions/finalize-job";
import { publishAgendaEventInTx } from "./agenda-events";
import {
    lockScreenshotOwner,
    releaseSessionScreenshotsInTx,
} from "./recording-screenshots";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Session = typeof recordingSessions.$inferSelect;
type SessionKey = Pick<Session, "id" | "userId">;
const MAX_SESSIONS_PER_OWNER = 5;

function scope({ id, userId }: SessionKey) {
    return and(
        eq(recordingSessions.id, id),
        eq(recordingSessions.userId, userId),
    );
}

type FinalizeJobSession = Pick<
    Session,
    "id" | "userId" | "jobId" | "screenshotManifestDigest"
>;

function finalizeJobIdCondition(session: FinalizeJobSession) {
    if (session.jobId) return eq(asyncJobs.id, session.jobId);
    return session.screenshotManifestDigest === null ? undefined : sql`false`;
}

export function finalizeJobScope(session: FinalizeJobSession) {
    return and(
        eq(asyncJobs.userId, session.userId),
        eq(asyncJobs.kind, RECORDING_SESSION_FINALIZE_JOB_KIND),
        eq(asyncJobs.subjectId, session.id),
        finalizeJobIdCondition(session),
    );
}

const CHUNK_RELEASE_BATCH_SIZE = 128;

/** Transfer one batch of committed chunks from a locked, owned session. */
export async function releaseSessionChunksInTx(tx: Tx, session: SessionKey) {
    const [result] = await tx.execute<{
        complete: boolean;
        removed: number;
        more: boolean;
    }>(sql`
        with candidates as materialized (
            select c."index", c.storage_key from ${recordingSessionChunks} c
            join ${recordingSessions} s on s.id = c.session_id
            where s.id = ${session.id} and s.user_id = ${session.userId}
            order by c."index" limit ${CHUNK_RELEASE_BATCH_SIZE + 1}
        ), chunks as materialized (
            select * from candidates order by "index" limit ${CHUNK_RELEASE_BATCH_SIZE}
        ), queued as (
            insert into ${storageDeletions} (id, owner_id, storage_key, state, reason)
            select gen_random_uuid()::text, ${session.userId}, storage_key, 'delete', ${"recorder-chunk"}
            from chunks order by storage_key
            on conflict (storage_key) do update set storage_key = excluded.storage_key
            where ${storageDeletions.ownerId} = ${session.userId}
            returning storage_key
        ), removed as (
            delete from ${recordingSessionChunks} c using chunks, queued
            where c.session_id = ${session.id} and c."index" = chunks."index"
                and c.storage_key = chunks.storage_key and c.storage_key = queued.storage_key
            returning c."index"
        )
        select (select count(*) from chunks) = (select count(*) from removed) as complete,
            (select count(*)::int from removed) as removed,
            (select count(*) from candidates) > ${CHUNK_RELEASE_BATCH_SIZE} as more
    `);
    if (!result.complete)
        throw new Error("Recording chunk deletion owner does not match");
    return { removed: result.removed, more: result.more };
}

/** Find stale sessions and terminal sessions with unfinished cleanup, fairly by owner. */
export async function listRecordingSessionSweepCandidates(
    now: Date,
    limit: number,
) {
    const openBefore = new Date(now.getTime() - OPEN_SESSION_TTL_MS);
    const failedBefore = new Date(now.getTime() - FAILED_SESSION_RETENTION_MS);
    const lostBefore = new Date(
        now.getTime() - RECORDING_SESSION_FINALIZE_TIMEOUT_MS,
    );
    return db.execute<{
        id: string;
        user_id: string;
        status: Session["status"];
    }>(sql`
        with ranked as (
            select s.id, s.user_id, s.status, s.updated_at,
                   row_number() over (partition by s.user_id order by s.updated_at, s.id) as owner_rank
            from ${recordingSessions} s
            where (s.status = 'open' and s.updated_at < ${openBefore.toISOString()}::timestamp)
               or (s.status = 'failed' and s.updated_at < ${failedBefore.toISOString()}::timestamp)
               or (s.status in ('failed', 'aborted', 'completed') and exists (
                    select 1 from ${recordingScreenshots} shot
                    where shot.session_id = s.id and shot.user_id = s.user_id
               ))
               or (s.status in ('aborted', 'completed') and exists (
                    select 1 from ${recordingSessionChunks} c where c.session_id = s.id
               ))
               or (s.status = 'completing'
                  and not exists (
                    select 1 from ${asyncJobs} j
                    where j.user_id = s.user_id and j.kind = ${RECORDING_SESSION_FINALIZE_JOB_KIND}
                      and j.subject_id = s.id
                      and (j.id = s.job_id or (s.job_id is null and s.screenshot_manifest_digest is null))
                      and j.status in ('pending', 'processing')
                  )
                  and (s.updated_at < ${lostBefore.toISOString()}::timestamp or exists (
                    select 1 from ${asyncJobs} j
                    where j.user_id = s.user_id and j.kind = ${RECORDING_SESSION_FINALIZE_JOB_KIND}
                      and j.subject_id = s.id and j.id = s.job_id and j.status in ('completed', 'failed')
                  ))
               )
        )
        select id, user_id, status from ranked where owner_rank <= ${MAX_SESSIONS_PER_OWNER}
        order by owner_rank, updated_at, id limit ${limit}
    `);
}

function abortedTerminalCode(session: Session) {
    if (session.status === "open") return "stale_open";
    return session.terminalCode === "finalize_receipt_conflict"
        ? session.terminalCode
        : "failed_expired";
}

/** Claim cleanup for one session without touching any session that won Complete. */
export async function sweepTerminalRecordingSession(
    candidate: SessionKey,
    now: Date,
) {
    return db.transaction(async (tx) => {
        if (!(await lockScreenshotOwner(tx, candidate.userId, true)))
            return false;
        const [session] = await tx
            .select()
            .from(recordingSessions)
            .where(
                and(
                    scope(candidate),
                    or(
                        and(
                            eq(recordingSessions.status, "open"),
                            lt(
                                recordingSessions.updatedAt,
                                new Date(now.getTime() - OPEN_SESSION_TTL_MS),
                            ),
                        ),
                        inArray(recordingSessions.status, [
                            "failed",
                            "aborted",
                            "completed",
                        ]),
                    ),
                ),
            )
            .for("update", { skipLocked: true });
        if (!session) return false;
        const expiredFailure =
            session.status === "failed" &&
            session.updatedAt.getTime() <
                now.getTime() - FAILED_SESSION_RETENTION_MS;
        const screenshots = await releaseSessionScreenshotsInTx(
            tx,
            session.userId,
            session.id,
            "session-swept",
        );
        const chunks =
            session.status !== "failed" || expiredFailure
                ? await releaseSessionChunksInTx(tx, session)
                : { removed: 0, more: false };
        const transitions =
            session.status === "open" || (expiredFailure && !chunks.more);
        if (transitions) {
            await tx
                .update(recordingSessions)
                .set({
                    status: "aborted",
                    liveRoomKey: null,
                    liveUntil: null,
                    terminalCode: abortedTerminalCode(session),
                    ...(session.status === "open"
                        ? { lastError: "Abandoned before completion" }
                        : {}),
                    updatedAt: now,
                })
                .where(scope(session));
            if (
                session.status === "open" &&
                typeof session.metadata.liveAgendaId === "string"
            )
                await publishAgendaEventInTx(
                    tx,
                    session.metadata.liveAgendaId,
                    "0",
                );
        }
        return transitions || screenshots > 0 || chunks.removed > 0;
    });
}
