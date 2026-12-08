import type { ExportJobRow } from "@/db/queries/export-jobs";

export const PUBLISHED_BACKUP_CLAIM_PREFIX = "curator-v2-";

/** Whether this artifact was built by a worker that applies the publication filter. */
export function isPublishedBackupResult(job: ExportJobRow): boolean {
    return (
        job.claimToken?.startsWith(PUBLISHED_BACKUP_CLAIM_PREFIX) === true &&
        job.storageKey ===
            `exports/${job.userId}/${job.id}-${job.claimToken}.zip`
    );
}
