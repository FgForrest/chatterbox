/**
 * A member's own records the Organization has too: a person with the same
 * primary email, or a thing of the same type and name. Sharing a recording
 * folds the member's record into the Organization's on these terms;
 * for records nobody shares, the member is offered the same. Only the owner
 * is ever told: a private record is never shown to a curator.
 *
 * "Not the same" is kept in the member's own scope of
 * `almanac_duplicate_dismissals`.
 */

import {
    and,
    desc,
    eq,
    isNull,
    notExists,
    or,
    type SQL,
    sql,
} from "drizzle-orm";
import { alias, type PgColumn } from "drizzle-orm/pg-core";
import { db } from "@/db";
import {
    almanacDuplicateDismissals,
    knowledgeEntities,
    knowledgeEntityTypes,
    people,
} from "@/db/schema";
import { decryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import type { DuplicateKind } from "@/lib/knowledge/duplicate-score";
import { dismissPairInTx } from "@/lib/knowledge/duplicates";
import { lockOrgPeople } from "@/lib/knowledge/org-people";
import { getOrgUserId } from "@/lib/org/config";

type Executor = Pick<typeof db, "select">;

/** How many pairs of each kind are listed at once. */
const MAX_LISTED = 50;

export interface OrganizationTwin {
    kind: DuplicateKind;
    /** The viewer's own record, which merging folds into the other. */
    own: { id: string; name: string };
    organization: { id: string; name: string };
    /** The address both people have; null for things. */
    email: string | null;
    /** The type both things have; null for people. */
    type: { key: string; label: string | null } | null;
}

const orgPeople = alias(people, "org_people");
const orgEntities = alias(knowledgeEntities, "org_entities");

/** The viewer has not said that this pair is not the same. */
function notDismissed(
    viewerUserId: string,
    kind: DuplicateKind,
    [left, right]: readonly [PgColumn, PgColumn],
    own: PgColumn,
    organization: PgColumn,
): SQL {
    return notExists(
        db
            .select({ id: almanacDuplicateDismissals.id })
            .from(almanacDuplicateDismissals)
            .where(
                and(
                    eq(almanacDuplicateDismissals.userId, viewerUserId),
                    eq(almanacDuplicateDismissals.kind, kind),
                    // A pair is stored in the order of its ids.
                    or(
                        and(eq(left, own), eq(right, organization)),
                        and(eq(left, organization), eq(right, own)),
                    ),
                ),
            ),
    );
}

function peopleTwins(viewerUserId: string, orgUserId: string) {
    return {
        join: and(
            eq(orgPeople.userId, orgUserId),
            eq(orgPeople.primaryEmailHash, people.primaryEmailHash),
            isNull(orgPeople.mergedIntoId),
        ),
        where: and(
            eq(people.userId, viewerUserId),
            isNull(people.mergedIntoId),
            notDismissed(
                viewerUserId,
                "person",
                [
                    almanacDuplicateDismissals.leftPersonId,
                    almanacDuplicateDismissals.rightPersonId,
                ],
                people.id,
                orgPeople.id,
            ),
        ),
    };
}

function entityTwins(viewerUserId: string, orgUserId: string) {
    return {
        join: and(
            eq(orgEntities.userId, orgUserId),
            eq(orgEntities.typeKey, knowledgeEntities.typeKey),
            eq(orgEntities.nameHmac, knowledgeEntities.nameHmac),
            isNull(orgEntities.mergedIntoId),
        ),
        where: and(
            eq(knowledgeEntities.userId, viewerUserId),
            isNull(knowledgeEntities.mergedIntoId),
            notDismissed(
                viewerUserId,
                "entity",
                [
                    almanacDuplicateDismissals.leftEntityId,
                    almanacDuplicateDismissals.rightEntityId,
                ],
                knowledgeEntities.id,
                orgEntities.id,
            ),
        ),
    };
}

/** The Organization's scope, when the viewer has one beside their own. */
async function organizationBeside(
    viewerUserId: string,
): Promise<string | null> {
    const orgUserId = await getOrgUserId();
    return orgUserId === viewerUserId ? null : orgUserId;
}

/** How many of the viewer's own records the Organization has too. */
export async function organizationTwinCount(
    viewerUserId: string,
): Promise<number> {
    const orgUserId = await organizationBeside(viewerUserId);
    if (!orgUserId) return 0;
    const ofPeople = peopleTwins(viewerUserId, orgUserId);
    const ofEntities = entityTwins(viewerUserId, orgUserId);
    const [[persons], [things]] = await Promise.all([
        db
            .select({ count: sql<number>`count(*)::int` })
            .from(people)
            .innerJoin(orgPeople, ofPeople.join)
            .where(ofPeople.where),
        db
            .select({ count: sql<number>`count(*)::int` })
            .from(knowledgeEntities)
            .innerJoin(orgEntities, ofEntities.join)
            .where(ofEntities.where),
    ]);
    return (persons?.count ?? 0) + (things?.count ?? 0);
}

/**
 * The viewer's own records the Organization has too, people first and the
 * newest of each first. `more` counts those beyond the ones listed.
 */
export async function organizationTwins(
    viewerUserId: string,
): Promise<{ twins: OrganizationTwin[]; more: number }> {
    const orgUserId = await organizationBeside(viewerUserId);
    if (!orgUserId) return { twins: [], more: 0 };
    const ofPeople = peopleTwins(viewerUserId, orgUserId);
    const ofEntities = entityTwins(viewerUserId, orgUserId);
    const [persons, things, total] = await Promise.all([
        db
            .select({
                id: people.id,
                name: people.displayName,
                email: people.primaryEmail,
                orgId: orgPeople.id,
                orgName: orgPeople.displayName,
            })
            .from(people)
            .innerJoin(orgPeople, ofPeople.join)
            .where(ofPeople.where)
            .orderBy(desc(people.createdAt), people.id)
            .limit(MAX_LISTED),
        db
            .select({
                id: knowledgeEntities.id,
                name: knowledgeEntities.name,
                typeKey: knowledgeEntities.typeKey,
                typeLabel: knowledgeEntityTypes.label,
                orgId: orgEntities.id,
                orgName: orgEntities.name,
            })
            .from(knowledgeEntities)
            .innerJoin(orgEntities, ofEntities.join)
            .leftJoin(
                knowledgeEntityTypes,
                and(
                    eq(knowledgeEntityTypes.key, orgEntities.typeKey),
                    or(
                        isNull(knowledgeEntityTypes.userId),
                        eq(knowledgeEntityTypes.userId, orgUserId),
                    ),
                ),
            )
            .where(ofEntities.where)
            .orderBy(desc(knowledgeEntities.createdAt), knowledgeEntities.id)
            .limit(MAX_LISTED),
        organizationTwinCount(viewerUserId),
    ]);
    const twins: OrganizationTwin[] = [
        ...persons.map((row) => ({
            kind: "person" as const,
            own: { id: row.id, name: decryptText(row.name) },
            organization: { id: row.orgId, name: decryptText(row.orgName) },
            email: row.email ? decryptText(row.email) : null,
            type: null,
        })),
        ...things.map((row) => ({
            kind: "entity" as const,
            own: { id: row.id, name: decryptText(row.name) },
            organization: { id: row.orgId, name: decryptText(row.orgName) },
            email: null,
            type: {
                key: row.typeKey,
                label: row.typeLabel ? decryptText(row.typeLabel) : null,
            },
        })),
    ];
    return { twins, more: Math.max(0, total - twins.length) };
}

/**
 * Remember that the viewer's record and the Organization's are not the same,
 * for the viewer only. 404 unless one is theirs and the other the
 * Organization's, both live.
 */
export async function dismissOrganizationTwin(
    viewerUserId: string,
    kind: DuplicateKind,
    ownId: string,
    organizationId: string,
): Promise<void> {
    const orgUserId = await organizationBeside(viewerUserId);
    if (!orgUserId) throw twinNotFound();
    await db.transaction(async (tx) => {
        await lockOrgPeople(tx);
        const both = await Promise.all([
            isLiveRecordOf(tx, kind, ownId, viewerUserId),
            isLiveRecordOf(tx, kind, organizationId, orgUserId),
        ]);
        if (both.includes(false)) throw twinNotFound();
        await dismissPairInTx(tx, {
            scope: viewerUserId,
            actorId: viewerUserId,
            kind,
            left: ownId,
            right: organizationId,
        });
    });
}

async function isLiveRecordOf(
    executor: Executor,
    kind: DuplicateKind,
    id: string,
    ownerUserId: string,
): Promise<boolean> {
    const table = kind === "person" ? people : knowledgeEntities;
    const [row] = await executor
        .select({ id: table.id })
        .from(table)
        .where(
            and(
                eq(table.id, id),
                eq(table.userId, ownerUserId),
                isNull(table.mergedIntoId),
            ),
        )
        .limit(1);
    return Boolean(row);
}

function twinNotFound(): AppError {
    return new AppError(
        ErrorCode.NOT_FOUND,
        "These two records are no longer there",
        404,
    );
}
