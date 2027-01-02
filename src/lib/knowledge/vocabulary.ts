/**
 * The knowledge vocabulary in the database: core types (seeded), the
 * Organization's, and each user's private ones.
 *
 * Who may do what:
 * - a user creates, renames and deletes their own private types, and
 *   suggests relation phrases to the Organization (only the phrase goes);
 * - Organization curators create Organization types and adopt
 *   suggested phrases;
 * - core types change only with the code.
 *
 * Every change bumps the vocabulary version in its transaction, so a Learn
 * run can tell the vocabulary it was made with is no longer current.
 */

import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { nanoid } from "nanoid";
import { db } from "@/db";
import {
    knowledgeEntities,
    knowledgeEntityTypes,
    knowledgeFacts,
    knowledgeRelationTypes,
    knowledgeVocabularyProposals,
    knowledgeVocabularyProposalVotes,
    knowledgeVocabularyVersion,
} from "@/db/schema";
import { decryptText, encryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import { assertAlmanacOwner } from "@/lib/knowledge/almanac-access";
import { foldEntityInTx } from "@/lib/knowledge/entities";
import {
    deleteFactsInTx,
    deleteFactsNamingInTx,
    factGroupOf,
    settleSingleValuedInTx,
} from "@/lib/knowledge/fact-chains";
import { rekeyRelationInTx } from "@/lib/knowledge/fact-merge";
import { relationFits } from "@/lib/knowledge/fact-rules";
import { domainLookupHash } from "@/lib/knowledge/lookup-hash";
import {
    lockOrgPeople,
    lockRecordingsNaming,
    orgOwnedCondition,
    visibleOwnerCondition,
} from "@/lib/knowledge/org-people";
import {
    bumpScopeInTx,
    scopesNamingInTx,
    scopesUsingTypeInTx,
} from "@/lib/knowledge/scope-generation";
import {
    CORE_ENTITY_TYPES,
    CORE_RELATIONS,
    deniedTopicOf,
} from "@/lib/knowledge/vocabulary-core";
import { getOrgUserId, isOrgAccount } from "@/lib/org/config";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Pick<typeof db, "select">;

export type TypeKind = "entity" | "relation";
export type TypeLayer = "core" | "org" | "private";

export const MAX_TYPE_LABEL_LENGTH = 80;

export interface EntityType {
    kind: "entity";
    key: string;
    label: string;
    layer: TypeLayer;
    /** A private type the Organization adopted: new facts use this key. */
    adoptedAsKey: string | null;
    /** Of the Organization's: a share brought it, and no curator kept or renamed it. */
    adoptedFromShare: boolean;
}

export interface RelationType {
    kind: "relation";
    key: string;
    label: string;
    layer: TypeLayer;
    adoptedAsKey: string | null;
    adoptedFromShare: boolean;
    subjectTypes: string[];
    objectTypes: string[];
    objectKind: "entity" | "literal";
    cardinality: "one" | "many";
}

export interface Vocabulary {
    entityTypes: EntityType[];
    relationTypes: RelationType[];
}

const LABEL_DOMAIN: Record<TypeKind, string> = {
    entity: "entity-type-label",
    relation: "relation-type-label",
};
const PHRASE_DOMAIN = "vocabulary-phrase";

/** The lookup key of a type's name (`cleanTypeLabel` first). */
export function typeLabelHmac(kind: TypeKind, label: string): string {
    return domainLookupHash(LABEL_DOMAIN[kind], label);
}

function tableOf(kind: TypeKind) {
    return kind === "entity" ? knowledgeEntityTypes : knowledgeRelationTypes;
}

/** Make the vocabulary's version one higher; last in its transaction. */
export async function bumpVocabularyVersionInTx(tx: Tx): Promise<void> {
    await tx
        .insert(knowledgeVocabularyVersion)
        .values({ id: 1, version: 1 })
        .onConflictDoUpdate({
            target: knowledgeVocabularyVersion.id,
            set: { version: sql`${knowledgeVocabularyVersion.version} + 1` },
        });
}

/** The vocabulary's current version (0 before anything changed it). */
export async function vocabularyVersion(
    executor: Executor = db,
): Promise<number> {
    const [row] = await executor
        .select({ version: knowledgeVocabularyVersion.version })
        .from(knowledgeVocabularyVersion)
        .where(eq(knowledgeVocabularyVersion.id, 1))
        .limit(1);
    return row?.version ?? 0;
}

/**
 * Write the core vocabulary, or bring it up to date with the code.
 * Idempotent: a row the code has not changed is left alone, and the version
 * moves only when a core row was added or changed.
 */
export async function seedCoreVocabulary(): Promise<void> {
    await db.transaction(async (tx) => {
        // What changed, so the scopes using it re-render its label (their
        // vectors are made from it).
        const changed: { kind: TypeKind; key: string }[] = [];
        for (const type of CORE_ENTITY_TYPES) {
            const [row] = await tx
                .insert(knowledgeEntityTypes)
                .values({
                    userId: null,
                    key: type.key,
                    label: encryptText(type.label),
                    labelHmac: domainLookupHash(
                        LABEL_DOMAIN.entity,
                        type.label,
                    ),
                })
                .onConflictDoUpdate({
                    target: [
                        knowledgeEntityTypes.userId,
                        knowledgeEntityTypes.key,
                    ],
                    set: {
                        label: encryptText(type.label),
                        labelHmac: domainLookupHash(
                            LABEL_DOMAIN.entity,
                            type.label,
                        ),
                        status: "active",
                    },
                    setWhere: sql`${knowledgeEntityTypes.labelHmac} is distinct from excluded.label_hmac or ${knowledgeEntityTypes.status} <> 'active'`,
                })
                .returning({ key: knowledgeEntityTypes.key });
            if (row) changed.push({ kind: "entity", key: row.key });
        }
        for (const relation of CORE_RELATIONS) {
            const values = {
                label: encryptText(relation.label),
                labelHmac: domainLookupHash(
                    LABEL_DOMAIN.relation,
                    relation.label,
                ),
                subjectTypes: [...relation.subjectTypes],
                objectTypes: [...relation.objectTypes],
                objectKind: relation.objectKind,
                cardinality: relation.cardinality,
            };
            const [row] = await tx
                .insert(knowledgeRelationTypes)
                .values({ userId: null, key: relation.key, ...values })
                .onConflictDoUpdate({
                    target: [
                        knowledgeRelationTypes.userId,
                        knowledgeRelationTypes.key,
                    ],
                    set: { ...values, status: "active" },
                    setWhere: sql`(${knowledgeRelationTypes.labelHmac}, ${knowledgeRelationTypes.subjectTypes}, ${knowledgeRelationTypes.objectTypes}, ${knowledgeRelationTypes.objectKind}, ${knowledgeRelationTypes.cardinality}, ${knowledgeRelationTypes.status}) is distinct from (excluded.label_hmac, excluded.subject_types, excluded.object_types, excluded.object_kind, excluded.cardinality, 'active')`,
                })
                .returning({ key: knowledgeRelationTypes.key });
            if (row) changed.push({ kind: "relation", key: row.key });
        }
        if (changed.length === 0) return;
        await bumpVocabularyVersionInTx(tx);
        const scopes = new Set<string>();
        for (const { kind, key } of changed) {
            for (const scope of await scopesUsingTypeInTx(tx, kind, key)) {
                scopes.add(scope);
            }
        }
        await bumpScopeInTx(tx, scopes);
    });
}

/**
 * Seed the core vocabulary at startup. Never throws: a failed seed leaves
 * the previous core in place, and the next start tries again.
 */
export async function startCoreVocabularySeed(): Promise<void> {
    try {
        await seedCoreVocabulary();
    } catch (error) {
        console.error(
            "[vocabulary] could not seed the core vocabulary:",
            error,
        );
    }
}

function layerOf(ownerUserId: string | null, orgOwned: boolean): TypeLayer {
    if (ownerUserId === null) return "core";
    return orgOwned ? "org" : "private";
}

/**
 * The vocabulary `userId` may use: core, the Organization's, and their own
 * private types, unless `sharedOnly` (a shared recording's Learn run, which
 * reads and writes the shared layer alone). Retired types are left out.
 */
export async function vocabularyVisibleTo(
    userId: string,
    { sharedOnly = false }: { sharedOnly?: boolean } = {},
    executor: Executor = db,
): Promise<Vocabulary> {
    const visible = (
        column:
            | typeof knowledgeEntityTypes.userId
            | typeof knowledgeRelationTypes.userId,
    ) =>
        sharedOnly
            ? or(isNull(column), orgOwnedCondition(column))
            : or(isNull(column), visibleOwnerCondition(column, userId));

    const entityRows = await executor
        .select({
            key: knowledgeEntityTypes.key,
            label: knowledgeEntityTypes.label,
            userId: knowledgeEntityTypes.userId,
            adoptedAsKey: knowledgeEntityTypes.adoptedAsKey,
            adoptedFromShare: knowledgeEntityTypes.adoptedFromShare,
            orgOwned: sql<boolean>`coalesce(${orgOwnedCondition(knowledgeEntityTypes.userId)}, false)`,
        })
        .from(knowledgeEntityTypes)
        .where(
            and(
                visible(knowledgeEntityTypes.userId),
                eq(knowledgeEntityTypes.status, "active"),
            ),
        );
    const relationRows = await executor
        .select({
            key: knowledgeRelationTypes.key,
            label: knowledgeRelationTypes.label,
            userId: knowledgeRelationTypes.userId,
            adoptedAsKey: knowledgeRelationTypes.adoptedAsKey,
            adoptedFromShare: knowledgeRelationTypes.adoptedFromShare,
            subjectTypes: knowledgeRelationTypes.subjectTypes,
            objectTypes: knowledgeRelationTypes.objectTypes,
            objectKind: knowledgeRelationTypes.objectKind,
            cardinality: knowledgeRelationTypes.cardinality,
            orgOwned: sql<boolean>`coalesce(${orgOwnedCondition(knowledgeRelationTypes.userId)}, false)`,
        })
        .from(knowledgeRelationTypes)
        .where(
            and(
                visible(knowledgeRelationTypes.userId),
                eq(knowledgeRelationTypes.status, "active"),
            ),
        );

    return {
        entityTypes: entityRows.map((row) => ({
            kind: "entity" as const,
            key: row.key,
            label: decryptText(row.label),
            layer: layerOf(row.userId, row.orgOwned),
            adoptedAsKey: row.adoptedAsKey,
            adoptedFromShare: row.adoptedFromShare,
        })),
        relationTypes: relationRows.map((row) => ({
            kind: "relation" as const,
            key: row.key,
            label: decryptText(row.label),
            layer: layerOf(row.userId, row.orgOwned),
            adoptedAsKey: row.adoptedAsKey,
            adoptedFromShare: row.adoptedFromShare,
            subjectTypes: row.subjectTypes,
            objectTypes: row.objectTypes,
            objectKind: row.objectKind,
            cardinality: row.cardinality,
        })),
    };
}

/**
 * A type's name as stored: trimmed, spaces collapsed, at most
 * {@link MAX_TYPE_LABEL_LENGTH} characters and no denied topic (400 otherwise).
 */
export function cleanTypeLabel(label: string): string {
    const clean = label.trim().replace(/\s+/g, " ");
    if (!clean) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "A type needs a name",
            400,
            {
                field: "label",
            },
        );
    }
    if (clean.length > MAX_TYPE_LABEL_LENGTH) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            `A type's name must be ${MAX_TYPE_LABEL_LENGTH} characters or fewer`,
            400,
            { field: "label", maxLength: MAX_TYPE_LABEL_LENGTH },
        );
    }
    const denied = deniedTopicOf(clean);
    if (denied) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Knowledge about people's health, family, personality, performance or demographics is not kept",
            400,
            { field: "label", deniedTopic: denied.id },
        );
    }
    return clean;
}

