import { NextResponse } from "next/server";
import { z } from "zod";
import { requireApiSession } from "@/lib/auth-server";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { dismissOrganizationTwin } from "@/lib/knowledge/organization-twins";
import { jsonBody } from "@/lib/knowledge/route-helpers";

const pair = z.object({
    kind: z.enum(["person", "entity"]),
    ownId: z.string().min(1).max(64),
    organizationId: z.string().min(1).max(64),
});

/**
 * Stop offering to merge the caller's own record into the Organization's:
 * they are not the same. Merging goes through the record's own route.
 */
export const POST = apiHandler(async (request) => {
    const session = await requireApiSession(request);
    const body = pair.safeParse(await jsonBody(request));
    if (!body.success) {
        throw new AppError(ErrorCode.INVALID_INPUT, "Invalid pair", 400);
    }
    const { kind, ownId, organizationId } = body.data;
    await dismissOrganizationTwin(session.user.id, kind, ownId, organizationId);
    return NextResponse.json({ dismissed: true });
});
