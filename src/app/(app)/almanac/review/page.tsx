import { and, eq, inArray } from "drizzle-orm";
import Link from "next/link";
import { getExtracted } from "next-intl/server";
import { ChangeProposalList } from "@/components/almanac/change-proposal-list";
import { ChangedFacts } from "@/components/almanac/changed-facts";
import { OrganizationTwins } from "@/components/almanac/organization-twins";
import { SuggestedRelations } from "@/components/people/suggested-relations";
import { db } from "@/db";
import { chatterItems } from "@/db/schema";
import { requireAuth } from "@/lib/auth-server";
import { userCuratesOrganizationNow } from "@/lib/authz/curator";
import { itemDetailHref } from "@/lib/item-detail";
import { listChangeProposals } from "@/lib/knowledge/change-proposals";
import { changedFactsFor } from "@/lib/knowledge/evidence-review";
import { organizationTwins } from "@/lib/knowledge/organization-twins";
import { groupPhrases } from "@/lib/knowledge/phrase-groups";
import {
    listVocabularyProposals,
    vocabularyVisibleTo,
} from "@/lib/knowledge/vocabulary";
import { getVocabularyLabels } from "@/lib/knowledge/vocabulary-labels-server";
import { reviewQueue } from "@/lib/learn/pending";
import { getOrgUserId, isOrgAccount } from "@/lib/org/config";
import { sharedItemCondition } from "@/lib/sharing/shared";
import { taskViewer } from "@/lib/tasks/access";
import { recordingsAwaitingTaskReview } from "@/lib/tasks/tasks";

export const dynamic = "force-dynamic";