/**
 * Refuse a label the owner already uses, or one the core or Organization
 * vocabulary has: that type is there to use. Asked only about the layers
 * the owner can see, so the answer reveals nobody else's private types.
 */
async function assertLabelFree(
    tx: Tx,
    kind: TypeKind,
    ownerUserId: string,
    labelHmac: string,
    exceptKey?: string,
): Promise<void> {
    const table = tableOf(kind);
    const [taken] = await tx
        .select({ key: table.key })
        .from(table)
        .where(
            and(
                eq(table.labelHmac, labelHmac),
                or(
                    isNull(table.userId),
                    visibleOwnerCondition(table.userId, ownerUserId),
                ),
                eq(table.status, "active"),
            ),
        )
        .limit(1);
    if (taken && taken.key !== exceptKey) {
        throw new AppError(
            ErrorCode.CONFLICT,
            "A type with this name already exists",
            409,
            { field: "label" },
        );
    }
}

/**
 * Entity type keys `ownerUserId` may relate: core, the Organization's, and
 * theirs; refused if any given one is not among them.
 */
async function assertEntityTypesUsable(
    tx: Tx,
    ownerUserId: string,
    keys: readonly string[],
): Promise<void> {
    if (keys.length === 0) return;
    const rows = await tx
        .select({ key: knowledgeEntityTypes.key })
        .from(knowledgeEntityTypes)
        .where(
            and(
                inArray(knowledgeEntityTypes.key, [...keys]),
                or(
                    isNull(knowledgeEntityTypes.userId),
                    visibleOwnerCondition(
                        knowledgeEntityTypes.userId,
                        ownerUserId,
                    ),
                ),
                eq(knowledgeEntityTypes.status, "active"),
            ),
        )
        // Held until the new type is in: a merge or delete taking one of
        // them waits, then finds the new type relating it. In id order, as
        // merges and shares take them.
        .orderBy(asc(knowledgeEntityTypes.id))
        .for("share");
    const found = new Set(rows.map((row) => row.key));
    if (keys.some((key) => !found.has(key))) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Unknown entity type",
            400,
            { field: "types" },
        );
    }
}

export type NewTypeSpec =
    | { kind: "entity"; label: string }
    | {
          kind: "relation";
          label: string;
          subjectTypes: string[];
          objectTypes: string[];
          objectKind: "entity" | "literal";
          cardinality: "one" | "many";
      };

async function insertTypeInTx(
    tx: Tx,
    ownerUserId: string,
    actorUserId: string,
    keyPrefix: "u" | "o",
    spec: NewTypeSpec,
): Promise<string> {
    const label = cleanTypeLabel(spec.label);
    const labelHmac = domainLookupHash(LABEL_DOMAIN[spec.kind], label);
    await assertLabelFree(tx, spec.kind, ownerUserId, labelHmac);
    const key = `${keyPrefix}_${nanoid(12)}`;
    if (spec.kind === "entity") {
        await tx.insert(knowledgeEntityTypes).values({
            userId: ownerUserId,
            key,
            label: encryptText(label),
            labelHmac,
            createdByUserId: actorUserId,
        });
    } else {
        await assertEntityTypesUsable(tx, ownerUserId, [
            ...spec.subjectTypes,
            ...spec.objectTypes,
        ]);
        if (spec.subjectTypes.length === 0) {
            throw new AppError(
                ErrorCode.INVALID_INPUT,
                "A relation needs the kinds of things it relates",
                400,
                { field: "subjectTypes" },
            );
        }
        if (
            (spec.objectKind === "literal") !==
            (spec.objectTypes.length === 0)
        ) {
            throw new AppError(
                ErrorCode.INVALID_INPUT,
                "A relation to text has no object types, and one to things has some",
                400,
                { field: "objectTypes" },
            );
        }
        await tx.insert(knowledgeRelationTypes).values({
            userId: ownerUserId,
            key,
            label: encryptText(label),
            labelHmac,
            subjectTypes: [...new Set(spec.subjectTypes)],
            objectTypes: [...new Set(spec.objectTypes)],
            objectKind: spec.objectKind,
            cardinality: spec.cardinality,
            createdByUserId: actorUserId,
        });
    }
    return key;
}

function organizationOnly(): AppError {
    return new AppError(
        ErrorCode.FORBIDDEN,
        "Only an Organization curator changes the Organization's vocabulary",
        403,
    );
}

async function organizationOwner(actorUserId: string): Promise<string> {
    const ownerUserId = await getOrgUserId();
    if (!ownerUserId) throw organizationOnly();
    await assertAlmanacOwner(actorUserId, ownerUserId);
    return ownerUserId;
}

async function manageableTypeOwner(
    actorUserId: string,
    kind: TypeKind,
    key: string,
): Promise<string> {
    const table = tableOf(kind);
    const [row] = await db
        .select({ userId: table.userId })
        .from(table)
        .where(
            and(
                eq(table.key, key),
                visibleOwnerCondition(table.userId, actorUserId),
                eq(table.status, "active"),
            ),
        )
        .limit(1);
    if (!row?.userId) throw typeNotFound();
    await assertAlmanacOwner(actorUserId, row.userId);
    return row.userId;
}

function typeNotFound(): AppError {
    return new AppError(ErrorCode.NOT_FOUND, "Type not found", 404);
}

/** Create one of the user's private types. Returns its key. */
export async function createPrivateType(
    userId: string,
    spec: NewTypeSpec,
): Promise<string> {
    // The organization account's types are the Organization's.
    if (await isOrgAccount(userId)) throw organizationOnly();
    return db.transaction((tx) => createTypeInTx(tx, userId, userId, spec));
}

/** Create an Organization type as its curator, keeping the actor as its author. */
export async function createOrgType(
    actorUserId: string,
    spec: NewTypeSpec,
): Promise<string> {
    const ownerUserId = await organizationOwner(actorUserId);
    return db.transaction((tx) =>
        createTypeInTx(tx, ownerUserId, actorUserId, spec),
    );
}

/**
 * Create a type in `ownerUserId`'s vocabulary inside the caller's
 * transaction, which checked that the actor may change it. Returns its key.
 */
export async function createTypeInTx(
    tx: Tx,
    ownerUserId: string,
    actorUserId: string,
    spec: NewTypeSpec,
): Promise<string> {
    const prefix = (await isOrgAccount(ownerUserId)) ? "o" : "u";
    const key = await insertTypeInTx(
        tx,
        ownerUserId,
        actorUserId,
        prefix,
        spec,
    );
    await bumpVocabularyVersionInTx(tx);
    await bumpScopeInTx(tx, [ownerUserId]);
    return key;
}

/**
 * The owner's own active type of a kind, locked for a change, or 404. Core
 * types and other accounts' types answer the same, so nothing reveals them.
 */
async function lockOwnType(
    tx: Tx,
    kind: TypeKind,
    ownerUserId: string,
    key: string,
): Promise<{ id: string; labelHmac: string }> {
    const table = tableOf(kind);
    const [row] = await tx
        .select({ id: table.id, labelHmac: table.labelHmac })
        .from(table)
        .where(
            and(
                eq(table.userId, ownerUserId),
                eq(table.key, key),
                eq(table.status, "active"),
            ),
        )
        .for("update")
        .limit(1);
    if (!row) throw typeNotFound();
    return row;
}

/** Rename a private type as its owner, or an Organization type as its curator. */
export async function renameOwnType(
    actorUserId: string,
    kind: TypeKind,
    key: string,
    newLabel: string,
): Promise<void> {
    const userId = await manageableTypeOwner(actorUserId, kind, key);
    await db.transaction((tx) =>
        renameTypeInTx(tx, { ownerUserId: userId, kind, key, label: newLabel }),
    );
}

/** `renameOwnType` inside the caller's transaction, the owner checked. */
export async function renameTypeInTx(
    tx: Tx,
    {
        ownerUserId,
        kind,
        key,
        label: newLabel,
    }: { ownerUserId: string; kind: TypeKind; key: string; label: string },
): Promise<void> {
    const { id } = await lockOwnType(tx, kind, ownerUserId, key);
    const label = cleanTypeLabel(newLabel);
    const labelHmac = domainLookupHash(LABEL_DOMAIN[kind], label);
    await assertLabelFree(tx, kind, ownerUserId, labelHmac, key);
    const table = tableOf(kind);
    await tx
        .update(table)
        .set({
            label: encryptText(label),
            labelHmac,
            // Named by its owner now, so no longer only as a share made it.
            adoptedFromShare: false,
            updatedAt: new Date(),
        })
        .where(eq(table.id, id));
    await bumpVocabularyVersionInTx(tx);
    // Everyone whose entities or facts read with the old name.
    await bumpScopeInTx(tx, [
        ownerUserId,
        ...(await scopesUsingTypeInTx(tx, kind, key)),
    ]);
}

/** What a relation relates, and how many values it keeps. */
export type RelationReshape = Pick<
    RelationType,
    "subjectTypes" | "objectTypes" | "cardinality"
>;

/**
 * Give one of the owner's relations another shape, in place: it keeps its
 * key, its facts and what members and suggestions adopted as it. Every
 * account's facts the new shape does not take go, and where it keeps one
 * value now, an account's several current values are settled to the one
 * changed last. The caller, which holds the Organization-people lock,
 * checked the owner's own facts: `dropFacts` go too.
 */
