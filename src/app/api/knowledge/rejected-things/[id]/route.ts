import { NextResponse } from "next/server";
import { requireApiSession } from "@/lib/auth-server";
import { apiHandler } from "@/lib/errors";
import { allowRejectedThing } from "@/lib/knowledge/rejected-things";

type IdContext = { params: Promise<{ id: string }> };

/** A curator lets Learn and sharing bring a rejected thing back. */
export const DELETE = apiHandler<IdContext>(async (request, context) => {
    const session = await requireApiSession(request);
    const { id } = await (context as IdContext).params;
    await allowRejectedThing(session.user.id, id);
    return NextResponse.json({ allowed: true });
});
