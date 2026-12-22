import { requireProposalSubject } from "@/lib/knowledge/change-proposals";
import { organizationFacts } from "@/lib/knowledge/fact-page";

/**
 * The Organization's facts of a relation, or about a record, that one of its
 * proposals names, as the viewer, a curator, may read them: what Care
 * unfolds under a change. 404 for a proposal or subject it does not name.
 */
export async function proposalFacts(
    actorId: string,
    proposalId: string,
    subject: { relation: string } | { record: string },
    limit: number,
): ReturnType<typeof organizationFacts> {
    const { orgUserId, recordKind } = await requireProposalSubject(
        actorId,
        proposalId,
        subject,
    );
    if ("relation" in subject) {
        return organizationFacts(
            actorId,
            orgUserId,
            { relationKey: subject.relation },
            limit,
        );
    }
    return organizationFacts(
        actorId,
        orgUserId,
        recordKind === "person"
            ? { personId: subject.record }
            : { entityId: subject.record },
        limit,
    );
}
