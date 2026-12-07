import { NextResponse } from "next/server";
import { apiHandler } from "@/lib/errors";
import {
    invalid,
    readTaskBody,
    requireTaskViewer,
} from "@/lib/tasks/route-helpers";
import {
    applyRoutedTaskProposal,
    rejectRoutedTaskProposal,
} from "@/lib/tasks/routing";

type ProposalContext = { params: Promise<{ proposalId: string }> };

/** Decide a proposal from the inbox without identifying its source item. */
export const PATCH = apiHandler<ProposalContext>(async (request, context) => {
    const { proposalId } = await (context as ProposalContext).params;
    const viewer = await requireTaskViewer(request);
    const { decision } = await readTaskBody(request);
    if (decision === "apply")
        return NextResponse.json(
            await applyRoutedTaskProposal(viewer, null, proposalId),
        );
    if (decision === "reject")
        return NextResponse.json(
            await rejectRoutedTaskProposal(viewer, null, proposalId),
        );
    throw invalid("Expected an apply or reject decision", "decision");
});