export async function reshapeRelationInTx(
    tx: Tx,
    {
        ownerUserId,
        key,
        shape,
        dropFacts,
    }: {
        ownerUserId: string;
        key: string;
        shape: RelationReshape;
        dropFacts: readonly string[];
    },
): Promise<void> {
    const { id } = await lockOwnType(tx, "relation", ownerUserId, key);
    await assertEntityTypesUsable(tx, ownerUserId, [
        ...shape.subjectTypes,
        ...shape.objectTypes,
    ]);
    const objectKind = shape.objectTypes.length > 0 ? "entity" : "literal";
    const misfits = await misfittingFacts(tx, key, { ...shape, objectKind });
    const going = [...new Set([...misfits.map((row) => row.id), ...dropFacts])];
    await lockRecordingsNaming(tx, { factIds: going });
    const scopes = await scopesUsingTypeInTx(tx, "relation", key);
    scopes.add(ownerUserId);
    // Before the facts go: what they leave is settled by the new shape.
    await tx
        .update(knowledgeRelationTypes)
        .set({
            subjectTypes: [...new Set(shape.subjectTypes)],
            objectTypes: [...new Set(shape.objectTypes)],
            cardinality: shape.cardinality,
            adoptedFromShare: false,
            updatedAt: new Date(),
        })
        .where(eq(knowledgeRelationTypes.id, id));
    await deleteFactsInTx(tx, going);
    if (shape.cardinality === "one") {
        const left = await tx
            .select({
                userId: knowledgeFacts.userId,
                subjectKey: knowledgeFacts.subjectKey,
                relationKey: knowledgeFacts.relationKey,
            })
            .from(knowledgeFacts)
            .where(eq(knowledgeFacts.relationKey, key));
        await settleSingleValuedInTx(tx, new Set(left.map(factGroupOf)));
    }
    await bumpVocabularyVersionInTx(tx);
    await bumpScopeInTx(tx, scopes);
}

/** One of an account's own types, as it tends them (`listOwnTypes`). */
export type OwnType = {
    key: string;
    label: string;
    /** Made by a share from a member's type, not yet kept, renamed or merged. */
    adoptedFromShare: boolean;
    /** The account's own entities of it, or facts with it. */
    uses: number;
} & (
    | { kind: "entity" }
    | {
          kind: "relation";
          shape: {
              subjectTypes: string[];
              objectTypes: string[];
              objectKind: "entity" | "literal";
              cardinality: "one" | "many";
          };
      }
);

/**
 * The account's own active types (a member's private ones, the
 * Organization's for its account), those a share adopted first, then by
 * name, each with how much of its own knowledge uses it.
 */
export async function listOwnTypes(userId: string): Promise<OwnType[]> {
    const entityRows = await db
        .select({
            key: knowledgeEntityTypes.key,
            label: knowledgeEntityTypes.label,
            adoptedFromShare: knowledgeEntityTypes.adoptedFromShare,
            uses: sql<number>`(select count(*)::int from ${knowledgeEntities} where ${knowledgeEntities.userId} = ${userId} and ${knowledgeEntities.typeKey} = ${knowledgeEntityTypes.key} and ${knowledgeEntities.mergedIntoId} is null)`,
        })
        .from(knowledgeEntityTypes)
        .where(
            and(
                eq(knowledgeEntityTypes.userId, userId),
                eq(knowledgeEntityTypes.status, "active"),
            ),
        );
    const relationRows = await db
        .select({
            key: knowledgeRelationTypes.key,
            label: knowledgeRelationTypes.label,
            adoptedFromShare: knowledgeRelationTypes.adoptedFromShare,
            subjectTypes: knowledgeRelationTypes.subjectTypes,
            objectTypes: knowledgeRelationTypes.objectTypes,
            objectKind: knowledgeRelationTypes.objectKind,
            cardinality: knowledgeRelationTypes.cardinality,
            uses: sql<number>`(select count(*)::int from ${knowledgeFacts} where ${knowledgeFacts.userId} = ${userId} and ${knowledgeFacts.relationKey} = ${knowledgeRelationTypes.key})`,
        })
        .from(knowledgeRelationTypes)
        .where(
            and(
                eq(knowledgeRelationTypes.userId, userId),
                eq(knowledgeRelationTypes.status, "active"),
            ),
        );
    const types: OwnType[] = [
        ...entityRows.map((row) => ({
            kind: "entity" as const,
            key: row.key,
            label: decryptText(row.label),
            adoptedFromShare: row.adoptedFromShare,
            uses: row.uses,
        })),
        ...relationRows.map((row) => ({
            kind: "relation" as const,
            key: row.key,
            label: decryptText(row.label),
            adoptedFromShare: row.adoptedFromShare,
            uses: row.uses,
            shape: {
                subjectTypes: row.subjectTypes,
                objectTypes: row.objectTypes,
                objectKind: row.objectKind,
                cardinality: row.cardinality,
            },
        })),
    ];
    return types.sort(
        (a, b) =>
            Number(b.adoptedFromShare) - Number(a.adoptedFromShare) ||
            a.label.localeCompare(b.label),
    );
}

/** Keep a type a share adopted as it is: it is no longer marked. */
export async function keepAdoptedType(
    actorUserId: string,
    kind: TypeKind,
    key: string,
): Promise<void> {
    const userId = await manageableTypeOwner(actorUserId, kind, key);
    await db.transaction((tx) =>
        keepTypeInTx(tx, { ownerUserId: userId, kind, key }),
    );
}

/** `keepAdoptedType` inside the caller's transaction, the owner checked. */
export async function keepTypeInTx(
    tx: Tx,
    {
        ownerUserId,
        kind,
        key,
    }: { ownerUserId: string; kind: TypeKind; key: string },
): Promise<void> {
    const { id } = await lockOwnType(tx, kind, ownerUserId, key);
    const table = tableOf(kind);
    await tx
        .update(table)
        .set({ adoptedFromShare: false, updatedAt: new Date() })
        .where(eq(table.id, id));
    if (kind === "relation") await bumpVocabularyVersionInTx(tx);
}

/**
 * What goes with a type when its owner deletes it: their entities of an
 * entity type (with everything naming them), or their facts of a relation
 * type (with their evidence).
 *
 * Only the owner's: another account's private entities or facts of an
 * Organization type keep its key, and are theirs to change.
 */
function usesOfTypeCondition(kind: TypeKind, ownerUserId: string, key: string) {
    return kind === "entity"
        ? and(
              eq(knowledgeEntities.userId, ownerUserId),
              eq(knowledgeEntities.typeKey, key),
          )
        : and(
              eq(knowledgeFacts.userId, ownerUserId),
              eq(knowledgeFacts.relationKey, key),
          );
}

async function usesOfType(
    tx: Tx,
    kind: TypeKind,
    ownerUserId: string,
    key: string,
): Promise<number> {
    // Entities merged away go too, but were counted where they were
    // merged: the person counts the ones they see.
    const [row] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(kind === "entity" ? knowledgeEntities : knowledgeFacts)
        .where(
            kind === "entity"
                ? and(
                      usesOfTypeCondition(kind, ownerUserId, key),
                      isNull(knowledgeEntities.mergedIntoId),
                  )
                : usesOfTypeCondition(kind, ownerUserId, key),
        );
    return row?.count ?? 0;
}

/**
 * Delete one of the user's own types and what uses it (`usesOfType`).
 * `confirmCount` must be the number the person was shown; any other number
 * is refused (409, `details.count`), so nothing is deleted that the person
 * did not see counted.
 *
 * An Organization type reaches further than its count, which stays the
 * Organization's own so the curator never learns how much members know
 * privately (maintainer, 2026-09-28); the confirmation says so in words:
 * - with its entities goes everything anyone knows about them (their
 *   facts, aliases, notes and corrections, in every scope), and so do
 *   members' own entities of it, with what they know about those;
 * - a relation type goes from every member's facts: a member whose own
 *   type had been adopted as it gets that type back, with the facts they
 *   stated since (combined where they say the same); other members'
 *   facts with it go;
 * - private types adopted as it are adopted no longer.
 *
 * Like deleting a person or an entity, it takes the Organization-people
 * lock and then the recordings a transcript rewrite would lock, of every
 * transcript whose corrections or evidence go with it.
 */
export async function deleteOwnType(
    actorUserId: string,
    kind: TypeKind,
    key: string,
    confirmCount: number,
): Promise<void> {
    const userId = await manageableTypeOwner(actorUserId, kind, key);
    await db.transaction(async (tx) => {
        await lockOrgPeople(tx);
        await deleteTypeInTx(tx, {
            ownerUserId: userId,
            kind,
            key,
            confirmCount,
        });
    });
}

/**
 * `deleteOwnType` inside the caller's transaction, which holds the
 * Organization-people lock, the owner checked. `confirmCount` null skips
 * the count, for a caller that checked what goes another way (a proposal
 * applied in Care compares the facts it was made on).
 */
export async function deleteTypeInTx(
    tx: Tx,
    {
        ownerUserId: userId,
        kind,
        key,
        confirmCount,
    }: {
        ownerUserId: string;
        kind: TypeKind;
        key: string;
        confirmCount: number | null;
    },
): Promise<void> {
    const { id, labelHmac } = await lockOwnType(tx, kind, userId, key);
    // Of an entity type, the relation types relating it lose it: the
    // type rows, in id order, before anything else.
    const relating =
        kind === "entity" ? await relationTypesRelatingInTx(tx, [key]) : [];
    const count = await usesOfType(tx, kind, userId, key);
    if (confirmCount !== null && count !== confirmCount) {
        throw new AppError(
            ErrorCode.CONFLICT,
            "The number of things using this type has changed",
            409,
            { count },
        );
    }
    // Read before the delete: the owner's entities of the type take
    // everyone's aliases, notes, facts and corrections naming them.
    const scopes = await scopesUsingTypeInTx(tx, kind, key);
    scopes.add(userId);
    const organization = await isOrgAccount(userId);
    if (kind === "relation") {
        const facts = await tx
            .select({ id: knowledgeFacts.id })
            .from(knowledgeFacts)
            .where(
                organization
                    ? eq(knowledgeFacts.relationKey, key)
                    : usesOfTypeCondition(kind, userId, key),
            );
        await lockRecordingsNaming(tx, {
            factIds: facts.map((row) => row.id),
        });
    }
    if (organization) {
        const table = tableOf(kind);
        // The curator refused the members' types adopted as it: a share
        // adopts them no more (`adoptTypesForShareInTx`).
        const now = new Date();
        const adopters = await tx
            .update(table)
            .set({
                adoptedAsKey: null,
                adoptionRefusedAt: now,
                adoptionRefusedAs: labelHmac,
                updatedAt: now,
            })
            .where(
                and(
                    eq(table.adoptedAsKey, key),
                    sql`${table.userId} is not null`,
                ),
            )
            .returning({ userId: table.userId, key: table.key });
        for (const adopter of adopters) {
            if (!adopter.userId) continue;
            scopes.add(adopter.userId);
            if (kind === "relation") {
                // What the member stated with the Organization's shape
                // and their own type does not take goes; the rest
                // returns to their type.
                await deleteFactsInTx(
                    tx,
                    await factsNotFittingInTx(tx, {
                        userId: adopter.userId,
                        relationKey: key,
                        shapeKey: adopter.key,
                    }),
                );
                await rekeyRelationInTx(tx, {
                    userId: adopter.userId,
                    from: key,
                    to: adopter.key,
                });
            }
        }
        if (kind === "relation") {
            await reopenProposalsInTx(tx, key);
            const left = await tx
                .select({ id: knowledgeFacts.id })
                .from(knowledgeFacts)
                .where(
                    and(
                        eq(knowledgeFacts.relationKey, key),
                        ne(knowledgeFacts.userId, userId),
                    ),
                );
            await deleteFactsInTx(
                tx,
                left.map((row) => row.id),
            );
        }
    }
    // An Organization entity type takes every account's entities of it
    // (maintainer, 2026-09-29): a member's entity of a type that is gone
    // has nothing to be. Counted as the Organization's own only.
    const entitiesGoing =
        kind === "entity" && organization
            ? eq(knowledgeEntities.typeKey, key)
            : usesOfTypeCondition(kind, userId, key);
    if (kind === "entity") {
        const doomed = await tx
            .select({ id: knowledgeEntities.id })
            .from(knowledgeEntities)
            .where(entitiesGoing);
        await lockRecordingsNaming(tx, {
            entityIds: doomed.map((row) => row.id),
        });
        for (const scope of await scopesNamingInTx(tx, {
            entityIds: doomed.map((row) => row.id),
        })) {
            scopes.add(scope);
        }
        // Before the cascade would, keeping chains whole.
        await deleteFactsNamingInTx(tx, {
            entityIds: doomed.map((row) => row.id),
        });
    }
    if (kind === "entity") {
        await tx.delete(knowledgeEntities).where(entitiesGoing);
    } else if (count > 0) {
        await tx
            .delete(knowledgeFacts)
            .where(usesOfTypeCondition(kind, userId, key));
    }
    const table = tableOf(kind);
    for (const scope of await dropFromRelationShapesInTx(tx, relating, key)) {
        scopes.add(scope);
    }
    await tx.delete(table).where(eq(table.id, id));
    await bumpVocabularyVersionInTx(tx);
    await bumpScopeInTx(tx, scopes);
}

