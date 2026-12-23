"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useExtracted } from "next-intl";
import { useState } from "react";
import { toast } from "sonner";
import { announceLearnReviewsChanged } from "@/components/learn/review-events";
import { Button } from "@/components/ui/button";
import { getApiErrorMessage } from "@/lib/api-errors";
import type { OrganizationTwin } from "@/lib/knowledge/organization-twins";
import { useVocabularyLabels } from "@/lib/knowledge/vocabulary-labels";

/**
 * The viewer's own records the Organization has too, each to merge into the
 * Organization's or to keep apart.
 */
export function OrganizationTwins({
    twins,
    more,
}: {
    twins: OrganizationTwin[];
    more: number;
}) {
    const i18n = useExtracted();
    const labels = useVocabularyLabels();
    const router = useRouter();
    const [decided, setDecided] = useState<ReadonlySet<string>>(new Set());

    async function decide(twin: OrganizationTwin, decision: "merge" | "keep") {
        const { kind, own, organization } = twin;
        setDecided((current) => new Set(current).add(own.id));
        const [url, body] =
            decision === "merge"
                ? [
                      kind === "person"
                          ? `/api/people/${own.id}`
                          : `/api/knowledge/entities/${own.id}`,
                      { mergeIntoId: organization.id },
                  ]
                : [
                      "/api/knowledge/organization-twins",
                      {
                          kind,
                          ownId: own.id,
                          organizationId: organization.id,
                      },
                  ];
        const response = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        }).catch(() => null);
        if (!response?.ok) {
            setDecided((current) => {
                const left = new Set(current);
                left.delete(own.id);
                return left;
            });
            toast.error(
                response
                    ? await getApiErrorMessage(
                          response,
                          i18n("Could not save your decision"),
                      )
                    : i18n("Could not reach the server"),
            );
            // Nothing was wrong with the connection, so the list is out of date.
            if (!response) return;
        }
        announceLearnReviewsChanged();
        router.refresh();
    }

    const waiting = twins.filter((twin) => !decided.has(twin.own.id));
    return (
        <div className="space-y-3">
            <ul className="divide-y rounded-lg border empty:hidden">
                {waiting.map((twin) => {
                    const page =
                        twin.kind === "person" ? "/almanac" : "/almanac/things";
                    return (
                        <li
                            key={twin.own.id}
                            className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 p-3 text-sm"
                        >
                            <div className="min-w-0 space-y-0.5">
                                <p className="break-words font-medium">
                                    <Link
                                        href={`${page}/${twin.own.id}`}
                                        className="hover:underline"
                                    >
                                        {twin.own.name}
                                    </Link>
                                </p>
                                <p className="break-words text-xs text-muted-foreground">
                                    {twin.type
                                        ? labels.entityType(
                                              twin.type.key,
                                              twin.type.label ?? undefined,
                                          )
                                        : twin.email}
                                </p>
                                <p className="break-words text-xs text-muted-foreground">
                                    {i18n("In the Organization:")}{" "}
                                    <Link
                                        href={`${page}/${twin.organization.id}`}
                                        className="text-organization hover:underline"
                                    >
                                        {twin.organization.name}
                                    </Link>
                                </p>
                            </div>
                            <div className="flex shrink-0 gap-2">
                                <Button
                                    size="sm"
                                    onClick={() => void decide(twin, "merge")}
                                >
                                    {i18n("Merge")}
                                </Button>
                                <Button
                                    size="sm"
                                    variant="outline"
                                    onClick={() => void decide(twin, "keep")}
                                >
                                    {i18n("Not the same")}
                                </Button>
                            </div>
                        </li>
                    );
                })}
            </ul>
            {more > 0 && (
                <p className="text-sm text-muted-foreground">
                    {i18n(
                        "{count, plural, one {# more follows once you decide these.} other {# more follow once you decide these.}}",
                        { count: more },
                    )}
                </p>
            )}
        </div>
    );
}
