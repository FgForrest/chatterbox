import { NextResponse } from "next/server";
import { z } from "zod";
import { requireApiSession } from "@/lib/auth-server";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { proposalRelationFacts } from "@/lib/knowledge/change-proposal-facts";

type ProposalContext = { params: Promise<{ id: string }> };

const FACTS_SHOWN = 100;

/**
 * `?relation=<key>`: the Organization's facts of a relation the proposal
 * changes, as the curator may read them, with where each was said.
 */
export const GET = apiHandler<ProposalContext>(async (request, context) => {
    const session = await requireApiSession(request);
    const { id } = await (context as ProposalContext).params;
    const relation = z
        .string()
        .min(1)
        .max(100)
        .safeParse(new URL(request.url).searchParams.get("relation"));
    if (!relation.success) {
        throw new AppError(ErrorCode.INVALID_INPUT, "Invalid relation", 400);
    }
    return NextResponse.json(
        await proposalRelationFacts(
            session.user.id,
            id,
            relation.data,
            FACTS_SHOWN,
        ),
    );
});
