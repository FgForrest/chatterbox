/**
 * Changes to the Organization's vocabulary a curator's agent proposes over
 * MCP (`propose_almanac_changes`). Proposing changes nothing: a curator
 * applies or declines each change in Care, where it is checked again
 * against the Almanac as it is then. The row stays as the history of what
 * was proposed and what became of it.
 *
 * What a proposal counts and shows is the Organization's own: its
 * relations and its facts. Members' private facts are never counted or
 * named, so a curator learns nothing of them from a proposal; the page
 * says in a constant sentence that a change reaches them too.
 */

import { createHash } from "node:crypto";
import {
    and,
    asc,
    desc,
    eq,
    gt,
    inArray,
    isNull,
    or,
    type SQL,
    sql,
} from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import {
    almanacChangeProposals,
    knowledgeEntityTypes,
    knowledgeFacts,
    knowledgeRelationTypes,
    users,
} from "@/db/schema";
import {
    decryptJsonField,
    decryptText,
    encryptJsonField,
    encryptText,
} from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import { requireCareCurator } from "@/lib/knowledge/care-access";
import { lockOrgPeople } from "@/lib/knowledge/org-people";
import {
    cleanTypeLabel,
    deleteTypeInTx,
    keepTypeInTx,
    MAX_MERGE_SOURCES,
    MAX_TYPE_LABEL_LENGTH,
    type MergeRefusal,
    mergeRefusal,
    mergeRelationsInTx,
    type NewMergeTarget,
    newTargetShape,
    renameTypeInTx,
    typeLabelHmac,
} from "@/lib/knowledge/vocabulary";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Pick<typeof db, "select">;

/** Most changes one proposal carries. */
export const MAX_PROPOSAL_CHANGES = 50;
/** Most proposals with undecided changes an Organization keeps at once. */
export const MAX_OPEN_PROPOSALS = 20;
/** Longest title of a proposal. */
export const MAX_PROPOSAL_TITLE = 120;
/** Longest reason of a change. */
export const MAX_CHANGE_REASON = 500;

/** The operations a proposal may ask for. */
export const CHANGE_OPS = [
    "merge_relations",
    "reject_relation",
    "keep_relation",
    "rename_relation",
] as const;

/** One change a proposal asks for. Keys are relation keys. */
export type ProposedChange =
    | {
          op: "merge_relations";
          from: string[];
          into: string | NewMergeTarget;
          reason: string;
      }
    | { op: "reject_relation"; relation: string; reason: string }
    | { op: "keep_relation"; relation: string; reason: string | null }
    | {
          op: "rename_relation";
          relation: string;
          label: string;
          reason: string;
      };

/** Where a change stands. */
export type ChangeState = "open" | "applied" | "declined" | "stale";

/**
 * Why a change was not made: the relations or (of a rejection) the
 * Organization's facts changed since it was proposed, it conflicts with
 * the vocabulary as it is now (a name taken, a type gone), or a restore
 * brought it back undecided.
 */
export type StaleReason = "changed" | "conflict" | "restored";

/** What became of one change. */
export interface ChangeOutcome {
    state: Exclude<ChangeState, "open">;
    /** ISO 8601. */
    at: string;
    /** Who decided; null when nobody did (a restore). */
    by: string | null;
    reason?: StaleReason;
    /** Of an applied merge, the relation the facts now use. */
    into?: string;
}

/** Most types on a side of a new relation: every type of 10 relations of 20. */
const MAX_TARGET_TYPES = MAX_MERGE_SOURCES * 20;

const keySchema = z.string().min(1).max(100);
const labelSchema = z.string().max(MAX_TYPE_LABEL_LENGTH);
const timeSchema = z.string().datetime();
const reasonSchema = z.string().max(MAX_CHANGE_REASON);

const changeSchema = z.discriminatedUnion("op", [
    z.object({
        op: z.literal("merge_relations"),
        from: z.array(keySchema).min(1).max(MAX_MERGE_SOURCES),
        into: z.union([
            keySchema,
            z.object({
                label: labelSchema,
                subjectTypes: z
                    .array(keySchema)
                    .max(MAX_TARGET_TYPES)
                    .optional(),
                objectTypes: z
                    .array(keySchema)
                    .max(MAX_TARGET_TYPES)
                    .optional(),
            }),
        ]),
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("reject_relation"),
        relation: keySchema,
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("keep_relation"),
        relation: keySchema,
        reason: reasonSchema.nullable(),
    }),
    z.object({
        op: z.literal("rename_relation"),
        relation: keySchema,
        label: labelSchema,
        reason: reasonSchema,
    }),
]);

const storedChangeSchema = z.object({
    change: changeSchema,
    /** The relations' names when proposed, by key: history outlives them. */
    labels: z.record(keySchema, labelSchema),
    /** The Organization's current facts of each relation it moves or deletes, when proposed. */
    orgFacts: z.record(keySchema, z.number().int().min(0)),
    /** The state it was proposed on (`changeFingerprint`). */
    fingerprint: z.string().max(128),
});

const outcomeSchema = z.object({
    state: z.enum(["applied", "declined", "stale"]),
    at: timeSchema,
    by: z.string().max(100).nullable(),
    reason: z.enum(["changed", "conflict", "restored"]).optional(),
    into: keySchema.optional(),
});

/** The format of `changes`; a later one (entity types, records) adds operations. */
const FORMAT_VERSION = 1;

