/**
 * The Organization's people, things and types of thing as a proposal over
 * MCP names them (`change-proposals.ts`): reading them, the state a change
 * was proposed on, and applying one.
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
import type { DuplicateKind } from "@/lib/knowledge/duplicate-score";
import { dismissDuplicateInTx } from "@/lib/knowledge/duplicates";
import {
    entityNameHmac,
    mergeOrgEntitiesInTx,
    rejectOrgEntityInTx,
    updateEntityInTx,
} from "@/lib/knowledge/entities";
import { mergeState } from "@/lib/knowledge/merge-choices";
import { mergeOrgPeopleInTx, updatePersonInTx } from "@/lib/knowledge/people";
import { isNameRejected } from "@/lib/knowledge/rejected-things";
import {
    accountsNamingEntities,
    accountsNamingPeople,
} from "@/lib/knowledge/route-helpers";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Pick<typeof db, "select">;

/** A change to the Organization's people or things. Ids are record ids. */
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
          /** People are erased on their own page, never rejected. */
          kind: "entity";
          record: string;
          reason: string;
      };

/** One of the Organization's people or things, merged-away ones included. */
export interface OrgRecord {
    id: string;
    kind: DuplicateKind;
    name: string;
    typeKey: string | null;
    description: string | null;
    live: boolean;
}

