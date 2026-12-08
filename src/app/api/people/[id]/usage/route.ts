import { NextResponse } from "next/server";
import { requireApiSession } from "@/lib/auth-server";
import { apiHandler } from "@/lib/errors";
import { getPersonUsage } from "@/lib/knowledge/people";

type IdContext = { params: Promise<{ id: string }> };

export const GET = apiHandler<IdContext>(async (request, context) => {
    const session = await requireApiSession(request);
    const { id } = await (context as IdContext).params;
    const usage = await getPersonUsage(session.user.id, id);

    return NextResponse.json(
        { usage },
        {
            headers: { "Cache-Control": "private, no-store" },
        },
    );
});
