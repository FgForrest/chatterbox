/**
 * A member's own record goes once the Organization has the same one: it is
 * folded into the Organization's, on the terms sharing a recording folds it
 * (`planPersonPromotionInTx`, `planEntityPromotionInTx`): one primary email
 * for people, one type and name for things. What was private stays the
 * member's, now about the Organization's record.
 *
 * A sweep rather than a step of each write: a twin arises wherever either
 * side is created, renamed, retyped, imported or shared, and the pairs from
 * before this existed need the same.
 */

import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/db";
import {
    almanacDuplicateDismissals,
    knowledgeEntities,
    knowledgeEntityTypes,
    people,
} from "@/db/schema";
import type { DuplicateKind } from "@/lib/knowledge/duplicate-score";
import { foldEntityTwinInTx } from "@/lib/knowledge/entities";
import { lockOrgPeople } from "@/lib/knowledge/org-people";
import { foldPersonTwinInTx } from "@/lib/knowledge/people";
import {
    accountsNamingEntities,
    accountsNamingPeople,
    replanExports,
} from "@/lib/knowledge/route-helpers";
import {
    bumpScopeInTx,
    scopesNamingInTx,
} from "@/lib/knowledge/scope-generation";
import { getOrgUserId } from "@/lib/org/config";

interface Twin {
    kind: DuplicateKind;
    id: string;
    organizationId: string;
}

/** Pairs taken in one sweep; the rest follow in the next. */
const SWEEP_LIMIT = 500;

async function findTwins(orgUserId: string): Promise<Twin[]> {
    const orgPeople = alias(people, "org_people");
    const orgEntities = alias(knowledgeEntities, "org_entities");
    // A pair is stored in the order of its ids; its owner said it is not one.
    const dismissed = sql`exists (${db
        .select({ id: almanacDuplicateDismissals.id })
        .from(almanacDuplicateDismissals)
        .where(
            and(
                eq(almanacDuplicateDismissals.userId, people.userId),
                eq(almanacDuplicateDismissals.kind, "person"),
                sql`${people.id} in (${almanacDuplicateDismissals.leftPersonId}, ${almanacDuplicateDismissals.rightPersonId})`,
                sql`${orgPeople.id} in (${almanacDuplicateDismissals.leftPersonId}, ${almanacDuplicateDismissals.rightPersonId})`,
            ),
        )})`;
    const dismissedThing = sql`exists (${db
        .select({ id: almanacDuplicateDismissals.id })
        .from(almanacDuplicateDismissals)
        .where(
            and(
                eq(almanacDuplicateDismissals.userId, knowledgeEntities.userId),
                eq(almanacDuplicateDismissals.kind, "entity"),
                sql`${knowledgeEntities.id} in (${almanacDuplicateDismissals.leftEntityId}, ${almanacDuplicateDismissals.rightEntityId})`,
                sql`${orgEntities.id} in (${almanacDuplicateDismissals.leftEntityId}, ${almanacDuplicateDismissals.rightEntityId})`,
            ),
        )})`;
    const [persons, things] = await Promise.all([
        db
            .select({ id: people.id, organizationId: orgPeople.id })
            .from(people)
            .innerJoin(
                orgPeople,
                and(
                    eq(orgPeople.userId, orgUserId),
                    eq(orgPeople.primaryEmailHash, people.primaryEmailHash),
                    isNull(orgPeople.mergedIntoId),
                ),
            )
            .where(
                and(
                    ne(people.userId, orgUserId),
                    isNull(people.mergedIntoId),
                    sql`not ${dismissed}`,
                ),
            )
            .orderBy(people.id)
            .limit(SWEEP_LIMIT),
        db
            .select({
                id: knowledgeEntities.id,
                organizationId: orgEntities.id,
            })
            .from(knowledgeEntities)
            .leftJoin(
                knowledgeEntityTypes,
                and(
                    eq(knowledgeEntityTypes.key, knowledgeEntities.typeKey),
                    eq(knowledgeEntityTypes.userId, knowledgeEntities.userId),
                ),
            )
            .innerJoin(
                orgEntities,
                and(
                    eq(orgEntities.userId, orgUserId),
                    eq(
                        orgEntities.typeKey,
                        sql`coalesce(${knowledgeEntityTypes.adoptedAsKey}, ${knowledgeEntities.typeKey})`,
                    ),
                    eq(orgEntities.nameHmac, knowledgeEntities.nameHmac),
                    isNull(orgEntities.mergedIntoId),
                ),
            )
            .where(
                and(
                    ne(knowledgeEntities.userId, orgUserId),
                    isNull(knowledgeEntities.mergedIntoId),
                    sql`not ${dismissedThing}`,
                ),
            )
            .orderBy(knowledgeEntities.id)
            .limit(SWEEP_LIMIT),
    ]);
    return [
        ...persons.map((row) => ({ kind: "person" as const, ...row })),
        ...things.map((row) => ({ kind: "entity" as const, ...row })),
    ];
}

/** One pair in its own transaction, so other writers wait for no more. */
async function foldTwin(twin: Twin, orgUserId: string): Promise<boolean> {
    const { kind, id, organizationId } = twin;
    const isPerson = kind === "person";
    const accounts = await db.transaction(async (tx) => {
        await lockOrgPeople(tx);
        const ids = [id, organizationId];
        const scopes = await scopesNamingInTx(
            tx,
            isPerson ? { personIds: ids } : { entityIds: ids },
        );
        const naming = isPerson
            ? await accountsNamingPeople([id], tx)
            : await accountsNamingEntities([id], tx);
        // Decides again under the lock: either record may have changed.
        const folded = isPerson
            ? await foldPersonTwinInTx(tx, id, orgUserId)
            : await foldEntityTwinInTx(tx, id, orgUserId);
        if (!folded) return null;
        await bumpScopeInTx(tx, scopes);
        return naming;
    });
    if (!accounts) return false;
    await replanExports(accounts);
    return true;
}

/**
 * Fold every member's own record the Organization has too into the
 * Organization's, one at a time. A pair that fails is logged without its
 * content and tried again in the next sweep. Returns how many were folded.
 */
export async function foldOrganizationTwins(): Promise<number> {
    const orgUserId = await getOrgUserId();
    if (!orgUserId) return 0;
    let folded = 0;
    for (const twin of await findTwins(orgUserId)) {
        try {
            if (await foldTwin(twin, orgUserId)) folded++;
        } catch (error) {
            console.error(
                `[almanac] could not merge a member's ${twin.kind} ${twin.id} into the Organization's:`,
                error,
            );
        }
    }
    if (folded > 0) {
        console.log(
            `[almanac] merged ${folded} members' own records into the Organization's`,
        );
    }
    return folded;
}

const SWEEP_MS = 5 * 60 * 1000;
let sweeper: ReturnType<typeof setInterval> | undefined;

/** Idempotent; the first sweep runs at once, in the background. */
export function startOrganizationTwinSweeper(): void {
    if (sweeper) return;
    let running = false;
    const sweep = () => {
        if (running) return;
        running = true;
        void foldOrganizationTwins()
            .catch((error) =>
                console.error("[almanac] merging sweep failed:", error),
            )
            .finally(() => {
                running = false;
            });
    };
    sweep();
    sweeper = setInterval(sweep, SWEEP_MS);
    sweeper.unref?.();
}