const storedChangesSchema = z.object({
    version: z.literal(FORMAT_VERSION),
    changes: z.array(storedChangeSchema).min(1).max(MAX_PROPOSAL_CHANGES),
});

const storedOutcomesSchema = z.object({
    version: z.literal(FORMAT_VERSION),
    outcomes: z.array(outcomeSchema.nullable()).max(MAX_PROPOSAL_CHANGES),
});

type StoredChange = z.infer<typeof storedChangeSchema>;

function readChanges(value: unknown): StoredChange[] {
    const parsed = storedChangesSchema.safeParse(decryptJsonField(value));
    if (!parsed.success) {
        throw new Error("An Almanac change proposal could not be read");
    }
    return parsed.data.changes as StoredChange[];
}

function readOutcomes(
    value: unknown,
    length: number,
): (ChangeOutcome | null)[] {
    if (value === null) return Array.from({ length }, () => null);
    const parsed = storedOutcomesSchema.safeParse(decryptJsonField(value));
    if (!parsed.success) {
        throw new Error(
            "The outcomes of an Almanac change proposal could not be read",
        );
    }
    const outcomes: (ChangeOutcome | null)[] = parsed.data.outcomes;
    return Array.from({ length }, (_, index) => outcomes[index] ?? null);
}

/** `changes` as stored, checked against the format it is read back with. */
function storedChanges(changes: readonly StoredChange[]) {
    return encryptJsonField(
        storedChangesSchema.parse({ version: FORMAT_VERSION, changes }),
    );
}

/** `outcomes` as stored, checked against the format it is read back with. */
function storedOutcomes(outcomes: readonly (ChangeOutcome | null)[]) {
    return encryptJsonField(
        storedOutcomesSchema.parse({ version: FORMAT_VERSION, outcomes }),
    );
}

/** The relations a change changes, and the one it merges into. */
function keysOf(change: ProposedChange): {
    subjects: string[];
    target: string | null;
} {
    if (change.op === "merge_relations") {
        return {
            subjects: change.from,
            target: typeof change.into === "string" ? change.into : null,
        };
    }
    return { subjects: [change.relation], target: null };
}

/** Every relation a change names: those it changes and the one it merges into. */
function relationKeysOf(change: ProposedChange): string[] {
    const { subjects, target } = keysOf(change);
    return target ? [...subjects, target] : subjects;
}

/** The types of thing a new relation a change merges into would relate. */
function newTargetTypesOf(change: ProposedChange): string[] {
    if (change.op !== "merge_relations" || typeof change.into === "string") {
        return [];
    }
    return [
        ...(change.into.subjectTypes ?? []),
        ...(change.into.objectTypes ?? []),
    ];
}

type RelationRow = {
    key: string;
    layer: "core" | "org";
    label: string;
    labelHmac: string;
    subjectTypes: string[];
    objectTypes: string[];
    objectKind: "entity" | "literal";
    cardinality: "one" | "many";
};

/** The core and Organization relations among `keys`, active, by key. */
async function relationsOf(
    executor: Executor,
    orgUserId: string,
    keys: readonly string[],
): Promise<Map<string, RelationRow>> {
    if (keys.length === 0) return new Map();
    const rows = await executor
        .select({
            key: knowledgeRelationTypes.key,
            userId: knowledgeRelationTypes.userId,
            label: knowledgeRelationTypes.label,
            labelHmac: knowledgeRelationTypes.labelHmac,
            subjectTypes: knowledgeRelationTypes.subjectTypes,
            objectTypes: knowledgeRelationTypes.objectTypes,
            objectKind: knowledgeRelationTypes.objectKind,
            cardinality: knowledgeRelationTypes.cardinality,
        })
        .from(knowledgeRelationTypes)
        .where(
            and(
                inArray(knowledgeRelationTypes.key, [...new Set(keys)]),
                or(
                    isNull(knowledgeRelationTypes.userId),
                    eq(knowledgeRelationTypes.userId, orgUserId),
                ),
                eq(knowledgeRelationTypes.status, "active"),
            ),
        );
    return new Map(
        rows.map((row) => [
            row.key,
            {
                ...row,
                layer: row.userId === null ? "core" : "org",
                label: decryptText(row.label),
            },
        ]),
    );
}

/** The Organization's current facts of each relation among `keys`. */
async function orgFactCounts(
    executor: Executor,
    orgUserId: string,
    keys: readonly string[],
): Promise<Map<string, number>> {
    if (keys.length === 0) return new Map();
    const rows = await executor
        .select({
            key: knowledgeFacts.relationKey,
            count: sql<number>`count(*)::int`,
        })
        .from(knowledgeFacts)
        .where(
            and(
                eq(knowledgeFacts.userId, orgUserId),
                inArray(knowledgeFacts.relationKey, [...new Set(keys)]),
                isNull(knowledgeFacts.replacedByFactId),
            ),
        )
        .groupBy(knowledgeFacts.relationKey);
    return new Map(rows.map((row) => [row.key, row.count]));
}

/**
 * The state a change acts on, as one digest: the name and shape of every
 * relation it names, and of a rejection the Organization's facts it would
 * delete (their ids, so one fact swapped for another counts as a change).
 * Applying compares it with the one taken when proposing.
 */
