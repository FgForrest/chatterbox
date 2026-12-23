import { NextResponse } from "next/server";
import { z } from "zod";
import { requireApiSession } from "@/lib/auth-server";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { proposalFacts } from "@/lib/knowledge/change-proposal-facts";

type ProposalContext = { params: Promise<{ id: string }> };

const FACTS_SHOWN = 100;

const keySchema = z.string().min(1).max(100);
const subjectSchema = z.union([
    z.object({ record: keySchema }),
    z.object({ relation: keySchema }),
]);

/**
 * `?relation=<key>` or `?record=<id>`: the facts of a relation, or about a
 * person or thing, that the caller's proposal names, of the Almanac it is for
 * and as the caller may read them, with where each was said.
 */
export const GET = apiHandler<ProposalContext>(async (request, context) => {
    const session = await requireApiSession(request);
    const { id } = await (context as ProposalContext).params;
    const query = new URL(request.url).searchParams;
    const subject = subjectSchema.safeParse(
        query.has("record")
            ? { record: query.get("record") }
            : { relation: query.get("relation") },
    );
    if (!subject.success) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Invalid relation or record",
            400,
        );
    }
    return NextResponse.json(
        await proposalFacts(session.user.id, id, subject.data, FACTS_SHOWN),
    );
});
