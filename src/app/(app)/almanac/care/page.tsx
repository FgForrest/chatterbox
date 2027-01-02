import { notFound } from "next/navigation";
import { getExtracted } from "next-intl/server";
import { CareQueue } from "@/components/almanac/care-queue";
import { requireAuth } from "@/lib/auth-server";
import { userCuratesOrganizationNow } from "@/lib/authz/curator";
import { canOpenCare } from "@/lib/knowledge/care-access";
import { listChangeProposals } from "@/lib/knowledge/change-proposals";
import { listDuplicateCandidates } from "@/lib/knowledge/duplicates";
import { organizationChangedFacts } from "@/lib/knowledge/evidence-review";
import { groupPhrases } from "@/lib/knowledge/phrase-groups";
import { listRejectedThings } from "@/lib/knowledge/rejected-things";
import {
    listVocabularyProposals,
    vocabularyVisibleTo,
} from "@/lib/knowledge/vocabulary";
import { getVocabularyLabels } from "@/lib/knowledge/vocabulary-labels-server";

export const dynamic = "force-dynamic";

export default async function CarePage({
    searchParams,
}: {
    searchParams: Promise<{ proposal?: string | string[] }>;
}) {
    const session = await requireAuth();
    if (!(await canOpenCare(session.user.id))) notFound();
    // The Organization account opens Care too, but decides no suggestions under identity-provider authorization.
    const curates = await userCuratesOrganizationNow(session.user.id);
    const [
        initial,
        proposals,
        rejected,
        phrases,
        vocabulary,
        changedFacts,
        labels,
        i18n,
        { proposal },
    ] = await Promise.all([
        listDuplicateCandidates(session.user.id, { kind: "person" }),
        listChangeProposals(session.user.id),
        listRejectedThings(session.user.id),
        curates ? listVocabularyProposals(session.user.id) : [],
        // What a suggestion may become: the Organization's and the core's.
        vocabularyVisibleTo(session.user.id, { sharedOnly: true }),
        organizationChangedFacts(session.user.id),
        getVocabularyLabels(),
        getExtracted(),
        searchParams,
    ]);
    const entityTypes = [
        { key: "person", label: labels.entityType("person") },
        ...vocabulary.entityTypes
            .filter((type) => type.key !== "person" && !type.adoptedAsKey)
            .map((type) => ({
                key: type.key,
                label: labels.entityType(type.key, type.label),
            })),
    ];
    const relationTypes = vocabulary.relationTypes
        .filter((type) => !type.adoptedAsKey)
        .map((type) => ({
            key: type.key,
            label: labels.relation(type.key, type.label),
        }));
    return (
        <section className="space-y-4">
            <div>
                <h1 className="text-xl font-semibold">
                    {i18n("Organization care")}
                </h1>
                <p className="text-sm text-muted-foreground">
                    {i18n(
                        "Keep the Organization Almanac in order. Every suggestion shows why it is here.",
                    )}
                </p>
            </div>
            <CareQueue
                initial={initial}
                sessionKey={session.user.id}
                proposals={proposals}
                rejected={rejected}
                suggestions={{
                    phrases,
                    groups: groupPhrases(phrases),
                    entityTypes,
                    relationTypes,
                }}
                changedFacts={changedFacts}
                focusProposal={typeof proposal === "string" ? proposal : null}
            />
        </section>
    );
}
