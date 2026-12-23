/**
 * What only the Organization's Almanac has, put right by a proposal over MCP
 * (`change-proposals.ts`): a name rejected for good is allowed again, and
 * what a share added is taken back.
 *
 * Taking back keeps whatever anyone touched or uses since, as the folder's
 * own undo does (`share-review.ts`). A proposal removes exactly what it
 * showed: when that would differ, it is out of date.
 */

import { inArray } from "drizzle-orm";
import type { db } from "@/db";
import { knowledgeFacts } from "@/db/schema";
import { AppError, ErrorCode } from "@/lib/errors";
import { severalCurrentAround } from "@/lib/knowledge/change-proposal-statements";
import {
    allowRejectedInTx,
    rejectedNamesById,
} from "@/lib/knowledge/rejected-things";
import {
    accountsNamingEntities,
    accountsNamingPeople,
} from "@/lib/knowledge/route-helpers";
import {
    previewShareUndo,
    type ShareUndoPreview,
    undoShareAdditionsInTx,
} from "@/lib/knowledge/share-review";
import { peopleWithAccount } from "@/lib/tasks/assignee-accounts";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Pick<typeof db, "select" | "execute">;

/** A rejected name to allow, or a share's additions to take back. */
export type OrganizationChange =
    | {
          op: "allow_rejected";
          /** The id of the rejection. */
          rejected: string;
          reason: string;
      }
    | {
          op: "undo_share_additions";
          share: string;
          /** Only these of its additions; null for all. */
          additions: string[] | null;
          reason: string;
      };

/** The operations of {@link OrganizationChange}. */
export const ORGANIZATION_OPS = [
    "allow_rejected",
    "undo_share_additions",
] as const satisfies readonly OrganizationChange["op"][];

/** Most additions one change takes back; a larger share is undone in its folder. */
export const MAX_UNDONE_ADDITIONS = 500;

/** Whether `change` is one of {@link ORGANIZATION_OPS}. */
export function isOrganizationChange(change: {
    op: string;
}): change is OrganizationChange {
    return ORGANIZATION_OPS.some((op) => op === change.op);
}

/** The change with its ids as `mapId` has them, for a restore. */
export function mapOrganizationChange(
    change: OrganizationChange,
    mapId: (id: string) => string,
): OrganizationChange {
    return change.op === "allow_rejected"
        ? { ...change, rejected: mapId(change.rejected) }
        : {
              ...change,
              share: mapId(change.share),
              additions: change.additions?.map(mapId) ?? null,
          };
}

/** The state such a change acts on, for its fingerprint. */
export async function organizationChangeState(
    executor: Executor,
    ownerId: string,
    change: OrganizationChange,
): Promise<unknown> {
    if (change.op === "allow_rejected") {
        const rejected = await rejectedNamesById(executor, ownerId, [
            change.rejected,
        ]);
        return rejected.get(change.rejected) ?? null;
    }
    const preview = await previewShareUndo(
        executor,
        ownerId,
        change.share,
        change.additions,
    );
    return (
        preview &&
        undoState(
            preview.removed.map(({ id }) => id),
            preview.kept,
        )
    );
}

function undoState(removed: readonly string[], kept: ShareUndoPreview["kept"]) {
    return {
        removed: [...removed].sort(),
        kept: kept.map(({ id, reason }) => [id, reason]).sort(),
    };
}

/** Why such a change cannot be proposed or applied. */
export interface OrganizationIssue {
    reason:
        | "unknown_rejected"
        | "unknown_share"
        | "nothing_changes"
        | "refused";
    record?: string;
    message: string;
}