/** The Organization's records among `ids`, by id. */
export async function orgRecordsOf(
    executor: Executor,
    orgUserId: string,
    ids: readonly string[],
): Promise<Map<string, OrgRecord>> {
    if (ids.length === 0) return new Map();
    const wanted = [...new Set(ids)];
    const persons = await executor
        .select({
            id: people.id,
            name: people.displayName,
            mergedIntoId: people.mergedIntoId,
        })
        .from(people)
        .where(and(eq(people.userId, orgUserId), inArray(people.id, wanted)));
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
                eq(knowledgeEntities.userId, orgUserId),
                inArray(knowledgeEntities.id, wanted),
            ),
        );
    return new Map<string, OrgRecord>([
        ...persons.map((row): [string, OrgRecord] => [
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
        ...things.map((row): [string, OrgRecord] => [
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

/** The Organization's current facts naming each of `ids`, on either side. */
export async function orgFactCountsOfRecords(
    executor: typeof db,
    orgUserId: string,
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
                    eq(knowledgeFacts.userId, orgUserId),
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
 * Every fact of the Organization's naming one of these things, replaced ones
 * included: what rejecting the things deletes.
 */
export async function orgFactsNamingThings(
    executor: Executor,
    orgUserId: string,
    ids: readonly string[],
): Promise<{ id: string; relationKey: string; things: string[] }[]> {
    if (ids.length === 0) return [];
    const wanted = [...new Set(ids)];
    const rows = await executor
        .select({
            id: knowledgeFacts.id,
            relationKey: knowledgeFacts.relationKey,
            subject: knowledgeFacts.subjectEntityId,
            object: knowledgeFacts.objectEntityId,
        })
        .from(knowledgeFacts)
        .where(
            and(
                eq(knowledgeFacts.userId, orgUserId),
                or(
                    inArray(knowledgeFacts.subjectEntityId, wanted),
                    inArray(knowledgeFacts.objectEntityId, wanted),
                ),
            ),
        );
    return rows.map(({ id, relationKey, subject, object }) => ({
        id,
        relationKey,
        things: wanted.filter((thing) => thing === subject || thing === object),
    }));
}

/** The Organization's records merged into each of these things: their names are rejected with it. */
export async function thingsMergedInto(
    executor: Executor,
    orgUserId: string,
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
                eq(knowledgeEntities.userId, orgUserId),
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

/** A built-in type of thing or one of the Organization's. */
export interface OrgEntityType {
    key: string;
    layer: "core" | "org";
    label: string;
    labelHmac: string;
}

/** The active built-in and Organization types of thing among `keys`, by key. */
export async function orgEntityTypesOf(
    executor: Executor,
    orgUserId: string,
    keys: readonly string[],
): Promise<Map<string, OrgEntityType>> {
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
                    eq(knowledgeEntityTypes.userId, orgUserId),
                ),
                eq(knowledgeEntityTypes.status, "active"),
            ),
        );
    return new Map(
        rows.map((row) => [
            row.key,
            {
                key: row.key,
                layer: row.userId === null ? "core" : "org",
                label: decryptText(row.label),
                labelHmac: row.labelHmac,
            },
        ]),
    );
}

/** The Organization's things of each type among `keys`. */
export async function orgThingCounts(
    executor: Executor,
    orgUserId: string,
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
                eq(knowledgeEntities.userId, orgUserId),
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
        case "update_record":
        case "reject_record":
            return [change.record];
    }
}

/** A relation that keeps one value, of which merged records would have several. */
export interface RecordClash {
    relation: string;
    factIds: string[];
}

/**
 * The clashes merging `ids` meets among the Organization's facts. Throws as
 * `mergeState` does (a record that is not a live one, too many facts to
 * compare).
 */
export async function recordClashes(
    executor: Executor,
    orgUserId: string,
    kind: DuplicateKind,
    ids: string[],
): Promise<RecordClash[]> {
    const { clashes } = await mergeState(executor, orgUserId, kind, ids);
    return clashes
        .map((clash) => ({
            relation: clash.relationKey,
            factIds: [...clash.factIds].sort(),
        }))
        .sort((a, b) => a.relation.localeCompare(b.relation));
}

/**
 * The Organization's things merging the types `keys` joins, being named the
 * same: their ids, by name.
 */
export async function thingsJoinedByTypes(
    executor: Executor,
    orgUserId: string,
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
                eq(knowledgeEntities.userId, orgUserId),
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

/** The relation each of the Organization's facts among `ids` states, by fact. */
export async function relationsOfFacts(
    executor: Executor,
    orgUserId: string,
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
                    eq(knowledgeRelationTypes.userId, orgUserId),
                ),
            ),
        )
        .where(
            and(
                eq(knowledgeFacts.userId, orgUserId),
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
    orgUserId: string,
    change: RecordChange,
): Promise<unknown> {
    const ids = [...new Set(recordIdsOf(change))].sort();
    const records = await orgRecordsOf(executor, orgUserId, ids);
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
        const merged = await thingsMergedInto(executor, orgUserId, ids);
        return { state, merged: [...merged.values()] };
    }
    if (change.op !== "merge_records" || state.some((row) => row[1] === null)) {
        return { state };
    }
    try {
        return {
            state,
            clashes: await recordClashes(executor, orgUserId, change.kind, ids),
        };
    } catch (error) {
        // Too many facts to compare; applying refuses it for the same reason.
        if (error instanceof AppError) return { state, clashes: null };
        throw error;
    }
}

/**
 * Apply a record change as a curator inside the caller's transaction, under
 * the Organization-people lock. Returns the accounts whose knowledge reads
 * differently, whose exports are planned again once it is committed.
 */
export async function applyRecordChangeInTx(
    tx: Tx,
    orgUserId: string,
    actorId: string,
    change: RecordChange,
): Promise<Iterable<string>> {
    // Before a merge moves the rows that name them.
    const named = await (change.kind === "person"
        ? accountsNamingPeople(recordIdsOf(change), tx)
        : accountsNamingEntities(recordIdsOf(change), tx));
    switch (change.op) {
        case "merge_records": {
            const ids = [change.into, ...change.from];
            const state = await mergeState(tx, orgUserId, change.kind, ids);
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
                    ? mergeOrgPeopleInTx
                    : mergeOrgEntitiesInTx;
            const scopes = await merge(
                tx,
                actorId,
                orgUserId,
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
                orgUserId,
                change.kind,
                left,
                right,
            );
            return [];
        }
        case "update_record": {
            // The updates below also reach the actor's own private records.
            const record = (
                await orgRecordsOf(tx, orgUserId, [change.record])
            ).get(change.record);
            if (!record?.live || record.kind !== change.kind) {
                throw new AppError(
                    ErrorCode.NOT_FOUND,
                    "Not one of the Organization's records",
                    404,
                );
            }
            // By hand, such a name allows the thing again; an agent may not.
            if (
                change.kind === "entity" &&
                change.name &&
                entityNameHmac(change.name) !== entityNameHmac(record.name) &&
                (await isNameRejected(
                    tx,
                    orgUserId,
                    entityNameHmac(change.name),
                ))
            ) {
                throw new AppError(
                    ErrorCode.CONFLICT,
                    "A curator rejected things of this name; allow it again in Care first",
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
            const scopes = await rejectOrgEntityInTx(
                tx,
                actorId,
                orgUserId,
                change.record,
            );
            return [...scopes, ...named];
        }
    }
}
