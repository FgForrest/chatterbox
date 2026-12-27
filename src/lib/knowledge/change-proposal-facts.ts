import { requireProposalSubject } from "@/lib/knowledge/change-proposals";
import { ownedFacts } from "@/lib/knowledge/fact-page";

/**
 * The facts of a relation, or about a record, that one of the viewer's
 * proposals names, of the Almanac it is for and as the viewer may read
 * them: what unfolds under a change. 404 for a proposal or subject it does not name.
 */
export async function proposalFacts(
    actorId: string,
    proposalId: string,
    subject: { relation: string } | { record: string },
    limit: number,
): ReturnType<typeof ownedFacts> {
    const { ownerId, recordKind } = await requireProposalSubject(
        actorId,
        proposalId,
        subject,
    );
    if ("relation" in subject) {
        return ownedFacts(
            actorId,
            ownerId,
            { relationKey: subject.relation },
            limit,
        );
    }
    return ownedFacts(
        actorId,
        ownerId,
        recordKind === "person"
            ? { personId: subject.record }
            : { entityId: subject.record },
        limit,
    );
}
