import { NextResponse } from "next/server";
import { requireApiSession } from "@/lib/auth-server";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { resolveArchiveScope } from "@/lib/export/resolve-archive-scope";
import { jsonBody } from "@/lib/knowledge/route-helpers";
import {
    LEARN_SEEN_RESTORE_MAX_BYTES,
    restoreSeenNameArchive,
    seenNameRestoreInput,
} from "@/lib/learn/seen-name-archive";
import { assertOwnScopeWritable } from "@/lib/org/config";

export const POST = apiHandler(async (request) => {
    const session = await requireApiSession(request);
    const scope = await resolveArchiveScope(session.user.id);
    await assertOwnScopeWritable(session.user.id);
    const body = seenNameRestoreInput.safeParse(
        await jsonBody(request, LEARN_SEEN_RESTORE_MAX_BYTES),
    );
    if (!body.success) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Invalid Learn name archive",
            400,
        );
    }
    return NextResponse.json(await restoreSeenNameArchive(scope, body.data));
});
