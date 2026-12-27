import { NextResponse } from "next/server";
import { z } from "zod";
import { requireApiSession } from "@/lib/auth-server";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import {
    CARE_RESTORE_MAX_BYTES,
    careArchiveSchema,
} from "@/lib/knowledge/care-archive";
import {
    restoreCareArchive,
    restoreMemberProposals,
} from "@/lib/knowledge/restore-care";
import { jsonBody } from "@/lib/knowledge/route-helpers";

/**
 * Restore `knowledge/care-decisions.json` of a backup: the Organization's as
 * its curator, a member's own (`archive.scope`) as the caller's proposals.
 */
export const POST = apiHandler(async (request) => {
    const session = await requireApiSession(request);
    const body = z
        .object({
            archive: careArchiveSchema,
            idMap: z
                .record(z.string().max(64), z.string().min(1).max(64))
                .default({}),
        })
        .safeParse(await jsonBody(request, CARE_RESTORE_MAX_BYTES));
    if (!body.success)
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Invalid Care archive",
            400,
        );
    const restore =
        body.data.archive.scope === "personal"
            ? restoreMemberProposals
            : restoreCareArchive;
    return NextResponse.json(
        await restore(session.user.id, body.data.archive, body.data.idMap),
    );
});
