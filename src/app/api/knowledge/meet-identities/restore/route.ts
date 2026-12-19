import { NextResponse } from "next/server";
import { requireApiSession } from "@/lib/auth-server";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import {
    MEET_IDENTITIES_RESTORE_MAX_BYTES,
    meetIdentityRestoreInput,
    restoreMeetIdentityArchive,
} from "@/lib/export/meet-identities";
import { resolveArchiveScope } from "@/lib/export/resolve-archive-scope";
import { jsonBody } from "@/lib/knowledge/route-helpers";
import { assertOwnScopeWritable } from "@/lib/org/config";

export const POST = apiHandler(async (request) => {
    const session = await requireApiSession(request);
    const scope = await resolveArchiveScope(session.user.id);
    await assertOwnScopeWritable(session.user.id);
    const body = meetIdentityRestoreInput.safeParse(
        await jsonBody(request, MEET_IDENTITIES_RESTORE_MAX_BYTES),
    );
    if (!body.success)
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Invalid Meet identity archive",
            400,
        );
    return NextResponse.json(
        await restoreMeetIdentityArchive(scope, body.data),
    );
});