export default async function ReviewQueuePage({
    searchParams,
}: {
    searchParams: Promise<{ proposal?: string | string[] }>;
}) {
    const session = await requireAuth();
    const { proposal } = await searchParams;
    const focus = typeof proposal === "string" ? proposal : null;
    const labels = await getVocabularyLabels();
    const i18n = await getExtracted();
    const organization = await userCuratesOrganizationNow(session.user.id);
    const orgUserId = await getOrgUserId();
    const [rows, changed, twins, proposals] = await Promise.all([
        reviewQueue(session.user.id),
        changedFactsFor(session.user.id),
        organizationTwins(session.user.id),
        isOrgAccount(session.user.id).then((organizationAccount) =>
            organizationAccount
                ? []
                : listChangeProposals(session.user.id, "personal"),
        ),
    ]);
    const openProposals = proposals.filter(
        (proposal) => proposal.openChanges > 0,
    );
    const decidedProposals = proposals.filter(
        (proposal) => proposal.openChanges === 0,
    );
    const taskRows = await recordingsAwaitingTaskReview(
        await taskViewer({ id: session.user.id, email: session.user.email }),
    );
    const sharedTaskItems = new Set(
        orgUserId && taskRows.length > 0
            ? (
                  await db
                      .select({ id: chatterItems.id })
                      .from(chatterItems)
                      .where(
                          and(
                              inArray(
                                  chatterItems.id,
                                  taskRows.map((row) => row.recordingId),
                              ),
                              eq(chatterItems.userId, session.user.id),
                              sharedItemCondition(orgUserId),
                          ),
                      )
              ).map((row) => row.id)
            : [],
    );
    const phrases = organization
        ? await listVocabularyProposals(session.user.id)
        : [];
    // What a suggestion may become: the Organization's and the core's.
    const vocabulary = organization
        ? await vocabularyVisibleTo(session.user.id, { sharedOnly: true })
        : { entityTypes: [], relationTypes: [] };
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

    const nothingWaits =
        rows.length === 0 &&
        taskRows.length === 0 &&
        changed.own.facts.length === 0 &&
        twins.twins.length === 0 &&
        openProposals.length === 0;

    return (
        <div className="mx-auto max-w-3xl space-y-8">
            <section className="space-y-3">
                <h1 className="text-xl font-semibold">
                    {i18n("Waiting for review")}
                </h1>
                {nothingWaits && (
                    <p className="text-sm text-muted-foreground">
                        {i18n("Nothing waits for your review.")}
                    </p>
                )}
                {rows.length > 0 && (
                    <ul className="divide-y rounded-lg border">
                        {rows.map((row) => (
                            <li
                                key={`${row.id}:${row.view}`}
                                className="flex items-center justify-between gap-4 p-3 text-sm"
                            >
                                <span className="min-w-0 truncate">
                                    {row.filename}
                                </span>
                                <Link
                                    href={itemDetailHref(row.id, {
                                        view: row.view,
                                    })}
                                    className="shrink-0 text-primary hover:underline"
                                >
                                    {row.view === "org"
                                        ? i18n("Open the Organization library")
                                        : i18n("Review")}
                                </Link>
                            </li>
                        ))}
                    </ul>
                )}
            </section>
            {proposals.length > 0 && (
                <section className="space-y-3">
                    <h2 className="text-lg font-semibold">
                        {i18n("Proposed by your agent")}
                    </h2>
                    <p className="text-sm text-muted-foreground">
                        {i18n(
                            "Changes to your own Almanac. Nothing changes until you apply them.",
                        )}
                    </p>
                    <ChangeProposalList
                        personal
                        proposals={openProposals}
                        focus={focus}
                    />
                    {decidedProposals.length > 0 && (
                        <details
                            open={decidedProposals.some(
                                (proposal) => proposal.id === focus,
                            )}
                        >
                            <summary className="cursor-pointer text-sm text-muted-foreground">
                                {i18n("Decided earlier ({count, number})", {
                                    count: decidedProposals.length,
                                })}
                            </summary>
                            <div className="mt-3">
                                <ChangeProposalList
                                    personal
                                    proposals={decidedProposals}
                                    focus={focus}
                                />
                            </div>
                        </details>
                    )}
                </section>
            )}
            {taskRows.length > 0 && (
                <section className="space-y-3">
                    <h2 className="text-lg font-semibold">
                        {i18n("Proposed tasks")}
                    </h2>
                    <ul className="divide-y rounded-lg border">
                        {taskRows.map((row) => (
                            <li
                                key={row.recordingId}
                                className="flex items-center justify-between gap-4 p-3 text-sm"
                            >
                                <span className="min-w-0 truncate">
                                    {row.title}
                                </span>
                                <span className="flex shrink-0 items-center gap-4">
                                    <span className="text-muted-foreground">
                                        {i18n(
                                            "{count, plural, one {# task} other {# tasks}}",
                                            { count: row.proposals },
                                        )}
                                    </span>
                                    <Link
                                        href={itemDetailHref(row.recordingId, {
                                            view: sharedTaskItems.has(
                                                row.recordingId,
                                            )
                                                ? "org"
                                                : "private",
                                        })}
                                        className="text-primary hover:underline"
                                    >
                                        {sharedTaskItems.has(row.recordingId)
                                            ? i18n(
                                                  "Open the Organization library",
                                              )
                                            : i18n("Review")}
                                    </Link>
                                </span>
                            </li>
                        ))}
                    </ul>
                </section>
            )}
            {changed.own.facts.length > 0 && (
                <section className="space-y-3">
                    <h2 className="text-lg font-semibold">
                        {i18n("Facts to check")}
                    </h2>
                    <p className="text-sm text-muted-foreground">
                        {i18n(
                            "Their transcript or speaker changed after someone confirmed them. They are not shown or used until you decide.",
                        )}
                    </p>
                    <ChangedFacts {...changed.own} />
                </section>
            )}
            {twins.twins.length > 0 && (
                <section className="space-y-3">
                    <h2 className="text-lg font-semibold">
                        {i18n("Perhaps the same in the Organization")}
                    </h2>
                    <p className="text-sm text-muted-foreground">
                        {i18n(
                            "Your own records whose name looks like another form of a name the Organization has. Merging moves your nicknames, facts and transcript links to the Organization's record, and your name for it stays as your nickname. Your facts and notes stay visible only to you. It cannot be undone.",
                        )}
                    </p>
                    <OrganizationTwins {...twins} />
                </section>
            )}
            {changed.organization.facts.length > 0 && (
                <section className="space-y-3">
                    <h2 className="text-lg font-semibold">
                        {i18n("Organization facts to check")}
                    </h2>
                    <p className="text-sm text-muted-foreground">
                        {i18n(
                            "From recordings other people shared. The owner of the recording or any curator can decide.",
                        )}
                    </p>
                    <ChangedFacts {...changed.organization} />
                </section>
            )}
            {organization && (
                <section className="space-y-3">
                    <h2 className="text-lg font-semibold">
                        {i18n("Relations members suggested")}
                    </h2>
                    <SuggestedRelations
                        phrases={phrases}
                        groups={groupPhrases(phrases)}
                        entityTypes={entityTypes}
                        relationTypes={relationTypes}
                    />
                </section>
            )}
        </div>
    );
}
