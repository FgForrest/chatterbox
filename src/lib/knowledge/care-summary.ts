import { openCareProblems } from "@/lib/knowledge/care";
import { openChangeCount } from "@/lib/knowledge/change-proposals";
import { careDuplicateCandidates } from "@/lib/knowledge/duplicates";
import { getOrgUserId } from "@/lib/org/config";

/** Count open Care problems, duplicate candidates and proposed changes waiting for a curator. */
export async function careCount(actorId: string): Promise<number> {
    const [problems, duplicates, changes] = await Promise.all([
        openCareProblems(actorId),
        careDuplicateCandidates(actorId),
        getOrgUserId().then((orgUserId) =>
            orgUserId ? openChangeCount(orgUserId) : 0,
        ),
    ]);
    return problems.length + duplicates.length + changes;
}