async function changeFingerprint(
    executor: Executor,
    orgUserId: string,
    change: ProposedChange,
): Promise<string> {
    const keys = [...new Set(relationKeysOf(change))];
    const relations = await relationsOf(executor, orgUserId, keys);
    const state = keys.sort().map((key) => {
        const row = relations.get(key);
        return row
            ? [
                  key,
                  row.layer,
                  row.labelHmac,
                  [...row.subjectTypes].sort(),
                  [...row.objectTypes].sort(),
                  row.objectKind,
                  row.cardinality,
              ]
            : [key, null];
    });
    const facts =
        change.op === "reject_relation"
            ? (
                  await executor
                      .select({ id: knowledgeFacts.id })
                      .from(knowledgeFacts)
                      .where(
                          and(
                              eq(knowledgeFacts.userId, orgUserId),
                              eq(knowledgeFacts.relationKey, change.relation),
                          ),
                      )
                      .orderBy(asc(knowledgeFacts.id))
              ).map((row) => row.id)
            : [];
    return createHash("sha256")
        .update(JSON.stringify({ state, facts }))
        .digest("hex");
}

/** Why a proposal, or one of its changes, cannot be stored. */
export type ProposalIssueReason =
    | "unknown_relation"
    | "repeated"
    | "target_changed"
    | MergeRefusal
    | "unknown_type"
    | "label_invalid"
    | "label_taken"
    | "too_many_open";

/** One problem of a proposal, by change index where it is one change's. */
export interface ProposalIssue {
    change?: number;
    reason: ProposalIssueReason;
    relation?: string;
    message: string;
}

function refused(issues: ProposalIssue[]): AppError {
    return new AppError(
        ErrorCode.INVALID_INPUT,
        "The proposal cannot be stored as it is",
        400,
        { issues },
    );
}

const REFUSAL_MESSAGES: Record<MergeRefusal, string> = {
    object_kind:
        "The relations merged and the one merged into must all relate to things, or all to text",
    single_valued:
        "The relation merged into keeps one value per subject; merging needs one that keeps many",
    subject_types:
        "The relation merged into does not take every type of subject this one takes",
    object_types:
        "The relation merged into does not take every type of object this one takes",
};

/**
 * Why a new relation of `shape` cannot take the facts of `sources`: it
 * relates no subject type, object types that do not match its kind of
 * object, or a refusal of `mergeRefusal`.
 */
function newTargetRefusal(
    sources: readonly RelationRow[],
    shape: ReturnType<typeof newTargetShape>,
): { reason: MergeRefusal; relation?: string } | null {
    if (shape.subjectTypes.length === 0) return { reason: "subject_types" };
    if ((shape.objectKind === "literal") !== (shape.objectTypes.length === 0)) {
        return { reason: "object_types" };
    }
    return mergeRefusal(sources, shape);
}

/**
 * Check a proposal against the Organization's vocabulary as it is: every
 * relation it changes is the Organization's, none is named twice, a
 * relation merged into is not also changed, a merge loses nothing
 * (`mergeRefusal`), and new names are valid and free. Returns the changes
 * as stored, with their names, the Organization's counts and fingerprints.
 */
