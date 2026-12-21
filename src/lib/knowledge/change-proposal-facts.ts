import { requireProposalRelation } from "@/lib/knowledge/change-proposals";
import { organizationRelationFacts } from "@/lib/knowledge/fact-page";

/**
 * The Organization's facts of a relation one of its proposals changes, as
 * the viewer, a curator, may read them: what Care unfolds under a change.
 * 404 for a proposal or relation it does not name.
 */
export async function proposalRelationFacts(
    actorId: string,
    proposalId: string,
    relationKey: string,
    limit: number,
): ReturnType<typeof organizationRelationFacts> {
    const orgUserId = await requireProposalRelation(
        actorId,
        proposalId,
        relationKey,
    );
    return organizationRelationFacts(actorId, orgUserId, relationKey, limit);
}
