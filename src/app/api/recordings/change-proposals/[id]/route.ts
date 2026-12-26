import { NextResponse } from "next/server";
import { z } from "zod";
import { requireApiSession } from "@/lib/auth-server";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { readEventOrigin } from "@/lib/events/origin";
import { jsonBody } from "@/lib/knowledge/route-helpers";
import { MAX_RECORDING_CHANGES } from "@/lib/recordings/change-proposal-store";
import { decideRecordingChanges } from "@/lib/recordings/change-proposals";

type ProposalContext = { params: Promise<{ id: string }> };

const bodySchema = z.object({
    decision: z.enum(["apply", "decline"]),
    changes: z
        .array(
            z
                .number()
                .int()
                .min(0)
                .max(MAX_RECORDING_CHANGES - 1),
        )
        .min(1)
        .max(MAX_RECORDING_CHANGES),
});

/**
 * A person applies or declines changes their agent proposed to their own
 * recordings, by index (`{decision, changes}`). Each is decided on its own;
 * one decided already keeps its outcome. Answers what became of each.
 */
export const POST = apiHandler<ProposalContext>(async (request, context) => {
    const session = await requireApiSession(request);
    const { id } = await (context as ProposalContext).params;
    const body = bodySchema.safeParse(await jsonBody(request));
    if (!body.success) {
        throw new AppError(ErrorCode.INVALID_INPUT, "Invalid decision", 400);
    }
    const decided = await decideRecordingChanges(
        session.user.id,
        id,
        body.data.decision,
        body.data.changes,
        { origin: readEventOrigin(request.headers) },
    );
    return NextResponse.json({ decided });
});
