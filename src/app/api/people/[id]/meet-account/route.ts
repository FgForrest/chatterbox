import { NextResponse } from "next/server";
import { z } from "zod";
import { requireApiSession } from "@/lib/auth-server";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { changePersonMeetAccount } from "@/lib/knowledge/people";
import { jsonBody } from "@/lib/knowledge/route-helpers";

type Context = { params: Promise<{ id: string }> };
const requestSchema = z.discriminatedUnion("action", [
    z.object({ action: z.literal("unlink") }).strict(),
    z
        .object({
            action: z.literal("undo"),
            id: z.string().regex(/^[A-Za-z0-9_-]{21}$/),
        })
        .strict(),
]);

export const POST = apiHandler<Context>(async (request, context) => {
    const session = await requireApiSession(request);
    const { id } = await (context as Context).params;
    const parsed = requestSchema.safeParse(await jsonBody(request, 1024));
    if (!parsed.success)
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Invalid Meet account action",
            400,
        );
    return NextResponse.json(
        await changePersonMeetAccount(session.user.id, id, parsed.data),
    );
});