async function checkProposal(
    orgUserId: string,
    changes: readonly ProposedChange[],
): Promise<StoredChange[]> {
    const issues: ProposalIssue[] = [];
    const named = new Set<string>();
    for (const [index, change] of changes.entries()) {
        for (const key of keysOf(change).subjects) {
            if (named.has(key)) {
                issues.push({
                    change: index,
                    reason: "repeated",
                    relation: key,
                    message:
                        "Each relation may be merged, rejected, kept or renamed by one change only",
                });
            }
            named.add(key);
        }
    }
    for (const [index, change] of changes.entries()) {
        const { target } = keysOf(change);
        if (target && named.has(target)) {
            issues.push({
                change: index,
                reason: "target_changed",
                relation: target,
                message:
                    "A relation merged into may not also be merged, rejected, kept or renamed",
            });
        }
    }

    const allKeys = changes.flatMap(relationKeysOf);
    const newTypes = changes.flatMap(newTargetTypesOf);
    const [relations, counts, entityTypes] = await Promise.all([
        relationsOf(db, orgUserId, allKeys),
        orgFactCounts(db, orgUserId, allKeys),
        newTypes.length > 0
            ? db
                  .select({ key: knowledgeEntityTypes.key })
                  .from(knowledgeEntityTypes)
                  .where(
                      and(
                          inArray(knowledgeEntityTypes.key, [
                              ...new Set(newTypes),
                          ]),
                          or(
                              isNull(knowledgeEntityTypes.userId),
                              eq(knowledgeEntityTypes.userId, orgUserId),
                          ),
                          eq(knowledgeEntityTypes.status, "active"),
                      ),
                  )
            : [],
    ]);
    const knownTypes = new Set(entityTypes.map((row) => row.key));

    const orgRelation = (index: number, key: string) => {
        const row = relations.get(key);
        if (row?.layer === "org") return row;
        issues.push({
            change: index,
            reason: "unknown_relation",
            relation: key,
            message:
                "Not one of the Organization's relations; built-in relations do not change",
        });
        return null;
    };
    const newNames = new Map<string, number>();
    const freeLabel = async (
        index: number,
        label: string,
        except?: string,
    ): Promise<string | null> => {
        let clean: string;
        try {
            clean = cleanTypeLabel(label);
        } catch (error) {
            issues.push({
                change: index,
                reason: "label_invalid",
                message: error instanceof Error ? error.message : "Bad name",
            });
            return null;
        }
        const labelHmac = typeLabelHmac("relation", clean);
        const [taken] = await db
            .select({ key: knowledgeRelationTypes.key })
            .from(knowledgeRelationTypes)
            .where(
                and(
                    eq(knowledgeRelationTypes.labelHmac, labelHmac),
                    or(
                        isNull(knowledgeRelationTypes.userId),
                        eq(knowledgeRelationTypes.userId, orgUserId),
                    ),
                    eq(knowledgeRelationTypes.status, "active"),
                ),
            )
            .limit(1);
        if ((taken && taken.key !== except) || newNames.has(labelHmac)) {
            issues.push({
                change: index,
                reason: "label_taken",
                ...(taken && taken.key !== except
                    ? { relation: taken.key }
                    : {}),
                message:
                    "A relation of this name exists or another change gives it",
            });
            return null;
        }
        newNames.set(labelHmac, index);
        return clean;
    };

    const stored: StoredChange[] = [];
    for (const [index, change] of changes.entries()) {
        const labels: Record<string, string> = {};
        const orgFacts: Record<string, number> = {};
        let ready: ProposedChange = change;
        if (change.op === "merge_relations") {
            const sources = change.from.flatMap((key) => {
                const row = orgRelation(index, key);
                return row ? [row] : [];
            });
            for (const source of sources) {
                labels[source.key] = source.label;
                orgFacts[source.key] = counts.get(source.key) ?? 0;
            }
            if (typeof change.into === "string") {
                const target = relations.get(change.into);
                if (!target) {
                    issues.push({
                        change: index,
                        reason: "unknown_relation",
                        relation: change.into,
                        message:
                            "Not a built-in relation or one of the Organization's",
                    });
                } else {
                    labels[target.key] = target.label;
                    if (sources.length === change.from.length) {
                        const refusal = mergeRefusal(sources, target);
                        if (refusal) {
                            issues.push({
                                change: index,
                                ...refusal,
                                message: REFUSAL_MESSAGES[refusal.reason],
                            });
                        }
                    }
                }
            } else {
                const label = await freeLabel(index, change.into.label);
                const unknown = newTargetTypesOf(change).filter(
                    (key) => !knownTypes.has(key),
                );
                if (unknown.length > 0) {
                    issues.push({
                        change: index,
                        reason: "unknown_type",
                        message: `Not a built-in or Organization type of thing: ${unknown.join(", ")}`,
                    });
                }
                if (sources.length === change.from.length && label) {
                    const shape = newTargetShape(sources, change.into);
                    const refusal = newTargetRefusal(sources, shape);
                    if (refusal) {
                        issues.push({
                            change: index,
                            ...refusal,
                            message: REFUSAL_MESSAGES[refusal.reason],
                        });
                    }
                    ready = {
                        ...change,
                        into: {
                            label,
                            subjectTypes: shape.subjectTypes,
                            objectTypes: shape.objectTypes,
                        },
                    };
                }
            }
        } else {
            const relation = orgRelation(index, change.relation);
            if (relation) {
                labels[relation.key] = relation.label;
                if (change.op === "reject_relation") {
                    orgFacts[relation.key] = counts.get(relation.key) ?? 0;
                }
            }
            if (change.op === "rename_relation") {
                const label = await freeLabel(
                    index,
                    change.label,
                    change.relation,
                );
                if (label) ready = { ...change, label };
            }
        }
        stored.push({
            change: ready,
            labels,
            orgFacts,
            fingerprint: await changeFingerprint(db, orgUserId, ready),
        });
    }
    if (issues.length > 0) throw refused(issues);
    return stored;
}

/** A stored proposal: its id and each change's Organization count. */
export interface ProposalReceipt {
    id: string;
    changes: { index: number; orgFacts: number }[];
}

/**
 * Store a proposal from a curator's agent. Nothing in the Almanac changes.
 * The author must curate the Organization now; refused with every problem
 * found (400, `details.issues`), or while the Organization already has
 * {@link MAX_OPEN_PROPOSALS} proposals waiting.
 */
export async function proposeAlmanacChanges({
    authorUserId,
    clientId,
    title,
    changes,
}: {
    authorUserId: string;
    clientId: string | null;
    title: string;
    changes: readonly ProposedChange[];
}): Promise<ProposalReceipt> {
    const orgUserId = await requireCareCurator(authorUserId);
    const cleanTitle = title.trim().replace(/\s+/g, " ");
    if (!cleanTitle || cleanTitle.length > MAX_PROPOSAL_TITLE) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            `A proposal needs a title of at most ${MAX_PROPOSAL_TITLE} characters`,
            400,
            { field: "title" },
        );
    }
    if (changes.length === 0 || changes.length > MAX_PROPOSAL_CHANGES) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            `A proposal carries 1 to ${MAX_PROPOSAL_CHANGES} changes`,
            400,
            { field: "changes" },
        );
    }
    const [{ open }] = await db
        .select({ open: sql<number>`count(*)::int` })
        .from(almanacChangeProposals)
        .where(
            and(
                eq(almanacChangeProposals.userId, orgUserId),
                gt(almanacChangeProposals.openChanges, 0),
            ),
        );
    if (open >= MAX_OPEN_PROPOSALS) {
        throw new AppError(
            ErrorCode.CONFLICT,
            "The Organization has too many proposals waiting",
            409,
            {
                issues: [
                    {
                        reason: "too_many_open",
                        message: `At most ${MAX_OPEN_PROPOSALS} proposals wait in Care at once; ask a curator to decide some first`,
                    },
                ],
            },
        );
    }
    const stored = await checkProposal(orgUserId, changes);
    const [row] = await db
        .insert(almanacChangeProposals)
        .values({
            userId: orgUserId,
            authorUserId,
            clientId,
            title: encryptText(cleanTitle),
            changes: storedChanges(stored),
            openChanges: stored.length,
        })
        .returning({ id: almanacChangeProposals.id });
    if (!row) throw new Error("The proposal was not stored");
    return {
        id: row.id,
        changes: stored.map((change, index) => ({
            index,
            orgFacts: Object.values(change.orgFacts).reduce(
                (sum, count) => sum + count,
                0,
            ),
        })),
    };
}