/** Every reason not to make this change now; the same when proposing and when applying. */
export async function organizationChangeIssues(
    executor: Executor,
    ownerId: string,
    change: OrganizationChange,
): Promise<OrganizationIssue[]> {
    if (change.op === "allow_rejected") {
        const rejected = await rejectedNamesById(executor, ownerId, [
            change.rejected,
        ]);
        return rejected.has(change.rejected)
            ? []
            : [
                  {
                      reason: "unknown_rejected",
                      message:
                          "Not a rejected name; `list_almanac_care` lists them with their ids",
                  },
              ];
    }
    const preview = await previewShareUndo(
        executor,
        ownerId,
        change.share,
        change.additions,
    );
    if (!preview) {
        return [
            {
                reason: "unknown_share",
                message:
                    "No such share, or it did not add all of these; `list_almanac_care` lists recent ones",
            },
        ];
    }
    const { removed } = preview;
    if (removed.length === 0) {
        return [
            {
                reason: "nothing_changes",
                message:
                    "Nothing of it can be taken back: it is undone, gone, or in use since",
            },
        ];
    }
    if (removed.length > MAX_UNDONE_ADDITIONS) {
        return [
            {
                reason: "refused",
                message: `The share added more than ${MAX_UNDONE_ADDITIONS} things; name fewer in \`additions\` or undo it in the folder`,
            },
        ];
    }
    const persons = removed.flatMap(({ kind, recordPersonId }) =>
        recordPersonId && (kind === "person" || kind === "email")
            ? [recordPersonId]
            : [],
    );
    const issues = [
        ...(await peopleWithAccount(executor, ownerId, persons)),
    ].map(
        (record): OrganizationIssue => ({
            reason: "refused",
            record,
            message:
                "This person has an account here, so neither they nor their addresses are taken back this way; leave those out with `additions`",
        }),
    );
    const crowded = await severalCurrentAround(
        executor,
        ownerId,
        factsOf(preview),
    );
    if (crowded.length > 0) {
        issues.push({
            reason: "refused",
            message: `Of a relation that keeps one value several others would stay current (${crowded.join(", ")}); settle that conflict first`,
        });
    }
    return issues;
}

function factsOf({ removed }: ShareUndoPreview): string[] {
    return removed.flatMap(({ kind, targetId }) =>
        kind === "fact" ? [targetId] : [],
    );
}

/** The people and things taking back a share's additions concerns, so that erasing a person finds the change. */
export async function recordsOfUndo(
    executor: Executor,
    preview: ShareUndoPreview,
): Promise<string[]> {
    const ids = [
        ...preview.removed.flatMap((row) => [
            row.recordPersonId,
            row.recordEntityId,
        ]),
        ...(await recordsOfFacts(executor, factsOf(preview))),
    ];
    return [...new Set(ids.filter((id) => id !== null))];
}

/** The people and things the facts `factIds` are about; those of facts that are gone are missing. */
export async function recordsOfFacts(
    executor: Pick<typeof db, "select">,
    factIds: readonly string[],
): Promise<string[]> {
    const sides =
        factIds.length > 0
            ? await executor
                  .select({
                      subjectPersonId: knowledgeFacts.subjectPersonId,
                      subjectEntityId: knowledgeFacts.subjectEntityId,
                      objectPersonId: knowledgeFacts.objectPersonId,
                      objectEntityId: knowledgeFacts.objectEntityId,
                  })
                  .from(knowledgeFacts)
                  .where(inArray(knowledgeFacts.id, [...factIds]))
            : [];
    const ids = sides.flatMap((row) => Object.values(row));
    return [...new Set(ids.filter((id) => id !== null))];
}

/**
 * Apply it inside the caller's transaction, under the Organization-people
 * lock, once its fingerprint held. `actedOn` is the state an undo found under
 * its own, later locks: the caller compares it with the one proposed on.
 */
export async function applyOrganizationChangeInTx(
    tx: Tx,
    ownerId: string,
    actorId: string,
    change: OrganizationChange,
): Promise<{ replan?: Iterable<string>; actedOn?: unknown }> {
    const [issue] = await organizationChangeIssues(tx, ownerId, change);
    if (issue) throw new AppError(ErrorCode.CONFLICT, issue.message, 409);
    if (change.op === "allow_rejected") {
        await allowRejectedInTx(tx, ownerId, change.rejected);
        return {};
    }
    const preview = await previewShareUndo(
        tx,
        ownerId,
        change.share,
        change.additions,
    );
    const removed = preview?.removed ?? [];
    const named = [
        ...(await accountsNamingPeople(
            removed.flatMap((row) => row.recordPersonId ?? []),
            tx,
        )),
        ...(await accountsNamingEntities(
            removed.flatMap((row) => row.recordEntityId ?? []),
            tx,
        )),
    ];
    const { result, undone, scopes } = await undoShareAdditionsInTx(
        tx,
        ownerId,
        actorId,
        change.share,
        change.additions,
    );
    // Its own locks come after the preview: it must have taken neither less nor more than was checked.
    const checked = new Set(removed.map(({ id }) => id));
    if (
        undone.length !== checked.size ||
        undone.some((id) => !checked.has(id))
    ) {
        throw new AppError(
            ErrorCode.CONFLICT,
            "What the share added is in use since",
            409,
            { reason: "problemChanged" },
        );
    }
    return {
        replan: [...scopes, ...named],
        actedOn: undoState(undone, result.kept),
    };
}