type RelatingRow = {
    id: string;
    key: string;
    userId: string | null;
    subjectTypes: string[];
    objectTypes: string[];
    objectKind: "entity" | "literal";
};

/**
 * Every account's relation types relating one of the entity types `keys`,
 * locked in id order: a merge or delete of the type rewrites their shapes.
 */
async function relationTypesRelatingInTx(
    tx: Tx,
    keys: readonly string[],
): Promise<RelatingRow[]> {
    return tx
        .select({
            id: knowledgeRelationTypes.id,
            key: knowledgeRelationTypes.key,
            userId: knowledgeRelationTypes.userId,
            subjectTypes: knowledgeRelationTypes.subjectTypes,
            objectTypes: knowledgeRelationTypes.objectTypes,
            objectKind: knowledgeRelationTypes.objectKind,
        })
        .from(knowledgeRelationTypes)
        .where(
            or(
                ...keys.map(
                    (key) =>
                        sql`(${knowledgeRelationTypes.subjectTypes} ? ${key} or ${knowledgeRelationTypes.objectTypes} ? ${key})`,
                ),
            ),
        )
        .orderBy(asc(knowledgeRelationTypes.id))
        .for("update");
}

/**
 * Take a deleted entity type out of the shapes of the relation types
 * relating it, so none names a type that is gone (which a share would
 * never adopt). One left relating nothing on a side goes: its facts went
 * with the entities of the type, and types adopted as it are adopted no
 * longer. Returns the scopes whose vocabulary changed.
 */
async function dropFromRelationShapesInTx(
    tx: Tx,
    relating: readonly RelatingRow[],
    key: string,
): Promise<Set<string>> {
    const scopes = new Set<string>();
    for (const relation of relating) {
        if (relation.userId) scopes.add(relation.userId);
        const subjectTypes = relation.subjectTypes.filter((k) => k !== key);
        const objectTypes = relation.objectTypes.filter((k) => k !== key);
        const empty =
            subjectTypes.length === 0 ||
            (relation.objectKind === "entity" && objectTypes.length === 0);
        if (!empty) {
            await tx
                .update(knowledgeRelationTypes)
                .set({ subjectTypes, objectTypes, updatedAt: new Date() })
                .where(eq(knowledgeRelationTypes.id, relation.id));
            continue;
        }
        const left = await tx
            .select({ id: knowledgeFacts.id })
            .from(knowledgeFacts)
            .where(eq(knowledgeFacts.relationKey, relation.key));
        await deleteFactsInTx(
            tx,
            left.map((row) => row.id),
        );
        const adopters = await tx
            .update(knowledgeRelationTypes)
            .set({ adoptedAsKey: null, updatedAt: new Date() })
            .where(eq(knowledgeRelationTypes.adoptedAsKey, relation.key))
            .returning({ userId: knowledgeRelationTypes.userId });
        for (const adopter of adopters) {
            if (adopter.userId) scopes.add(adopter.userId);
        }
        await reopenProposalsInTx(tx, relation.key);
        await tx
            .delete(knowledgeRelationTypes)
            .where(eq(knowledgeRelationTypes.id, relation.id));
    }
    return scopes;
}

/**
 * Suggestions adopted as a relation type that goes are open again, so the
 * curator can adopt the phrase anew (which lifts members' refusals).
 */
async function reopenProposalsInTx(tx: Tx, key: string): Promise<void> {
    await tx
        .update(knowledgeVocabularyProposals)
        .set({ status: "open", adoptedAsKey: null, updatedAt: new Date() })
        .where(eq(knowledgeVocabularyProposals.adoptedAsKey, key));
}

/**
 * What a merge of `from` into `into` changes beyond their keys, per owner:
 * of a relation type, the facts `into` does not take, which go; of an
 * entity type, the entities an owner already has of `into` under the same
 * name (`folds`: the one that goes, and the one it joins).
 */
type MergePlan =
    | { kind: "relation"; dropping: Map<string, string[]> }
    | {
          kind: "entity";
          folds: { userId: string; loserId: string; winnerId: string }[];
      };

async function planTypeMergeInTx(
    tx: Tx,
    kind: TypeKind,
    from: string,
    into: string,
): Promise<MergePlan> {
    if (kind === "relation") {
        const owners = await tx
            .selectDistinct({ userId: knowledgeFacts.userId })
            .from(knowledgeFacts)
            .where(eq(knowledgeFacts.relationKey, from));
        const dropping = new Map<string, string[]>();
        for (const { userId } of owners) {
            dropping.set(
                userId,
                await factsNotFittingInTx(tx, {
                    userId,
                    relationKey: from,
                    shapeKey: into,
                }),
            );
        }
        return { kind, dropping };
    }
    const same = alias(knowledgeEntities, "same");
    const folds = await tx
        .select({
            userId: knowledgeEntities.userId,
            loserId: knowledgeEntities.id,
            winnerId: same.id,
        })
        .from(knowledgeEntities)
        .innerJoin(
            same,
            and(
                eq(same.userId, knowledgeEntities.userId),
                eq(same.nameHmac, knowledgeEntities.nameHmac),
                eq(same.typeKey, into),
                isNull(same.mergedIntoId),
            ),
        )
        .where(
            and(
                eq(knowledgeEntities.typeKey, from),
                isNull(knowledgeEntities.mergedIntoId),
            ),
        );
    return { kind, folds };
}

/** How many of the owner's own things a merge changes (`mergeOwnTypes`). */
function mergeCountOf(plan: MergePlan, userId: string): number {
    return plan.kind === "relation"
        ? (plan.dropping.get(userId)?.length ?? 0)
        : plan.folds.filter((fold) => fold.userId === userId).length;
}

/**
 * `from`, the owner's own active type, and `into`, another of the kind that
 * is theirs or the core's; 404 otherwise, as for a type they do not have.
 * Locked in id order when `lock`.
 */
async function mergeableTypesInTx(
    tx: Tx,
    userId: string,
    kind: TypeKind,
    from: string,
    into: string,
    lock: boolean,
): Promise<{ from: MergeableRow; into: MergeableRow }> {
    if (from === into) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "A type cannot be merged into itself",
            400,
            { field: "into" },
        );
    }
    // People are not entities (`assertTypeUsable`): an entity of type
    // person would split one human in two.
    if (kind === "entity" && into === "person") {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Entities cannot become people",
            400,
            { field: "into" },
        );
    }
    const table = tableOf(kind);
    const query = tx
        .select({
            key: table.key,
            label: table.label,
            userId: table.userId,
            adoptedAsKey: table.adoptedAsKey,
            adoptionRefusedAt: table.adoptionRefusedAt,
            adoptionRefusedAs: table.adoptionRefusedAs,
        })
        .from(table)
        .where(
            and(
                inArray(table.key, [from, into]),
                or(eq(table.userId, userId), isNull(table.userId)),
                eq(table.status, "active"),
            ),
        )
        .orderBy(asc(table.id));
    const rows = lock ? await query.for("update") : await query;
    const fromRow = rows.find((row) => row.key === from);
    const intoRow = rows.find((row) => row.key === into);
    if (!fromRow || fromRow.userId !== userId || !intoRow) {
        throw typeNotFound();
    }
    return { from: fromRow, into: intoRow };
}

type MergeableRow = {
    key: string;
    label: string;
    userId: string | null;
    adoptedAsKey: string | null;
    adoptionRefusedAt: Date | null;
    adoptionRefusedAs: string | null;
};

/**
 * How many of the account's own things merging `from` into `into` changes:
 * the number `mergeOwnTypes` asks to be confirmed.
 */
export async function typeMergeCount(
    actorUserId: string,
    kind: TypeKind,
    from: string,
    into: string,
): Promise<number> {
    const userId = await manageableTypeOwner(actorUserId, kind, from);
    return db.transaction(async (tx) => {
        await mergeableTypesInTx(tx, userId, kind, from, into, false);
        return mergeCountOf(
            await planTypeMergeInTx(tx, kind, from, into),
            userId,
        );
    });
}

/**
 * Merge one of the account's own types (`from`) into another of the same
 * kind, its own or a core one (`into`): whatever used `from` uses `into`,
 * and `from` goes. The curator tidies the types shares adopted this way
 * (maintainer, 2026-09-29).
 *
 * Of a relation type, every account's facts of it move to `into`,
 * combined where they then say the same, each keeping the name of `from`
 * as its earlier wording; those `into` does not take go.
 * Of an entity type, every account's entities of it take `into`, an
 * entity joining one of `into` its owner has under the same name (as
 * merging two entities does), and the relation types relating `from`
 * relate `into` instead. Types adopted as `from` are adopted as `into`.
 *
 * `confirmCount` must be what `typeMergeCount` showed: the account's own
 * facts that go, or its own entities that join another; any other number
 * is refused (409, `details.count`). As on deleting, members' are not
 * counted, so the curator never learns how much members know privately.
 *
 * Locks as deleting does: the Organization-people lock, both type rows
 * (in id order) and the relation types relating `from`, the recordings
 * whose corrections or evidence move, then the vocabulary's version and
 * the scopes.
 */
export async function mergeOwnTypes(
    actorUserId: string,
    kind: TypeKind,
    from: string,
    into: string,
    confirmCount: number,
): Promise<void> {
    const userId = await manageableTypeOwner(actorUserId, kind, from);
    await db.transaction(async (tx) => {
        await lockOrgPeople(tx);
        const scopes = await moveTypeInTx(tx, {
            userId,
            kind,
            from,
            into,
            confirmCount,
        });
        await bumpVocabularyVersionInTx(tx);
        await bumpScopeInTx(tx, scopes);
    });
}

