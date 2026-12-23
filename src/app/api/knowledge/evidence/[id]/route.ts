import { NextResponse } from "next/server";
import { requireApiSession } from "@/lib/auth-server";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import {
    dropChangedFact,
    keepChangedFact,
} from "@/lib/knowledge/evidence-review";
import { jsonBody } from "@/lib/knowledge/route-helpers";

type IdContext = { params: Promise<{ id: string }> };

/**
 * Keep a fact whose evidence changed (`{revision}`): the words there now
 * support it, on the transcript revision the caller read (409 for another).
 */
export const PUT = apiHandler<IdContext>(async (request, context) => {
    const session = await requireApiSession(request);
    const { id } = await (context as IdContext).params;
    const { revision } = await jsonBody(request);
    if (typeof revision !== "number" || !Number.isInteger(revision)) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Expected the transcript revision",
            400,
            { field: "revision" },
        );
    }
    await keepChangedFact(session.user.id, id, revision);
    return NextResponse.json({ kept: true });
});

/** Drop the changed evidence; a fact left with none goes with it. */
export const DELETE = apiHandler<IdContext>(async (request, context) => {
    const session = await requireApiSession(request);
    const { id } = await (context as IdContext).params;
    await dropChangedFact(session.user.id, id);
    return NextResponse.json({ dropped: true });
});
