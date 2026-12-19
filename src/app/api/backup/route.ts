import { NextResponse } from "next/server";
import {
    createExportJob,
    type ExportJobRow,
    getActiveExportJobForUser,
    listExportJobsForUser,
} from "@/db/queries/export-jobs";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { resolveBackupAccess } from "@/lib/export/backup-access";
import {
    archiveScopeKind,
    resolveArchiveScope,
} from "@/lib/export/resolve-archive-scope";
import { serializeExportJob as serializeJob } from "@/lib/export/serialize-job";

function responseForJob(job: ExportJobRow, publishedOnly: boolean) {
    const existingPublishedOnly = job.requestedByUserId != null;
    if (publishedOnly !== existingPublishedOnly) {
        throw new AppError(
            ErrorCode.CONFLICT,
            existingPublishedOnly
                ? "A curator-requested Organization backup is already active"
                : "A full Organization backup is already active",
            409,
            { backupScopeConflict: true },
        );
    }
    return NextResponse.json({ job: serializeJob(job) }, { status: 202 });
}

/**
 * Create a full-data export archive job (audio + transcripts + summaries,
 * zipped). Building the archive happens asynchronously in
 * `src/lib/export/worker.ts` -- this only queues the job and returns
 * immediately, so the request never blocks on streaming audio out of
 * storage.
 *
 * Guardrail: at most one active (pending/processing) job per user, enforced
 * here rather than in the worker, since the worker's job is to process the
 * queue, not police who's allowed to add to it. A completed backup never
 * stops a new one: the last one may be exactly the archive to replace.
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
        return responseForJob(active, publishedOnly);
    }

    const job = requestedByUserId
        ? await createExportJob(ownerId, { requestedByUserId })
        : await createExportJob(ownerId);
    return responseForJob(job, publishedOnly);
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
