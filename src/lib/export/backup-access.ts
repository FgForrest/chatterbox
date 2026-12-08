import { getExportJobForUser } from "@/db/queries/export-jobs";
import { requireApiSession, requireApiSessionActor } from "@/lib/auth-server";
import { AppError, ErrorCode } from "@/lib/errors";
import { mayUseDelegatedBackup } from "@/lib/export/delegated-access";
import {
    getOrgUserId,
    isOrgAccount,
    isOrgScopeVisible,
} from "@/lib/org/config";

/** Resolve the backup job owner from the signed-in actor and the requested view. */
export async function resolveBackupAccess(request: Request) {
    if (new URL(request.url).searchParams.get("view") !== "org") {
        const { user } = await requireApiSession(request);
        return { ownerId: user.id, requestedByUserId: null };
    }

    const { session, actor } = await requireApiSessionActor(request);
    if (await isOrgAccount(session.user.id)) {
        return { ownerId: session.user.id, requestedByUserId: null };
    }
    if (!isOrgScopeVisible()) {
        throw new AppError(
            ErrorCode.CONFLICT,
            "This instance shows no Organization to back up",
            409,
        );
    }
    if (!(await mayUseDelegatedBackup(actor))) {
        throw new AppError(ErrorCode.FORBIDDEN, "Curator access required", 403);
    }
    const ownerId = await getOrgUserId();
    if (!ownerId) {
        throw new AppError(ErrorCode.CONFLICT, "No Organization account", 409);
    }
    return { ownerId, requestedByUserId: session.user.id };
}

/** Check ownership or current curator access every time a job is requested by ID. */
export async function requireReadableBackupJob(
    request: Request,
    jobId: string,
) {
    const {
        session: { user },
        actor,
    } = await requireApiSessionActor(request);
    const ownJob = await getExportJobForUser(jobId, user.id);
    if (ownJob) return ownJob;

    if (await mayUseDelegatedBackup(actor)) {
        const ownerId = await getOrgUserId();
        if (ownerId) {
            const job = await getExportJobForUser(jobId, ownerId, true);
            if (job) return job;
        }
    }
    throw new AppError(ErrorCode.NOT_FOUND, "Export job not found", 404);
}