/**
 * Merge `from` into `into` without the bumps, which come last in a
 * transaction: returns the scopes to bump after the vocabulary's version.
 * `confirmCount` null skips the count.
 */
async function moveTypeInTx(
    tx: Tx,
    {
        userId,
        kind,
        from,
        into,
        confirmCount,
    }: {
        userId: string;
        kind: TypeKind;
        from: string;
        into: string;
        confirmCount: number | null;
    },
): Promise<Set<string>> {
    const rows = await mergeableTypesInTx(tx, userId, kind, from, into, true);
    const relating =
        kind === "entity" ? await relationTypesRelatingInTx(tx, [from]) : [];
    const plan = await planTypeMergeInTx(tx, kind, from, into);
    const count = mergeCountOf(plan, userId);
    if (confirmCount !== null && count !== confirmCount) {
        throw new AppError(
            ErrorCode.CONFLICT,
            "The number of things this merge changes has changed",
            409,
            { count },
        );
    }
    const scopes = await scopesUsingTypeInTx(tx, kind, from);
    scopes.add(userId);

    if (plan.kind === "relation") {
        const facts = await tx
            .select({ id: knowledgeFacts.id })
            .from(knowledgeFacts)
            .where(eq(knowledgeFacts.relationKey, from));
        await lockRecordingsNaming(tx, {
            factIds: facts.map((row) => row.id),
        });
        const wording = decryptText(rows.from.label);
        for (const [owner, ids] of plan.dropping) {
            await deleteFactsInTx(tx, ids);
            await rekeyRelationInTx(tx, {
                userId: owner,
                from,
                to: into,
                wording,
            });
        }
    } else {
        const entities = await tx
            .select({ id: knowledgeEntities.id })
            .from(knowledgeEntities)
            .where(eq(knowledgeEntities.typeKey, from));
        const entityIds = [
            ...entities.map((row) => row.id),
            ...plan.folds.map((fold) => fold.winnerId),
        ];
        await lockRecordingsNaming(tx, { entityIds });
        for (const scope of await scopesNamingInTx(tx, { entityIds })) {
            scopes.add(scope);
        }
        for (const fold of plan.folds) {
            await foldEntityInTx(tx, fold.winnerId, fold.loserId);
        }
        // Tombstones too, so nothing is left of a type that is gone.
        await tx
            .update(knowledgeEntities)
            .set({ typeKey: into, updatedAt: new Date() })
            .where(eq(knowledgeEntities.typeKey, from));
        const retyped = (keys: readonly string[]) => [
            ...new Set(keys.map((key) => (key === from ? into : key))),
        ];
        for (const relation of relating) {
            await tx
                .update(knowledgeRelationTypes)
                .set({
                    subjectTypes: retyped(relation.subjectTypes),
                    objectTypes: retyped(relation.objectTypes),
                    updatedAt: new Date(),
                })
                .where(eq(knowledgeRelationTypes.id, relation.id));
        }
    }

    const table = tableOf(kind);
    const adopters = await tx
        .update(table)
        .set({ adoptedAsKey: into, updatedAt: new Date() })
        .where(eq(table.adoptedAsKey, from))
        .returning({ userId: table.userId });
    for (const adopter of adopters) {
        if (adopter.userId) scopes.add(adopter.userId);
    }
    if (kind === "relation") {
        await tx
            .update(knowledgeVocabularyProposals)
            .set({ adoptedAsKey: into, updatedAt: new Date() })
            .where(eq(knowledgeVocabularyProposals.adoptedAsKey, from));
    }
    // A member's type the Organization adopted: what they stated with it
    // since is stored under the Organization's key, and comes back to
    // `into` should the Organization delete that type, as it would
    // have come back to `from`.
    if (
        rows.from.adoptedAsKey &&
        rows.into.userId === userId &&
        !rows.into.adoptedAsKey
    ) {
        await tx
            .update(table)
            .set({
                adoptedAsKey: rows.from.adoptedAsKey,
                adoptionRefusedAt: null,
                adoptionRefusedAs: null,
                updatedAt: new Date(),
            })
            .where(and(eq(table.userId, userId), eq(table.key, into)));
    }
    // Refused, as a rename keeps it: merging is no way around the
    // curator.
    if (
        rows.from.adoptionRefusedAt &&
        rows.into.userId === userId &&
        !rows.into.adoptedAsKey &&
        !rows.into.adoptionRefusedAt
    ) {
        await tx
            .update(table)
            .set({
                adoptionRefusedAt: rows.from.adoptionRefusedAt,
                adoptionRefusedAs: rows.from.adoptionRefusedAs,
                updatedAt: new Date(),
            })
            .where(and(eq(table.userId, userId), eq(table.key, into)));
    }
    await tx
        .delete(table)
        .where(and(eq(table.userId, userId), eq(table.key, from)));
    return scopes;
}

/**
 * Merge several of the Organization's entity types into one of its own or a
 * core one, as `mergeOwnTypes` does each, inside the caller's transaction
 * under the Organization-people lock. Nothing is counted: the caller showed
 * what it does. Every row the merges need is locked before the first of
 * them, and the version and scopes are bumped once, after the last.
 */
export async function mergeEntityTypesInTx(
    tx: Tx,
    orgUserId: string,
    from: readonly string[],
    into: string,
): Promise<void> {
    await tx
        .select({ id: knowledgeEntityTypes.id })
        .from(knowledgeEntityTypes)
        .where(
            and(
                inArray(knowledgeEntityTypes.key, [...from, into]),
                or(
                    eq(knowledgeEntityTypes.userId, orgUserId),
                    isNull(knowledgeEntityTypes.userId),
                ),
            ),
        )
        .orderBy(asc(knowledgeEntityTypes.id))
        .for("update");
    await relationTypesRelatingInTx(tx, from);
    const moving = await tx
        .select({ id: knowledgeEntities.id })
        .from(knowledgeEntities)
        .where(inArray(knowledgeEntities.typeKey, [...from]));
    const joined: string[] = [];
    for (const key of from) {
        const plan = await planTypeMergeInTx(tx, "entity", key, into);
        if (plan.kind === "entity")
            joined.push(...plan.folds.map((fold) => fold.winnerId));
    }
    await lockRecordingsNaming(tx, {
        entityIds: [...moving.map((row) => row.id), ...joined],
    });
    const scopes = new Set<string>();
    for (const key of from) {
        for (const scope of await moveTypeInTx(tx, {
            userId: orgUserId,
            kind: "entity",
            from: key,
            into,
            confirmCount: null,
        })) {
            scopes.add(scope);
        }
    }
    await bumpVocabularyVersionInTx(tx);
    await bumpScopeInTx(tx, scopes);
}

/** At most this many relations merge into one at once (`mergeRelationsInTx`). */
export const MAX_MERGE_SOURCES = 10;

/** A relation a merge makes to take the facts of the others. */
export interface NewMergeTarget {
    label: string;
    /** Default: every subject type of the relations merged. */
    subjectTypes?: string[];
    /** Default: every object type of the relations merged. */
    objectTypes?: string[];
}

/** Why a relation cannot take every fact of the relations merged into it. */
export type MergeRefusal =
    | "object_kind"
    | "single_valued"
    | "subject_types"
    | "object_types";

type MergeShape = Pick<
    RelationType,
    "subjectTypes" | "objectTypes" | "objectKind" | "cardinality"
>;

/**
 * Why `into` cannot take every fact the relations `from` may state, with the
 * relation of `from` it fails on, or null when it can: the same kind of
 * object, many values, and every subject and object type of each. The
 * shapes are declared, so the answer tells nothing about anyone's facts.
 */
export function mergeRefusal(
    from: readonly (MergeShape & { key: string })[],
    into: MergeShape,
): { reason: MergeRefusal; relation?: string } | null {
    if (into.cardinality !== "many") return { reason: "single_valued" };
    for (const source of from) {
        if (source.objectKind !== into.objectKind) {
            return { reason: "object_kind", relation: source.key };
        }
        if (!source.subjectTypes.every((t) => into.subjectTypes.includes(t))) {
            return { reason: "subject_types", relation: source.key };
        }
        if (!source.objectTypes.every((t) => into.objectTypes.includes(t))) {
            return { reason: "object_types", relation: source.key };
        }
    }
    return null;
}

/** The shape a new merge target takes: the given types, else the sources'. */
export function newTargetShape(
    from: readonly MergeShape[],
    into: NewMergeTarget,
): MergeShape {
    const union = (side: "subjectTypes" | "objectTypes") => [
        ...new Set(from.flatMap((source) => source[side])),
    ];
    return {
        subjectTypes: into.subjectTypes ?? union("subjectTypes"),
        objectTypes: into.objectTypes ?? union("objectTypes"),
        objectKind: from[0]?.objectKind ?? "entity",
        cardinality: "many",
    };
}

function relationNotFound(key: string): AppError {
    return new AppError(ErrorCode.NOT_FOUND, "Relation not found", 404, {
        relation: key,
    });
}

/**
 * Merge Organization relations (`from`, 1 to {@link MAX_MERGE_SOURCES})
 * into one that takes every fact they may state (`mergeRefusal`): a core
 * or Organization relation, or a new Organization relation `into`
 * describes, made here so a refused merge leaves none behind. Returns the
 * key the facts now use.
 *
 * Nothing is deleted: every account's facts of the sources move, combined
 * where they then say the same, each keeping its source's name as an
 * earlier wording, a fact its relation no longer took included. Members'
 * types adopted as a source are adopted as `into`, suggestions adopted as
 * one point at it, and the sources go.
 *
 * Inside the caller's transaction, under the Organization-people lock: the
 * relation rows (in id order), the recordings with evidence of the facts
 * that move or that they join, then the vocabulary's version and the
 * scopes. `actorUserId` is the author of a new relation.
 */
