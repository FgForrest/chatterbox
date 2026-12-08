import { NextResponse } from "next/server";
import { apiHandler } from "@/lib/errors";
import { requireReadableBackupJob } from "@/lib/export/backup-access";
import { serializeExportJob } from "@/lib/export/serialize-job";

type IdContext = { params: Promise<{ jobId: string }> };

/**
 * Poll a single export job's status. Actual downloading happens at
 * `GET /api/backup/[jobId]/download` (browser navigation, not this
 * JSON endpoint) so the archive bytes never need to round-trip through
 * client-side JS.
 */
export const GET = apiHandler<IdContext>(async (request, context) => {
    const { jobId } = await (context as IdContext).params;
    const job = await requireReadableBackupJob(request, jobId);

    return NextResponse.json({ job: serializeExportJob(job) });
});
