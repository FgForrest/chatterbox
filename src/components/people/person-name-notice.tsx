"use client";

import { useExtracted } from "next-intl";
import { Button } from "@/components/ui/button";
import type { ApiErrorBody } from "@/lib/api-errors";
import type {
    PersonNameIssue,
    SuggestedEntityType,
} from "@/lib/knowledge/person-name-check";

export function personNameIssueFromApi(
    error: ApiErrorBody,
): PersonNameIssue | null {
    if (error.code !== "PERSON_NAME_CHECK") return null;
    const reason = error.details?.reason;
    const suggestion = error.details?.suggestion;
    const suggestsType =
        typeof suggestion === "object" &&
        suggestion !== null &&
        "kind" in suggestion &&
        suggestion.kind === "entity" &&
        "typeKey" in suggestion &&
        suggestion.typeKey === reason;
    if (reason === "email") return { status: "reject", reason };
    switch (reason) {
        case "team":
        case "organization":
        case "product":
            return {
                status: "warn",
                reason,
                ...(suggestsType && {
                    suggestion: { kind: "entity", typeKey: reason },
                }),
            };
        case "single_name":
        case "role":
        case "bot":
        case "login_or_initials":
        case "everyday_word":
        case "not_a_name":
            return { status: "warn", reason };
        default:
            return null;
    }
}

export function PersonNameNotice({
    issue,
    pending,
    onConfirm,
    onAddThing,
    selected,
    reasonId,
}: {
    issue?: PersonNameIssue | null;
    pending: boolean;
    onConfirm: () => void;
    onAddThing?: (typeKey: SuggestedEntityType) => void;
    selected?: "person" | SuggestedEntityType | null;
    reasonId?: string;
}) {
    const i18n = useExtracted();
    const messages = {
        email: i18n(
            "Enter the person's name and add the email address on their page.",
        ),
        single_name: i18n("This name has only one name word."),
        role: i18n("This looks like a role."),
        bot: i18n("This looks like a bot or automated assistant."),
        login_or_initials: i18n("This looks like a login or initials."),
        everyday_word: i18n("This looks like everyday words."),
        not_a_name: i18n("This does not look like a person's name."),
        team: i18n("This looks like a team."),
        organization: i18n("This looks like an organization."),
        product: i18n("This looks like a product or system."),
    };
    const type =
        issue?.status === "warn" ? issue.suggestion?.typeKey : undefined;

    return (
        <div className="space-y-2 text-sm">
            <p
                id={reasonId}
                aria-live="polite"
                className="text-amber-700 dark:text-amber-400"
            >
                {issue && messages[issue.reason]}
            </p>
            {issue?.status === "warn" && (
                <div className="flex flex-wrap gap-2">
                    {type && onAddThing && (
                        <Button
                            type="button"
                            size="sm"
                            variant={
                                selected === type ? "secondary" : "outline"
                            }
                            disabled={pending}
                            aria-pressed={
                                selected === undefined
                                    ? undefined
                                    : selected === type
                            }
                            onClick={() => onAddThing(type)}
                        >
                            {i18n(
                                "{type, select, team {Add as Team} organization {Add as Organization} other {Add as Product or system}}",
                                { type },
                            )}
                        </Button>
                    )}
                    <Button
                        type="button"
                        size="sm"
                        variant={
                            selected === "person" ? "secondary" : "outline"
                        }
                        disabled={pending}
                        aria-pressed={
                            selected === undefined
                                ? undefined
                                : selected === "person"
                        }
                        onClick={onConfirm}
                    >
                        {i18n("Add as a person anyway")}
                    </Button>
                </div>
            )}
        </div>
    );
}
