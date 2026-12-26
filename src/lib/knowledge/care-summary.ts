import { userCuratesOrganizationNow } from "@/lib/authz/curator";
import { openCareProblems } from "@/lib/knowledge/care";
import { openChangeCount } from "@/lib/knowledge/change-proposals";
import { careDuplicateCandidates } from "@/lib/knowledge/duplicates";
import { organizationChangedFactCount } from "@/lib/knowledge/evidence-review";
import { listVocabularyProposals } from "@/lib/knowledge/vocabulary";
import { getOrgUserId } from "@/lib/org/config";

/** What waits for a curator in Care: problems, duplicate candidates, relations members suggested, changed facts and the changes their agent proposed. */
export async function careCount(actorId: string): Promise<number> {
    // Care opens for the Organization account too, which decides neither of these under identity-provider authorization.
    const curates = await userCuratesOrganizationNow(actorId);
    const [problems, duplicates, changes, facts, phrases] = await Promise.all([
        openCareProblems(actorId),
        careDuplicateCandidates(actorId),
        getOrgUserId().then((orgUserId) =>
            orgUserId ? openChangeCount(actorId, orgUserId) : 0,
        ),
        curates ? organizationChangedFactCount(actorId) : 0,
        curates ? listVocabularyProposals(actorId) : [],
    ]);
    const suggestions = phrases.filter(({ status }) => status === "open");
    return (
        problems.length +
        duplicates.length +
        changes +
        facts +
        suggestions.length
    );
}
