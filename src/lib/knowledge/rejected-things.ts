/**
 * Things a curator rejected for good: deleted from the Organization's
 * Almanac, with their names remembered so that neither Learn nor sharing
 * brings them back. A name counts whatever type of thing it comes back as.
 * It is found by the keyed hash things are found by (`entityNameHmac`,
 * passed in by callers) and kept encrypted beside it, for the curator who
 * may allow it again. Adding a thing of that name by hand allows it too.
 *
 * Only the Organization has any: asked about a member's own scope, these
 * answer that nothing is rejected. Kept as a kind of
 * `almanac_duplicate_dismissals`, written under the Organization-people lock.
 */

import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { db } from "@/db";
import {
    almanacDuplicateDismissals,
    knowledgeEntityTypes,
    users,
} from "@/db/schema";
import {
    decryptJsonField,
    decryptText,
    encryptJsonField,
} from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import { requireCareCurator } from "@/lib/knowledge/care-access";
import { lockOrgPeople } from "@/lib/knowledge/org-people";
import { bumpScopeInTx } from "@/lib/knowledge/scope-generation";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Pick<typeof db, "select">;

const KIND = "rejected_entity";

/** What is remembered of a rejected thing. */
export interface RejectedName {
    name: string;
    typeKey: string;
}

function rejectionOf(orgUserId: string, nameHmac: string) {
    return and(
        eq(almanacDuplicateDismissals.userId, orgUserId),
        eq(almanacDuplicateDismissals.kind, KIND),
        eq(almanacDuplicateDismissals.problemKey, nameHmac),
    );
}

/** The row that remembers a rejected name. */
export function rejectionRow(
    orgUserId: string,
    actorId: string,
    nameHmac: string,
    { name, typeKey }: RejectedName,
): typeof almanacDuplicateDismissals.$inferInsert {
    return {
        userId: orgUserId,
        kind: KIND,
        problemKey: nameHmac,
        problemData: encryptJsonField({ name, typeKey }),
        dismissedByUserId: actorId,
    };
}

/** What a stored row remembers; null when it is not a rejected thing. */
export function rejectedNameOf(row: {
    kind: string;
    problemData: unknown;
}): RejectedName | null {
    if (row.kind !== KIND) return null;
    return decryptJsonField<RejectedName>(row.problemData);
}

/** Whether a curator rejected things of this name in `scopeUserId`. */
export async function isNameRejected(
    executor: Executor,
    scopeUserId: string,
    nameHmac: string,
): Promise<boolean> {
    const [row] = await executor
        .select({ id: almanacDuplicateDismissals.id })
        .from(almanacDuplicateDismissals)
        .where(rejectionOf(scopeUserId, nameHmac))
        .limit(1);
    return Boolean(row);
}

/** Forget a rejection: someone gave a thing this name by hand. */
export async function liftRejectionInTx(
    tx: Tx,
    scopeUserId: string,
    nameHmac: string,
): Promise<void> {
    await tx
        .delete(almanacDuplicateDismissals)
        .where(rejectionOf(scopeUserId, nameHmac));
}

/** The names rejected in `scopeUserId`, for Learn to leave out. */
export async function rejectedThingNames(
    executor: Executor,
    scopeUserId: string,
): Promise<string[]> {
    const rows = await executor
        .select({
            kind: almanacDuplicateDismissals.kind,
            problemData: almanacDuplicateDismissals.problemData,
        })
        .from(almanacDuplicateDismissals)
        .where(
            and(
                eq(almanacDuplicateDismissals.userId, scopeUserId),
                eq(almanacDuplicateDismissals.kind, KIND),
            ),
        );
    return rows.flatMap((row) => rejectedNameOf(row)?.name ?? []);
}

/** A rejected thing as Care lists it. */
export interface RejectedThingView extends RejectedName {
    id: string;
    /** The name of its type; the key when that type is gone. */
    typeLabel: string;
    rejectedAt: string;
    /** The curator who rejected it; null when their account is gone. */
    rejectedBy: string | null;
}