export async function mergeRelationsInTx(
    tx: Tx,
    {
        orgUserId,
        actorUserId,
        from,
        into,
    }: {
        orgUserId: string;
        actorUserId: string;
        from: readonly string[];
        into: string | NewMergeTarget;
    },
): Promise<string> {
    const sourceKeys = [...new Set(from)];
    if (sourceKeys.length === 0 || sourceKeys.length > MAX_MERGE_SOURCES) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            `A merge takes 1 to ${MAX_MERGE_SOURCES} relations`,
            400,
            { field: "from" },
        );
    }
    if (typeof into === "string" && sourceKeys.includes(into)) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "A relation cannot be merged into itself",
            400,
            { field: "into", relation: into },
        );
    }
    const rows = await tx
        .select({
            id: knowledgeRelationTypes.id,
            key: knowledgeRelationTypes.key,
            userId: knowledgeRelationTypes.userId,
            label: knowledgeRelationTypes.label,
            subjectTypes: knowledgeRelationTypes.subjectTypes,
            objectTypes: knowledgeRelationTypes.objectTypes,
            objectKind: knowledgeRelationTypes.objectKind,
            cardinality: knowledgeRelationTypes.cardinality,
        })
        .from(knowledgeRelationTypes)
        .where(
            and(
                inArray(knowledgeRelationTypes.key, [
                    ...sourceKeys,
                    ...(typeof into === "string" ? [into] : []),
                ]),
                or(
                    isNull(knowledgeRelationTypes.userId),
                    eq(knowledgeRelationTypes.userId, orgUserId),
                ),
                eq(knowledgeRelationTypes.status, "active"),
            ),
        )
        .orderBy(asc(knowledgeRelationTypes.id))
        .for("update");
    const sources = sourceKeys.map((key) => {
        const row = rows.find(
            (candidate) =>
                candidate.key === key && candidate.userId === orgUserId,
        );
        if (!row) throw relationNotFound(key);
        return row;
    });
    const existing =
        typeof into === "string"
            ? rows.find((candidate) => candidate.key === into)
            : undefined;
    if (typeof into === "string" && !existing) throw relationNotFound(into);
    const shape = existing ?? newTargetShape(sources, into as NewMergeTarget);
    const refusal = mergeRefusal(sources, shape);
    if (refusal) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "The relation merged into cannot take every fact of the others",
            400,
            { field: "into", ...refusal },
        );
    }
    const targetKey =
        existing?.key ??
        (await insertTypeInTx(tx, orgUserId, actorUserId, "o", {
            kind: "relation",
            label: (into as NewMergeTarget).label,
            ...shape,
        }));

    // Retention deleting the last evidence of a fact a source fact joins
    // would take the joined fact with it: its recordings are held too.
    const source = alias(knowledgeFacts, "source");
    const moving = await tx
        .select({ id: knowledgeFacts.id })
        .from(knowledgeFacts)
        .where(inArray(knowledgeFacts.relationKey, sourceKeys));
    const joined = await tx
        .selectDistinct({ id: knowledgeFacts.id })
        .from(knowledgeFacts)
        .innerJoin(
            source,
            and(
                inArray(source.relationKey, sourceKeys),
                eq(source.userId, knowledgeFacts.userId),
                eq(source.subjectKey, knowledgeFacts.subjectKey),
                eq(source.objectKey, knowledgeFacts.objectKey),
            ),
        )
        .where(eq(knowledgeFacts.relationKey, targetKey));
    await lockRecordingsNaming(tx, {
        factIds: [...moving, ...joined].map((row) => row.id),
    });

    const scopes = new Set<string>([orgUserId]);
    for (const relation of sources) {
        const wording = decryptText(relation.label);
        for (const owner of await scopesUsingTypeInTx(
            tx,
            "relation",
            relation.key,
        )) {
            scopes.add(owner);
            await rekeyRelationInTx(tx, {
                userId: owner,
                from: relation.key,
                to: targetKey,
                wording,
            });
        }
    }
    const adopters = await tx
        .update(knowledgeRelationTypes)
        .set({ adoptedAsKey: targetKey, updatedAt: new Date() })
        .where(inArray(knowledgeRelationTypes.adoptedAsKey, sourceKeys))
        .returning({ userId: knowledgeRelationTypes.userId });
    for (const adopter of adopters) {
        if (adopter.userId) scopes.add(adopter.userId);
    }
    await tx
        .update(knowledgeVocabularyProposals)
        .set({ adoptedAsKey: targetKey, updatedAt: new Date() })
        .where(inArray(knowledgeVocabularyProposals.adoptedAsKey, sourceKeys));
    await tx.delete(knowledgeRelationTypes).where(
        inArray(
            knowledgeRelationTypes.id,
            sources.map((relation) => relation.id),
        ),
    );
    await bumpVocabularyVersionInTx(tx);
    await bumpScopeInTx(tx, scopes);
    return targetKey;
}

/**
 * The ids of `userId`'s facts of `relationKey` that the relation type
 * `shapeKey` (theirs, the Organization's or the core's) does not take
 * (`relationFits`).
 */
async function factsNotFittingInTx(
    tx: Tx,
    {
        userId,
        relationKey,
        shapeKey,
    }: { userId: string; relationKey: string; shapeKey: string },
): Promise<string[]> {
    const [shape] = await tx
        .select({
            subjectTypes: knowledgeRelationTypes.subjectTypes,
            objectTypes: knowledgeRelationTypes.objectTypes,
            objectKind: knowledgeRelationTypes.objectKind,
        })
        .from(knowledgeRelationTypes)
        .where(
            and(
                eq(knowledgeRelationTypes.key, shapeKey),
                or(
                    isNull(knowledgeRelationTypes.userId),
                    visibleOwnerCondition(
                        knowledgeRelationTypes.userId,
                        userId,
                    ),
                ),
            ),
        )
        .limit(1);
    if (!shape) {
        const facts = await tx
            .select({ id: knowledgeFacts.id })
            .from(knowledgeFacts)
            .where(
                and(
                    eq(knowledgeFacts.userId, userId),
                    eq(knowledgeFacts.relationKey, relationKey),
                ),
            );
        return facts.map((fact) => fact.id);
    }
    return (await misfittingFacts(tx, relationKey, shape, userId)).map(
        (fact) => fact.id,
    );
}

/** The facts of a relation, `ownerUserId`'s or without one everyone's, that `shape` does not take (`relationFits`). */
export async function misfittingFacts(
    executor: Executor,
    relationKey: string,
    shape: Pick<RelationType, "subjectTypes" | "objectTypes" | "objectKind">,
    ownerUserId?: string,
): Promise<{ id: string; userId: string }[]> {
    const facts = await executor
        .select({
            id: knowledgeFacts.id,
            userId: knowledgeFacts.userId,
            subjectPersonId: knowledgeFacts.subjectPersonId,
            subjectEntityId: knowledgeFacts.subjectEntityId,
            objectPersonId: knowledgeFacts.objectPersonId,
            objectEntityId: knowledgeFacts.objectEntityId,
        })
        .from(knowledgeFacts)
        .where(
            and(
                eq(knowledgeFacts.relationKey, relationKey),
                ownerUserId
                    ? eq(knowledgeFacts.userId, ownerUserId)
                    : undefined,
            ),
        )
        .orderBy(asc(knowledgeFacts.id));
    const entityIds = facts.flatMap((fact) =>
        [fact.subjectEntityId, fact.objectEntityId].filter(
            (id): id is string => id !== null,
        ),
    );
    const types = new Map(
        entityIds.length > 0
            ? (
                  await executor
                      .select({
                          id: knowledgeEntities.id,
                          typeKey: knowledgeEntities.typeKey,
                      })
                      .from(knowledgeEntities)
                      .where(
                          inArray(knowledgeEntities.id, [
                              ...new Set(entityIds),
                          ]),
                      )
              ).map((row) => [row.id, row.typeKey])
            : [],
    );
    const typeOf = (personId: string | null, entityId: string | null) =>
        personId ? "person" : (types.get(entityId ?? "") ?? "");
    return facts
        .filter(
            (fact) =>
                !relationFits(
                    shape,
                    typeOf(fact.subjectPersonId, fact.subjectEntityId),
                    fact.objectPersonId || fact.objectEntityId
                        ? {
                              type: typeOf(
                                  fact.objectPersonId,
                                  fact.objectEntityId,
                              ),
                          }
                        : { literal: true },
                ),
        )
        .map(({ id, userId }) => ({ id, userId }));
}

/**
 * Suggest a relation phrase to the Organization. Only the phrase travels,
 * counted once per user; suggesting it again changes nothing.
 */
export async function proposePhrase(
    userId: string,
    phrase: string,
): Promise<void> {
    await db.transaction((tx) => proposePhraseInTx(tx, userId, phrase));
}

/** `proposePhrase` inside a caller's transaction (a finished review). */
export async function proposePhraseInTx(
    tx: Tx,
    userId: string,
    phrase: string,
): Promise<void> {
    const clean = cleanTypeLabel(phrase);
    const phraseHmac = domainLookupHash(PHRASE_DOMAIN, clean);
    const [proposal] = await tx
        .insert(knowledgeVocabularyProposals)
        .values({ phrase: encryptText(clean), phraseHmac })
        .onConflictDoUpdate({
            target: knowledgeVocabularyProposals.phraseHmac,
            // A no-op write, so the row comes back either way.
            set: { phraseHmac },
        })
        .returning({ id: knowledgeVocabularyProposals.id });
    if (!proposal) return;
    await tx
        .insert(knowledgeVocabularyProposalVotes)
        .values({ proposalId: proposal.id, userId })
        .onConflictDoNothing();
}

export interface VocabularyProposal {
    id: string;
    phrase: string;
    count: number;
    status: "open" | "adopted" | "rejected";
}

/**
 * The suggested phrases, most frequent first. Organization curators
 * only. An open phrase nobody stands behind any more (its voters' accounts
 * are gone) is left out.
 */
export async function listVocabularyProposals(
    actorUserId: string,
): Promise<VocabularyProposal[]> {
    await organizationOwner(actorUserId);
    return readVocabularyProposalInbox(db);
}

/** Load anonymous proposal counts for an authorized Organization view. */
export async function readVocabularyProposalInbox(
    executor: Pick<typeof db, "select">,
): Promise<VocabularyProposal[]> {
    const count = sql<number>`count(${knowledgeVocabularyProposalVotes.userId})::int`;
    const rows = await executor
        .select({
            id: knowledgeVocabularyProposals.id,
            phrase: knowledgeVocabularyProposals.phrase,
            count,
            status: knowledgeVocabularyProposals.status,
        })
        .from(knowledgeVocabularyProposals)
        .leftJoin(
            knowledgeVocabularyProposalVotes,
            eq(
                knowledgeVocabularyProposalVotes.proposalId,
                knowledgeVocabularyProposals.id,
            ),
        )
        .groupBy(knowledgeVocabularyProposals.id)
        .having(
            sql`${count} > 0 or ${knowledgeVocabularyProposals.status} <> 'open'`,
        )
        .orderBy(desc(count));
    return rows.map((row) => ({ ...row, phrase: decryptText(row.phrase) }));
}

/** The relation a suggested phrase becomes, named as suggested unless it says otherwise. */
type AdoptedRelationSpec = Omit<
    Extract<NewTypeSpec, { kind: "relation" }>,
    "kind" | "label"
> & { label?: string };

/**
 * Adopt a suggested phrase as an Organization relation type. Private
 * relation types of the same name record the new key (`adoptedAsKey`), so
 * their owners' later facts use the shared one. Returns the new key.
 */
export async function adoptPhrase(
    actorUserId: string,
    proposalId: string,
    spec: AdoptedRelationSpec,
): Promise<string> {
    const ownerUserId = await organizationOwner(actorUserId);
    return db.transaction(async (tx) => {
        // A merge of an entity type the new one relates takes the type rows
        // in the other order: one waits for the other here.
        await lockOrgPeople(tx);
        return adoptPhraseInTx(tx, ownerUserId, actorUserId, proposalId, spec);
    });
}

