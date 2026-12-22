import Link from "next/link";
import { getExtracted, getLocale } from "next-intl/server";
import { TypeCreator } from "@/components/people/type-creator";
import { VocabularyList } from "@/components/people/vocabulary-list";
import { requireAuth } from "@/lib/auth-server";
import { userCuratesOrganizationNow } from "@/lib/authz/curator";
import { listOwnTypes, vocabularyVisibleTo } from "@/lib/knowledge/vocabulary";
import { getVocabularyLabels } from "@/lib/knowledge/vocabulary-labels-server";
import { getOrgUserId } from "@/lib/org/config";

export const dynamic = "force-dynamic";

/**
 * The viewer's own knowledge types to add and tend: a member's private ones, the
 * Organization's for its account, where those a share adopted from a
 * member come first until kept, renamed or merged (maintainer, 2026-09-29).
 * Each merges into another of its kind the viewer has, or a core one.
 */
export default async function VocabularyPage({
    searchParams,
}: {
    searchParams?: Promise<{ scope?: string }>;
} = {}) {
    const session = await requireAuth();
    const labels = await getVocabularyLabels();
    const i18n = await getExtracted();
    const userId = session.user.id;
    const canCurate = await userCuratesOrganizationNow(userId);
    const orgUserId = await getOrgUserId();
    const organization =
        canCurate &&
        (userId === orgUserId || (await searchParams)?.scope !== "personal");
    const ownerUserId = organization && orgUserId ? orgUserId : userId;
    const [types, vocabulary] = await Promise.all([
        listOwnTypes(ownerUserId),
        vocabularyVisibleTo(userId),
    ]);
    const ownLayer = organization ? "org" : "private";
    const collator = new Intl.Collator(await getLocale());
    const targets = [...vocabulary.entityTypes, ...vocabulary.relationTypes]
        .filter((type) => type.layer === "core" || type.layer === ownLayer)
        // Entities never become people.
        .filter((type) => !(type.kind === "entity" && type.key === "person"))
        .map((type) => ({
            kind: type.kind,
            key: type.key,
            label:
                type.kind === "entity"
                    ? labels.entityType(type.key, type.label)
                    : labels.relation(type.key, type.label),
            core: type.layer === "core",
        }))
        .sort((a, b) => collator.compare(a.label, b.label));
    // The Organization's types use nothing private. A private type the
    // Organization adopted gives way to the Organization's.
    const usable = [
        ...vocabulary.entityTypes,
        ...vocabulary.relationTypes,
    ].filter((type) =>
        organization ? type.layer !== "private" : !type.adoptedAsKey,
    );
    const names = usable.map((type) => ({
        kind: type.kind,
        key: type.key,
        label:
            type.kind === "entity"
                ? labels.entityType(type.key, type.label)
                : labels.relation(type.key, type.label),
    }));
    const relatable = names
        .filter((type) => type.kind === "entity")
        .sort(
            (a, b) =>
                Number(b.key === "person") - Number(a.key === "person") ||
                collator.compare(a.label, b.label),
        );
    const entityTypeLabels = Object.fromEntries(
        vocabulary.entityTypes.map((type) => [
            type.key,
            labels.entityType(type.key, type.label),
        ]),
    );

    return (
        <div className="mx-auto max-w-3xl space-y-6">
            {canCurate && userId !== orgUserId && (
                <nav className="flex gap-4 text-sm">
                    <Link
                        href="/almanac/vocabulary"
                        aria-current={organization ? "page" : undefined}
                    >
                        {i18n("Organization vocabulary")}
                    </Link>
                    <Link
                        href="/almanac/vocabulary?scope=personal"
                        aria-current={!organization ? "page" : undefined}
                    >
                        {i18n("Your vocabulary")}
                    </Link>
                </nav>
            )}
            <section className="space-y-2">
                <h1 className="text-xl font-semibold">
                    {organization
                        ? i18n("Organization vocabulary")
                        : i18n("Your vocabulary")}
                </h1>
                <p className="text-sm text-muted-foreground">
                    {organization
                        ? i18n(
                              "The kinds of things and relations the Organization's knowledge uses. Those a share brought from a member come first: keep, rename, merge or delete them.",
                          )
                        : i18n(
                              "The kinds of things and relations only your knowledge uses.",
                          )}
                </p>
            </section>
            <TypeCreator
                // A draft for one vocabulary never lands in the other.
                key={ownLayer}
                organization={organization}
                entityTypes={relatable}
                names={names}
            />
            <VocabularyList
                types={types}
                targets={targets}
                entityTypeLabels={entityTypeLabels}
                organization={organization}
            />
        </div>
    );
}