/** Everything rejected in the Organization, latest first, for a curator. */
export async function listRejectedThings(
    actorId: string,
): Promise<RejectedThingView[]> {
    const orgUserId = await requireCareCurator(actorId);
    const rows = await db
        .select({
            id: almanacDuplicateDismissals.id,
            kind: almanacDuplicateDismissals.kind,
            problemData: almanacDuplicateDismissals.problemData,
            createdAt: almanacDuplicateDismissals.createdAt,
            byName: users.name,
            byEmail: users.email,
        })
        .from(almanacDuplicateDismissals)
        .leftJoin(
            users,
            eq(users.id, almanacDuplicateDismissals.dismissedByUserId),
        )
        .where(
            and(
                eq(almanacDuplicateDismissals.userId, orgUserId),
                eq(almanacDuplicateDismissals.kind, KIND),
            ),
        )
        .orderBy(
            desc(almanacDuplicateDismissals.createdAt),
            almanacDuplicateDismissals.id,
        );
    const types = await db
        .select({
            key: knowledgeEntityTypes.key,
            label: knowledgeEntityTypes.label,
        })
        .from(knowledgeEntityTypes)
        .where(
            or(
                isNull(knowledgeEntityTypes.userId),
                eq(knowledgeEntityTypes.userId, orgUserId),
            ),
        );
    const labels = new Map(
        types.map((type) => [type.key, decryptText(type.label)]),
    );
    return rows.flatMap((row) => {
        const rejected = rejectedNameOf(row);
        if (!rejected) return [];
        return [
            {
                id: row.id,
                ...rejected,
                typeLabel: labels.get(rejected.typeKey) ?? rejected.typeKey,
                rejectedAt: row.createdAt.toISOString(),
                rejectedBy: row.byName || row.byEmail,
            },
        ];
    });
}

/** The rejected names among `ids` (of their rows) in `orgUserId`'s Almanac, by id. */
export async function rejectedNamesById(
    executor: Executor,
    orgUserId: string,
    ids: readonly string[],
): Promise<Map<string, RejectedName>> {
    if (ids.length === 0) return new Map();
    const rows = await executor
        .select({
            id: almanacDuplicateDismissals.id,
            kind: almanacDuplicateDismissals.kind,
            problemData: almanacDuplicateDismissals.problemData,
        })
        .from(almanacDuplicateDismissals)
        .where(
            and(
                inArray(almanacDuplicateDismissals.id, [...new Set(ids)]),
                eq(almanacDuplicateDismissals.userId, orgUserId),
                eq(almanacDuplicateDismissals.kind, KIND),
            ),
        );
    return new Map(
        rows.flatMap((row) => {
            const rejected = rejectedNameOf(row);
            return rejected ? [[row.id, rejected] as const] : [];
        }),
    );
}

/**
 * Let Learn and sharing bring a rejected thing back, as a curator. The thing
 * deleted does not return. 404 for one that is not rejected (any more).
 */
export async function allowRejectedThing(
    actorId: string,
    id: string,
): Promise<void> {
    await db.transaction(async (tx) => {
        await lockOrgPeople(tx);
        await allowRejectedInTx(tx, await requireCareCurator(actorId), id);
    });
}

/** `allowRejectedThing` inside the caller's transaction, under the Organization-people lock, the curator checked. */
export async function allowRejectedInTx(
    tx: Tx,
    orgUserId: string,
    id: string,
): Promise<void> {
    const [allowed] = await tx
        .delete(almanacDuplicateDismissals)
        .where(
            and(
                eq(almanacDuplicateDismissals.id, id),
                eq(almanacDuplicateDismissals.userId, orgUserId),
                eq(almanacDuplicateDismissals.kind, KIND),
            ),
        )
        .returning({ id: almanacDuplicateDismissals.id });
    if (!allowed) {
        throw new AppError(
            ErrorCode.NOT_FOUND,
            "Rejected thing not found",
            404,
        );
    }
    await bumpScopeInTx(tx, [orgUserId]);
}