/** One relation a change names, as a reader sees it now. */
export interface ChangeRelationView {
    key: string;
    /** Its name: now while the change is open (when proposed if it is gone), else when proposed. */
    label: string;
    layer: "core" | "org" | "gone";
    /** The Organization's current facts of it: now while open, else when proposed. */
    orgFacts: number;
}

/** A type of thing a relation relates, with its name. */
export interface TypeLabel {
    key: string;
    label: string;
}

/** One change of a proposal, for Care and for the agent. */
export interface ChangeView {
    index: number;
    op: ProposedChange["op"];
    /** The relations merged, or the one rejected, kept or renamed. */
    relations: ChangeRelationView[];
    /** Of a merge, the relation merged into; `layer: "new"` is made by it. */
    into?: {
        key: string | null;
        label: string;
        layer: "core" | "org" | "new" | "gone";
        subjectTypes: TypeLabel[];
        objectTypes: TypeLabel[];
        objectKind: "entity" | "literal";
    };
    /** Of a rename, the new name. */
    label?: string;
    reason: string | null;
    state: ChangeState;
    staleReason: StaleReason | null;
    decidedAt: string | null;
    decidedBy: string | null;
}

/** A proposal, for Care and for the agent. */
export interface ProposalView {
    id: string;
    title: string;
    authorUserId: string | null;
    authorName: string | null;
    clientId: string | null;
    createdAt: string;
    openChanges: number;
    changes: ChangeView[];
}

type ProposalRow = typeof almanacChangeProposals.$inferSelect;

/** Read proposals for a reader: current names and counts for open changes. */
async function viewsOf(
    orgUserId: string,
    rows: readonly ProposalRow[],
): Promise<ProposalView[]> {
    const parsed = rows.map((row) => {
        const changes = readChanges(row.changes);
        return {
            row,
            changes,
            outcomes: readOutcomes(row.outcomes, changes.length),
        };
    });
    const keys = parsed.flatMap(({ changes, outcomes }) => [
        ...changes.flatMap(({ change }) => relationKeysOf(change)),
        ...outcomes.flatMap((outcome) => (outcome?.into ? [outcome.into] : [])),
    ]);
    const people = [
        ...new Set(
            parsed.flatMap(({ row, outcomes }) => [
                ...(row.authorUserId ? [row.authorUserId] : []),
                ...outcomes.flatMap((outcome) =>
                    outcome?.by ? [outcome.by] : [],
                ),
            ]),
        ),
    ];
    const [relations, counts, names] = await Promise.all([
        relationsOf(db, orgUserId, keys),
        orgFactCounts(db, orgUserId, keys),
        people.length > 0
            ? db
                  .select({
                      id: users.id,
                      name: users.name,
                      email: users.email,
                  })
                  .from(users)
                  .where(inArray(users.id, people))
            : [],
    ]);
    const nameOf = new Map(
        names.map((user) => [user.id, user.name || user.email]),
    );
    const typeKeys = [
        ...new Set([
            ...[...relations.values()].flatMap((relation) => [
                ...relation.subjectTypes,
                ...relation.objectTypes,
            ]),
            ...parsed.flatMap(({ changes }) =>
                changes.flatMap(({ change }) => newTargetTypesOf(change)),
            ),
        ]),
    ];
    const typeRows =
        typeKeys.length > 0
            ? await db
                  .select({
                      key: knowledgeEntityTypes.key,
                      label: knowledgeEntityTypes.label,
                  })
                  .from(knowledgeEntityTypes)
                  .where(
                      and(
                          inArray(knowledgeEntityTypes.key, typeKeys),
                          or(
                              isNull(knowledgeEntityTypes.userId),
                              eq(knowledgeEntityTypes.userId, orgUserId),
                          ),
                      ),
                  )
            : [];
    const typeLabelOf = new Map(
        typeRows.map((row) => [row.key, decryptText(row.label)]),
    );
    const typesOf = (keys: readonly string[]): TypeLabel[] =>
        keys.map((key) => ({ key, label: typeLabelOf.get(key) ?? key }));
    return parsed.map(({ row, changes, outcomes }) => ({
        id: row.id,
        title: decryptText(row.title),
        authorUserId: row.authorUserId,
        authorName: row.authorUserId
            ? (nameOf.get(row.authorUserId) ?? null)
            : null,
        clientId: row.clientId,
        createdAt: row.createdAt.toISOString(),
        openChanges: row.openChanges,
        changes: changes.map(({ change, labels, orgFacts }, index) => {
            const outcome = outcomes[index] ?? null;
            const open = outcome === null;
            const relationView = (key: string): ChangeRelationView => {
                const now = relations.get(key);
                // A decided change reads as it was proposed: after a rename
                // the relation's name now is the new one.
                const label = open
                    ? (now?.label ?? labels[key])
                    : (labels[key] ?? now?.label);
                return {
                    key,
                    label: label ?? key,
                    layer: now?.layer ?? "gone",
                    orgFacts: open
                        ? (counts.get(key) ?? 0)
                        : (orgFacts[key] ?? 0),
                };
            };
            const { subjects } = keysOf(change);
            let into: ChangeView["into"];
            if (change.op === "merge_relations") {
                if (typeof change.into === "string") {
                    const now = relations.get(change.into);
                    into = {
                        key: change.into,
                        label: now?.label ?? labels[change.into] ?? change.into,
                        layer: now?.layer ?? "gone",
                        subjectTypes: typesOf(now?.subjectTypes ?? []),
                        objectTypes: typesOf(now?.objectTypes ?? []),
                        objectKind: now?.objectKind ?? "entity",
                    };
                } else {
                    const made = outcome?.into
                        ? relations.get(outcome.into)
                        : undefined;
                    into = {
                        key: outcome?.into ?? null,
                        label: made?.label ?? change.into.label,
                        layer: made ? made.layer : open ? "new" : "gone",
                        subjectTypes: typesOf(change.into.subjectTypes ?? []),
                        objectTypes: typesOf(change.into.objectTypes ?? []),
                        objectKind:
                            (change.into.objectTypes ?? []).length > 0
                                ? "entity"
                                : "literal",
                    };
                }
            }
            return {
                index,
                op: change.op,
                relations: subjects.map(relationView),
                ...(into ? { into } : {}),
                ...(change.op === "rename_relation"
                    ? { label: change.label }
                    : {}),
                reason: change.reason,
                state: outcome?.state ?? "open",
                staleReason: outcome?.reason ?? null,
                decidedAt: outcome?.at ?? null,
                decidedBy: outcome?.by
                    ? (nameOf.get(outcome.by) ?? null)
                    : null,
            };
        }),
    }));
}