/** `adoptPhrase` inside a caller's transaction, which holds the Organization-people lock and checked the actor curates. */
export async function adoptPhraseInTx(
    tx: Tx,
    ownerUserId: string,
    actorUserId: string,
    proposalId: string,
    spec: AdoptedRelationSpec,
): Promise<string> {
    const [proposal] = await tx
        .select({
            phrase: knowledgeVocabularyProposals.phrase,
            status: knowledgeVocabularyProposals.status,
        })
        .from(knowledgeVocabularyProposals)
        .where(eq(knowledgeVocabularyProposals.id, proposalId))
        .for("update")
        .limit(1);
    if (!proposal || proposal.status !== "open") {
        throw new AppError(ErrorCode.NOT_FOUND, "Suggestion not found", 404);
    }
    const phrase = decryptText(proposal.phrase);
    const label = spec.label ?? phrase;
    // Members' types named as they suggested it, whatever the curator
    // names the new relation.
    const labelHmac = domainLookupHash(
        LABEL_DOMAIN.relation,
        cleanTypeLabel(phrase),
    );
    // The members' types of that name first, as renaming or deleting
    // one takes it before the vocabulary's version: the type rows,
    // then the version, then the scopes.
    const adopters = await tx
        .select({
            id: knowledgeRelationTypes.id,
            userId: knowledgeRelationTypes.userId,
        })
        .from(knowledgeRelationTypes)
        .where(
            and(
                eq(knowledgeRelationTypes.labelHmac, labelHmac),
                sql`${knowledgeRelationTypes.userId} is not null`,
                sql`not ${orgOwnedCondition(knowledgeRelationTypes.userId)}`,
            ),
        )
        .orderBy(asc(knowledgeRelationTypes.id))
        .for("update");
    const key = await insertTypeInTx(tx, ownerUserId, actorUserId, "o", {
        kind: "relation",
        label,
        subjectTypes: spec.subjectTypes,
        objectTypes: spec.objectTypes,
        objectKind: spec.objectKind,
        cardinality: spec.cardinality,
    });
    await tx
        .update(knowledgeVocabularyProposals)
        .set({
            status: "adopted",
            adoptedAsKey: key,
            updatedAt: new Date(),
        })
        .where(eq(knowledgeVocabularyProposals.id, proposalId));
    if (adopters.length > 0) {
        await tx
            .update(knowledgeRelationTypes)
            .set({
                adoptedAsKey: key,
                adoptionRefusedAt: null,
                adoptionRefusedAs: null,
                updatedAt: new Date(),
            })
            .where(
                inArray(
                    knowledgeRelationTypes.id,
                    adopters.map((row) => row.id),
                ),
            );
    }
    await bumpVocabularyVersionInTx(tx);
    await bumpScopeInTx(tx, [
        ownerUserId,
        ...adopters.map((row) => row.userId),
    ]);
    return key;
}

/**
 * Map a suggested phrase to a relation the Organization or the core
 * already has (Phase 6): members' private relation types of that name
 * record it (`adoptedAsKey`), as adopting the phrase as a new type does,
 * and the suggestion is decided. 404 for a suggestion no longer open, or
 * a key that is not an Organization or core relation.
 */
export async function mapPhrase(
    actorUserId: string,
    proposalId: string,
    key: string,
): Promise<void> {
    const ownerUserId = await organizationOwner(actorUserId);
    await db.transaction(async (tx) => {
        await lockOrgPeople(tx);
        await mapPhraseInTx(tx, ownerUserId, proposalId, key);
    });
}

/** `mapPhrase` inside a caller's transaction, as `adoptPhraseInTx`. */
export async function mapPhraseInTx(
    tx: Tx,
    ownerUserId: string,
    proposalId: string,
    key: string,
): Promise<void> {
    const [proposal] = await tx
        .select({
            phrase: knowledgeVocabularyProposals.phrase,
            status: knowledgeVocabularyProposals.status,
        })
        .from(knowledgeVocabularyProposals)
        .where(eq(knowledgeVocabularyProposals.id, proposalId))
        .for("update")
        .limit(1);
    if (!proposal || proposal.status !== "open") {
        throw new AppError(ErrorCode.NOT_FOUND, "Suggestion not found", 404);
    }
    const [target] = await tx
        .select({ key: knowledgeRelationTypes.key })
        .from(knowledgeRelationTypes)
        .where(
            and(
                eq(knowledgeRelationTypes.key, key),
                eq(knowledgeRelationTypes.status, "active"),
                or(
                    isNull(knowledgeRelationTypes.userId),
                    orgOwnedCondition(knowledgeRelationTypes.userId),
                ),
            ),
        )
        .for("share")
        .limit(1);
    if (!target) {
        throw new AppError(ErrorCode.NOT_FOUND, "Relation not found", 404);
    }
    const labelHmac = domainLookupHash(
        LABEL_DOMAIN.relation,
        cleanTypeLabel(decryptText(proposal.phrase)),
    );
    const adopters = await tx
        .select({
            id: knowledgeRelationTypes.id,
            userId: knowledgeRelationTypes.userId,
        })
        .from(knowledgeRelationTypes)
        .where(
            and(
                eq(knowledgeRelationTypes.labelHmac, labelHmac),
                sql`${knowledgeRelationTypes.userId} is not null`,
                sql`not ${orgOwnedCondition(knowledgeRelationTypes.userId)}`,
            ),
        )
        .orderBy(asc(knowledgeRelationTypes.id))
        .for("update");
    await tx
        .update(knowledgeVocabularyProposals)
        .set({
            status: "adopted",
            adoptedAsKey: key,
            updatedAt: new Date(),
        })
        .where(eq(knowledgeVocabularyProposals.id, proposalId));
    if (adopters.length > 0) {
        await tx
            .update(knowledgeRelationTypes)
            .set({
                adoptedAsKey: key,
                adoptionRefusedAt: null,
                adoptionRefusedAs: null,
                updatedAt: new Date(),
            })
            .where(
                inArray(
                    knowledgeRelationTypes.id,
                    adopters.map((row) => row.id),
                ),
            );
        await bumpVocabularyVersionInTx(tx);
    }
    await bumpScopeInTx(tx, [
        ownerUserId,
        ...adopters.map((row) => row.userId),
    ]);
}

/**
 * Decline a suggested phrase: members keep their types of that name as
 * their own. 404 for a suggestion no longer open.
 */
export async function rejectPhrase(
    actorUserId: string,
    proposalId: string,
): Promise<void> {
    await organizationOwner(actorUserId);
    await rejectPhraseIn(db, proposalId);
}

/** `rejectPhrase` with the caller's executor, once the actor was checked to curate. */
export async function rejectPhraseIn(
    executor: Pick<typeof db, "update">,
    proposalId: string,
): Promise<void> {
    const [rejected] = await executor
        .update(knowledgeVocabularyProposals)
        .set({ status: "rejected", updatedAt: new Date() })
        .where(
            and(
                eq(knowledgeVocabularyProposals.id, proposalId),
                eq(knowledgeVocabularyProposals.status, "open"),
            ),
        )
        .returning({ id: knowledgeVocabularyProposals.id });
    if (!rejected) {
        throw new AppError(ErrorCode.NOT_FOUND, "Suggestion not found", 404);
    }
}

/**
 * The owner's private types a share needs, adopted by the Organization
 * (maintainer, 2026-09-29), so what the share names is published rather than
 * left private: the entity types of the entities it names, the relation
 * types of the facts it states, and the entity types those relate.
 *
 * Each takes a core or Organization type of the same name and shape where
 * one exists; otherwise a copy the curator finds marked
 * (`adoptedFromShare`), named apart ("supplies (2)") where its name is
 * taken by a type of another shape. The owner's type records it
 * (`adoptedAsKey`), as a manual adoption does. A type already adopted as
 * one the Organization still has stays as it is. One whose adoption the
 * curator deleted (`adoptionRefusedAt`) is copied no more: it stays
 * private, with what uses it, until the Organization has a type of its
 * name or of the deleted one's (and, for a relation, of its shape)
 * again, which it then takes (maintainer, 2026-09-29).
 *
 * Inside the share's transaction, under the Organization-people lock: the
 * owner's type rows first, then the vocabulary's version, as renaming or
 * deleting a type takes them; the caller bumps the scopes last. Returns the
 * copies it made, for `dropUnusedAdoptionsInTx` once the share published
 * what it could.
 */
