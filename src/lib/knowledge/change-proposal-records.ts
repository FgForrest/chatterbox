/**
 * The people, things and types of thing of one Almanac (the Organization's,
 * or a member's own) as a proposal over MCP names them
 * (`change-proposals.ts`): reading them, the state a change was proposed
 * on, and applying one. `ownerId` is the account the Almanac belongs to;
 * nothing of another account is read or changed under it.
 *
 * Names are read when shown, not stored with a proposal. Two are: the new
 * name an update proposes, which erasing the person takes out
 * (`forgetProposedNamesInTx`), and that of a thing once it is rejected,
 * which is remembered anyway (`rejected-things.ts`).
 */

import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { union } from "drizzle-orm/pg-core";
import type { db } from "@/db";
import {
    knowledgeEntities,
    knowledgeEntityTypes,
    knowledgeFacts,
    knowledgeRelationTypes,
    people,
} from "@/db/schema";
import { decryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import type { PersonChange } from "@/lib/knowledge/change-proposal-people";
import type { DuplicateKind } from "@/lib/knowledge/duplicate-score";
import { dismissDuplicateInTx } from "@/lib/knowledge/duplicates";
import {
    deleteEntityInTx,
    entityNameHmac,
    mergeOwnedEntitiesInTx,
    rejectOrgEntityInTx,
    updateEntityInTx,
} from "@/lib/knowledge/entities";
import { mergeState } from "@/lib/knowledge/merge-choices";
import { visibleOwnerCondition } from "@/lib/knowledge/org-people";
import { mergeOwnedPeopleInTx, updatePersonInTx } from "@/lib/knowledge/people";
import { isNameRejected } from "@/lib/knowledge/rejected-things";
import {
    accountsNamingEntities,
    accountsNamingPeople,
} from "@/lib/knowledge/route-helpers";
import { bumpScopeInTx } from "@/lib/knowledge/scope-generation";
import { isOrgAccount } from "@/lib/org/config";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Pick<typeof db, "select">;

/** A change to an Almanac's people or things. Ids are record ids. */
export type RecordChange =
    | {
          op: "merge_records";
          kind: DuplicateKind;
          from: string[];
          into: string;
          /** The record whose name the survivor takes; null keeps its own. */
          nameFrom: string | null;
          /** Of each relation that keeps one value and would have several, the fact that stays. */
          keepFacts: string[];
          reason: string;
      }
    | {
          op: "not_duplicates";
          kind: DuplicateKind;
          records: string[];
          reason: string;
      }
    | {
          op: "update_record";
          kind: DuplicateKind;
          record: string;
          name?: string;
          /** Of a thing; null clears it. */
          description?: string | null;
          /** Of a thing. */
          type?: string;
          reason: string;
      }
    | {
          op: "reject_record";
          /** People are deleted with `delete_person`, which remembers no name. */
          kind: "entity";
          record: string;
          reason: string;
      }
    | PersonChange;

/** Those read and applied here; the others in `change-proposal-people.ts`. */
type OwnRecordChange = Exclude<RecordChange, PersonChange>;

/** One of the owner's people or things, merged-away ones included. */
export interface AlmanacRecord {
    id: string;
    kind: DuplicateKind;
    name: string;
    typeKey: string | null;
    description: string | null;
    live: boolean;
}

/** The owner's records among `ids`, by id. */
export async function recordsOf(
    executor: Executor,
    ownerId: string,
    ids: readonly string[],
): Promise<Map<string, AlmanacRecord>> {
    if (ids.length === 0) return new Map();
    const wanted = [...new Set(ids)];
    const persons = await executor
        .select({
            id: people.id,
            name: people.displayName,
            mergedIntoId: people.mergedIntoId,
        })
        .from(people)
        .where(and(eq(people.userId, ownerId), inArray(people.id, wanted)));
    const things = await executor
        .select({
            id: knowledgeEntities.id,
            name: knowledgeEntities.name,
            typeKey: knowledgeEntities.typeKey,
            description: knowledgeEntities.description,
            mergedIntoId: knowledgeEntities.mergedIntoId,
        })
        .from(knowledgeEntities)
        .where(
            and(
                eq(knowledgeEntities.userId, ownerId),
                inArray(knowledgeEntities.id, wanted),
            ),
        );
    return new Map<string, AlmanacRecord>([
        ...persons.map((row): [string, AlmanacRecord] => [
            row.id,
            {
                id: row.id,
                kind: "person",
                name: decryptText(row.name),
                typeKey: null,
                description: null,
                live: row.mergedIntoId === null,
            },
        ]),
        ...things.map((row): [string, AlmanacRecord] => [
            row.id,
            {
                id: row.id,
                kind: "entity",
                name: decryptText(row.name),
                typeKey: row.typeKey,
                description: row.description
                    ? decryptText(row.description)
                    : null,
                live: row.mergedIntoId === null,
            },
        ]),
    ]);
}

/** The owner's current facts naming each of `ids`, on either side. */
export async function factCountsOfRecords(
    executor: typeof db,
    ownerId: string,
    ids: readonly string[],
): Promise<Map<string, number>> {
    if (ids.length === 0) return new Map();
    const keys = [...new Set(ids)].flatMap((id) => [`p:${id}`, `e:${id}`]);
    const side = (
        column:
            | typeof knowledgeFacts.subjectKey
            | typeof knowledgeFacts.objectKey,
    ) =>
        executor
            .select({
                key: sql<string>`${column}`.as("key"),
                id: knowledgeFacts.id,
            })
            .from(knowledgeFacts)
            .where(
                and(
                    eq(knowledgeFacts.userId, ownerId),
                    isNull(knowledgeFacts.replacedByFactId),
                    inArray(column, keys),
                ),
            );
    // A fact naming a record on both sides is one fact.
    const named = union(
        side(knowledgeFacts.subjectKey),
        side(knowledgeFacts.objectKey),
    ).as("named");
    const rows = await executor
        .select({ key: named.key, count: sql<number>`count(*)::int` })
        .from(named)
        .groupBy(named.key);
    return new Map(rows.map((row) => [row.key.slice(2), row.count]));
}

/**
 * Every fact of the owner's naming one of these people or things, replaced
 * ones included: what deleting them deletes.
 */
export async function factsNamingRecords(
    executor: Executor,
    ownerId: string,
    ids: readonly string[],
): Promise<{ id: string; relationKey: string; records: string[] }[]> {
    if (ids.length === 0) return [];
    const wanted = [...new Set(ids)];
    const keys = wanted.flatMap((id) => [`p:${id}`, `e:${id}`]);
    const rows = await executor
        .select({
            id: knowledgeFacts.id,
            relationKey: knowledgeFacts.relationKey,
            subject: knowledgeFacts.subjectKey,
            object: knowledgeFacts.objectKey,
        })
        .from(knowledgeFacts)
        .where(
            and(
                eq(knowledgeFacts.userId, ownerId),
                or(
                    inArray(knowledgeFacts.subjectKey, keys),
                    inArray(knowledgeFacts.objectKey, keys),
                ),
            ),
        );
    return rows.map(({ id, relationKey, subject, object }) => ({
        id,
        relationKey,
        records: wanted.filter(
            (record) =>
                record === subject.slice(2) || record === object.slice(2),
        ),
    }));
}

/** The owner's records merged into each of these things: they go with it. */
export async function thingsMergedInto(
    executor: Executor,
    ownerId: string,
    ids: readonly string[],
): Promise<Map<string, { id: string; name: string }[]>> {
    const merged = new Map<string, { id: string; name: string }[]>();
    if (ids.length === 0) return merged;
    const rows = await executor
        .select({
            id: knowledgeEntities.id,
            name: knowledgeEntities.name,
            into: knowledgeEntities.mergedIntoId,
        })
        .from(knowledgeEntities)
        .where(
            and(
                eq(knowledgeEntities.userId, ownerId),
                inArray(knowledgeEntities.mergedIntoId, [...new Set(ids)]),
            ),
        )
        .orderBy(knowledgeEntities.id);
    for (const { id, name, into } of rows) {
        if (!into) continue;
        const known = merged.get(into) ?? [];
        known.push({ id, name: decryptText(name) });
        merged.set(into, known);
    }
    return merged;
}

/** A type of thing the owner's things may have. */
export interface AlmanacType {
    key: string;
    /** `org`: the owner's own, which a proposal may change. A member's proposal reads the Organization's types as `core`. */
    layer: "core" | "org";
    label: string;
    labelHmac: string;
}

/** The active types of thing among `keys` the owner sees, by key. */
export async function entityTypesOf(
    executor: Executor,
    ownerId: string,
    keys: readonly string[],
): Promise<Map<string, AlmanacType>> {
    if (keys.length === 0) return new Map();
    const rows = await executor
        .select({
            key: knowledgeEntityTypes.key,
            userId: knowledgeEntityTypes.userId,
            label: knowledgeEntityTypes.label,
            labelHmac: knowledgeEntityTypes.labelHmac,
        })
        .from(knowledgeEntityTypes)
        .where(
            and(
                inArray(knowledgeEntityTypes.key, [...new Set(keys)]),
                or(
                    isNull(knowledgeEntityTypes.userId),
                    visibleOwnerCondition(knowledgeEntityTypes.userId, ownerId),
                ),
                eq(knowledgeEntityTypes.status, "active"),
            ),
        );
    return new Map(
        rows.map((row) => [
            row.key,
            {
                key: row.key,
                layer: row.userId === ownerId ? "org" : "core",
                label: decryptText(row.label),
                labelHmac: row.labelHmac,
            },
        ]),
    );
}

/** The owner's things of each type among `keys`. */
export async function thingCountsOf(
    executor: Executor,
    ownerId: string,
    keys: readonly string[],
): Promise<Map<string, number>> {
    if (keys.length === 0) return new Map();
    const rows = await executor
        .select({
            key: knowledgeEntities.typeKey,
            count: sql<number>`count(*)::int`,
        })
        .from(knowledgeEntities)
        .where(
            and(
                eq(knowledgeEntities.userId, ownerId),
                inArray(knowledgeEntities.typeKey, [...new Set(keys)]),
                isNull(knowledgeEntities.mergedIntoId),
            ),
        )
        .groupBy(knowledgeEntities.typeKey);
    return new Map(rows.map((row) => [row.key, row.count]));
}

/** The records a change names: those it changes and the one it merges into. */
export function recordIdsOf(change: RecordChange): string[] {
    switch (change.op) {
        case "merge_records":
            return [...change.from, change.into];
        case "not_duplicates":
            return change.records;
        default:
            return [change.record];
    }
}

/** A relation that keeps one value, of which merged records would have several. */
export interface RecordClash {
    relation: string;
    factIds: string[];
}

/**
 * The clashes merging `ids` meets among the owner's facts. Throws as
 * `mergeState` does (a record that is not a live one, too many facts to
 * compare).
 */
export async function recordClashes(
    executor: Executor,
    ownerId: string,
    kind: DuplicateKind,
    ids: string[],
): Promise<RecordClash[]> {
    const { clashes } = await mergeState(executor, ownerId, kind, ids);
    return clashes
        .map((clash) => ({
            relation: clash.relationKey,
            factIds: [...clash.factIds].sort(),
        }))
        .sort((a, b) => a.relation.localeCompare(b.relation));
}

/**
 * The owner's things merging the types `keys` joins, being named the
 * same: their ids, by name.
 */
export async function thingsJoinedByTypes(
    executor: Executor,
    ownerId: string,
    keys: readonly string[],
): Promise<string[][]> {
    const rows = await executor
        .select({
            id: knowledgeEntities.id,
            nameHmac: knowledgeEntities.nameHmac,
        })
        .from(knowledgeEntities)
        .where(
            and(
                eq(knowledgeEntities.userId, ownerId),
                inArray(knowledgeEntities.typeKey, [...new Set(keys)]),
                isNull(knowledgeEntities.mergedIntoId),
            ),
        )
        .orderBy(knowledgeEntities.id);
    const byName = new Map<string, string[]>();
    for (const row of rows) {
        const same = byName.get(row.nameHmac) ?? [];
        same.push(row.id);
        byName.set(row.nameHmac, same);
    }
    return [...byName.values()].filter((ids) => ids.length > 1);
}

/** The relation each of the owner's facts among `ids` states, by fact. */
export async function relationsOfFacts(
    executor: Executor,
    ownerId: string,
    ids: readonly string[],
): Promise<Map<string, { key: string; label: string }>> {
    if (ids.length === 0) return new Map();
    const rows = await executor
        .select({
            id: knowledgeFacts.id,
            key: knowledgeRelationTypes.key,
            label: knowledgeRelationTypes.label,
        })
        .from(knowledgeFacts)
        .innerJoin(
            knowledgeRelationTypes,
            and(
                eq(knowledgeRelationTypes.key, knowledgeFacts.relationKey),
                or(
                    isNull(knowledgeRelationTypes.userId),
                    visibleOwnerCondition(
                        knowledgeRelationTypes.userId,
                        ownerId,
                    ),
                ),
            ),
        )
        .where(
            and(
                eq(knowledgeFacts.userId, ownerId),
                inArray(knowledgeFacts.id, [...new Set(ids)]),
            ),
        );
    return new Map(
        rows.map((row) => [
            row.id,
            { key: row.key, label: decryptText(row.label) },
        ]),
    );
}

/**
 * The state a record change acts on, for its fingerprint. Of a merge: what
 * each record is called, its type and the facts that clash; a fact that
 * merely moves along loses nothing, so new ones do not make it stale. Of an
 * update or a rejection: everything of the record it may overwrite or
 * delete, and of a rejection the names it takes along (the facts it deletes
 * are stored with it instead). Of a pair kept apart: that both are there.
 */
export async function recordChangeState(
    executor: Executor,
    ownerId: string,
    change: OwnRecordChange,
): Promise<unknown> {
    const ids = [...new Set(recordIdsOf(change))].sort();
    const records = await recordsOf(executor, ownerId, ids);
    const state = ids.map((id) => {
        const row = records.get(id);
        if (!row?.live || row.kind !== change.kind) return [id, null];
        if (change.op === "not_duplicates") return [id];
        return [
            id,
            row.name,
            row.typeKey,
            ...(change.op === "update_record" || change.op === "reject_record"
                ? [row.description]
                : []),
        ];
    });
    if (change.op === "reject_record") {
        const merged = await thingsMergedInto(executor, ownerId, ids);
        return { state, merged: [...merged.values()] };
    }
    if (change.op !== "merge_records" || state.some((row) => row[1] === null)) {
        return { state };
    }
    try {
        return {
            state,
            clashes: await recordClashes(executor, ownerId, change.kind, ids),
        };
    } catch (error) {
        // Too many facts to compare; applying refuses it for the same reason.
        if (error instanceof AppError) return { state, clashes: null };
        throw error;
    }
}

/**
 * Apply a record change as a curator, or as the member whose Almanac it is,
 * inside the caller's transaction, under the Organization-people lock. Returns the accounts whose knowledge reads
 * differently, whose exports are planned again once it is committed.
 */
export async function applyRecordChangeInTx(
    tx: Tx,
    ownerId: string,
    actorId: string,
    change: OwnRecordChange,
): Promise<Iterable<string>> {
    // Before a merge moves the rows that name them.
    const named = await (change.kind === "person"
        ? accountsNamingPeople(recordIdsOf(change), tx)
        : accountsNamingEntities(recordIdsOf(change), tx));
    switch (change.op) {
        case "merge_records": {
            const ids = [change.into, ...change.from];
            const state = await mergeState(tx, ownerId, change.kind, ids);
            const relationOf = new Map(
                state.clashes.flatMap((clash) =>
                    clash.factIds.map((id) => [id, clash.relationKey] as const),
                ),
            );
            const choices = {
                nameSourceId: change.nameFrom ?? change.into,
                version: state.version,
                factChoices: Object.fromEntries(
                    change.keepFacts.flatMap((id) => {
                        const relation = relationOf.get(id);
                        return relation ? [[relation, id]] : [];
                    }),
                ),
            };
            const merge =
                change.kind === "person"
                    ? mergeOwnedPeopleInTx
                    : mergeOwnedEntitiesInTx;
            const scopes = await merge(
                tx,
                actorId,
                ownerId,
                change.into,
                change.from,
                choices,
            );
            return [...scopes, ...named];
        }
        case "not_duplicates": {
            const [left = "", right = ""] = change.records;
            await dismissDuplicateInTx(
                tx,
                actorId,
                ownerId,
                change.kind,
                left,
                right,
            );
            return [];
        }
        case "update_record": {
            // The updates below reach the Organization's records of a curator
            // and the actor's own alike; the owner decides which are meant.
            const record = (await recordsOf(tx, ownerId, [change.record])).get(
                change.record,
            );
            if (!record?.live || record.kind !== change.kind) {
                throw new AppError(
                    ErrorCode.NOT_FOUND,
                    "Not one of this Almanac's records",
                    404,
                );
            }
            // By hand, such a name allows the thing again; an agent may not.
            if (
                change.kind === "entity" &&
                change.name &&
                entityNameHmac(change.name) !== entityNameHmac(record.name) &&
                (await isNameRejected(tx, ownerId, entityNameHmac(change.name)))
            ) {
                throw new AppError(
                    ErrorCode.CONFLICT,
                    "A curator rejected things of this name; allow it again in Organization care first",
                    409,
                    { reason: "entityRejected" },
                );
            }
            const scopes = await (change.kind === "person"
                ? updatePersonInTx(tx, actorId, change.record, {
                      displayName: change.name,
                  })
                : updateEntityInTx(tx, actorId, change.record, {
                      name: change.name,
                      typeKey: change.type,
                      description: change.description,
                  }));
            return [...scopes, ...named];
        }
        case "reject_record": {
            if (!(await isOrgAccount(ownerId, tx))) {
                // Exactly the member's own: a curator may delete the
                // Organization's too.
                const own = await recordsOf(tx, ownerId, [change.record]);
                if (!own.get(change.record)?.live) {
                    throw new AppError(
                        ErrorCode.NOT_FOUND,
                        "Not one of this Almanac's records",
                        404,
                    );
                }
                const scopes = await deleteEntityInTx(
                    tx,
                    actorId,
                    change.record,
                );
                await bumpScopeInTx(tx, scopes);
                return [...scopes, ...named];
            }
            const scopes = await rejectOrgEntityInTx(
                tx,
                actorId,
                ownerId,
                change.record,
            );
            return [...scopes, ...named];
        }
    }
}