const openFirst = [
    desc(sql`${almanacChangeProposals.openChanges} > 0`),
    desc(almanacChangeProposals.createdAt),
    asc(almanacChangeProposals.id),
];

/** Most decided proposals Care lists as history. */
const CARE_HISTORY = 30;

/**
 * The proposals Care shows a curator: every one with undecided changes,
 * then the latest decided ones, as history.
 */
export async function listChangeProposals(
    actorId: string,
): Promise<ProposalView[]> {
    const orgUserId = await requireCareCurator(actorId);
    const rows = await db
        .select()
        .from(almanacChangeProposals)
        .where(eq(almanacChangeProposals.userId, orgUserId))
        .orderBy(...openFirst)
        .limit(MAX_OPEN_PROPOSALS + CARE_HISTORY);
    return viewsOf(orgUserId, rows);
}

/** How many changes wait for a curator: what the Care badge adds. */
export async function openChangeCount(orgUserId: string): Promise<number> {
    const [row] = await db
        .select({
            open: sql<number>`coalesce(sum(${almanacChangeProposals.openChanges}), 0)::int`,
        })
        .from(almanacChangeProposals)
        .where(
            and(
                eq(almanacChangeProposals.userId, orgUserId),
                gt(almanacChangeProposals.openChanges, 0),
            ),
        );
    return row?.open ?? 0;
}

/**
 * A page of the Organization's proposals for a curator's agent, newest
 * first: `open` those with undecided changes, `decided` the rest.
 */
export async function listProposalsPage(
    actorId: string,
    {
        state,
        offset,
        limit,
    }: { state: "open" | "decided" | "all"; offset: number; limit: number },
): Promise<{ proposals: ProposalView[]; more: boolean }> {
    const orgUserId = await requireCareCurator(actorId);
    const filters: Record<typeof state, SQL | undefined> = {
        open: gt(almanacChangeProposals.openChanges, 0),
        decided: eq(almanacChangeProposals.openChanges, 0),
        all: undefined,
    };
    const rows = await db
        .select()
        .from(almanacChangeProposals)
        .where(
            and(eq(almanacChangeProposals.userId, orgUserId), filters[state]),
        )
        .orderBy(
            desc(almanacChangeProposals.createdAt),
            asc(almanacChangeProposals.id),
        )
        .offset(offset)
        .limit(limit + 1);
    return {
        proposals: await viewsOf(orgUserId, rows.slice(0, limit)),
        more: rows.length > limit,
    };
}

/**
 * The Organization whose proposal changes `relationKey`, for a curator
 * reading that relation's facts under it (`proposalRelationFacts`). 404 for
 * a proposal or relation it does not name.
 */
export async function requireProposalRelation(
    actorId: string,
    proposalId: string,
    relationKey: string,
): Promise<string> {
    const orgUserId = await requireCareCurator(actorId);
    const [row] = await db
        .select({ changes: almanacChangeProposals.changes })
        .from(almanacChangeProposals)
        .where(
            and(
                eq(almanacChangeProposals.id, proposalId),
                eq(almanacChangeProposals.userId, orgUserId),
            ),
        )
        .limit(1);
    const named =
        row &&
        readChanges(row.changes).some(({ change }) =>
            keysOf(change).subjects.includes(relationKey),
        );
    if (!named) throw proposalNotFound();
    return orgUserId;
}

