import { NextResponse } from "next/server";
import { z } from "zod";
import { requireApiSession } from "@/lib/auth-server";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { jsonBody } from "@/lib/knowledge/route-helpers";
import {
    createOrgType,
    createPrivateType,
    MAX_TYPE_LABEL_LENGTH,
} from "@/lib/knowledge/vocabulary";

const label = z.string().trim().min(1).max(MAX_TYPE_LABEL_LENGTH);
const typeKeys = z.array(z.string().min(1).max(64)).max(20);
const bodySchema = z.object({
    organization: z.boolean().optional(),
    type: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("entity"), label }),
        z.object({
            kind: z.literal("relation"),
            label,
            subjectTypes: typeKeys,
            objectTypes: typeKeys,
            objectKind: z.enum(["entity", "literal"]),
            cardinality: z.enum(["one", "many"]),
        }),
    ]),
});

/**
 * Create a kind of thing or a relation, `{ "type": {…} }`: one of the
 * caller's own, or the Organization's with `"organization": true` (its
 * curators only, 403). 409 when a type they see has the name.
 */
export const POST = apiHandler(async (request: Request) => {
    const session = await requireApiSession(request);
    const parsed = bodySchema.safeParse(await jsonBody(request));
    if (!parsed.success) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Invalid request body",
            400,
            { issues: parsed.error.flatten() },
        );
    }
    const { organization, type } = parsed.data;
    const key = organization
        ? await createOrgType(session.user.id, type)
        : await createPrivateType(session.user.id, type);
    return NextResponse.json({ key }, { status: 201 });
});
