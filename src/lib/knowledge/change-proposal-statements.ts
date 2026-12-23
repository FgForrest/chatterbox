/**
 * Changes to what an Almanac states, as a proposal over MCP asks for them
 * (`change-proposals.ts`): facts added, corrected and deleted, conflicts
 * settled, and relations members suggested decided. `ownerId` is the account
 * the Almanac belongs to; only its facts change. A member's private fact may
 * be about one of the Organization's records.
 *
 * A proposed fact is stated by hand: the person who applies it vouches for
 * it, and no recording is claimed to say it. Values are read when shown, not
 * stored; the text of a new fact is, and erasing a person it is about takes
 * it out (`forgetProposedNamesInTx`).
 */

import { and, eq, inArray, or, type SQL } from "drizzle-orm";
import type { db } from "@/db";
import {
    almanacDuplicateDismissals,
    knowledgeEntities,
    knowledgeFacts,
    knowledgeRelationTypes,
    knowledgeVocabularyProposals,
    people,
} from "@/db/schema";
import { decryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import {
    type KnowledgeTarget,
    resolveTargetInTx,
} from "@/lib/knowledge/aliases";
import { settleCareConflictInTx } from "@/lib/knowledge/care";
import type { CareProblem } from "@/lib/knowledge/care-types";
import {
    applyNameChangeInTx,
    type CorrectedRecording,
    isNameChange,
    mapNameChange,
    NAME_OPS,
    type NameChange,
    nameChangeState,
    prepareNameChange,
} from "@/lib/knowledge/change-proposal-names";
import type { DuplicateKind } from "@/lib/knowledge/duplicate-score";
import { entitiesVisibleTo } from "@/lib/knowledge/entities";
import { factsCurrentAfterDeleting } from "@/lib/knowledge/fact-chains";
import { nodeKey } from "@/lib/knowledge/fact-rules";
import {
    assertFactTextAllowed,
    cleanLiteral,
    confirmFactInTx,
    deleteOwnedFactsInTx,
    type FactObject,
    findUsableRelationInTx,
    objectKeyOf,
    replaceOwnedFactInTx,
} from "@/lib/knowledge/facts";
import { peopleVisibleTo } from "@/lib/knowledge/people";
import { bumpScopeInTx } from "@/lib/knowledge/scope-generation";
import {
    adoptPhraseInTx,
    mapPhraseInTx,
    rejectPhraseIn,
} from "@/lib/knowledge/vocabulary";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Pick<typeof db, "select">;

/** A person or thing a fact is about. */
export interface RecordRef {
    kind: DuplicateKind;
    id: string;
}

/** What a fact says of its subject: a person or thing, or text. */
export type FactValue = RecordRef | { text: string };

/** What becomes of a relation members suggested. */
export type SuggestionDecision =
    | { action: "decline" }
    | { action: "map"; relation: string }
    | {
          action: "create";
          label: string;
          subjectTypes: string[];
          /** None for a relation to text. */
          objectTypes: string[];
          cardinality: "one" | "many";
      };

/** A change to what an Almanac states or calls something. */
export type StatementChange =
    | NameChange
    | {
          op: "add_fact";
          subject: RecordRef;
          relation: string;
          object: FactValue;
          reason: string;
      }
    | {
          op: "replace_fact";
          fact: string;
          /** Whom the fact is about, filled in when proposed: erasing them reaches the new text. */
          subject?: RecordRef;
          relation?: string;
          object: FactValue;
          reason: string;
      }
    | { op: "delete_facts"; facts: string[]; reason: string }
    | {
          op: "settle_conflict";
          /** The key of a conflict in Care, which changes with its content. */
          problem: string;
          /** The option that stays. */
          keep: string;
          /** The records it is about, filled in when proposed. */
          records?: RecordRef[];
          /** Of conflicting facts, their relation. */
          relation?: string;
          reason: string;
      }
    | {
          op: "decide_suggestion";
          suggestion: string;
          decision: SuggestionDecision;
          reason: string;
      };

/** The operations of {@link StatementChange}. */
export const STATEMENT_OPS = [
    "add_fact",
    "replace_fact",
    "delete_facts",
    "settle_conflict",
    "decide_suggestion",
    ...NAME_OPS,
] as const satisfies readonly StatementChange["op"][];

/** Whether `change` changes what the Almanac states. */
export function isStatementChange(change: {
    op: string;
}): change is StatementChange {
    return STATEMENT_OPS.some((op) => op === change.op);
}

/** The change with its keys and ids as `mapId` has them, for a restore. A conflict's key names nothing there. */
export function mapStatement(
    change: StatementChange,
    mapId: (id: string) => string,
): StatementChange {
    if (isNameChange(change)) return mapNameChange(change, mapId);
    const mapRef = (ref: RecordRef): RecordRef => ({
        ...ref,
        id: mapId(ref.id),
    });
    const mapValue = (value: FactValue): FactValue =>
        "text" in value ? value : mapRef(value);
    switch (change.op) {
        case "add_fact":
            return {
                ...change,
                subject: mapRef(change.subject),
                relation: mapId(change.relation),
                object: mapValue(change.object),
            };
        case "replace_fact":
            return {
                ...change,
                fact: mapId(change.fact),
                ...(change.subject ? { subject: mapRef(change.subject) } : {}),
                ...(change.relation
                    ? { relation: mapId(change.relation) }
                    : {}),
                object: mapValue(change.object),
            };
        case "delete_facts":
            return { ...change, facts: change.facts.map(mapId) };
        case "settle_conflict":
            return {
                ...change,
                // A fact's id, or of a correction `kind:id`.
                keep: change.keep.replace(/[^:]+$/, mapId),
                ...(change.records
                    ? { records: change.records.map(mapRef) }
                    : {}),
                ...(change.relation
                    ? { relation: mapId(change.relation) }
                    : {}),
            };
        case "decide_suggestion":
            return {
                ...change,
                suggestion: mapId(change.suggestion),
                decision: mapDecision(change.decision, mapId),
            };
    }
}

function mapDecision(
    decision: SuggestionDecision,
    mapId: (id: string) => string,
): SuggestionDecision {
    switch (decision.action) {
        case "map":
            return { ...decision, relation: mapId(decision.relation) };
        case "create":
            return {
                ...decision,
                subjectTypes: decision.subjectTypes.map(mapId),
                objectTypes: decision.objectTypes.map(mapId),
            };
        default:
            return decision;
    }
}

function targetOf(ref: RecordRef): KnowledgeTarget {
    return ref.kind === "person" ? { personId: ref.id } : { entityId: ref.id };
}

function refOf(target: KnowledgeTarget): RecordRef {
    return "personId" in target
        ? { kind: "person", id: target.personId }
        : { kind: "entity", id: target.entityId };
}

function objectOf(value: FactValue): FactObject {
    return "text" in value ? { literal: value.text } : targetOf(value);
}

/** The people and things a change names, those its facts are about included once it is stored. */
export function refsOf(change: StatementChange): RecordRef[] {
    switch (change.op) {
        case "add_fact":
        case "replace_fact":
            return [
                ...(change.subject ? [change.subject] : []),
                ...("text" in change.object ? [] : [change.object]),
            ];
        case "settle_conflict":
            return change.records ?? [];
        case "add_name":
        case "remove_name":
        case "revert_correction":
            return change.target ? [change.target] : [];
        default:
            return [];
    }
}

interface FactRow {
    id: string;
    subjectKey: string;
    relationKey: string;
    objectKey: string;
    replacedByFactId: string | null;
    updatedAt: Date;
}

const factColumns = {
    id: knowledgeFacts.id,
    subjectKey: knowledgeFacts.subjectKey,
    relationKey: knowledgeFacts.relationKey,
    objectKey: knowledgeFacts.objectKey,
    replacedByFactId: knowledgeFacts.replacedByFactId,
    updatedAt: knowledgeFacts.updatedAt,
};

/** The owner's facts among `ids`, replaced ones included, in id order. */
async function factRows(
    executor: Executor,
    ownerId: string,
    ids: readonly string[],
): Promise<FactRow[]> {
    if (ids.length === 0) return [];
    return executor
        .select(factColumns)
        .from(knowledgeFacts)
        .where(
            and(
                eq(knowledgeFacts.userId, ownerId),
                inArray(knowledgeFacts.id, [...new Set(ids)]),
            ),
        )
        .orderBy(knowledgeFacts.id);
}

/** Every fact of these subjects with these relations, replaced ones included, in id order. */
async function groupRows(
    executor: Executor,
    ownerId: string,
    groups: readonly { subjectKey: string; relationKey: string }[],
): Promise<FactRow[]> {
    if (groups.length === 0) return [];
    return executor
        .select(factColumns)
        .from(knowledgeFacts)
        .where(
            and(
                eq(knowledgeFacts.userId, ownerId),
                or(
                    ...groups.map(({ subjectKey, relationKey }) =>
                        and(
                            eq(knowledgeFacts.subjectKey, subjectKey),
                            eq(knowledgeFacts.relationKey, relationKey),
                        ),
                    ),
                ),
            ),
        )
        .orderBy(knowledgeFacts.id);
}

/** Those of `keys` that keep one value per subject. */
async function singleValued(
    executor: Executor,
    keys: readonly string[],
): Promise<Set<string>> {
    if (keys.length === 0) return new Set();
    const rows = await executor
        .select({ key: knowledgeRelationTypes.key })
        .from(knowledgeRelationTypes)
        .where(
            and(
                inArray(knowledgeRelationTypes.key, [...new Set(keys)]),
                eq(knowledgeRelationTypes.cardinality, "one"),
            ),
        );
    return new Set(rows.map((row) => row.key));
}

const groupOf = (row: { subjectKey: string; relationKey: string }) =>
    `${row.subjectKey}|${row.relationKey}`;

/**
 * The facts a change to `rows` may turn: they, and with a relation that
 * keeps one value every other value of the same subject.
 */
async function chainsOf(
    executor: Executor,
    ownerId: string,
    rows: readonly FactRow[],
): Promise<{ rows: FactRow[]; single: Set<string> }> {
    const single = await singleValued(
        executor,
        rows.map((row) => row.relationKey),
    );
    const chained = rows.filter((row) => single.has(row.relationKey));
    const whole = await groupRows(executor, ownerId, chained);
    return {
        rows: [...rows.filter((row) => !single.has(row.relationKey)), ...whole],
        single,
    };
}

const currentOf = (rows: readonly FactRow[]) =>
    rows.filter((row) => row.replacedByFactId === null);

/**
 * Of a relation that keeps one value, several values left current: only
 * settling them or deleting the wrong ones says which one holds.
 */
const SEVERAL_CURRENT: StatementIssue = {
    reason: "refused",
    message:
        "The relation keeps one value but several are current. Settle that first: `settle_conflict` in the Organization's Almanac, or `delete_facts` leaving one",
};

const stateOfRow = (row: FactRow) => [
    row.id,
    row.objectKey,
    row.replacedByFactId,
];

/** The key of a proposed value; null for a text blanked since, when its person was erased. */
function statedKeyOf(value: FactValue): string | null {
    return "text" in value && !value.text ? null : objectKeyOf(objectOf(value));
}

const groupOfAddition = (
    change: Extract<StatementChange, { op: "add_fact" }>,
) => ({
    subjectKey: nodeKey(targetOf(change.subject)),
    relationKey: change.relation,
});

/** The facts an added one meets: the same one, or on a relation keeping one value every value. */
async function factsMetByAdding(
    executor: Executor,
    ownerId: string,
    change: Extract<StatementChange, { op: "add_fact" }>,
): Promise<FactRow[]> {
    const relation = await findUsableRelationInTx(
        executor,
        ownerId,
        change.relation,
    );
    const rows = await groupRows(executor, ownerId, [groupOfAddition(change)]);
    if (relation?.cardinality === "one") return rows;
    const objectKey = statedKeyOf(change.object);
    return rows.filter((row) => row.objectKey === objectKey);
}

/** Whether each of `refs` is live and one the owner sees. */
async function livingRefs(
    executor: Tx | typeof db,
    ownerId: string,
    refs: readonly RecordRef[],
): Promise<boolean[]> {
    const living: boolean[] = [];
    for (const ref of refs) {
        try {
            const target = await resolveTargetInTx(
                executor,
                ownerId,
                targetOf(ref),
            );
            living.push(refOf(target).id === ref.id);
        } catch (error) {
            if (!(error instanceof AppError)) throw error;
            living.push(false);
        }
    }
    return living;
}

/** Refuse (409) when a record these changes name went or was merged away. */
export async function assertRefsLiveInTx(
    tx: Tx,
    ownerId: string,
    changes: readonly StatementChange[],
): Promise<void> {
    // Of facts to delete only their ids are stored; whoever erases the person they are about deletes them.
    const facts = new Set(
        changes.flatMap((change) =>
            change.op === "delete_facts" ? change.facts : [],
        ),
    );
    const found = await factRows(tx, ownerId, [...facts]);
    if (
        found.length < facts.size ||
        (await livingRefs(tx, ownerId, changes.flatMap(refsOf))).includes(false)
    ) {
        throw new AppError(
            ErrorCode.CONFLICT,
            "The Almanac changed meanwhile; read it again and propose anew",
            409,
        );
    }
}

const shapeOf = (
    relation: Awaited<ReturnType<typeof findUsableRelationInTx>>,
) => relation && [relation.key, relation.objectKind, relation.cardinality];

/**
 * The state a change acts on, for its fingerprint: whom a new fact is about,
 * its relation's shape and the values it meets; of a fact changed or
 * deleted, every value of its chain, since another may become current; of a
 * conflict, whether it was dismissed (its key says the rest); of a
 * suggestion, that it is open.
 */
export async function statementState(
    executor: Tx | typeof db,
    ownerId: string,
    change: StatementChange,
): Promise<unknown> {
    if (isNameChange(change)) {
        return {
            living: await livingRefs(executor, ownerId, refsOf(change)),
            ...((await nameChangeState(executor, ownerId, change)) as object),
        };
    }
    switch (change.op) {
        case "add_fact": {
            const relation = await findUsableRelationInTx(
                executor,
                ownerId,
                change.relation,
            );
            return {
                living: await livingRefs(executor, ownerId, refsOf(change)),
                relation: shapeOf(relation),
                facts: (await factsMetByAdding(executor, ownerId, change)).map(
                    stateOfRow,
                ),
            };
        }
        case "replace_fact":
        case "delete_facts": {
            const ids =
                change.op === "delete_facts" ? change.facts : [change.fact];
            const { rows } = await chainsOf(
                executor,
                ownerId,
                await factRows(executor, ownerId, ids),
            );
            return {
                living: await livingRefs(executor, ownerId, refsOf(change)),
                facts: rows.map(stateOfRow),
                // A correction is stated anew, on what the relation is by then.
                ...(change.op === "replace_fact" && change.relation
                    ? {
                          relation: shapeOf(
                              await findUsableRelationInTx(
                                  executor,
                                  ownerId,
                                  change.relation,
                              ),
                          ),
                      }
                    : {}),
            };
        }
        case "settle_conflict": {
            const dismissed = await executor
                .select({ id: almanacDuplicateDismissals.id })
                .from(almanacDuplicateDismissals)
                .where(
                    and(
                        eq(almanacDuplicateDismissals.userId, ownerId),
                        eq(
                            almanacDuplicateDismissals.problemKey,
                            change.problem,
                        ),
                    ),
                );
            return { problem: change.problem, open: dismissed.length === 0 };
        }
        case "decide_suggestion": {
            const [row] = await executor
                .select({ status: knowledgeVocabularyProposals.status })
                .from(knowledgeVocabularyProposals)
                .where(eq(knowledgeVocabularyProposals.id, change.suggestion));
            return { status: row?.status ?? null };
        }
    }
}

/**
 * Apply a change inside the caller's transaction, which holds the
 * Organization-people lock and compared its fingerprint. Returns the
 * recording whose transcript reads differently, if any, for the caller to
 * tell its readers once committed.
 */
export async function applyStatementInTx(
    tx: Tx,
    ownerId: string,
    actorUserId: string,
    change: StatementChange,
): Promise<CorrectedRecording | null> {
    if (isNameChange(change)) {
        return applyNameChangeInTx(tx, ownerId, actorUserId, change);
    }
    await applyFactChangeInTx(tx, ownerId, actorUserId, change);
    return null;
}

async function applyFactChangeInTx(
    tx: Tx,
    ownerId: string,
    actorUserId: string,
    change: Exclude<StatementChange, NameChange>,
): Promise<void> {
    switch (change.op) {
        case "add_fact": {
            const subject = targetOf(change.subject);
            const object = objectOf(change.object);
            assertFactTextAllowed(subject, object);
            await confirmFactInTx(tx, {
                scopeUserId: ownerId,
                actorUserId,
                origin: "manual",
                subject,
                relationKey: change.relation,
                object,
                // The person saw the value it replaces: the fingerprint holds.
                replaceCurrent: true,
            });
            await bumpScopeInTx(tx, [ownerId]);
            return;
        }
        case "replace_fact":
            await replaceOwnedFactInTx(tx, {
                scopeUserId: ownerId,
                actorUserId,
                factId: change.fact,
                object: objectOf(change.object),
            });
            await bumpScopeInTx(tx, [ownerId]);
            return;
        case "delete_facts":
            await deleteOwnedFactsInTx(tx, ownerId, change.facts);
            await bumpScopeInTx(tx, [ownerId]);
            return;
        case "settle_conflict":
            await settleCareConflictInTx(
                tx,
                ownerId,
                change.problem,
                change.keep,
            );
            return;
        case "decide_suggestion": {
            const { decision, suggestion } = change;
            if (decision.action === "decline") {
                await rejectPhraseIn(tx, suggestion);
            } else if (decision.action === "map") {
                await mapPhraseInTx(tx, ownerId, suggestion, decision.relation);
            } else {
                await adoptPhraseInTx(tx, ownerId, actorUserId, suggestion, {
                    label: decision.label,
                    subjectTypes: decision.subjectTypes,
                    objectTypes: decision.objectTypes,
                    objectKind:
                        decision.objectTypes.length > 0 ? "entity" : "literal",
                    cardinality: decision.cardinality,
                });
            }
        }
    }
}

/** What a change reaches, to refuse others of the proposal that would undo it or make it out of date. */
export interface StatementReach {
    records: string[];
    relations: string[];
    /** Types of thing a relation it creates allows. */
    types?: string[];
    /** The facts, conflict or suggestion it claims: one change each. */
    claims: string[];
    /** Claims it makes pointless without making them: several changes may. */
    voids?: string[];
}

/** Why a change to statements cannot be stored. */
export interface StatementIssue {
    reason:
        | "unknown_record"
        | "unknown_relation"
        | "unknown_fact"
        | "unknown_problem"
        | "unknown_suggestion"
        | "unknown_name"
        | "unknown_correction"
        | "nothing_changes"
        | "refused";
    relation?: string;
    record?: string;
    fact?: string;
    message: string;
}

export type PreparedStatement =
    | { issues: StatementIssue[] }
    | {
          change: StatementChange;
          reach: StatementReach;
          /** Of a change to facts, how many of each relation it changes or deletes. */
          counts: Record<string, number>;
      };

async function prepareAddition(
    executor: typeof db,
    ownerId: string,
    change: Extract<StatementChange, { op: "add_fact" }>,
): Promise<PreparedStatement> {
    const relation = await findUsableRelationInTx(
        executor,
        ownerId,
        change.relation,
    );
    if (!relation) {
        return {
            issues: [
                {
                    reason: "unknown_relation",
                    relation: change.relation,
                    message: "Not a relation this Almanac knows",
                },
            ],
        };
    }
    const resolved = await resolveValues(executor, ownerId, [
        change.subject,
        change.object,
    ]);
    if ("issues" in resolved) return resolved;
    const [subject, object] = resolved.values as [RecordRef, FactValue];
    const ready = { ...change, subject, relation: relation.key, object };
    const objectKey = objectKeyOf(objectOf(object));
    const met = await factsMetByAdding(executor, ownerId, ready);
    if (
        met.some(
            (row) =>
                row.objectKey === objectKey && row.replacedByFactId === null,
        )
    ) {
        return {
            issues: [
                {
                    reason: "nothing_changes",
                    record: subject.id,
                    message: "The Almanac states this already",
                },
            ],
        };
    }
    if (relation.cardinality === "one" && currentOf(met).length > 1) {
        return { issues: [{ ...SEVERAL_CURRENT, record: subject.id }] };
    }
    const group = groupOf(groupOfAddition(ready));
    return {
        change: ready,
        reach: {
            records: refsOf(ready).map((ref) => ref.id),
            relations: [relation.key],
            claims: [
                relation.cardinality === "one"
                    ? group
                    : `${group}|${objectKey}`,
            ],
        },
        counts: {},
    };
}

/** The values as stored: text tidied, records the live ones the owner sees. */
async function resolveValues(
    executor: typeof db,
    ownerId: string,
    values: readonly FactValue[],
): Promise<{ values: FactValue[] } | { issues: StatementIssue[] }> {
    const ready: FactValue[] = [];
    const issues: StatementIssue[] = [];
    for (const value of values) {
        try {
            ready.push(
                "text" in value
                    ? { text: cleanLiteral(value.text) }
                    : refOf(
                          await resolveTargetInTx(
                              executor,
                              ownerId,
                              targetOf(value),
                          ),
                      ),
            );
        } catch (error) {
            if (!(error instanceof AppError)) throw error;
            issues.push(
                "text" in value
                    ? { reason: "refused", message: error.message }
                    : {
                          reason: "unknown_record",
                          record: value.id,
                          message: "Not a person or thing this Almanac knows",
                      },
            );
        }
    }
    return issues.length > 0 ? { issues } : { values: ready };
}

async function prepareFactEdit(
    executor: typeof db,
    ownerId: string,
    change: Extract<StatementChange, { op: "replace_fact" | "delete_facts" }>,
    readable: ReadonlySet<string>,
): Promise<PreparedStatement> {
    const ids = change.op === "delete_facts" ? change.facts : [change.fact];
    const rows = await factRows(executor, ownerId, ids);
    const found = new Set(rows.map((row) => row.id));
    const issues: StatementIssue[] = [];
    for (const id of new Set(ids)) {
        if (!found.has(id)) {
            issues.push({
                reason: "unknown_fact",
                fact: id,
                message: "Not one of this Almanac's own facts",
            });
        } else if (!readable.has(id)) {
            // They would decide about something the app cannot show them.
            issues.push({
                reason: "refused",
                fact: id,
                message:
                    "The person cannot open where this fact comes from, so they cannot decide about it",
            });
        }
    }
    if (issues.length > 0) return { issues };
    const single = await singleValued(
        executor,
        rows.map((row) => row.relationKey),
    );
    const counts: Record<string, number> = {};
    for (const { relationKey } of rows) {
        counts[relationKey] = (counts[relationKey] ?? 0) + 1;
    }
    const reach: StatementReach = {
        records: rows.flatMap((row) =>
            [row.subjectKey, row.objectKey].flatMap((key) =>
                key.startsWith("l:") ? [] : [key.slice(2)],
            ),
        ),
        relations: Object.keys(counts),
        claims: [
            ...new Set(
                rows.map((row) =>
                    single.has(row.relationKey)
                        ? groupOf(row)
                        : `${groupOf(row)}|${row.objectKey}`,
                ),
            ),
        ],
    };
    // Values left current beside each other would be settled without anyone choosing.
    const leaving = Map.groupBy(
        currentOf(
            await groupRows(
                executor,
                ownerId,
                rows.filter((row) => single.has(row.relationKey)),
            ),
        ).filter((row) => !found.has(row.id)),
        groupOf,
    );
    const most = change.op === "delete_facts" ? 1 : 0;
    if ([...leaving.values()].some((group) => group.length > most)) {
        return { issues: [{ ...SEVERAL_CURRENT, fact: rows[0]?.id }] };
    }
    if (change.op === "delete_facts") {
        return {
            change: { ...change, facts: rows.map((row) => row.id) },
            reach,
            counts,
        };
    }
    const [row] = rows;
    const resolved = await resolveValues(executor, ownerId, [change.object]);
    if ("issues" in resolved) return resolved;
    const [object] = resolved.values;
    if (!row || !object) throw new Error("A fact to replace was not read");
    const relation = await findUsableRelationInTx(
        executor,
        ownerId,
        row.relationKey,
    );
    if (relation && relation.key !== row.relationKey) {
        return {
            issues: [
                {
                    reason: "refused",
                    fact: row.id,
                    relation: relation.key,
                    message:
                        "The Organization took this fact's relation over as `relation`; add the right fact with that one and delete this one",
                },
            ],
        };
    }
    const objectKey = objectKeyOf(objectOf(object));
    if (objectKey === row.objectKey) {
        return {
            issues: [
                {
                    reason: "nothing_changes",
                    fact: row.id,
                    message: "The fact says this already",
                },
            ],
        };
    }
    if (!single.has(row.relationKey)) {
        reach.claims.push(`${groupOf(row)}|${objectKey}`);
    }
    const ready: StatementChange = {
        ...change,
        subject: {
            kind: row.subjectKey.startsWith("p:") ? "person" : "entity",
            id: row.subjectKey.slice(2),
        },
        relation: row.relationKey,
        object,
    };
    reach.records.push(...refsOf(ready).map((ref) => ref.id));
    return { change: ready, reach, counts };
}

/**
 * A change as it is stored, with what it reaches, or why it cannot be: its
 * records, relation, facts, conflict or suggestion must be there and it must
 * change something. `readable` are the facts the person can open the source
 * of, `problems` the open conflicts of Care, `phrases` the open suggestions.
 */
export async function prepareStatement(
    executor: typeof db,
    ownerId: string,
    change: StatementChange,
    {
        readable,
        problems,
        phrases,
        actorId,
    }: {
        actorId: string;
        readable: ReadonlySet<string>;
        problems: readonly CareProblem[];
        phrases: ReadonlySet<string>;
    },
): Promise<PreparedStatement> {
    if (isNameChange(change)) {
        return prepareNameChange(
            executor,
            ownerId,
            actorId,
            change,
            async (ref) =>
                (await refNames(executor, ownerId, [ref])).get(ref.id) ?? null,
        );
    }
    switch (change.op) {
        case "add_fact":
            return prepareAddition(executor, ownerId, change);
        case "replace_fact":
        case "delete_facts":
            return prepareFactEdit(executor, ownerId, change, readable);
        case "settle_conflict": {
            const problem = problems.find(({ key }) => key === change.problem);
            if (!problem || problem.kind === "thin") {
                return {
                    issues: [
                        {
                            reason: "unknown_problem",
                            message:
                                "Not an open conflict; `list_almanac_care` lists them, and its `problem` changes when the conflict does",
                        },
                    ],
                };
            }
            if (!problem.options.some(({ id }) => id === change.keep)) {
                return {
                    issues: [
                        {
                            reason: "refused",
                            message: "`keep` is the id of one of its options",
                        },
                    ],
                };
            }
            const [subject] = problem.records;
            const relation = problem.relationKey;
            return {
                change: {
                    ...change,
                    records: problem.records.map(({ id, kind }) => ({
                        id,
                        kind,
                    })),
                    ...(relation ? { relation } : {}),
                },
                reach: {
                    records: problem.records.map(({ id }) => id),
                    relations: relation ? [relation] : [],
                    claims: [
                        subject && relation
                            ? groupOf({
                                  subjectKey: nodeKey(targetOf(subject)),
                                  relationKey: relation,
                              })
                            : `problem|${problem.key}`,
                    ],
                },
                counts: {},
            };
        }
        case "decide_suggestion":
            if (!phrases.has(change.suggestion)) {
                return {
                    issues: [
                        {
                            reason: "unknown_suggestion",
                            message: "Not a suggestion waiting to be decided",
                        },
                    ],
                };
            }
            return {
                change,
                reach: {
                    records: [],
                    relations:
                        change.decision.action === "map"
                            ? [change.decision.relation]
                            : [],
                    ...(change.decision.action === "create"
                        ? {
                              types: [
                                  ...change.decision.subjectTypes,
                                  ...change.decision.objectTypes,
                              ],
                          }
                        : {}),
                    claims: [`suggestion|${change.suggestion}`],
                },
                counts: {},
            };
    }
}

/**
 * The owner's current facts of which there are several where the relation
 * keeps one, among those naming the person `personId` and without
 * `dropped`: deleting or moving the person's facts would settle for one of
 * them.
 */
export async function severalCurrentNaming(
    executor: Executor,
    ownerId: string,
    personId: string,
    dropped: readonly string[],
): Promise<string[]> {
    const key = nodeKey({ personId });
    return severalCurrentWhere(
        executor,
        ownerId,
        or(
            eq(knowledgeFacts.subjectKey, key),
            eq(knowledgeFacts.objectKey, key),
        ),
        dropped,
    );
}

/** As `severalCurrentNaming`, of the values beside the facts `dropped`. */
export async function severalCurrentAround(
    executor: Executor,
    ownerId: string,
    dropped: readonly string[],
): Promise<string[]> {
    if (dropped.length === 0) return [];
    return severalCurrentWhere(
        executor,
        ownerId,
        inArray(knowledgeFacts.id, [...dropped]),
        dropped,
    );
}

async function severalCurrentWhere(
    executor: Executor,
    ownerId: string,
    condition: SQL | undefined,
    dropped: readonly string[],
): Promise<string[]> {
    const naming = await executor
        .select({
            subjectKey: knowledgeFacts.subjectKey,
            relationKey: knowledgeFacts.relationKey,
        })
        .from(knowledgeFacts)
        .where(and(eq(knowledgeFacts.userId, ownerId), condition));
    const groups = [
        ...new Map(naming.map((row) => [groupOf(row), row])).values(),
    ];
    const single = await singleValued(
        executor,
        groups.map((group) => group.relationKey),
    );
    const rows = await groupRows(
        executor,
        ownerId,
        groups.filter((group) => single.has(group.relationKey)),
    );
    const without = new Set(dropped);
    return [...Map.groupBy(rows, groupOf).values()]
        .map((group) => currentOf(group).filter(({ id }) => !without.has(id)))
        .filter((current) => current.length > 1)
        .flatMap((current) => current.map(({ id }) => id));
}

/** What applying an open change does to facts there now. */
export interface StatementEffect {
    /** The facts it deletes, corrects, or (of a new value of a relation keeping one) makes earlier ones. */
    affected: string[];
    /** Earlier values that become current again. */
    restored: string[];
}

/**
 * The effect of each change to facts as they are now, read together: a list
 * of proposals may hold hundreds of open changes.
 */
export async function statementEffects(
    executor: Executor,
    ownerId: string,
    changes: readonly StatementChange[],
): Promise<Map<StatementChange, StatementEffect>> {
    const named = new Map(
        (
            await factRows(
                executor,
                ownerId,
                changes.flatMap((change) => {
                    if (change.op === "delete_facts") return change.facts;
                    return change.op === "replace_fact" ? [change.fact] : [];
                }),
            )
        ).map((row) => [row.id, row]),
    );
    const doomedBy = (facts: readonly string[]) =>
        facts.flatMap((id) => named.get(id) ?? []);
    const groups = new Map(
        changes
            .flatMap((change) => {
                if (change.op === "delete_facts") return doomedBy(change.facts);
                return change.op === "add_fact"
                    ? [groupOfAddition(change)]
                    : [];
            })
            .map((group) => [groupOf(group), group]),
    );
    const [rows, single] = await Promise.all([
        groupRows(executor, ownerId, [...groups.values()]),
        singleValued(
            executor,
            [...groups.values()].map((group) => group.relationKey),
        ),
    ]);
    const byGroup = Map.groupBy(rows, groupOf);

    const effectOf = (change: StatementChange): StatementEffect => {
        switch (change.op) {
            case "add_fact": {
                const group = groupOfAddition(change);
                const objectKey = statedKeyOf(change.object);
                if (objectKey === null || !single.has(group.relationKey)) {
                    return { affected: [], restored: [] };
                }
                return {
                    affected: currentOf(byGroup.get(groupOf(group)) ?? [])
                        .filter((row) => row.objectKey !== objectKey)
                        .map((row) => row.id),
                    restored: [],
                };
            }
            case "replace_fact":
                return {
                    affected: doomedBy([change.fact]).map((row) => row.id),
                    restored: [],
                };
            case "delete_facts": {
                const doomed = doomedBy(change.facts);
                return {
                    affected: doomed.map((row) => row.id),
                    restored: [
                        ...Map.groupBy(doomed, groupOf).entries(),
                    ].flatMap(([key, [row]]) => {
                        const group = byGroup.get(key) ?? [];
                        const before = new Set(
                            currentOf(group).map((fact) => fact.id),
                        );
                        return factsCurrentAfterDeleting(
                            group,
                            change.facts,
                            row !== undefined && single.has(row.relationKey),
                        ).filter((id) => !before.has(id));
                    }),
                };
            }
            default:
                return { affected: [], restored: [] };
        }
    };
    return new Map(changes.map((change) => [change, effectOf(change)]));
}

/**
 * The names of `refs` as `viewerId` reads them, by id: of a record merged
 * since, the name of the one it was merged into.
 */
export async function refNames(
    executor: Executor,
    viewerId: string,
    refs: readonly RecordRef[],
): Promise<Map<string, string>> {
    const idsOf = (kind: DuplicateKind) => [
        ...new Set(
            refs.filter((ref) => ref.kind === kind).map((ref) => ref.id),
        ),
    ];
    const [persons, things] = await Promise.all([
        namesFollowingMerges(idsOf("person"), (ids) =>
            executor
                .select({
                    id: people.id,
                    name: people.displayName,
                    mergedIntoId: people.mergedIntoId,
                })
                .from(people)
                .where(and(inArray(people.id, ids), peopleVisibleTo(viewerId))),
        ),
        namesFollowingMerges(idsOf("entity"), (ids) =>
            executor
                .select({
                    id: knowledgeEntities.id,
                    name: knowledgeEntities.name,
                    mergedIntoId: knowledgeEntities.mergedIntoId,
                })
                .from(knowledgeEntities)
                .where(
                    and(
                        inArray(knowledgeEntities.id, ids),
                        entitiesVisibleTo(viewerId),
                    ),
                ),
        ),
    ]);
    return new Map([...persons, ...things]);
}

/** Merges point at the record that stays, so one more read finds it. */
async function namesFollowingMerges(
    ids: string[],
    read: (
        ids: string[],
    ) => PromiseLike<
        { id: string; name: string; mergedIntoId: string | null }[]
    >,
): Promise<[string, string][]> {
    if (ids.length === 0) return [];
    const rows = await read(ids);
    const into = rows.flatMap((row) => row.mergedIntoId ?? []);
    const survivors = new Map(
        (into.length > 0 ? await read([...new Set(into)]) : [])
            .filter((row) => row.mergedIntoId === null)
            .map((row) => [row.id, row.name]),
    );
    return rows.flatMap((row): [string, string][] => {
        const name = row.mergedIntoId
            ? survivors.get(row.mergedIntoId)
            : row.name;
        return name === undefined ? [] : [[row.id, decryptText(name)]];
    });
}