async function applyChangeInTx(
    tx: Tx,
    orgUserId: string,
    actorId: string,
    change: ProposedChange,
): Promise<string | undefined> {
    switch (change.op) {
        case "merge_relations":
            return mergeRelationsInTx(tx, {
                orgUserId,
                actorUserId: actorId,
                from: change.from,
                into: change.into,
            });
        case "reject_relation":
            await deleteTypeInTx(tx, {
                ownerUserId: orgUserId,
                kind: "relation",
                key: change.relation,
                confirmCount: null,
            });
            return undefined;
        case "keep_relation":
            await keepTypeInTx(tx, {
                ownerUserId: orgUserId,
                kind: "relation",
                key: change.relation,
            });
            return undefined;
        case "rename_relation":
            await renameTypeInTx(tx, {
                ownerUserId: orgUserId,
                kind: "relation",
                key: change.relation,
                label: change.label,
            });
            return undefined;
    }
}

function proposalNotFound(): AppError {
    return new AppError(ErrorCode.NOT_FOUND, "Proposal not found", 404);
}

/**
 * Lock the relations among `keys` the change acts on (core or the
 * Organization's, active), in id order as every vocabulary change does, so
 * none changes between checking it and applying.
 */
async function lockRelations(
    tx: Tx,
    orgUserId: string,
    keys: readonly string[],
): Promise<void> {
    await tx
        .select({ id: knowledgeRelationTypes.id })
        .from(knowledgeRelationTypes)
        .where(
            and(
                inArray(knowledgeRelationTypes.key, [...new Set(keys)]),
                or(
                    isNull(knowledgeRelationTypes.userId),
                    eq(knowledgeRelationTypes.userId, orgUserId),
                ),
                eq(knowledgeRelationTypes.status, "active"),
            ),
        )
        .orderBy(asc(knowledgeRelationTypes.id))
        .for("update");
}

/**
 * Apply one stored change if the state it was proposed on still holds:
 * stale (`changed`) if not, stale (`conflict`) if the vocabulary refuses
 * it now, in a savepoint so a refusal leaves nothing behind.
 */
async function applyStoredChangeInTx(
    tx: Tx,
    orgUserId: string,
    actorId: string,
    stored: StoredChange,
    at: string,
): Promise<ChangeOutcome> {
    const change = stored.change as ProposedChange;
    await lockRelations(tx, orgUserId, relationKeysOf(change));
    if (
        (await changeFingerprint(tx, orgUserId, change)) !== stored.fingerprint
    ) {
        return { state: "stale", at, by: actorId, reason: "changed" };
    }
    try {
        const into = await tx.transaction((savepoint) =>
            applyChangeInTx(savepoint as Tx, orgUserId, actorId, change),
        );
        return { state: "applied", at, by: actorId, ...(into ? { into } : {}) };
    } catch (error) {
        if (!(error instanceof AppError)) throw error;
        return { state: "stale", at, by: actorId, reason: "conflict" };
    }
}

/**
 * Apply or decline changes of a proposal as a curator, each in its own
 * transaction: the Organization-people lock, the curator checked again,
 * the proposal's row, then the relations the change names, checked against
 * the state it was proposed on (else it is stale and nothing happens), the
 * change, and its outcome recorded in the same row. A change decided
 * already keeps what became of it, so sending the same request again does
 * nothing twice.
 */
export async function decideProposalChanges(
    actorId: string,
    proposalId: string,
    decision: "apply" | "decline",
    indexes: readonly number[],
): Promise<{ index: number; outcome: ChangeOutcome }[]> {
    const decided: { index: number; outcome: ChangeOutcome }[] = [];
    for (const index of [...new Set(indexes)].sort((a, b) => a - b)) {
        const outcome = await db.transaction(async (tx) => {
            if (decision === "apply") await lockOrgPeople(tx);
            const orgUserId = await requireCareCurator(actorId);
            const [row] = await tx
                .select()
                .from(almanacChangeProposals)
                .where(
                    and(
                        eq(almanacChangeProposals.id, proposalId),
                        eq(almanacChangeProposals.userId, orgUserId),
                    ),
                )
                .for("update")
                .limit(1);
            if (!row) throw proposalNotFound();
            const changes = readChanges(row.changes);
            const stored = changes[index];
            if (!stored) {
                throw new AppError(
                    ErrorCode.INVALID_INPUT,
                    "No such change in the proposal",
                    400,
                    { index },
                );
            }
            const outcomes = readOutcomes(row.outcomes, changes.length);
            const earlier = outcomes[index];
            if (earlier) return earlier;
            const now = new Date();
            const outcome: ChangeOutcome =
                decision === "decline"
                    ? { state: "declined", at: now.toISOString(), by: actorId }
                    : await applyStoredChangeInTx(
                          tx,
                          orgUserId,
                          actorId,
                          stored,
                          now.toISOString(),
                      );
            outcomes[index] = outcome;
            await tx
                .update(almanacChangeProposals)
                .set({
                    outcomes: storedOutcomes(outcomes),
                    openChanges: outcomes.filter((entry) => !entry).length,
                    updatedAt: now,
                })
                .where(eq(almanacChangeProposals.id, row.id));
            return outcome;
        });
        decided.push({ index, outcome });
    }
    return decided;
}

