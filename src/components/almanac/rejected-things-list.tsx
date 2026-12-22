"use client";

import { useRouter } from "next/navigation";
import { useExtracted, useFormatter } from "next-intl";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { getApiErrorMessage } from "@/lib/api-errors";
import type { RejectedThingView } from "@/lib/knowledge/rejected-things";
import { useVocabularyLabels } from "@/lib/knowledge/vocabulary-labels";

/** Things curators rejected for good, each of which a curator may allow again. */
export function RejectedThingsList({
    things,
    onAllowed,
}: {
    things: RejectedThingView[];
    onAllowed: (id: string) => void;
}) {
    const i18n = useExtracted();
    const format = useFormatter();
    const router = useRouter();
    const labels = useVocabularyLabels();
    const [busy, setBusy] = useState<string | null>(null);

    async function allow(thing: RejectedThingView) {
        if (busy) return;
        setBusy(thing.id);
        try {
            const response = await fetch(
                `/api/knowledge/rejected-things/${encodeURIComponent(thing.id)}`,
                { method: "DELETE" },
            );
            // 404: allowed meanwhile, which is what was asked for.
            if (!response.ok && response.status !== 404)
                throw new Error(await getApiErrorMessage(response, ""));
            onAllowed(thing.id);
            toast.success(
                i18n("{name} may come back to the Almanac.", {
                    name: thing.name,
                }),
            );
            router.refresh();
        } catch (error) {
            toast.error(
                error instanceof Error && error.message
                    ? error.message
                    : i18n("Could not allow it again. Try again."),
            );
        } finally {
            setBusy(null);
        }
    }

    function decided(thing: RejectedThingView): string {
        const date = format.dateTime(new Date(thing.rejectedAt), {
            dateStyle: "medium",
        });
        return thing.rejectedBy
            ? i18n("Rejected by {name}, {date}", {
                  name: thing.rejectedBy,
                  date,
              })
            : i18n("Rejected, {date}", { date });
    }

    return (
        <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
                {i18n(
                    "Learn does not suggest these for the Organization, and sharing does not add them. Allowing one again does not bring back what was deleted.",
                )}
            </p>
            {things.length === 0 ? (
                <p className="py-10 text-center text-sm text-muted-foreground">
                    {i18n("Nothing is rejected.")}
                </p>
            ) : (
                <ul className="space-y-2">
                    {things.map((thing) => (
                        <li
                            key={thing.id}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm"
                        >
                            <div className="min-w-0">
                                <p className="break-words font-medium">
                                    {i18n("{name} ({type})", {
                                        name: thing.name,
                                        type: labels.entityType(
                                            thing.typeKey,
                                            thing.typeLabel,
                                        ),
                                    })}
                                </p>
                                <p className="text-xs text-muted-foreground">
                                    {decided(thing)}
                                </p>
                            </div>
                            <Button
                                size="sm"
                                variant="outline"
                                disabled={busy !== null}
                                aria-label={i18n("Allow {name} again", {
                                    name: thing.name,
                                })}
                                onClick={() => void allow(thing)}
                            >
                                {i18n("Allow again")}
                            </Button>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}