export async function adoptTypesForShareInTx(
    tx: Tx,
    {
        ownerUserId,
        orgUserId,
        entityIds,
        relationKeys,
    }: {
        ownerUserId: string;
        orgUserId: string;
        entityIds: readonly string[];
        relationKeys: readonly string[];
    },
): Promise<ShareAdoption[]> {
    const created: ShareAdoption[] = [];
    const needsAdoption = async (kind: TypeKind, adoptedAsKey: string | null) =>
        !adoptedAsKey || !(await sharedTypeKey(tx, kind, adoptedAsKey));

    // Which of the owner's relation types the facts need, and so which
    // entity types they relate, read first; locked in order below.
    const ownRelations =
        relationKeys.length > 0
            ? await tx
                  .select({
                      key: knowledgeRelationTypes.key,
                      adoptedAsKey: knowledgeRelationTypes.adoptedAsKey,
                      subjectTypes: knowledgeRelationTypes.subjectTypes,
                      objectTypes: knowledgeRelationTypes.objectTypes,
                  })
                  .from(knowledgeRelationTypes)
                  .where(
                      and(
                          eq(knowledgeRelationTypes.userId, ownerUserId),
                          inArray(knowledgeRelationTypes.key, [
                              ...relationKeys,
                          ]),
                          eq(knowledgeRelationTypes.status, "active"),
                      ),
                  )
            : [];
    const entityTypeKeys = new Set<string>();
    for (const relation of ownRelations) {
        if (!(await needsAdoption("relation", relation.adoptedAsKey))) continue;
        for (const key of [...relation.subjectTypes, ...relation.objectTypes]) {
            entityTypeKeys.add(key);
        }
    }
    if (entityIds.length > 0) {
        const named = await tx
            .select({ typeKey: knowledgeEntities.typeKey })
            .from(knowledgeEntities)
            .where(
                and(
                    inArray(knowledgeEntities.id, [...entityIds]),
                    eq(knowledgeEntities.userId, ownerUserId),
                ),
            );
        for (const row of named) entityTypeKeys.add(row.typeKey);
    }
    if (entityTypeKeys.size === 0 && ownRelations.length === 0) return created;

    let changed = false;
    // The owner's entity types, then relation types, each in id order.
    const entityTypes =
        entityTypeKeys.size > 0
            ? await tx
                  .select()
                  .from(knowledgeEntityTypes)
                  .where(
                      and(
                          eq(knowledgeEntityTypes.userId, ownerUserId),
                          inArray(knowledgeEntityTypes.key, [
                              ...entityTypeKeys,
                          ]),
                          eq(knowledgeEntityTypes.status, "active"),
                      ),
                  )
                  .orderBy(asc(knowledgeEntityTypes.id))
                  .for("update")
            : [];
    const relationTypes =
        ownRelations.length > 0
            ? await tx
                  .select()
                  .from(knowledgeRelationTypes)
                  .where(
                      and(
                          eq(knowledgeRelationTypes.userId, ownerUserId),
                          inArray(
                              knowledgeRelationTypes.key,
                              ownRelations.map((relation) => relation.key),
                          ),
                          eq(knowledgeRelationTypes.status, "active"),
                      ),
                  )
                  .orderBy(asc(knowledgeRelationTypes.id))
                  .for("update")
            : [];

    // The owner's entity type keys as the Organization reads them.
    const asShared = new Map<string, string>();
    for (const type of entityTypes) {
        if (!(await needsAdoption("entity", type.adoptedAsKey))) {
            asShared.set(type.key, type.adoptedAsKey ?? type.key);
            continue;
        }
        const label = decryptText(type.label);
        let key = await sharedTypeNamed(tx, "entity", type.labelHmac);
        // Refused, it stays private until the Organization has its name,
        // or the name of the type the curator deleted, again.
        if (!key && type.adoptionRefusedAs) {
            key = await sharedTypeNamed(tx, "entity", type.adoptionRefusedAs);
        }
        if (!key && type.adoptionRefusedAt) continue;
        if (!key) {
            key = await insertAdoptedTypeInTx(tx, {
                kind: "entity",
                label,
                orgUserId,
                ownerUserId,
            });
            if (key)
                created.push({ kind: "entity", key, memberTypeId: type.id });
        }
        if (!key) continue;
        await tx
            .update(knowledgeEntityTypes)
            .set({
                adoptedAsKey: key,
                adoptionRefusedAt: null,
                adoptionRefusedAs: null,
                updatedAt: new Date(),
            })
            .where(eq(knowledgeEntityTypes.id, type.id));
        asShared.set(type.key, key);
        changed = true;
    }

    for (const type of relationTypes) {
        const shape = {
            subjectTypes: type.subjectTypes.map((k) => asShared.get(k) ?? k),
            objectTypes: type.objectTypes.map((k) => asShared.get(k) ?? k),
            objectKind: type.objectKind,
            cardinality: type.cardinality,
        };
        if (!(await needsAdoption("relation", type.adoptedAsKey))) continue;
        // Relating a type that stayed private, it stays private too.
        const related = [...shape.subjectTypes, ...shape.objectTypes];
        let unshared = false;
        for (const key of related) {
            if (!(await sharedTypeKey(tx, "entity", key))) unshared = true;
        }
        if (unshared) continue;
        const label = decryptText(type.label);
        let key = await sharedRelationOfShape(tx, label, shape);
        if (!key && type.adoptionRefusedAs) {
            key = await sharedRelationNamed(tx, type.adoptionRefusedAs, shape);
        }
        if (!key && type.adoptionRefusedAt) continue;
        if (!key) {
            key = await insertAdoptedTypeInTx(tx, {
                kind: "relation",
                label,
                orgUserId,
                ownerUserId,
                shape,
            });
            if (key) {
                created.push({ kind: "relation", key, memberTypeId: type.id });
            }
        }
        if (!key) continue;
        await tx
            .update(knowledgeRelationTypes)
            .set({
                adoptedAsKey: key,
                adoptionRefusedAt: null,
                adoptionRefusedAs: null,
                updatedAt: new Date(),
            })
            .where(eq(knowledgeRelationTypes.id, type.id));
        changed = true;
    }
    if (changed) await bumpVocabularyVersionInTx(tx);
    return created;
}

/** A copy a share made of a member's type (`adoptTypesForShareInTx`). */
export type ShareAdoption = {
    kind: TypeKind;
    /** The Organization's new type. */
    key: string;
    /** The member's type adopted as it. */
    memberTypeId: string;
};

/**
 * Take back the copies a share made that nothing it published uses: a
 * fact that stayed private must not tell the curator the name of a
 * private type either. The member's type is adopted no longer. Relations
 * first, so an entity type only a dropped relation related goes too.
 */
export async function dropUnusedAdoptionsInTx(
    tx: Tx,
    created: readonly ShareAdoption[],
): Promise<void> {
    const dropped = new Set<string>();
    const drop = async (adoption: ShareAdoption) => {
        const table = tableOf(adoption.kind);
        await tx.delete(table).where(eq(table.key, adoption.key));
        await tx
            .update(table)
            .set({ adoptedAsKey: null, updatedAt: new Date() })
            .where(eq(table.id, adoption.memberTypeId));
        dropped.add(adoption.key);
    };
    for (const adoption of created) {
        if (adoption.kind !== "relation") continue;
        const [used] = await tx
            .select({ id: knowledgeFacts.id })
            .from(knowledgeFacts)
            .where(eq(knowledgeFacts.relationKey, adoption.key))
            .limit(1);
        if (!used) await drop(adoption);
    }
    for (const adoption of created) {
        if (adoption.kind !== "entity") continue;
        const [named] = await tx
            .select({ id: knowledgeEntities.id })
            .from(knowledgeEntities)
            .where(eq(knowledgeEntities.typeKey, adoption.key))
            .limit(1);
        const [related] = await tx
            .select({ id: knowledgeRelationTypes.id })
            .from(knowledgeRelationTypes)
            .where(
                sql`${knowledgeRelationTypes.subjectTypes} ? ${adoption.key} or ${knowledgeRelationTypes.objectTypes} ? ${adoption.key}`,
            )
            .limit(1);
        if (!named && !related) await drop(adoption);
    }
    if (dropped.size > 0) await bumpVocabularyVersionInTx(tx);
}

type RelationShape = {
    subjectTypes: string[];
    objectTypes: string[];
    objectKind: "entity" | "literal";
    cardinality: "one" | "many";
};

function sameShape(a: RelationShape, b: RelationShape): boolean {
    const sameSet = (x: readonly string[], y: readonly string[]) =>
        new Set(x).size === new Set(y).size && x.every((k) => y.includes(k));
    return (
        sameSet(a.subjectTypes, b.subjectTypes) &&
        sameSet(a.objectTypes, b.objectTypes) &&
        a.objectKind === b.objectKind &&
        a.cardinality === b.cardinality
    );
}

/**
 * "name", then "name (2)", "name (3)"…: the names a share gives a copy of a
 * member's type when the name is taken (`insertAdoptedTypeInTx`).
 */
function numberedLabel(base: string, n: number): string {
    const suffix = n === 1 ? "" : ` (${n})`;
    return `${base.slice(0, MAX_TYPE_LABEL_LENGTH - suffix.length).trimEnd()}${suffix}`;
}

/**
 * A core or Organization relation type of `shape` named `label` or a
 * numbered copy of it, active: what a share adopts a member's relation as
 * rather than making another copy. Looked for along the numbers while each
 * name is taken.
 */
async function sharedRelationOfShape(
    tx: Tx,
    label: string,
    shape: RelationShape,
): Promise<string | null> {
    const base = label.trim().replace(/\s+/g, " ");
    for (let n = 1; ; n++) {
        const rows = await tx
            .select()
            .from(knowledgeRelationTypes)
            .where(
                and(
                    eq(
                        knowledgeRelationTypes.labelHmac,
                        domainLookupHash(
                            LABEL_DOMAIN.relation,
                            numberedLabel(base, n),
                        ),
                    ),
                    or(
                        isNull(knowledgeRelationTypes.userId),
                        orgOwnedCondition(knowledgeRelationTypes.userId),
                    ),
                ),
            );
        if (rows.length === 0) return null;
        const same = rows.find(
            (row) => row.status === "active" && sameShape(row, shape),
        );
        if (same) return same.key;
    }
}

/** A core or Organization relation type of `shape` with that name, active. */
async function sharedRelationNamed(
    tx: Tx,
    labelHmac: string,
    shape: RelationShape,
): Promise<string | null> {
    const rows = await tx
        .select()
        .from(knowledgeRelationTypes)
        .where(
            and(
                eq(knowledgeRelationTypes.labelHmac, labelHmac),
                or(
                    isNull(knowledgeRelationTypes.userId),
                    orgOwnedCondition(knowledgeRelationTypes.userId),
                ),
                eq(knowledgeRelationTypes.status, "active"),
            ),
        );
    return rows.find((row) => sameShape(row, shape))?.key ?? null;
}

/** The key, when a core or Organization type of the kind exists under it. */
async function sharedTypeKey(
    tx: Tx,
    kind: TypeKind,
    key: string,
): Promise<string | null> {
    const table = tableOf(kind);
    const [row] = await tx
        .select({ key: table.key })
        .from(table)
        .where(
            and(
                eq(table.key, key),
                or(isNull(table.userId), orgOwnedCondition(table.userId)),
                eq(table.status, "active"),
            ),
        )
        .limit(1);
    return row?.key ?? null;
}

/** A core or Organization type of the kind with that name, active. */
async function sharedTypeNamed(
    tx: Tx,
    kind: TypeKind,
    labelHmac: string,
): Promise<string | null> {
    const table = tableOf(kind);
    const [row] = await tx
        .select({ key: table.key })
        .from(table)
        .where(
            and(
                eq(table.labelHmac, labelHmac),
                or(isNull(table.userId), orgOwnedCondition(table.userId)),
                eq(table.status, "active"),
            ),
        )
        .limit(1);
    return row?.key ?? null;
}

/**
 * An Organization type copied from a member's for a share, marked for the
 * curator, under the member's name or, where a core or Organization type
 * has it (another shape, or retired), the first "name (n)" free. Null for
 * a name the deny list refuses now.
 */
async function insertAdoptedTypeInTx(
    tx: Tx,
    {
        kind,
        label,
        orgUserId,
        ownerUserId,
        shape,
    }: {
        kind: TypeKind;
        label: string;
        orgUserId: string;
        ownerUserId: string;
        shape?: RelationShape;
    },
): Promise<string | null> {
    const table = tableOf(kind);
    const taken = async (candidate: string) => {
        const [row] = await tx
            .select({ id: table.id })
            .from(table)
            .where(
                and(
                    eq(
                        table.labelHmac,
                        domainLookupHash(LABEL_DOMAIN[kind], candidate),
                    ),
                    or(isNull(table.userId), eq(table.userId, orgUserId)),
                ),
            )
            .limit(1);
        return Boolean(row);
    };
    // Checked when the member named it, but the deny list may have grown
    // since: such a type stays private.
    const base = label.trim().replace(/\s+/g, " ");
    if (!base || deniedTopicOf(base)) return null;
    const numbered = (n: number) => numberedLabel(base, n);
    let n = 1;
    while (await taken(numbered(n))) n++;
    const name = numbered(n);
    const key = `o_${nanoid(12)}`;
    const common = {
        userId: orgUserId,
        key,
        label: encryptText(name),
        labelHmac: domainLookupHash(LABEL_DOMAIN[kind], name),
        adoptedFromShare: true,
        createdByUserId: ownerUserId,
    };
    if (kind === "entity") {
        await tx.insert(knowledgeEntityTypes).values(common);
    } else if (shape) {
        await tx.insert(knowledgeRelationTypes).values({ ...common, ...shape });
    }
    return key;
}