/** A proposal as an Organization backup carries it. */
export const proposalArchiveSchema = z.object({
    id: z.string().min(1).max(64),
    authorUserId: z.string().max(100).nullable(),
    clientId: z.string().max(200).nullable(),
    title: z.string().min(1).max(MAX_PROPOSAL_TITLE),
    createdAt: timeSchema,
    updatedAt: timeSchema,
    changes: z.array(storedChangeSchema).min(1).max(MAX_PROPOSAL_CHANGES),
    outcomes: z.array(outcomeSchema.nullable()).max(MAX_PROPOSAL_CHANGES),
});

/** One proposal of {@link proposalArchiveSchema}. */
export type ProposalArchive = z.infer<typeof proposalArchiveSchema>;

/** Every proposal of the Organization, for its full backup. */
export async function collectProposalArchive(
    orgUserId: string,
): Promise<ProposalArchive[]> {
    const rows = await db
        .select()
        .from(almanacChangeProposals)
        .where(eq(almanacChangeProposals.userId, orgUserId))
        .orderBy(asc(almanacChangeProposals.createdAt));
    return rows.map((row) => {
        const changes = readChanges(row.changes);
        return {
            id: row.id,
            authorUserId: row.authorUserId,
            clientId: row.clientId,
            title: decryptText(row.title),
            createdAt: row.createdAt.toISOString(),
            updatedAt: row.updatedAt.toISOString(),
            changes,
            outcomes: readOutcomes(row.outcomes, changes.length),
        };
    });
}

/** Proposals restored per statement, well under the driver's parameter limit. */
const RESTORE_BATCH = 500;

/**
 * Bring an Organization's proposals back from its backup, as history: a
 * change nobody decided is stale (`restored`), since the vocabulary it was
 * proposed on is not the one restored. Type keys follow `mapId`; an author
 * or decider unknown here is left out. A proposal already here (a restore
 * run again) stays as it is. Returns how many came back.
 */
export async function restoreProposalsInTx(
    tx: Tx,
    orgUserId: string,
    proposals: readonly ProposalArchive[],
    mapId: (id: string) => string,
): Promise<number> {
    if (proposals.length === 0) return 0;
    const mentioned = [
        ...new Set(
            proposals.flatMap((proposal) => [
                ...(proposal.authorUserId ? [proposal.authorUserId] : []),
                ...proposal.outcomes.flatMap((outcome) =>
                    outcome?.by ? [outcome.by] : [],
                ),
            ]),
        ),
    ];
    const known = new Set(
        mentioned.length > 0
            ? (
                  await tx
                      .select({ id: users.id })
                      .from(users)
                      .where(inArray(users.id, mentioned))
              ).map((row) => row.id)
            : [],
    );
    const restoredAt = new Date().toISOString();
    const mapChange = (change: ProposedChange): ProposedChange => {
        switch (change.op) {
            case "merge_relations":
                return {
                    ...change,
                    from: change.from.map(mapId),
                    into:
                        typeof change.into === "string"
                            ? mapId(change.into)
                            : {
                                  label: change.into.label,
                                  subjectTypes:
                                      change.into.subjectTypes?.map(mapId),
                                  objectTypes:
                                      change.into.objectTypes?.map(mapId),
                              },
                };
            default:
                return { ...change, relation: mapId(change.relation) };
        }
    };
    const rows = proposals.map((proposal) => ({
        id: proposal.id,
        userId: orgUserId,
        authorUserId:
            proposal.authorUserId && known.has(proposal.authorUserId)
                ? proposal.authorUserId
                : null,
        clientId: proposal.clientId,
        title: encryptText(proposal.title),
        changes: storedChanges(
            proposal.changes.map((stored) => ({
                ...stored,
                change: mapChange(stored.change as ProposedChange),
                labels: Object.fromEntries(
                    Object.entries(stored.labels).map(([key, label]) => [
                        mapId(key),
                        label,
                    ]),
                ),
                orgFacts: Object.fromEntries(
                    Object.entries(stored.orgFacts).map(([key, count]) => [
                        mapId(key),
                        count,
                    ]),
                ),
            })),
        ),
        outcomes: storedOutcomes(
            proposal.changes.map((_, index): ChangeOutcome => {
                const outcome = proposal.outcomes[index];
                if (!outcome) {
                    return {
                        state: "stale",
                        at: restoredAt,
                        by: null,
                        reason: "restored",
                    };
                }
                return {
                    ...outcome,
                    by: outcome.by && known.has(outcome.by) ? outcome.by : null,
                    ...(outcome.into ? { into: mapId(outcome.into) } : {}),
                };
            }),
        ),
        openChanges: 0,
        createdAt: new Date(proposal.createdAt),
        updatedAt: new Date(proposal.updatedAt),
    }));
    let restored = 0;
    for (let start = 0; start < rows.length; start += RESTORE_BATCH) {
        const inserted = await tx
            .insert(almanacChangeProposals)
            .values(rows.slice(start, start + RESTORE_BATCH))
            .onConflictDoNothing()
            .returning({ id: almanacChangeProposals.id });
        restored += inserted.length;
    }
    return restored;
}
