"use client";

import { ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useExtracted, useLocale } from "next-intl";
import { useState } from "react";
import { toast } from "sonner";
import { announceLearnReviewsChanged } from "@/components/learn/review-events";
import { FactSideName } from "@/components/people/known-facts";
import { Button } from "@/components/ui/button";
import { useDateTimeFormatter } from "@/hooks/use-date-time-formatter";
import { getApiErrorMessage } from "@/lib/api-errors";
import { itemDetailHref } from "@/lib/item-detail";
import type {
    ChangedFact,
    ChangedFacts as ChangedFactList,
} from "@/lib/knowledge/evidence-review";
import { useVocabularyLabels } from "@/lib/knowledge/vocabulary-labels";
import { formatClock } from "@/lib/topics/timeline";

/**
 * Facts whose evidence changed, each with the words a person confirmed and
 * the ones there now, to keep or to drop.
 */
export function ChangedFacts({ facts, more }: ChangedFactList) {
    const i18n = useExtracted();
    const router = useRouter();
    const [decided, setDecided] = useState<ReadonlySet<string>>(new Set());

    async function decide(fact: ChangedFact, decision: "keep" | "drop") {
        const { evidenceId, revision } = fact;
        setDecided((current) => new Set(current).add(evidenceId));
        const response = await fetch(
            `/api/knowledge/evidence/${evidenceId}`,
            decision === "keep"
                ? {
                      method: "PUT",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ revision }),
                  }
                : { method: "DELETE" },
        ).catch(() => null);
        if (!response?.ok) {
            setDecided((current) => {
                const left = new Set(current);
                left.delete(evidenceId);
                return left;
            });
            toast.error(await failure(response));
            // Nothing was wrong with the connection, so the list is out of date.
            if (!response) return;
        }
        announceLearnReviewsChanged();
        router.refresh();
    }

    async function failure(response: Response | null): Promise<string> {
        if (!response) return i18n("Could not reach the server");
        if (response.status === 404) {
            return i18n("This was decided meanwhile.");
        }
        // Only a fact that could be kept offers it, so a refusal is as good
        // as a conflict.
        return response.status === 409 || response.status === 400
            ? i18n("This recording changed meanwhile. Here it is as it is now.")
            : await getApiErrorMessage(
                  response,
                  i18n("Could not save your decision"),
              );
    }

    const waiting = facts.filter((fact) => !decided.has(fact.evidenceId));
    return (
        <div className="space-y-3">
            <ul className="space-y-3">
                {waiting.map((fact) => (
                    <li
                        key={fact.evidenceId}
                        className="space-y-2 rounded-lg border p-3 text-sm"
                    >
                        <ChangedFactBody fact={fact} />
                        <div className="flex gap-2">
                            {fact.keepable && (
                                <Button
                                    size="sm"
                                    variant="outline"
                                    onClick={() => void decide(fact, "keep")}
                                >
                                    {i18n("Keep")}
                                </Button>
                            )}
                            <Button
                                size="sm"
                                variant="outline"
                                onClick={() => void decide(fact, "drop")}
                            >
                                {i18n("Drop")}
                            </Button>
                        </div>
                    </li>
                ))}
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

function ChangedFactBody({ fact }: { fact: ChangedFact }) {
    const i18n = useExtracted();
    const labels = useVocabularyLabels();
    const locale = useLocale();
    const formatDateTime = useDateTimeFormatter();
    const { recording, startMs } = fact;

    function reason(): string {
        switch (fact.change) {
            case "words":
                return i18n(
                    "The transcript says something else there now. Keep the fact if the new words support it.",
                );
            case "speaker":
                return i18n(
                    "The speaker there changed and is someone from this fact again. Keep the fact if the words support it.",
                );
            case "unnamed":
                return i18n(
                    "Nobody is confirmed as the speaker there. Name them in the recording to keep the fact.",
                );
            case "other_speaker":
                return fact.speaker
                    ? i18n(
                          "{name} speaks there now, so the words are not about this fact. If it is true of them, add it on their page.",
                          { name: fact.speaker },
                      )
                    : i18n(
                          "Someone else speaks there now, so the words are not about this fact.",
                      );
            case "silent":
                return i18n(
                    "Nothing is said there any more, so nothing supports the fact.",
                );
        }
    }

    return (
        <>
            <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                <FactSideName side={fact.subject} />
                <span>
                    {labels.relation(fact.relation.key, fact.relation.label)}
                </span>
                <FactSideName side={fact.object} />
                {fact.scope === "org" && (
                    <span className="rounded-full border border-organization/20 bg-organization/5 px-1.5 py-0.5 text-[10px] leading-none text-organization">
                        {i18n("Organization")}
                    </span>
                )}
            </p>
            <p className="text-xs text-muted-foreground">
                <Link
                    href={itemDetailHref(recording.id, {
                        view: recording.view,
                        playFrom: recording.audioAvailable
                            ? startMs
                            : undefined,
                    })}
                    className="inline-flex items-center gap-1 text-primary hover:underline"
                >
                    <ArrowUpRight className="size-3 text-muted-foreground" />
                    {recording.title} {formatClock(startMs)}
                </Link>
                {" · "}
                {formatDateTime(recording.recordedAt, "absolute", locale)}
            </p>
            {fact.now === fact.before ? (
                <p className="break-words">“{fact.now}”</p>
            ) : (
                <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                    <dt className="text-muted-foreground">{i18n("Before")}</dt>
                    <dd className="min-w-0 break-words text-muted-foreground">
                        “{fact.before}”
                    </dd>
                    {fact.now && (
                        <>
                            <dt className="text-muted-foreground">
                                {i18n("Now")}
                            </dt>
                            <dd className="min-w-0 break-words">
                                “{fact.now}”
                            </dd>
                        </>
                    )}
                </dl>
            )}
            <p className="text-amber-700 dark:text-amber-400">{reason()}</p>
        </>
    );
}
