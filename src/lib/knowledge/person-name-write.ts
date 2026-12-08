import type { db } from "@/db";
import { AppError, ErrorCode } from "@/lib/errors";
import { createEntityInTx, entityTypeUsable } from "@/lib/knowledge/entities";
import {
    checkPersonName,
    isSuggestedEntityType,
    type PersonNameIssue,
} from "@/lib/knowledge/person-name-check";
import { assertOwnScopeWritable } from "@/lib/org/config";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Pick<typeof db, "select">;

function refused(issue: PersonNameIssue) {
    return new AppError(
        ErrorCode.PERSON_NAME_CHECK,
        issue.status === "reject"
            ? "Enter the person's name and add the email address on their page."
            : "Check the name or confirm that it belongs to a person.",
        422,
        {
            reason: issue.reason,
            ...(issue.status === "warn" &&
                issue.suggestion && { suggestion: issue.suggestion }),
        },
    );
}

async function withSuggestion(
    executor: Executor,
    scope: string,
    check: PersonNameIssue,
): Promise<PersonNameIssue> {
    if (
        check.status === "warn" &&
        isSuggestedEntityType(check.reason) &&
        (await entityTypeUsable(executor, scope, check.reason))
    ) {
        return {
            ...check,
            suggestion: { kind: "entity", typeKey: check.reason },
        };
    }
    return check;
}

/** Refuses a new manual name unless its check permits the requested override. */
export async function assertPersonName(
    executor: Executor,
    scope: string,
    name: string,
    confirmedPerson: boolean,
): Promise<void> {
    const check = checkPersonName(name);
    if (check.status === "ok" || (check.status === "warn" && confirmedPerson))
        return;
    const issue = await withSuggestion(executor, scope, check);
    throw refused(issue);
}

/** Saves the suggested thing in the actor's own writable scope. */
export async function createSuggestedEntityInTx(
    tx: Tx,
    actorUserId: string,
    name: string,
    typeKey: string,
): Promise<string> {
    await assertOwnScopeWritable(actorUserId, tx);
    const result = checkPersonName(name);
    if (result.status === "ok") {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "No thing type is suggested for this name",
            400,
        );
    }
    const check = await withSuggestion(tx, actorUserId, result);
    if (check.status === "warn" && check.suggestion?.typeKey === typeKey) {
        return createEntityInTx(tx, actorUserId, {
            typeKey,
            name,
        });
    }
    throw refused(check);
}
