import { NextResponse } from "next/server";
import {
    createExportJob,
    EXPORT_COOLDOWN_MS,
    type ExportJobRow,
    getActiveExportJobForUser,
    getRecentCompletedExportJobForUser,
    listExportJobsForUser,
} from "@/db/queries/export-jobs";
import { env } from "@/lib/env";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { resolveBackupAccess } from "@/lib/export/backup-access";
import {
    archiveScopeKind,
    resolveArchiveScope,
} from "@/lib/export/resolve-archive-scope";
import { serializeExportJob as serializeJob } from "@/lib/export/serialize-job";
import { captureServerEvent } from "@/lib/posthog-server";

function responseForJob(
    job: ExportJobRow,
    publishedOnly: boolean,
    status: number,
) {
    const existingPublishedOnly = job.requestedByUserId != null;
    if (publishedOnly !== existingPublishedOnly) {
        throw new AppError(
            ErrorCode.CONFLICT,
            existingPublishedOnly
                ? "A curator-requested Organization backup is already active or was completed recently"
                : "A full Organization backup is already active or was completed recently",
            409,
            { backupScopeConflict: true },
        );
    }
    return NextResponse.json({ job: serializeJob(job) }, { status });
}

/**
 * Create a full-data export archive job (audio + transcripts + summaries,
 * zipped). Building the archive happens asynchronously in
 * `src/lib/export/worker.ts` -- this only queues the job and returns
 * immediately, so the request never blocks on streaming audio out of
 * storage.
 *
 * Guardrails: at most one active (pending/processing) job per user, and
 * on hosted a cooldown against re-requesting right after a completed job
 * -- both enforced here rather than in the worker, since the worker's job
 * is to process the queue, not police who's allowed to add to it. A
 * self-hosted instance pays for its own disk, so there a new backup is
 * always built: the last one may be exactly the archive to replace.
 *
 * A curator acting in the Organization view uses the Organization account's
 * queue and receives an archive of published content.
 */
export const POST = apiHandler(async (request: Request) => {
    const { ownerId, requestedByUserId } = await resolveBackupAccess(request);
    const publishedOnly = requestedByUserId !== null;
    await resolveArchiveScope(ownerId);

    const active = await getActiveExportJobForUser(ownerId);
    if (active) {
        return responseForJob(active, publishedOnly, 202);
    }

    const recent = env.IS_HOSTED
        ? await getRecentCompletedExportJobForUser(ownerId)
        : null;
    if (recent) {
        const sinceCompletion = recent.completedAt
            ? Date.now() - recent.completedAt.getTime()
            : Number.POSITIVE_INFINITY;
        if (sinceCompletion < EXPORT_COOLDOWN_MS) {
            return responseForJob(recent, publishedOnly, 200);
        }
    }

    const job = requestedByUserId
        ? await createExportJob(ownerId, { requestedByUserId })
        : await createExportJob(ownerId);
    const response = responseForJob(job, publishedOnly, 202);
    await captureServerEvent({
        distinctId: requestedByUserId ?? ownerId,
        event: "backup_created",
    });
    return response;
});

/**
 * List the user's recent export jobs (most recent first, capped at 10), and
 * whose content their backups carry.
 */
export const GET = apiHandler(async (request: Request) => {
    const { ownerId, requestedByUserId } = await resolveBackupAccess(request);
    const publishedOnly = requestedByUserId !== null;
    const [jobs, scope] = await Promise.all([
        publishedOnly
            ? listExportJobsForUser(ownerId, 10, true)
            : listExportJobsForUser(ownerId),
        publishedOnly ? "organization" : archiveScopeKind(ownerId),
    ]);
    return NextResponse.json({
        jobs: jobs.map(serializeJob),
        scope,
        publishedOnly,
    });
});
