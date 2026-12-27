/**
 * Changes to an Almanac (its relations, types of thing, people, things and
 * facts)
 * an agent proposes over MCP (`propose_almanac_changes`): to the
 * Organization's for a curator, who decides them in Care, or to a member's
 * own, decided in Review. Proposing changes nothing: the person applies or
 * declines each change in the app, where it is checked again against the
 * Almanac as it is then. The row stays as the history of what was proposed
 * and what became of it.
 *
 * A proposal belongs to one Almanac, `userId` of its row (`ownerId` here):
 * the Organization account or the member. It reads and changes only what
 * that account owns.
 *
 * What a proposal counts and shows is that Almanac's own: its vocabulary,
 * records and facts. Members' private facts are never counted or
 * named, so a curator learns nothing of them from a proposal; the page
 * says in a constant sentence that a change reaches them too.
 *
 * An agent may carry what it read in its curator's private recordings into a
 * title, a reason or a name. Only that curator reads and decides the
 * proposal; other curators see the changes once they are applied.
 */

import { createHash } from "node:crypto";
import {
    and,
    asc,
    desc,
    eq,
    gt,
    inArray,
    isNotNull,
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
import { retryOnDeadlock } from "@/lib/deadlock-retry";
import {
    decryptJsonField,
    decryptText,
    encryptJsonField,
    encryptText,
} from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import { MAX_ALIAS_LENGTH } from "@/lib/knowledge/aliases";
import { openCareProblems } from "@/lib/knowledge/care";
import { requireCareCurator } from "@/lib/knowledge/care-access";
import {
    applyCreationInTx,
    CREATION_OPS,
    type CreationChange,
    creationState,
    isCreation,
    mapCreation,
    typesOfCreation,
} from "@/lib/knowledge/change-proposal-creations";
import type { CorrectedRecording } from "@/lib/knowledge/change-proposal-names";
import {
    applyOrganizationChangeInTx,
    isOrganizationChange,
    MAX_UNDONE_ADDITIONS,
    mapOrganizationChange,
    ORGANIZATION_OPS,
    type OrganizationChange,
    type OrganizationIssue,
    organizationChangeIssues,
    organizationChangeState,
    recordsOfFacts,
    recordsOfUndo,
} from "@/lib/knowledge/change-proposal-organization";
import {
    applyPersonChangeInTx,
    type EmailView,
    emailViews,
    factsLeaving,
    isPersonChange,
    MAX_PERSON_EMAIL,
    PERSON_OPS,
    type PersonChange,
    type PersonUsageView,
    personChangeIssues,
    personChangeState,
    personUsageOf,
} from "@/lib/knowledge/change-proposal-people";
import {
    type AlmanacRecord,
    type AlmanacType,
    applyRecordChangeInTx,
    entityTypesOf,
    factCountsOfRecords,
    factsNamingRecords,
    type RecordChange,
    type RecordClash,
    recordChangeState,
    recordClashes,
    recordIdsOf,
    recordsOf,
    relationsOfFacts,
    thingCountsOf,
    thingsJoinedByTypes,
    thingsMergedInto,
} from "@/lib/knowledge/change-proposal-records";
import {
    applyReshapeInTx,
    type ReshapeChange,
    type ReshapeIssue,
    reshapeEffect,
    reshapeIssues,
} from "@/lib/knowledge/change-proposal-reshape";
import {
    type ConflictView,
    type CorrectionView,
    type NameView,
    type StatedFact,
    type SuggestionView,
    statementViews,
} from "@/lib/knowledge/change-proposal-statement-views";
import {
    applyStatementInTx,
    assertRefsLiveInTx,
    isStatementChange,
    mapStatement,
    type PreparedStatement,
    prepareStatement,
    STATEMENT_OPS,
    type StatementChange,
    type StatementIssue,
    statementState,
} from "@/lib/knowledge/change-proposal-statements";
import type { DuplicateKind } from "@/lib/knowledge/duplicate-score";
import {
    entityNameHmac,
    MAX_ENTITY_DESCRIPTION_LENGTH,
} from "@/lib/knowledge/entities";
import {
    type RelationPageFact,
    readableOwnedFacts,
} from "@/lib/knowledge/fact-page";
import { MAX_FACT_LITERAL_LENGTH } from "@/lib/knowledge/facts";
import { MAX_ALMANAC_NAME_LENGTH } from "@/lib/knowledge/name-limits";
import {
    lockOrgPeople,
    lockOrgPeopleShared,
    visibleOwnerCondition,
} from "@/lib/knowledge/org-people";
import {
    type RejectedName,
    rejectedNamesById,
} from "@/lib/knowledge/rejected-things";
import { replanExports } from "@/lib/knowledge/route-helpers";
import {
    previewShareUndo,
    type ShareUndoView,
    shareUndoView,
} from "@/lib/knowledge/share-review";
import {
    cleanTypeLabel,
    deleteTypeInTx,
    keepTypeInTx,
    MAX_MERGE_SOURCES,
    MAX_TYPE_LABEL_LENGTH,
    type MergeRefusal,
    mergeEntityTypesInTx,
    mergeRefusal,
    mergeRelationsInTx,
    type NewMergeTarget,
    newTargetShape,
    readVocabularyProposalInbox,
    renameTypeInTx,
    typeLabelHmac,
    vocabularyVisibleTo,
} from "@/lib/knowledge/vocabulary";
import { refreshSummaryAfterCorrections } from "@/lib/learn/summary-refresh";
import { isOrgAccount } from "@/lib/org/config";
import { notifyItemChanged } from "@/lib/sharing/notify";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Pick<typeof db, "select">;

/** Most changes one proposal carries. */
export const MAX_PROPOSAL_CHANGES = 50;
/** Most proposals with undecided changes a curator keeps at once. */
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
    "merge_types",
    "keep_type",
    "rename_type",
    "merge_records",
    "not_duplicates",
    "update_record",
    "reject_record",
    ...PERSON_OPS,
    ...STATEMENT_OPS,
    ...CREATION_OPS,
    "reshape_relation",
    ...ORGANIZATION_OPS,
] as const;

/** Whose Almanac a proposal is for: the Organization's, or the author's own. */
export type ProposalScope = "org" | "personal";

/** The operations a member's own Almanac takes. The others need what only the Organization's has: shares, other accounts' facts, Care. */
export const PERSONAL_CHANGE_OPS = [
    "reject_relation",
    "rename_relation",
    "rename_type",
    "merge_records",
    "update_record",
    "reject_record",
    "add_fact",
    "replace_fact",
    "delete_facts",
    "add_name",
    "remove_name",
    "revert_correction",
    ...PERSON_OPS,
    ...CREATION_OPS,
    "reshape_relation",
] as const satisfies readonly (typeof CHANGE_OPS)[number][];

/** Whether an Almanac of this scope takes the operation. */
function takesOp(scope: ProposalScope, op: string): boolean {
    return (
        scope === "org" || PERSONAL_CHANGE_OPS.some((offered) => offered === op)
    );
}

/**
 * The account whose Almanac `actorId` may change in `scope`, checked now:
 * the Organization's while they curate it, or their own. The Organization
 * account has no Almanac of its own beside the Organization's.
 */
async function requireAlmanac(
    actorId: string,
    scope: ProposalScope,
): Promise<string> {
    if (scope === "org") return requireCareCurator(actorId);
    if (await isOrgAccount(actorId)) {
        throw new AppError(
            ErrorCode.FORBIDDEN,
            "The Organization account has no Almanac of its own",
            403,
        );
    }
    return actorId;
}

/** The scope of a proposal in `ownerId`'s Almanac that `authorId` sent. */
function scopeOf(authorId: string, ownerId: string): ProposalScope {
    return authorId === ownerId ? "personal" : "org";
}

/** A change to an Almanac's relations. Keys are relation keys. */
type RelationChange =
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

/** A change to an Almanac's types of thing. Keys are type keys. */
type TypeChange =
    | { op: "merge_types"; from: string[]; into: string; reason: string }
    | { op: "keep_type"; type: string; reason: string | null }
    | { op: "rename_type"; type: string; label: string; reason: string };

/** One change a proposal asks for. */
export type ProposedChange =
    | RelationChange
    | TypeChange
    | RecordChange
    | StatementChange
    | CreationChange
    | ReshapeChange
    | OrganizationChange;

function isTypeChange(change: ProposedChange): change is TypeChange {
    return (
        change.op === "merge_types" ||
        change.op === "keep_type" ||
        change.op === "rename_type"
    );
}

function isRecordChange(change: ProposedChange): change is RecordChange {
    return (
        change.op === "merge_records" ||
        change.op === "not_duplicates" ||
        change.op === "update_record" ||
        change.op === "reject_record" ||
        isPersonChange(change)
    );
}

/** Where a change stands. */
export type ChangeState = "open" | "applied" | "declined" | "stale";

/**
 * Why a change was not made: what it names or (of a rejection) the
 * Organization's facts changed since it was proposed, it conflicts with
 * the Almanac as it is now (a name taken, a type gone), or a restore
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
    /** Of an applied merge of relations, the one the facts now use; of something made, its key or id. */
    into?: string;
    /** The client through which the person's agent passed on their decision; absent when they decided in the app. */
    via?: string;
}

/** Most types on a side of a new relation: every type of 10 relations of 20. */
const MAX_TARGET_TYPES = MAX_MERGE_SOURCES * 20;

/** Most facts a merge of records chooses, one per relation that keeps one value. */
export const MAX_KEPT_FACTS = 50;

/** Most facts one change deletes. */
export const MAX_DELETED_FACTS = 50;

/** Most of the owner's facts a person or thing to delete may have: one with more is no mistake. */
export const MAX_REJECTED_FACTS = 500;

const kindSchema = z.enum(["person", "entity"]);
const keySchema = z.string().min(1).max(100);
const labelSchema = z.string().max(MAX_TYPE_LABEL_LENGTH);
const timeSchema = z.string().datetime();
const reasonSchema = z.string().max(MAX_CHANGE_REASON);

const refSchema = z.object({ kind: kindSchema, id: keySchema });
/** The text of a fact about someone erased since is empty. */
const valueSchema = z.union([
    z.object({ text: z.string().max(MAX_FACT_LITERAL_LENGTH) }),
    refSchema,
]);

/** What a new or reshaped relation relates; no object types for one to text. */
const shapeSchema = {
    subjectTypes: z.array(keySchema).min(1).max(MAX_TARGET_TYPES),
    objectTypes: z.array(keySchema).max(MAX_TARGET_TYPES),
    cardinality: z.enum(["one", "many"]),
};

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
    z.object({
        op: z.literal("merge_types"),
        from: z.array(keySchema).min(1).max(MAX_MERGE_SOURCES),
        into: keySchema,
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("keep_type"),
        type: keySchema,
        reason: reasonSchema.nullable(),
    }),
    z.object({
        op: z.literal("rename_type"),
        type: keySchema,
        label: labelSchema,
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("merge_records"),
        kind: kindSchema,
        from: z.array(keySchema).min(1).max(MAX_MERGE_SOURCES),
        into: keySchema,
        nameFrom: keySchema.nullable(),
        keepFacts: z.array(keySchema).max(MAX_KEPT_FACTS),
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("not_duplicates"),
        kind: kindSchema,
        records: z.array(keySchema).length(2),
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("update_record"),
        kind: kindSchema,
        record: keySchema,
        name: z.string().max(MAX_ALMANAC_NAME_LENGTH).optional(),
        description: z
            .string()
            .max(MAX_ENTITY_DESCRIPTION_LENGTH)
            .nullable()
            .optional(),
        type: keySchema.optional(),
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("reject_record"),
        kind: z.literal("entity"),
        record: keySchema,
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("delete_person"),
        kind: z.literal("person"),
        record: keySchema,
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("person_to_thing"),
        kind: z.literal("person"),
        record: keySchema,
        type: keySchema,
        dropFacts: z.array(keySchema).max(MAX_DELETED_FACTS),
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("set_email"),
        kind: z.literal("person"),
        record: keySchema,
        // Not checked as an address: erasing the person empties it.
        email: z.string().max(MAX_PERSON_EMAIL).nullable(),
        reason: reasonSchema,
    }),
    z.object({
        op: z.enum(["add_name", "remove_name"]),
        target: refSchema,
        name: z.string().max(MAX_ALIAS_LENGTH),
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("revert_correction"),
        correction: keySchema,
        target: refSchema.optional(),
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("add_fact"),
        subject: refSchema,
        relation: keySchema,
        object: valueSchema,
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("replace_fact"),
        fact: keySchema,
        subject: refSchema.optional(),
        relation: keySchema.optional(),
        object: valueSchema,
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("delete_facts"),
        facts: z.array(keySchema).min(1).max(MAX_DELETED_FACTS),
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("settle_conflict"),
        problem: z.string().min(1).max(128),
        keep: keySchema,
        records: z.array(refSchema).optional(),
        relation: keySchema.optional(),
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("decide_suggestion"),
        suggestion: keySchema,
        decision: z.discriminatedUnion("action", [
            z.object({ action: z.literal("decline") }),
            z.object({ action: z.literal("map"), relation: keySchema }),
            z.object({
                action: z.literal("create"),
                label: labelSchema,
                subjectTypes: z.array(keySchema).min(1).max(MAX_TARGET_TYPES),
                objectTypes: z.array(keySchema).max(MAX_TARGET_TYPES),
                cardinality: z.enum(["one", "many"]),
            }),
        ]),
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("create_relation"),
        label: labelSchema,
        ...shapeSchema,
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("create_type"),
        label: labelSchema,
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("create_thing"),
        type: keySchema,
        name: z.string().max(MAX_ALMANAC_NAME_LENGTH),
        description: z.string().max(MAX_ENTITY_DESCRIPTION_LENGTH).nullable(),
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("reshape_relation"),
        relation: keySchema,
        ...shapeSchema,
        dropFacts: z.array(keySchema).max(MAX_DELETED_FACTS),
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("allow_rejected"),
        rejected: keySchema,
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("undo_share_additions"),
        share: keySchema,
        additions: z
            .array(keySchema)
            .min(1)
            .max(MAX_UNDONE_ADDITIONS)
            .nullable(),
        reason: reasonSchema,
    }),
]);

/** Most people and things a stored change says it is about: both sides of every fact a share added, and its records. */
const MAX_ABOUT = MAX_UNDONE_ADDITIONS * 3;

const storedChangeSchema = z.object({
    change: changeSchema,
    /** The names of relations and types when proposed, and of a thing once it is rejected or a rejected name to allow, by key: history outlives them. Never those of other records. */
    labels: z.record(
        keySchema,
        z
            .string()
            .max(Math.max(MAX_TYPE_LABEL_LENGTH, MAX_ALMANAC_NAME_LENGTH)),
    ),
    /** What the Organization had of each when proposed: facts of a relation or record, things of a type. */
    orgFacts: z.record(keySchema, z.number().int().min(0)),
    /** The state it was proposed on (`changeFingerprint`). */
    fingerprint: z.string().max(128),
    /**
     * Of a deleted person or thing, the owner's facts it had. Beside the
     * fingerprint, since another change of the proposal may delete some of
     * them first; only a fact added since makes the deletion stale.
     */
    factIds: z.array(keySchema).max(MAX_REJECTED_FACTS).optional(),
    /**
     * The people and things the facts a change deletes or replaces are about:
     * facts are named by id, and gone once deleted, but
     * erasing a person must still find the change.
     */
    about: z.array(keySchema).max(MAX_ABOUT).optional(),
});

/** Longest client id kept. */
const MAX_CLIENT_ID = 200;

const outcomeSchema = z.object({
    state: z.enum(["applied", "declined", "stale"]),
    at: timeSchema,
    by: z.string().max(100).nullable(),
    reason: z.enum(["changed", "conflict", "restored"]).optional(),
    into: keySchema.optional(),
    via: z.string().max(MAX_CLIENT_ID).optional(),
});

/** The format of `changes`. A new operation keeps it: what is stored stays readable. */
const FORMAT_VERSION = 1;

function isKnownOp(op: string): boolean {
    return (CHANGE_OPS as readonly string[]).includes(op);
}

/**
 * A change of an operation this version does not know, stored by a newer one
 * before the instance went back. Kept exactly as it is; it can only be
 * declined.
 */
const unknownChangeSchema = z.looseObject({
    change: z.looseObject({
        op: z.string().refine((op) => !isKnownOp(op)),
    }),
});

const readChangeSchema = z.union([storedChangeSchema, unknownChangeSchema]);

const storedChangesSchema = z.object({
    version: z.literal(FORMAT_VERSION),
    changes: z.array(readChangeSchema).min(1).max(MAX_PROPOSAL_CHANGES),
});

const storedOutcomesSchema = z.object({
    version: z.literal(FORMAT_VERSION),
    outcomes: z.array(outcomeSchema.nullable()).max(MAX_PROPOSAL_CHANGES),
});

type StoredChange = z.infer<typeof storedChangeSchema>;
type UnknownChange = z.infer<typeof unknownChangeSchema>;
type ReadChange = StoredChange | UnknownChange;

function isKnown(stored: ReadChange): stored is StoredChange {
    return isKnownOp(stored.change.op);
}

function readChanges(value: unknown): ReadChange[] {
    const parsed = storedChangesSchema.safeParse(decryptJsonField(value));
    if (!parsed.success) {
        throw new Error("An Almanac change proposal could not be read");
    }
    return parsed.data.changes;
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
function storedChanges(changes: readonly ReadChange[]) {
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

/**
 * What a change changes, and what it merges into: relation keys, type keys
 * or record ids, by its operation. Changes to statements claim theirs apart
 * (`StatementReach`).
 */
function keysOf(change: ProposedChange): {
    subjects: string[];
    target: string | null;
} {
    if (isStatementChange(change) || isCreation(change)) {
        return { subjects: [], target: null };
    }
    switch (change.op) {
        case "merge_relations":
            return {
                subjects: change.from,
                target: typeof change.into === "string" ? change.into : null,
            };
        case "merge_types":
        case "merge_records":
            return { subjects: change.from, target: change.into };
        case "keep_type":
        case "rename_type":
            return { subjects: [change.type], target: null };
        case "not_duplicates":
            return { subjects: change.records, target: null };
        case "update_record":
        case "reject_record":
        case "delete_person":
        case "person_to_thing":
        case "set_email":
            return { subjects: [change.record], target: null };
        case "allow_rejected":
            return { subjects: [change.rejected], target: null };
        case "undo_share_additions":
            return { subjects: [change.share], target: null };
        default:
            return { subjects: [change.relation], target: null };
    }
}

function allKeysOf(change: ProposedChange): string[] {
    const { subjects, target } = keysOf(change);
    return target ? [...subjects, target] : subjects;
}

/** Every relation a change names: those it changes and the one it merges into. */
function relationKeysOf(change: ProposedChange): string[] {
    return namespaceOf(change) === "relation" ? allKeysOf(change) : [];
}

/** Every type of thing a change names. */
function typeKeysOf(change: ProposedChange): string[] {
    if (isTypeChange(change)) return allKeysOf(change);
    if (isCreation(change)) return typesOfCreation(change);
    if (change.op === "reshape_relation") {
        return [...change.subjectTypes, ...change.objectTypes];
    }
    if (change.op === "update_record" && change.type) return [change.type];
    return change.op === "person_to_thing" ? [change.type] : [];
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

/** The core relations and the owner's among `keys`, active, by key. */
async function relationsOf(
    executor: Executor,
    ownerId: string,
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
                    eq(knowledgeRelationTypes.userId, ownerId),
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

/** The owner's current facts of each relation among `keys`. */
async function factCountsOf(
    executor: Executor,
    ownerId: string,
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
                eq(knowledgeFacts.userId, ownerId),
                inArray(knowledgeFacts.relationKey, [...new Set(keys)]),
                isNull(knowledgeFacts.replacedByFactId),
            ),
        )
        .groupBy(knowledgeFacts.relationKey);
    return new Map(rows.map((row) => [row.key, row.count]));
}

/** Whether things merged into one would state several values of a relation that keeps one. */
async function thingsClash(
    executor: Executor,
    ownerId: string,
    ids: string[],
): Promise<boolean> {
    try {
        return (
            (await recordClashes(executor, ownerId, "entity", ids)).length > 0
        );
    } catch (error) {
        // Too many facts to compare: a curator merges these by hand.
        if (error instanceof AppError) return true;
        throw error;
    }
}

/**
 * The names of the types a change acts on, and of a merge the Organization's
 * things it joins, for its fingerprint.
 */
async function typeChangeState(
    executor: Executor,
    ownerId: string,
    change: TypeChange,
): Promise<unknown> {
    const keys = [...new Set(typeKeysOf(change))].sort();
    const types = await entityTypesOf(executor, ownerId, keys);
    const state = keys.map((key) => {
        const row = types.get(key);
        return row ? [key, row.layer, row.labelHmac] : [key, null];
    });
    if (change.op !== "merge_types") return { state };
    const joined = await thingsJoinedByTypes(executor, ownerId, keys);
    const clashing: string[][] = [];
    for (const ids of joined) {
        if (await thingsClash(executor, ownerId, ids)) clashing.push(ids);
    }
    return { state, joined, clashing };
}

function stateDigest(state: unknown): string {
    return createHash("sha256").update(JSON.stringify(state)).digest("hex");
}

/**
 * The state a change acts on, as one digest: the name of every type it
 * names, what `recordChangeState` reads of records, or the name and shape of
 * every relation it names, or what `statementState` reads of facts, and of a rejection the owner's facts it would
 * delete, or what `personChangeState` reads of a person (their ids, so one fact swapped for another counts as a change).
 * Applying compares it with the one taken when proposing.
 */
async function changeFingerprint(
    executor: Tx | typeof db,
    ownerId: string,
    change: ProposedChange,
): Promise<string> {
    if (namespaceOf(change) !== "relation") {
        let state: unknown;
        if (isCreation(change)) {
            state = await creationState(executor, ownerId, change);
        } else if (isOrganizationChange(change)) {
            state = await organizationChangeState(executor, ownerId, change);
        } else if (isStatementChange(change)) {
            state = await statementState(executor, ownerId, change);
        } else if (isPersonChange(change)) {
            state = await personChangeState(executor, ownerId, change);
        } else if (isRecordChange(change)) {
            state = await recordChangeState(executor, ownerId, change);
        } else if (isTypeChange(change)) {
            state = await typeChangeState(executor, ownerId, change);
        }
        return stateDigest(state);
    }
    const keys = [...new Set(relationKeysOf(change))];
    const relations = await relationsOf(executor, ownerId, keys);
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
                              eq(knowledgeFacts.userId, ownerId),
                              eq(knowledgeFacts.relationKey, change.relation),
                          ),
                      )
                      .orderBy(asc(knowledgeFacts.id))
              ).map((row) => row.id)
            : [];
    const effect =
        change.op === "reshape_relation"
            ? { effect: await reshapeEffect(executor, ownerId, change) }
            : {};
    return stateDigest({ state, facts, ...effect });
}

/** Why a proposal, or one of its changes, cannot be stored. */
export type ProposalIssueReason =
    | "unknown_relation"
    | "repeated"
    | "target_changed"
    | MergeRefusal
    | "unknown_type"
    | "unknown_record"
    | StatementIssue["reason"]
    | ReshapeIssue["reason"]
    | OrganizationIssue["reason"]
    | "label_invalid"
    | "label_taken"
    | "clash"
    | "does_not_fit"
    | "nothing_changes"
    | "refused"
    | "not_offered"
    | "too_many_open";

/** One problem of a proposal, by change index where it is one change's. */
export interface ProposalIssue {
    change?: number;
    reason: ProposalIssueReason;
    relation?: string;
    type?: string;
    record?: string;
    fact?: string;
    /** Of a clash, the facts to choose from, or those that do not fit; no value where the caller cannot open its source. */
    facts?: { id: string; value: string | null }[];
    /** Of a clash between things a merge of types joins, those things. */
    records?: string[];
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
 * What a change to types or records would be refused for if it were applied
 * now, found by applying it and rolling back, so proposing and applying
 * cannot disagree, or the fingerprint of the state it was tried on.
 */
async function tryChange(
    ownerId: string,
    actorId: string,
    change: ProposedChange,
): Promise<AppError | string> {
    let fingerprint = "";
    const rollback = new Error("Nothing changes when proposing");
    try {
        await db.transaction(async (tx) => {
            await lockOrgPeople(tx);
            await lockTypes(tx, ownerId, typeKeysOf(change));
            fingerprint = await changeFingerprint(tx, ownerId, change);
            await applyChangeInTx(tx, ownerId, actorId, change);
            throw rollback;
        });
    } catch (error) {
        if (error instanceof AppError) return error;
        if (error !== rollback) throw error;
    }
    return fingerprint;
}

/**
 * Check a change to types or records: what it names is the owner's,
 * a merge says which fact stays wherever records disagree, and applying it
 * now would not be refused. Its problems, or its fingerprint.
 */
async function checkTypeOrRecordChange(
    ownerId: string,
    actorId: string,
    index: number,
    change: TypeChange | RecordChange,
    types: ReadonlyMap<string, AlmanacType>,
    records: ReadonlyMap<string, AlmanacRecord>,
    /** The facts other changes of the proposal delete by rejecting things. */
    rejectedFacts: ReadonlySet<string>,
): Promise<ProposalIssue[] | string> {
    const issues: ProposalIssue[] = [];
    if (isTypeChange(change)) {
        for (const key of change.op === "merge_types"
            ? change.from
            : [change.type]) {
            if (types.get(key)?.layer !== "org") {
                issues.push({
                    change: index,
                    reason: "unknown_type",
                    type: key,
                    message:
                        "Not one of this Almanac's own types of thing; built-in types do not change",
                });
            }
        }
    } else {
        for (const id of recordIdsOf(change)) {
            const record = records.get(id);
            if (!record?.live || record.kind !== change.kind) {
                issues.push({
                    change: index,
                    reason: "unknown_record",
                    record: id,
                    message:
                        change.kind === "person"
                            ? "Not one of this Almanac's own people"
                            : "Not one of this Almanac's own things",
                });
            }
        }
    }
    let newType: string | undefined;
    if (change.op === "merge_types") newType = change.into;
    else if (change.op === "update_record") newType = change.type;
    if (newType && (newType === "person" || !types.has(newType))) {
        issues.push({
            change: index,
            reason: "unknown_type",
            type: newType,
            message: "Not a type of thing this Almanac knows",
        });
    }
    if (change.op === "update_record") {
        const record = records.get(change.record);
        const thingOnly =
            change.description !== undefined || change.type !== undefined;
        if (change.kind === "person" && thingOnly) {
            issues.push({
                change: index,
                reason: "refused",
                record: change.record,
                message: "Only a person's name can be changed",
            });
        } else if (
            record &&
            (change.name === undefined || change.name === record.name) &&
            (change.type === undefined || change.type === record.typeKey) &&
            (change.description === undefined ||
                (change.description || null) === record.description)
        ) {
            issues.push({
                change: index,
                reason: "nothing_changes",
                record: change.record,
                message: "The record reads this way already",
            });
        }
    }
    if (
        change.op === "merge_records" &&
        change.nameFrom &&
        !recordIdsOf(change).includes(change.nameFrom)
    ) {
        issues.push({
            change: index,
            reason: "unknown_record",
            record: change.nameFrom,
            message: "The name comes from one of the records merged",
        });
    }
    if (issues.length > 0) return issues;
    if (isPersonChange(change)) {
        return checkPersonChange(ownerId, actorId, index, change);
    }

    if (change.op === "merge_records") {
        const ids = recordIdsOf(change);
        let clashes: RecordClash[];
        try {
            clashes = await recordClashes(db, ownerId, change.kind, ids);
        } catch (error) {
            if (!(error instanceof AppError)) throw error;
            return [
                { change: index, reason: "refused", message: error.message },
            ];
        }
        const readable = await readableOwnedFacts(
            actorId,
            ownerId,
            clashes.flatMap((clash) => clash.factIds),
        );
        const kept = new Set(change.keepFacts);
        for (const clash of clashes) {
            if (clash.factIds.some((id) => rejectedFacts.has(id))) {
                issues.push({
                    change: index,
                    reason: "target_changed",
                    relation: clash.relation,
                    message:
                        "Another change rejects a thing the records disagree on; propose the merge once that is decided",
                });
            }
            const chosen = clash.factIds.filter((id) => kept.delete(id));
            if (chosen.length !== 1) {
                issues.push({
                    change: index,
                    reason: "clash",
                    relation: clash.relation,
                    facts: clash.factIds.map((id) => ({
                        id,
                        value: readable.get(id)?.object.text ?? null,
                    })),
                    message:
                        "This relation keeps one value and the records state several; choose the one fact that stays",
                });
            }
        }
        if (kept.size > 0) {
            issues.push({
                change: index,
                reason: "refused",
                message: `These facts do not clash, so none is chosen: ${[...kept].join(", ")}`,
            });
        }
        if (issues.length > 0) return issues;
    }
    if (change.op === "merge_types") {
        for (const ids of await thingsJoinedByTypes(
            db,
            ownerId,
            typeKeysOf(change),
        )) {
            if (!(await thingsClash(db, ownerId, ids))) continue;
            issues.push({
                change: index,
                reason: "clash",
                records: ids,
                message:
                    "The merge would join these things of one name, and they disagree; merge them with merge_records first",
            });
        }
        if (issues.length > 0) return issues;
    }
    const refusal = await tryChange(ownerId, actorId, change);
    if (typeof refusal === "string") return refusal;
    const details = (refusal.details ?? {}) as { relationKey?: unknown };
    return [
        {
            change: index,
            reason: "refused",
            ...(typeof details.relationKey === "string"
                ? { relation: details.relationKey }
                : {}),
            message: refusal.message,
        },
    ];
}

/**
 * Check a change to a person, whose record was found: its problems, or its
 * fingerprint. Facts it deletes must be ones the author may read.
 */
async function checkPersonChange(
    ownerId: string,
    actorId: string,
    index: number,
    change: PersonChange,
): Promise<ProposalIssue[] | string> {
    const found = await personChangeIssues(db, ownerId, change);
    const dropped = change.op === "person_to_thing" ? change.dropFacts : [];
    const readable = await readableOwnedFacts(actorId, ownerId, [
        ...dropped,
        ...found.flatMap((issue) => issue.factIds ?? []),
    ]);
    const issues = found.map((issue) => issueWithFacts(index, issue, readable));
    if (issues.length > 0) return issues;
    const hidden = hiddenFactIssue(index, dropped, readable);
    if (hidden) return [hidden];
    return changeFingerprint(db, ownerId, change);
}

/** An issue naming facts by id, with what they state where the author may read it. */
function issueWithFacts(
    index: number,
    {
        factIds,
        ...issue
    }: Omit<ProposalIssue, "change" | "facts"> & { factIds?: string[] },
    readable: ReadonlyMap<string, RelationPageFact>,
): ProposalIssue {
    return {
        change: index,
        ...issue,
        ...(factIds
            ? {
                  facts: factIds.map((id) => {
                      const fact = readable.get(id);
                      return {
                          id,
                          value: fact
                              ? `${fact.subject.text}: ${fact.relation.label}: ${fact.object.text}`
                              : null,
                      };
                  }),
              }
            : {}),
    };
}

/** The issue of a change deleting a fact its author may not read. */
function hiddenFactIssue(
    index: number,
    dropped: readonly string[],
    readable: ReadonlyMap<string, RelationPageFact>,
): ProposalIssue | null {
    const hidden = dropped.find((id) => !readable.has(id));
    return hidden
        ? {
              change: index,
              reason: "refused",
              fact: hidden,
              message:
                  "The person cannot open where this fact comes from, so they cannot decide about it",
          }
        : null;
}

/** Check a new shape of one of the owner's relations: its problems, or its fingerprint. */
async function checkReshape(
    ownerId: string,
    actorId: string,
    index: number,
    change: ReshapeChange,
    relation: RelationRow,
    types: ReadonlyMap<string, AlmanacType>,
): Promise<ProposalIssue[] | string> {
    const found = await reshapeIssues(
        db,
        ownerId,
        change,
        relation,
        new Set(types.keys()),
    );
    const readable = await readableOwnedFacts(actorId, ownerId, [
        ...change.dropFacts,
        ...found.flatMap((issue) => issue.factIds ?? []),
    ]);
    if (found.length > 0) {
        return found.map((issue) => issueWithFacts(index, issue, readable));
    }
    const hidden = hiddenFactIssue(index, change.dropFacts, readable);
    return hidden ? [hidden] : changeFingerprint(db, ownerId, change);
}

/** Check something new against the types there are, then by making it and rolling back: its problems, or its fingerprint. */
async function checkCreation(
    ownerId: string,
    actorId: string,
    index: number,
    change: CreationChange,
    types: ReadonlyMap<string, AlmanacType>,
): Promise<ProposalIssue[] | string> {
    const unknown = typesOfCreation(change).filter(
        (key) =>
            !types.has(key) ||
            (change.op === "create_thing" && key === "person"),
    );
    if (unknown.length > 0) {
        return [...new Set(unknown)].map((type) => ({
            change: index,
            reason: "unknown_type",
            type,
            message:
                "Not a type of thing this Almanac knows; one the proposal makes can be used once it is applied",
        }));
    }
    const tried = await tryChange(ownerId, actorId, change);
    if (typeof tried === "string") return tried;
    const details = (tried.details ?? {}) as { existingId?: unknown };
    return [
        typeof details.existingId === "string"
            ? {
                  change: index,
                  reason: "label_taken",
                  record: details.existingId,
                  message: tried.message,
              }
            : { change: index, reason: "refused", message: tried.message },
    ];
}

/** Two new names of types that are the same name. */
function clashesBetweenTypeChanges(
    changes: readonly ProposedChange[],
): ProposalIssue[] {
    const issues: ProposalIssue[] = [];
    const names = new Set<string>();
    for (const [index, change] of changes.entries()) {
        if (change.op !== "rename_type" && change.op !== "create_type") {
            continue;
        }
        const name = typeLabelHmac(
            "entity",
            change.label.trim().replace(/\s+/g, " "),
        );
        if (names.has(name)) {
            issues.push({
                change: index,
                reason: "label_taken",
                ...(change.op === "rename_type" ? { type: change.type } : {}),
                message: "Another change gives this name",
            });
        }
        names.add(name);
    }
    return issues;
}

/**
 * Changes to things that would not survive another change of the proposal:
 * a thing of a type it merges, or two things given one name and type. The
 * facts a rejection deletes are looked at in `clashesWithRejections`.
 */
function clashesBetweenRecordChanges(
    changes: readonly ProposedChange[],
    records: ReadonlyMap<string, AlmanacRecord>,
): ProposalIssue[] {
    const issues: ProposalIssue[] = [];
    const mergedTypes = new Set(
        changes.flatMap((change) =>
            change.op === "merge_types" ? [...change.from, change.into] : [],
        ),
    );
    const names = new Set<string>();
    const emails = new Set<string>();
    for (const [index, change] of changes.entries()) {
        if (isCreation(change) || change.op === "reshape_relation") {
            const type = typeKeysOf(change).find((key) => mergedTypes.has(key));
            if (type) {
                issues.push({
                    change: index,
                    reason: "target_changed",
                    type,
                    message:
                        "Another change merges this type of thing; propose what uses it once that is decided",
                });
            }
        }
        if (change.op === "create_thing") {
            const key = `${change.type}:${entityNameHmac(change.name)}`;
            if (names.has(key)) {
                issues.push({
                    change: index,
                    reason: "label_taken",
                    message:
                        "Another change gives a thing of this type this name",
                });
            }
            names.add(key);
        }
        if (!isRecordChange(change)) continue;
        if (change.op === "set_email" && change.email) {
            const email = change.email.trim().toLowerCase();
            if (emails.has(email)) {
                issues.push({
                    change: index,
                    reason: "label_taken",
                    record: change.record,
                    message: "Another change gives someone this e-mail",
                });
            }
            emails.add(email);
        }
        const becomes = change.op === "person_to_thing";
        if (change.kind !== "entity" && !becomes) continue;
        const newType =
            change.op === "update_record" || becomes ? change.type : undefined;
        const type = [
            ...recordIdsOf(change).map((id) => records.get(id)?.typeKey),
            newType,
        ].find((key) => key && mergedTypes.has(key));
        if (type) {
            issues.push({
                change: index,
                reason: "target_changed",
                type,
                message:
                    "Another change merges this type of thing; propose the changes to its things once that is decided",
            });
        }
        if (change.op === "not_duplicates" || change.op === "reject_record") {
            continue;
        }
        const survivor = records.get(
            change.op === "merge_records" ? change.into : change.record,
        );
        let name = survivor?.name;
        if (change.op === "merge_records") {
            name = records.get(change.nameFrom ?? change.into)?.name;
        } else if (change.op === "update_record" && change.name) {
            name = change.name;
        }
        if (!survivor || !name) continue;
        const key = `${newType ?? survivor.typeKey}:${entityNameHmac(name)}`;
        if (names.has(key)) {
            issues.push({
                change: index,
                reason: "label_taken",
                record: survivor.id,
                message: "Another change gives a thing of this type this name",
            });
        }
        names.add(key);
    }
    return issues;
}

/**
 * Deletions of people and things that cannot be decided as proposed: one with too many
 * facts, one deleting facts of a relation the proposal deletes too, which
 * would make that deletion out of date, or one of a name the proposal gives
 * to another thing.
 */
function clashesWithRejections(
    changes: readonly ProposedChange[],
    facts: Awaited<ReturnType<typeof factsNamingRecords>>,
    records: ReadonlyMap<string, AlmanacRecord>,
    merged: Awaited<ReturnType<typeof thingsMergedInto>>,
): ProposalIssue[] {
    const issues: ProposalIssue[] = [];
    const rejectedRelations = new Set(
        changes.flatMap((change) =>
            change.op === "reject_relation" ? [change.relation] : [],
        ),
    );
    for (const [index, change] of changes.entries()) {
        if (change.op !== "reject_record" && change.op !== "delete_person") {
            continue;
        }
        const own = facts.filter((fact) =>
            fact.records.includes(change.record),
        );
        if (own.length > MAX_REJECTED_FACTS) {
            issues.push({
                change: index,
                reason: "refused",
                record: change.record,
                message: `There are more than ${MAX_REJECTED_FACTS} facts about this record; such a one is deleted on its page`,
            });
        }
        const names = new Set(
            [
                records.get(change.record)?.name ?? "",
                ...(merged.get(change.record) ?? []).map(({ name }) => name),
            ].map(entityNameHmac),
        );
        const given = changes.findIndex(
            (other) =>
                change.op === "reject_record" &&
                ((other.op === "update_record" &&
                    other.kind === "entity" &&
                    other.name !== undefined &&
                    names.has(entityNameHmac(other.name))) ||
                    (other.op === "create_thing" &&
                        names.has(entityNameHmac(other.name))) ||
                    (other.op === "person_to_thing" &&
                        names.has(
                            entityNameHmac(
                                records.get(other.record)?.name ?? "",
                            ),
                        ))),
        );
        if (given >= 0) {
            issues.push({
                change: given,
                reason: "target_changed",
                record: change.record,
                message: "Another change rejects things of this name for good",
            });
        }
        const relation = own.find((fact) =>
            rejectedRelations.has(fact.relationKey),
        )?.relationKey;
        if (relation) {
            issues.push({
                change: index,
                reason: "target_changed",
                record: change.record,
                relation,
                message:
                    "Another change deletes a relation this record has facts of; propose deleting the record once that is decided",
            });
        }
    }
    return issues;
}

/** The people and things `changes` delete. */
function recordsDeletedBy(changes: readonly ProposedChange[]): string[] {
    return changes.flatMap((change) =>
        change.op === "reject_record" || change.op === "delete_person"
            ? [change.record]
            : [],
    );
}

/** The rejections `changes` lift. */
function rejectionsOf(changes: readonly ProposedChange[]): string[] {
    return changes.flatMap((change) =>
        change.op === "allow_rejected" ? [change.rejected] : [],
    );
}

/** Whether one of `changes` merges the record `id` into another, deletes it or makes it something else. */
function goesAway(changes: readonly ProposedChange[], id: string): boolean {
    return changes.some(
        (change) =>
            (change.op === "merge_records" && change.from.includes(id)) ||
            ((change.op === "reject_record" ||
                change.op === "delete_person" ||
                change.op === "person_to_thing") &&
                change.record === id),
    );
}

/** Keys of one proposal's changes, apart by what they name. */
function namespaceOf(change: ProposedChange): string {
    if (isRecordChange(change)) return "record";
    if (isStatementChange(change)) return "statement";
    if (isCreation(change)) return "creation";
    if (change.op === "allow_rejected") return "rejected";
    if (change.op === "undo_share_additions") return "share";
    return isTypeChange(change) ? "type" : "relation";
}

/** The changes to statements of a proposal as they would be stored, by index. */
async function prepareStatements(
    ownerId: string,
    actorId: string,
    changes: readonly ProposedChange[],
): Promise<Map<number, PreparedStatement>> {
    const statements = changes.flatMap((change, index) =>
        isStatementChange(change) ? [{ index, change }] : [],
    );
    const has = (op: StatementChange["op"]) =>
        statements.some(({ change }) => change.op === op);
    const [readable, problems, phrases] = await Promise.all([
        readableOwnedFacts(
            actorId,
            ownerId,
            statements.flatMap(({ change }) => {
                if (change.op === "delete_facts") return change.facts;
                return change.op === "replace_fact" ? [change.fact] : [];
            }),
        ),
        has("settle_conflict") ? openCareProblems(actorId) : [],
        has("decide_suggestion") ? readVocabularyProposalInbox(db) : [],
    ]);
    const known = {
        actorId,
        readable: new Set(readable.keys()),
        problems,
        phrases: new Set(
            phrases
                .filter(({ status }) => status === "open")
                .map(({ id }) => id),
        ),
    };
    const prepared = new Map<number, PreparedStatement>();
    for (const { index, change } of statements) {
        prepared.set(index, await prepareStatement(db, ownerId, change, known));
    }
    return prepared;
}

/**
 * Changes to statements that another change of the proposal would undo or
 * make out of date: two about one fact, value, conflict or suggestion, or
 * one about a record or relation the proposal merges or deletes.
 */
function clashesWithStatements(
    changes: readonly ProposedChange[],
    statements: ReadonlyMap<number, PreparedStatement>,
): ProposalIssue[] {
    const records = new Set(
        changes.flatMap((change) => {
            if (
                change.op === "reject_record" ||
                change.op === "delete_person" ||
                change.op === "person_to_thing"
            ) {
                return [change.record];
            }
            return change.op === "merge_records"
                ? [...change.from, change.into]
                : [];
        }),
    );
    const relations = new Set(
        changes.flatMap((change) =>
            change.op === "merge_relations" ||
            change.op === "reject_relation" ||
            change.op === "reshape_relation"
                ? relationKeysOf(change)
                : [],
        ),
    );
    const types = new Set(
        changes.flatMap((change) =>
            change.op === "merge_types" ? change.from : [],
        ),
    );
    const issues: ProposalIssue[] = [];
    const claimed = new Set<string>();
    const voided = new Set(
        [...statements.values()].flatMap((prepared) =>
            "issues" in prepared ? [] : (prepared.reach.voids ?? []),
        ),
    );
    for (const [index, prepared] of statements) {
        if ("issues" in prepared) continue;
        const { reach } = prepared;
        if (
            reach.claims.some(
                (claim) => claimed.has(claim) || voided.has(claim),
            )
        ) {
            issues.push({
                change: index,
                reason: "repeated",
                message:
                    "Another change is about the same fact, name, conflict or suggestion, or about another value of a relation that keeps one",
            });
        }
        for (const claim of reach.claims) claimed.add(claim);
        const record = reach.records.find((id) => records.has(id));
        const relation = reach.relations.find((key) => relations.has(key));
        const type = reach.types?.find((key) => types.has(key));
        if (record || relation || type) {
            issues.push({
                change: index,
                reason: "target_changed",
                ...(record ? { record } : {}),
                ...(relation ? { relation } : {}),
                ...(type ? { type } : {}),
                message:
                    "Another change merges, reshapes or deletes what this one is about; propose it once that is decided",
            });
        }
    }
    return issues;
}

/**
 * Taking back what a share added is refused beside any other change to the
 * same people and things: whichever is applied first would make the other
 * out of date. `about` has the records each undo concerns.
 */
function clashesWithUndo(
    changes: readonly ProposedChange[],
    statements: ReadonlyMap<number, PreparedStatement>,
    about: ReadonlyMap<number, readonly string[]>,
): ProposalIssue[] {
    const recordsBeside = (index: number): readonly string[] => {
        const change = changes[index];
        const undone = about.get(index);
        if (!change || undone) return undone ?? [];
        if (isRecordChange(change)) return recordIdsOf(change);
        const prepared = statements.get(index);
        return prepared && "reach" in prepared ? prepared.reach.records : [];
    };
    return [...about].flatMap(([index, own]) => {
        const records = new Set(own);
        const record = changes
            .flatMap((_, other) =>
                other === index ? [] : recordsBeside(other),
            )
            .find((id) => records.has(id));
        return record
            ? [
                  {
                      change: index,
                      reason: "target_changed" as const,
                      record,
                      message:
                          "Another change is about something this share added; propose one of them once the other is decided",
                  },
              ]
            : [];
    });
}

/**
 * Check a proposal against the Almanac as it is: every relation, type or
 * record it changes is the owner's, none is named
 * twice, one merged into is not also changed, a merge loses nothing
 * (`mergeRefusal`), and new names are valid and free. Returns the changes
 * as stored, with their names, the owner's counts and fingerprints.
 */
async function checkProposal(
    ownerId: string,
    actorId: string,
    changes: readonly ProposedChange[],
): Promise<StoredChange[]> {
    const issues: ProposalIssue[] = [];
    // A pair kept apart changes neither record, so it claims none.
    const named = new Set<string>();
    const mergedInto = new Set<string>();
    const issueOn = (
        index: number,
        change: ProposedChange,
        key: string,
        reason: "repeated" | "target_changed",
        message: string,
    ) =>
        issues.push({
            change: index,
            reason,
            [namespaceOf(change)]: key,
            message,
        });
    for (const [index, change] of changes.entries()) {
        if (change.op === "not_duplicates") continue;
        for (const key of keysOf(change).subjects) {
            const name = `${namespaceOf(change)}:${key}`;
            if (named.has(name)) {
                issueOn(
                    index,
                    change,
                    key,
                    "repeated",
                    "Each relation, type or record may be changed by one change only",
                );
            }
            named.add(name);
        }
    }
    for (const [index, change] of changes.entries()) {
        const space = namespaceOf(change);
        const { subjects, target } = keysOf(change);
        if (change.op === "not_duplicates") {
            for (const key of subjects) {
                if (!goesAway(changes, key)) continue;
                issueOn(
                    index,
                    change,
                    key,
                    "target_changed",
                    "A record this proposal merges away or rejects cannot be kept apart from another",
                );
            }
            continue;
        }
        if (!target) continue;
        if (named.has(`${space}:${target}`)) {
            issueOn(
                index,
                change,
                target,
                "target_changed",
                "What others are merged into may not also be changed",
            );
        }
        // The first merge would change what the second was proposed on.
        if (mergedInto.has(`${space}:${target}`)) {
            issueOn(
                index,
                change,
                target,
                "repeated",
                "Merge everything that goes into a record or type with one change",
            );
        }
        if (space !== "relation") mergedInto.add(`${space}:${target}`);
    }

    issues.push(...clashesBetweenTypeChanges(changes));

    const statements = await prepareStatements(ownerId, actorId, changes);
    issues.push(...clashesWithStatements(changes, statements));
    const undone = new Map<number, { count: number; records: string[] }>();
    for (const [index, change] of changes.entries()) {
        if (change.op !== "undo_share_additions") continue;
        const preview = await previewShareUndo(
            db,
            ownerId,
            change.share,
            change.additions,
        );
        if (!preview) continue;
        undone.set(index, {
            count: preview.removed.length,
            records: await recordsOfUndo(db, preview),
        });
    }
    issues.push(
        ...clashesWithUndo(
            changes,
            statements,
            new Map(
                [...undone].map(([index, { records }]) => [index, records]),
            ),
        ),
    );
    const relationLabels = new Map(
        statements.size > 0
            ? (await vocabularyVisibleTo(ownerId)).relationTypes.map(
                  ({ key, label }) => [key, label],
              )
            : [],
    );

    const deletedRecords = recordsDeletedBy(changes);
    const allKeys = changes.flatMap(relationKeysOf);
    const newTypes = changes.flatMap(newTargetTypesOf);
    const typeKeys = changes.flatMap(typeKeysOf);
    const recordIds = changes
        .filter(isRecordChange)
        .flatMap((change) => recordIdsOf(change));
    const [
        relations,
        counts,
        entityTypes,
        types,
        thingCounts,
        records,
        recordCounts,
        rejectedFacts,
        mergedNames,
        rejectedNames,
    ] = await Promise.all([
        relationsOf(db, ownerId, allKeys),
        factCountsOf(db, ownerId, allKeys),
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
                              eq(knowledgeEntityTypes.userId, ownerId),
                          ),
                          eq(knowledgeEntityTypes.status, "active"),
                      ),
                  )
            : [],
        entityTypesOf(db, ownerId, typeKeys),
        thingCountsOf(db, ownerId, typeKeys),
        recordsOf(db, ownerId, recordIds),
        factCountsOfRecords(db, ownerId, recordIds),
        factsNamingRecords(db, ownerId, deletedRecords),
        thingsMergedInto(db, ownerId, deletedRecords),
        rejectedNamesById(db, ownerId, rejectionsOf(changes)),
    ]);
    issues.push(
        ...clashesBetweenRecordChanges(changes, records),
        ...clashesWithRejections(changes, rejectedFacts, records, mergedNames),
    );
    const rejectedFactIds = new Set(rejectedFacts.map((fact) => fact.id));
    const knownTypes = new Set(entityTypes.map((row) => row.key));

    const orgRelation = (index: number, key: string) => {
        const row = relations.get(key);
        if (row?.layer === "org") return row;
        issues.push({
            change: index,
            reason: "unknown_relation",
            relation: key,
            message:
                "Not one of this Almanac's own relations; built-in relations do not change",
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
                        // As the rename itself checks: a member's name may
                        // not be one the Organization uses.
                        visibleOwnerCondition(
                            knowledgeRelationTypes.userId,
                            ownerId,
                        ),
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
        let fingerprint: string | null = null;
        let factIds: string[] | undefined;
        let about: string[] | undefined;
        if (isStatementChange(change)) {
            const prepared = statements.get(index);
            if (!prepared || "issues" in prepared) {
                issues.push(
                    ...(prepared?.issues ?? []).map((issue) => ({
                        change: index,
                        ...issue,
                    })),
                );
                continue;
            }
            let statement = prepared.change;
            if (
                statement.op === "delete_facts" ||
                statement.op === "replace_fact"
            ) {
                about = [...new Set(prepared.reach.records)];
            }
            Object.assign(orgFacts, prepared.counts);
            for (const key of prepared.reach.relations) {
                const label = relationLabels.get(key);
                if (label) labels[key] = label;
            }
            if (
                statement.op === "decide_suggestion" &&
                statement.decision.action === "create"
            ) {
                const { decision } = statement;
                const label = await freeLabel(index, decision.label);
                if (!label) continue;
                statement = { ...statement, decision: { ...decision, label } };
            }
            ready = statement;
            // A conflict was found open just now; trying would scan the Organization again under its lock.
            if (statement.op !== "settle_conflict") {
                const tried = await tryChange(ownerId, actorId, statement);
                if (typeof tried === "string") {
                    fingerprint = tried;
                } else {
                    issues.push({
                        change: index,
                        reason: "refused",
                        message: tried.message,
                    });
                }
            }
        } else if (isCreation(change)) {
            if (change.op === "create_relation") {
                const label = await freeLabel(index, change.label);
                if (!label) continue;
                ready = { ...change, label };
            }
            const found = await checkCreation(
                ownerId,
                actorId,
                index,
                ready as CreationChange,
                types,
            );
            if (typeof found === "string") fingerprint = found;
            else issues.push(...found);
            for (const key of typesOfCreation(change)) {
                const type = types.get(key);
                if (type) labels[key] = type.label;
            }
        } else if (isOrganizationChange(change)) {
            const found = await organizationChangeIssues(db, ownerId, change);
            issues.push(...found.map((issue) => ({ change: index, ...issue })));
            if (change.op === "allow_rejected") {
                const name = rejectedNames.get(change.rejected)?.name;
                if (name) labels[change.rejected] = name;
            } else {
                const undo = undone.get(index);
                orgFacts[change.share] = undo?.count ?? 0;
                if (found.length === 0) about = undo?.records;
            }
        } else if (change.op === "reshape_relation") {
            const relation = orgRelation(index, change.relation);
            if (!relation) continue;
            labels[relation.key] = relation.label;
            for (const key of typeKeysOf(change)) {
                const type = types.get(key);
                if (type) labels[key] = type.label;
            }
            orgFacts[relation.key] = counts.get(relation.key) ?? 0;
            const found = await checkReshape(
                ownerId,
                actorId,
                index,
                change,
                relation,
                types,
            );
            if (typeof found === "string") fingerprint = found;
            else issues.push(...found);
            if (change.dropFacts.length > 0) {
                about = await recordsOfFacts(db, change.dropFacts);
            }
        } else if (isTypeChange(change) || isRecordChange(change)) {
            const found = await checkTypeOrRecordChange(
                ownerId,
                actorId,
                index,
                change,
                types,
                records,
                rejectedFactIds,
            );
            if (typeof found === "string") fingerprint = found;
            else issues.push(...found);
            for (const key of typeKeysOf(change)) {
                const type = types.get(key);
                if (type) labels[key] = type.label;
            }
            const counted = isTypeChange(change) ? thingCounts : recordCounts;
            for (const key of keysOf(change).subjects) {
                orgFacts[key] = counted.get(key) ?? 0;
            }
            if (
                change.op === "reject_record" ||
                change.op === "delete_person"
            ) {
                const { record } = change;
                factIds = rejectedFacts
                    .filter((fact) => fact.records.includes(record))
                    .map((fact) => fact.id);
                // All it deletes, replaced facts included.
                orgFacts[record] = factIds.length;
            }
        } else if (change.op === "merge_relations") {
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
            fingerprint:
                fingerprint ?? (await changeFingerprint(db, ownerId, ready)),
            ...(factIds ? { factIds } : {}),
            ...(about ? { about } : {}),
        });
    }
    if (issues.length > 0) throw refused(issues);
    return stored;
}

/**
 * A stored proposal: its id and what each change counts of the
 * Organization's (facts, or things of a type).
 */
export interface ProposalReceipt {
    id: string;
    scope: ProposalScope;
    changes: { index: number; orgFacts: number }[];
}

/**
 * Store a proposal from a person's agent. Nothing in the Almanac changes.
 * For the Organization's Almanac the author must curate it now, their own
 * takes {@link PERSONAL_CHANGE_OPS}. Refused with every problem found (400,
 * `details.issues`), or while the author already has
 * {@link MAX_OPEN_PROPOSALS} proposals waiting there.
 */
export async function proposeAlmanacChanges({
    authorUserId,
    scope = "org",
    clientId,
    title,
    changes,
}: {
    authorUserId: string;
    scope?: ProposalScope;
    clientId: string | null;
    title: string;
    changes: readonly ProposedChange[];
}): Promise<ProposalReceipt> {
    const ownerId = await requireAlmanac(authorUserId, scope);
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
    if (scope === "personal") {
        const issues = changes.flatMap(({ op }, index): ProposalIssue[] =>
            takesOp("personal", op)
                ? []
                : [
                      {
                          change: index,
                          reason: "not_offered",
                          message: `\`${op}\` is for the Organization's Almanac only`,
                      },
                  ],
        );
        if (issues.length > 0) throw refused(issues);
    }
    await assertRoomForProposal(ownerId, authorUserId);
    const stored = await checkProposal(ownerId, authorUserId, changes);
    const recordIds = changes.filter(isRecordChange).flatMap(recordIdsOf);
    const row = await db.transaction(async (tx) => {
        // Erasing a person takes their name out of proposals under this
        // lock, so none is stored that names someone erased meanwhile.
        await lockOrgPeopleShared(tx);
        const records = await recordsOf(tx, ownerId, recordIds);
        if (recordIds.some((id) => !records.get(id)?.live)) {
            throw new AppError(
                ErrorCode.CONFLICT,
                "The Almanac changed meanwhile; read it again and propose anew",
                409,
            );
        }
        await assertRefsLiveInTx(
            tx,
            ownerId,
            stored
                .map(({ change }) => change as ProposedChange)
                .filter(isStatementChange),
        );
        await assertConcernedUnchangedInTx(tx, ownerId, stored);
        const [inserted] = await tx
            .insert(almanacChangeProposals)
            .values({
                userId: ownerId,
                authorUserId,
                clientId,
                title: encryptText(cleanTitle),
                changes: storedChanges(stored),
                openChanges: stored.length,
            })
            .returning({ id: almanacChangeProposals.id });
        return inserted;
    });
    if (!row) throw new Error("The proposal was not stored");
    return {
        id: row.id,
        scope,
        changes: stored.map((change, index) => ({
            index,
            orgFacts: Object.values(change.orgFacts).reduce(
                (sum, count) => sum + count,
                0,
            ),
        })),
    };
}

/**
 * Refuse (409) a proposal whose dropped facts, or what a share's undo takes,
 * are no longer about the people and things it was checked for: one of them
 * may be erased, and its reason name them.
 */
async function assertConcernedUnchangedInTx(
    tx: Tx,
    ownerId: string,
    stored: readonly Pick<StoredChange, "change" | "about">[],
): Promise<void> {
    for (const { change: raw, about = [] } of stored) {
        const change = raw as ProposedChange;
        let concerned: string[];
        let gone = false;
        if (change.op === "reshape_relation") {
            const facts = await relationsOfFacts(tx, ownerId, change.dropFacts);
            gone = facts.size !== new Set(change.dropFacts).size;
            concerned = await recordsOfFacts(tx, change.dropFacts);
        } else if (change.op === "undo_share_additions") {
            const preview = await previewShareUndo(
                tx,
                ownerId,
                change.share,
                change.additions,
            );
            concerned = preview ? await recordsOfUndo(tx, preview) : [];
        } else {
            continue;
        }
        const now = new Set(concerned);
        if (
            gone ||
            now.size !== about.length ||
            about.some((id) => !now.has(id))
        ) {
            throw new AppError(
                ErrorCode.CONFLICT,
                "The Almanac changed meanwhile; read it again and propose anew",
                409,
            );
        }
    }
}

/** Refuse (409) one more proposal of an author who has {@link MAX_OPEN_PROPOSALS} waiting. */
async function assertRoomForProposal(
    ownerId: string,
    authorUserId: string,
): Promise<void> {
    const [counted] = await db
        .select({ open: sql<number>`count(*)::int` })
        .from(almanacChangeProposals)
        .where(
            and(
                eq(almanacChangeProposals.userId, ownerId),
                eq(almanacChangeProposals.authorUserId, authorUserId),
                gt(almanacChangeProposals.openChanges, 0),
            ),
        );
    if ((counted?.open ?? 0) >= MAX_OPEN_PROPOSALS) {
        throw new AppError(
            ErrorCode.CONFLICT,
            "You have too many proposals waiting",
            409,
            {
                issues: [
                    {
                        reason: "too_many_open",
                        message: `At most ${MAX_OPEN_PROPOSALS} of your proposals wait at once; decide some first`,
                    },
                ],
            },
        );
    }
}

/** One relation, type, person or thing a change names, as a reader sees it now. */
export interface ChangeSubjectView {
    /** A relation or type key, or a record's id. */
    key: string;
    /** Its name: now while the change is open (when proposed if it is gone), else when proposed. */
    label: string;
    /** `org`: the Almanac's own (a member's in their proposal), which a change may change. */
    layer: "core" | "org" | "gone";
    /** The Almanac's facts of it (things, of a type): now while open, else when proposed. */
    orgFacts: number;
    /** Of a thing, its type. */
    type?: TypeLabel;
}

/** A type of thing a relation relates, with its name. */
export interface TypeLabel {
    key: string;
    label: string;
}

/** The fact a merge of records keeps of a relation with one value. */
export interface KeptFact {
    factId: string;
    relation: TypeLabel | null;
    /** While open: its value and those it replaces, null where the reader cannot open the source. */
    value?: string | null;
    replaced?: (string | null)[];
}

/** One change of a proposal, for Care and for the agent. */
export interface ChangeView {
    index: number;
    /** `unknown`: a newer version stored it, and it can only be declined. */
    op: ProposedChange["op"] | "unknown";
    /** What is merged, kept apart, or the one rejected, kept, renamed or updated. */
    subjects: ChangeSubjectView[];
    /** Of a change to records. */
    recordKind?: DuplicateKind;
    /** Of a merge, what is merged into, and what a creation makes; `layer: "new"` is not made yet. The types and kind of object are a relation's. */
    into?: {
        key: string | null;
        label: string;
        layer: "core" | "org" | "new" | "gone";
        subjectTypes: TypeLabel[];
        objectTypes: TypeLabel[];
        objectKind: "entity" | "literal";
        /** Of a thing, the type it keeps. */
        type?: TypeLabel;
    };
    /** Of a rename, the new name; of a merge of records, the name the survivor takes if not its own. */
    label?: string;
    /** Of a merge of records, the fact that stays of each relation keeping one value. */
    kept?: KeptFact[];
    /** Of an open merge of types, how many of the Organization's things it joins into another. */
    joined?: number;
    /** Of an open rejection, the names of records merged into the thing, rejected with it. */
    alsoNamed?: string[];
    /** Of an update, what the record would read; `from` while it is open. */
    update?: {
        name?: { from: string | null; to: string };
        description?: { from: string | null; to: string | null };
        type?: { from: TypeLabel | null; to: TypeLabel };
    };
    /** Of a new or corrected fact, what it would state of its subject. */
    fact?: StatedFact;
    /** While open, the facts it deletes or replaces, null where the reader cannot open the source. */
    affected?: (RelationPageFact | null)[];
    /** While open, earlier values a deletion makes current again. */
    restored?: (RelationPageFact | null)[];
    conflict?: ConflictView;
    suggestion?: SuggestionView;
    /** Of a person to delete or make a thing of, what names them while it is open. */
    usage?: PersonUsageView;
    /** Of a new e-mail. */
    email?: EmailView;
    /** Of a name added or removed. */
    name?: NameView;
    /** Of a correction to take back, while it is open and the reader may open its recording. */
    correction?: CorrectionView;
    /** Of a new relation, or one given another shape, how many values it keeps. */
    cardinality?: "one" | "many";
    /** Of a relation given another shape, what it relates then, and now while it is open. */
    reshape?: { from: ShapeView | null; to: ShapeView };
    /** Of a new thing. */
    description?: string | null;
    /** Of a share's additions to take back; the rest while it is open. */
    share?: { removed: number } & Partial<ShareUndoView>;
    reason: string | null;
    state: ChangeState;
    staleReason: StaleReason | null;
    decidedAt: string | null;
    decidedBy: string | null;
    /** The client of the agent that passed on the decision; null when it was made in the app. */
    decidedVia: string | null;
}

/** What a relation relates, with the names of the types. */
export interface ShapeView {
    subjectTypes: TypeLabel[];
    objectTypes: TypeLabel[];
    cardinality: "one" | "many";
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

/**
 * What a curator should see of open merges before applying them: of each
 * kept fact its value and those it replaces, as far as they may read them,
 * and of each merge of types, how many things are joined into another.
 */
async function openMergeDetails(
    actorId: string,
    ownerId: string,
    changes: readonly ProposedChange[],
): Promise<{
    values: Map<string, { value: string | null; replaced: (string | null)[] }>;
    joined: Map<ProposedChange, number>;
}> {
    const joined = new Map<ProposedChange, number>();
    const chosen: { keep: string; others: string[] }[] = [];
    for (const change of changes) {
        if (change.op === "merge_types") {
            const groups = await thingsJoinedByTypes(
                db,
                ownerId,
                typeKeysOf(change),
            );
            joined.set(
                change,
                groups.reduce((sum, ids) => sum + ids.length - 1, 0),
            );
        }
        if (change.op !== "merge_records" || change.keepFacts.length === 0) {
            continue;
        }
        let clashes: RecordClash[] = [];
        try {
            clashes = await recordClashes(
                db,
                ownerId,
                change.kind,
                recordIdsOf(change),
            );
        } catch (error) {
            // A record is gone: the change is out of date, with no values left to show.
            if (!(error instanceof AppError)) throw error;
        }
        for (const { factIds } of clashes) {
            const keep = factIds.find((id) => change.keepFacts.includes(id));
            if (keep) {
                chosen.push({
                    keep,
                    others: factIds.filter((id) => id !== keep),
                });
            }
        }
    }
    const readable = await readableOwnedFacts(
        actorId,
        ownerId,
        chosen.flatMap(({ keep, others }) => [keep, ...others]),
    );
    const shownValue = (id: string) => readable.get(id)?.object.text ?? null;
    return {
        values: new Map(
            chosen.map(({ keep, others }) => [
                keep,
                { value: shownValue(keep), replaced: others.map(shownValue) },
            ]),
        ),
        joined,
    };
}

function updateView(
    change: Extract<RecordChange, { op: "update_record" }>,
    now: AlmanacRecord | undefined,
    typeOf: (key: string) => TypeLabel,
    exists: boolean,
): NonNullable<ChangeView["update"]> {
    if (!exists) return {};
    return {
        ...(change.name === undefined
            ? {}
            : { name: { from: now?.name ?? null, to: change.name } }),
        ...(change.description === undefined
            ? {}
            : {
                  description: {
                      from: now?.description ?? null,
                      to: change.description || null,
                  },
              }),
        ...(change.type === undefined
            ? {}
            : {
                  type: {
                      from: now?.typeKey ? typeOf(now.typeKey) : null,
                      to: typeOf(change.type),
                  },
              }),
    };
}

function reshapeView(
    change: ReshapeChange,
    now: RelationRow | undefined,
    typeOf: (key: string) => TypeLabel,
): NonNullable<ChangeView["reshape"]> {
    const shapeOf = (
        shape: Pick<
            RelationRow,
            "subjectTypes" | "objectTypes" | "cardinality"
        >,
    ): ShapeView => ({
        subjectTypes: shape.subjectTypes.map(typeOf),
        objectTypes: shape.objectTypes.map(typeOf),
        cardinality: shape.cardinality,
    });
    return { from: now ? shapeOf(now) : null, to: shapeOf(change) };
}

/** What a creation makes, or made: `there` is what of its kind there is now. */
function creationView(
    change: CreationChange,
    outcome: ChangeOutcome | null,
    there: ReadonlyMap<string, unknown>,
    typeOf: (key: string) => TypeLabel,
): Pick<ChangeView, "into" | "cardinality" | "description"> {
    const key = outcome?.into ?? null;
    let layer: NonNullable<ChangeView["into"]>["layer"] = "gone";
    if (!outcome) layer = "new";
    else if (key && there.has(key)) layer = "org";
    const relates = change.op === "create_relation" ? change : null;
    return {
        into: {
            key,
            label: change.op === "create_thing" ? change.name : change.label,
            layer,
            subjectTypes: (relates?.subjectTypes ?? []).map(typeOf),
            objectTypes: (relates?.objectTypes ?? []).map(typeOf),
            objectKind:
                relates?.objectTypes.length === 0 ? "literal" : "entity",
            ...(change.op === "create_thing"
                ? { type: typeOf(change.type) }
                : {}),
        },
        ...(relates ? { cardinality: relates.cardinality } : {}),
        ...(change.op === "create_thing"
            ? { description: change.description }
            : {}),
    };
}

/** A rejected name to allow, or a share's additions to take back; `share` while that is open. */
function organizationView(
    change: OrganizationChange,
    open: boolean,
    { labels, orgFacts }: StoredChange,
    rejectedNames: ReadonlyMap<string, RejectedName>,
    share: ShareUndoView | undefined,
    typeOf: (key: string) => TypeLabel,
): Pick<ChangeView, "subjects" | "share"> {
    if (change.op === "undo_share_additions") {
        return {
            subjects: [],
            share: { removed: orgFacts[change.share] ?? 0, ...share },
        };
    }
    const now = rejectedNames.get(change.rejected);
    return {
        subjects: [
            {
                key: change.rejected,
                label: now?.name ?? labels[change.rejected] ?? "",
                layer: now || !open ? "org" : "gone",
                orgFacts: 0,
                ...(now ? { type: typeOf(now.typeKey) } : {}),
            },
        ],
    };
}

/**
 * What a curator or member should see of open changes to people: what names
 * the person, the e-mail now, and the facts that go or become current again.
 */
async function personViews(
    actorId: string,
    ownerId: string,
    changes: readonly ProposedChange[],
): Promise<
    Map<
        PersonChange,
        Pick<ChangeView, "usage" | "email" | "affected" | "restored">
    >
> {
    const own = changes.filter(isPersonChange);
    if (own.length === 0) return new Map();
    const leaving = own.filter((change) => change.op !== "set_email");
    const [usage, emails, facts] = await Promise.all([
        personUsageOf(
            db,
            ownerId,
            leaving.map((change) => change.record),
            scopeOf(actorId, ownerId) === "org",
        ),
        emailViews(db, ownerId, own),
        Promise.all(leaving.map((change) => factsLeaving(db, ownerId, change))),
    ]);
    const shown = new Map<
        PersonChange,
        { affected: string[]; restored: string[] }
    >(
        leaving.map((change, index) => [
            change,
            {
                // A deleted person's facts unfold on request.
                affected:
                    change.op === "person_to_thing"
                        ? (facts[index]?.facts ?? [])
                        : [],
                restored: facts[index]?.restored ?? [],
            },
        ]),
    );
    const readable = await readableOwnedFacts(
        actorId,
        ownerId,
        [...shown.values()].flatMap(({ affected, restored }) => [
            ...affected,
            ...restored,
        ]),
    );
    const factsOf = (ids: readonly string[]) =>
        ids.map((id) => readable.get(id) ?? null);
    return new Map(
        own.map((change) => {
            const email = emails.get(change);
            const touched = shown.get(change);
            const named = usage.get(change.record);
            return [
                change,
                {
                    ...(email ? { email } : {}),
                    ...(touched
                        ? {
                              affected: factsOf(touched.affected),
                              restored: factsOf(touched.restored),
                              ...(named ? { usage: named } : {}),
                          }
                        : {}),
                },
            ];
        }),
    );
}

/** What open changes of a relation's shape do to its facts, as far as the reader may read them. */
async function reshapeViews(
    actorId: string,
    ownerId: string,
    changes: readonly ProposedChange[],
): Promise<Map<ProposedChange, Pick<ChangeView, "affected" | "restored">>> {
    const own = changes.filter((change) => change.op === "reshape_relation");
    const effects = await Promise.all(
        own.map((change) => reshapeEffect(db, ownerId, change)),
    );
    const readable = await readableOwnedFacts(
        actorId,
        ownerId,
        own.flatMap((change, index) => [
            ...change.dropFacts,
            ...(effects[index]?.restored ?? []),
        ]),
    );
    const factsOf = (ids: readonly string[]) =>
        ids.map((id) => readable.get(id) ?? null);
    return new Map(
        own.map((change, index) => [
            change,
            {
                affected: factsOf(change.dropFacts),
                restored: factsOf(effects[index]?.restored ?? []),
            },
        ]),
    );
}

/** What open changes would take back of shares. */
async function shareViews(
    ownerId: string,
    changes: readonly ProposedChange[],
): Promise<Map<ProposedChange, ShareUndoView | null>> {
    const own = changes.filter(
        (change) => change.op === "undo_share_additions",
    );
    const views = await Promise.all(
        own.map((change) =>
            shareUndoView(ownerId, change.share, change.additions),
        ),
    );
    return new Map(own.map((change, index) => [change, views[index] ?? null]));
}

/** Read proposals for a reader: current names and counts for open changes. */
async function viewsOf(
    actorId: string,
    ownerId: string,
    rows: readonly ProposalRow[],
): Promise<ProposalView[]> {
    const parsed = rows.map((row) => {
        const changes = readChanges(row.changes);
        return {
            row,
            changes,
            known: changes.filter(isKnown),
            outcomes: readOutcomes(row.outcomes, changes.length),
        };
    });
    const keys = parsed.flatMap(({ known, outcomes }) => [
        ...known.flatMap(({ change }) => relationKeysOf(change)),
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
    const allChanges = parsed.flatMap(({ known }) =>
        known.map(({ change }) => change),
    );
    const recordIds = [
        ...allChanges
            .filter(isRecordChange)
            .flatMap((change) => recordIdsOf(change)),
        ...parsed.flatMap(({ outcomes }) =>
            outcomes.flatMap((outcome) => outcome?.into ?? []),
        ),
    ];
    const namedTypes = [
        ...allChanges.flatMap(typeKeysOf),
        ...parsed.flatMap(({ outcomes }) =>
            outcomes.flatMap((outcome) => outcome?.into ?? []),
        ),
    ];
    const openChanges = parsed.flatMap(({ changes, outcomes }) =>
        changes
            .filter((_, index) => !outcomes[index])
            .filter(isKnown)
            .map(({ change }) => change),
    );
    const deletedRecords = recordsDeletedBy(openChanges);
    const [
        relations,
        counts,
        records,
        recordCounts,
        thingCounts,
        keptRelations,
        names,
        rejectedFacts,
        mergedNames,
        rejectedNames,
        reshaped,
        shares,
    ] = await Promise.all([
        relationsOf(db, ownerId, keys),
        factCountsOf(db, ownerId, keys),
        recordsOf(db, ownerId, recordIds),
        factCountsOfRecords(
            db,
            ownerId,
            openChanges
                .filter(isRecordChange)
                .flatMap((change) => recordIdsOf(change)),
        ),
        thingCountsOf(db, ownerId, namedTypes),
        relationsOfFacts(
            db,
            ownerId,
            allChanges.flatMap((change) =>
                change.op === "merge_records" ? change.keepFacts : [],
            ),
        ),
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
        factsNamingRecords(db, ownerId, deletedRecords),
        thingsMergedInto(db, ownerId, deletedRecords),
        rejectedNamesById(db, ownerId, rejectionsOf(openChanges)),
        reshapeViews(actorId, ownerId, openChanges),
        shareViews(ownerId, openChanges),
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
            ...allChanges.flatMap(newTargetTypesOf),
        ]),
    ];
    const types = await entityTypesOf(db, ownerId, [
        ...typeKeys,
        ...namedTypes,
        ...[...records.values()].flatMap((record) => record.typeKey ?? []),
        ...[...rejectedNames.values()].map(({ typeKey }) => typeKey),
    ]);
    const stated = await statementViews(
        actorId,
        ownerId,
        parsed.flatMap(({ changes, outcomes }) =>
            changes.flatMap((stored, index) => {
                if (!isKnown(stored)) return [];
                const { change, labels, orgFacts } = stored;
                return isStatementChange(change)
                    ? [{ change, labels, orgFacts, open: !outcomes[index] }]
                    : [];
            }),
        ),
    );
    const live = await openMergeDetails(actorId, ownerId, openChanges);
    const persons = await personViews(actorId, ownerId, openChanges);
    const typeOf = (key: string, fallback?: string): TypeLabel => ({
        key,
        label: types.get(key)?.label ?? fallback ?? key,
    });
    const typesOf = (keys: readonly string[]): TypeLabel[] =>
        keys.map((key) => typeOf(key));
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
        changes: changes.map((stored, index): ChangeView => {
            const outcome = outcomes[index] ?? null;
            const open = outcome === null;
            const standing = {
                state: outcome?.state ?? ("open" as const),
                staleReason: outcome?.reason ?? null,
                decidedAt: outcome?.at ?? null,
                decidedBy: outcome?.by
                    ? (nameOf.get(outcome.by) ?? null)
                    : null,
                decidedVia: outcome?.via ?? null,
            };
            if (!isKnown(stored)) {
                return {
                    index,
                    op: "unknown",
                    subjects: [],
                    reason: null,
                    ...standing,
                };
            }
            const { change, labels, orgFacts } = stored;
            if (isStatementChange(change)) {
                return {
                    index,
                    op: change.op,
                    ...(stated.get(change) ?? { subjects: [] }),
                    reason: change.reason,
                    ...standing,
                };
            }
            if (isCreation(change)) {
                return {
                    index,
                    op: change.op,
                    subjects: [],
                    ...creationView(
                        change,
                        outcome,
                        {
                            create_relation: relations,
                            create_type: types,
                            create_thing: records,
                        }[change.op],
                        (key) => typeOf(key, labels[key]),
                    ),
                    reason: change.reason,
                    ...standing,
                };
            }
            if (isOrganizationChange(change)) {
                return {
                    index,
                    op: change.op,
                    ...organizationView(
                        change,
                        open,
                        stored,
                        rejectedNames,
                        shares.get(change) ?? undefined,
                        typeOf,
                    ),
                    reason: change.reason,
                    ...standing,
                };
            }
            // A rejection deletes replaced facts too.
            const openFacts = (id: string) =>
                change.op === "reject_record" || change.op === "delete_person"
                    ? rejectedFacts.filter((fact) => fact.records.includes(id))
                          .length
                    : (recordCounts.get(id) ?? 0);
            const recordView = (id: string): ChangeSubjectView => {
                const now = records.get(id);
                return {
                    key: id,
                    label: now?.name ?? labels[id] ?? "",
                    layer: now && (now.live || !open) ? "org" : "gone",
                    orgFacts: open ? openFacts(id) : (orgFacts[id] ?? 0),
                    ...(now?.typeKey ? { type: typeOf(now.typeKey) } : {}),
                };
            };
            const typeView = (key: string): ChangeSubjectView => {
                const now = types.get(key);
                const label = open
                    ? (now?.label ?? labels[key])
                    : (labels[key] ?? now?.label);
                return {
                    key,
                    label: label ?? key,
                    layer: now?.layer ?? "gone",
                    orgFacts: open
                        ? (thingCounts.get(key) ?? 0)
                        : (orgFacts[key] ?? 0),
                };
            };
            const relationView = (key: string): ChangeSubjectView => {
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
            let viewOf = relationView;
            if (isRecordChange(change)) viewOf = recordView;
            else if (isTypeChange(change)) viewOf = typeView;
            let into: ChangeView["into"];
            if (change.op === "merge_types" || change.op === "merge_records") {
                const target = viewOf(change.into);
                into = {
                    key: target.key,
                    label: target.label,
                    layer: target.layer,
                    subjectTypes: [],
                    objectTypes: [],
                    objectKind: "entity",
                    ...(target.type ? { type: target.type } : {}),
                };
            } else if (change.op === "person_to_thing") {
                const made = outcome?.into
                    ? records.get(outcome.into)
                    : undefined;
                let layer: NonNullable<ChangeView["into"]>["layer"] = "gone";
                if (made) layer = "org";
                else if (open) layer = "new";
                into = {
                    key: outcome?.into ?? null,
                    label: (made ?? records.get(change.record))?.name ?? "",
                    layer,
                    subjectTypes: [],
                    objectTypes: [],
                    objectKind: "entity",
                    type: typeOf(change.type, labels[change.type]),
                };
            } else if (change.op === "merge_relations") {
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
                subjects: subjects.map(viewOf),
                ...(into ? { into } : {}),
                ...(isRecordChange(change) ? { recordKind: change.kind } : {}),
                ...(change.op === "rename_relation" ||
                change.op === "rename_type"
                    ? { label: change.label }
                    : {}),
                ...(change.op === "merge_records"
                    ? {
                          ...(change.nameFrom && change.nameFrom !== change.into
                              ? {
                                    label:
                                        records.get(change.nameFrom)?.name ??
                                        "",
                                }
                              : {}),
                          kept: change.keepFacts.map((factId) => ({
                              factId,
                              relation: keptRelations.get(factId) ?? null,
                              ...(open ? live.values.get(factId) : {}),
                          })),
                      }
                    : {}),
                ...(change.op === "set_email"
                    ? { email: { to: change.email } }
                    : {}),
                ...(isPersonChange(change) && open ? persons.get(change) : {}),
                ...(change.op === "merge_types" && open
                    ? { joined: live.joined.get(change) ?? 0 }
                    : {}),
                ...(change.op === "reshape_relation"
                    ? {
                          reshape: reshapeView(
                              change,
                              open ? relations.get(change.relation) : undefined,
                              (key) => typeOf(key, labels[key]),
                          ),
                          ...(open ? reshaped.get(change) : {}),
                      }
                    : {}),
                ...(change.op === "reject_record" && open
                    ? {
                          alsoNamed: (mergedNames.get(change.record) ?? []).map(
                              ({ name }) => name,
                          ),
                      }
                    : {}),
                ...(change.op === "update_record"
                    ? {
                          update: updateView(
                              change,
                              open ? records.get(change.record) : undefined,
                              (key) => typeOf(key, labels[key]),
                              // An erased person's new name goes with them.
                              records.has(change.record),
                          ),
                      }
                    : {}),
                reason: change.reason,
                ...standing,
            };
        }),
    }));
}

/** The proposals an actor may see anything of: their own, and others' with a decided change. */
function visibleTo(actorId: string): SQL | undefined {
    return or(
        eq(almanacChangeProposals.authorUserId, actorId),
        isNotNull(almanacChangeProposals.outcomes),
    );
}

/** What `actorId` may see of proposals: all of their own, of others' the applied changes only. */
function asSeenBy(
    actorId: string,
    views: readonly ProposalView[],
): ProposalView[] {
    return views.flatMap((view) => {
        if (view.authorUserId === actorId) return [view];
        const changes = view.changes.filter(
            (change) => change.state === "applied",
        );
        return changes.length > 0 ? [{ ...view, openChanges: 0, changes }] : [];
    });
}

/** Most decided proposals Care lists as history. */
const CARE_HISTORY = 30;

/**
 * The proposals the app shows a person: their own with undecided changes, then
 * the latest others as history, of other curators' only what was applied.
 */
export async function listChangeProposals(
    actorId: string,
    scope: ProposalScope = "org",
): Promise<ProposalView[]> {
    const ownerId = await requireAlmanac(actorId, scope);
    const rows = await db
        .select()
        .from(almanacChangeProposals)
        .where(
            and(eq(almanacChangeProposals.userId, ownerId), visibleTo(actorId)),
        )
        .orderBy(
            desc(
                sql`${almanacChangeProposals.openChanges} > 0 and ${almanacChangeProposals.authorUserId} is not distinct from ${actorId}`,
            ),
            desc(almanacChangeProposals.createdAt),
            asc(almanacChangeProposals.id),
        )
        .limit(MAX_OPEN_PROPOSALS + CARE_HISTORY);
    return asSeenBy(actorId, await viewsOf(actorId, ownerId, rows));
}

/** The stored row of a person's own proposal; 404 for anyone else's. */
async function ownRow(actorId: string, proposalId: string) {
    const [row] = await db
        .select()
        .from(almanacChangeProposals)
        .where(
            and(
                eq(almanacChangeProposals.id, proposalId),
                eq(almanacChangeProposals.authorUserId, actorId),
            ),
        )
        .limit(1);
    if (!row) throw proposalNotFound();
    return row;
}

/**
 * A person's own proposal, by id, with whose Almanac it is for. 404 for
 * anyone else's, as deciding it is.
 */
export async function ownProposal(
    actorId: string,
    proposalId: string,
): Promise<{ scope: ProposalScope; proposal: ProposalView }> {
    const row = await ownRow(actorId, proposalId);
    const ownerId = await requireAlmanacOf(actorId, row.userId);
    const [proposal] = await viewsOf(actorId, ownerId, [row]);
    if (!proposal) throw proposalNotFound();
    return { scope: scopeOf(actorId, ownerId), proposal };
}

/** How many changes of their agent's to `ownerId`'s Almanac wait for this person: what the Care and Review badges add. */
export async function openChangeCount(
    actorId: string,
    ownerId: string,
): Promise<number> {
    const [row] = await db
        .select({
            open: sql<number>`coalesce(sum(${almanacChangeProposals.openChanges}), 0)::int`,
        })
        .from(almanacChangeProposals)
        .where(
            and(
                eq(almanacChangeProposals.userId, ownerId),
                eq(almanacChangeProposals.authorUserId, actorId),
                gt(almanacChangeProposals.openChanges, 0),
            ),
        );
    return row?.open ?? 0;
}

/**
 * A page of an Almanac's proposals for a person's agent, newest
 * first: `open` their own with undecided changes, `decided` the rest. Of
 * other curators' only applied changes, so a page may hold fewer than
 * `limit`.
 */
export async function listProposalsPage(
    actorId: string,
    {
        scope = "org",
        state,
        offset,
        limit,
    }: {
        scope?: ProposalScope;
        state: "open" | "decided" | "all";
        offset: number;
        limit: number;
    },
): Promise<{ proposals: ProposalView[]; more: boolean }> {
    const ownerId = await requireAlmanac(actorId, scope);
    const own = eq(almanacChangeProposals.authorUserId, actorId);
    const filters: Record<typeof state, SQL | undefined> = {
        open: and(own, gt(almanacChangeProposals.openChanges, 0)),
        decided: and(
            visibleTo(actorId),
            or(
                eq(almanacChangeProposals.openChanges, 0),
                sql`${almanacChangeProposals.authorUserId} is distinct from ${actorId}`,
            ),
        ),
        all: visibleTo(actorId),
    };
    const rows = await db
        .select()
        .from(almanacChangeProposals)
        .where(and(eq(almanacChangeProposals.userId, ownerId), filters[state]))
        .orderBy(
            desc(almanacChangeProposals.createdAt),
            asc(almanacChangeProposals.id),
        )
        .offset(offset)
        .limit(limit + 1);
    return {
        proposals: asSeenBy(
            actorId,
            await viewsOf(actorId, ownerId, rows.slice(0, limit)),
        ),
        more: rows.length > limit,
    };
}

/**
 * Whose Almanac a proposal naming a relation or a record is for, when the
 * person deciding it reads the facts under it (`proposalFacts`). 404 for
 * anyone else's proposal or a subject it does not name.
 */
export async function requireProposalSubject(
    actorId: string,
    proposalId: string,
    subject: { relation: string } | { record: string },
): Promise<{ ownerId: string; recordKind: DuplicateKind | null }> {
    const [row] = await db
        .select({
            ownerId: almanacChangeProposals.userId,
            changes: almanacChangeProposals.changes,
        })
        .from(almanacChangeProposals)
        .where(
            and(
                eq(almanacChangeProposals.id, proposalId),
                eq(almanacChangeProposals.authorUserId, actorId),
            ),
        )
        .limit(1);
    if (!row) throw proposalNotFound();
    const ownerId = await requireAlmanacOf(actorId, row.ownerId);
    for (const { change } of readChanges(row.changes).filter(isKnown)) {
        if ("record" in subject) {
            if (
                isRecordChange(change) &&
                recordIdsOf(change).includes(subject.record)
            )
                return { ownerId, recordKind: change.kind };
        } else if (
            namespaceOf(change) === "relation" &&
            keysOf(change).subjects.includes(subject.relation)
        ) {
            return { ownerId, recordKind: null };
        }
    }
    throw proposalNotFound();
}

interface Applied {
    /** The state it found once it held every lock, where that is later than the fingerprint's. */
    actedOn?: unknown;
    /** Of a transcript a correction was taken out of. */
    corrected?: CorrectedRecording | null;
    /** Of a merge of relations, the one the facts now use; of something made, its key or id. */
    into?: string;
    /** Accounts whose exports carry a name that changed. */
    replan?: Iterable<string>;
}

async function applyChangeInTx(
    tx: Tx,
    ownerId: string,
    actorId: string,
    change: ProposedChange,
): Promise<Applied> {
    if (isStatementChange(change)) {
        const corrected = await applyStatementInTx(
            tx,
            ownerId,
            actorId,
            change,
        );
        return {
            corrected,
            // Exports carry the corrected text.
            ...(corrected ? { replan: [ownerId, corrected.ownerUserId] } : {}),
        };
    }
    if (isPersonChange(change)) {
        return applyPersonChangeInTx(tx, ownerId, actorId, change);
    }
    if (isCreation(change)) {
        return { into: await applyCreationInTx(tx, ownerId, actorId, change) };
    }
    if (isOrganizationChange(change)) {
        return applyOrganizationChangeInTx(tx, ownerId, actorId, change);
    }
    switch (change.op) {
        case "merge_relations":
            return {
                into: await mergeRelationsInTx(tx, {
                    orgUserId: ownerId,
                    actorUserId: actorId,
                    from: change.from,
                    into: change.into,
                }),
            };
        case "reject_relation":
            await deleteTypeInTx(tx, {
                ownerUserId: ownerId,
                kind: "relation",
                key: change.relation,
                confirmCount: null,
            });
            return {};
        case "keep_relation":
            await keepTypeInTx(tx, {
                ownerUserId: ownerId,
                kind: "relation",
                key: change.relation,
            });
            return {};
        case "rename_relation":
            await renameTypeInTx(tx, {
                ownerUserId: ownerId,
                kind: "relation",
                key: change.relation,
                label: change.label,
            });
            return {};
        case "reshape_relation":
            await applyReshapeInTx(tx, ownerId, change);
            return {};
        case "merge_types":
            await mergeEntityTypesInTx(tx, ownerId, change.from, change.into);
            return {};
        case "keep_type":
            await keepTypeInTx(tx, {
                ownerUserId: ownerId,
                kind: "entity",
                key: change.type,
            });
            return {};
        case "rename_type":
            await renameTypeInTx(tx, {
                ownerUserId: ownerId,
                kind: "entity",
                key: change.type,
                label: change.label,
            });
            return {};
        default:
            return {
                replan: await applyRecordChangeInTx(
                    tx,
                    ownerId,
                    actorId,
                    change,
                ),
            };
    }
}

/** `requireAlmanac` for a proposal `actorId` sent to `ownerId`'s Almanac; 404 if that is not the Almanac they may change. */
async function requireAlmanacOf(
    actorId: string,
    ownerId: string,
): Promise<string> {
    const allowed = await requireAlmanac(actorId, scopeOf(actorId, ownerId));
    if (allowed !== ownerId) throw proposalNotFound();
    return ownerId;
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
    ownerId: string,
    keys: readonly string[],
): Promise<void> {
    if (keys.length === 0) return;
    await tx
        .select({ id: knowledgeRelationTypes.id })
        .from(knowledgeRelationTypes)
        .where(
            and(
                inArray(knowledgeRelationTypes.key, [...new Set(keys)]),
                or(
                    isNull(knowledgeRelationTypes.userId),
                    eq(knowledgeRelationTypes.userId, ownerId),
                ),
                eq(knowledgeRelationTypes.status, "active"),
            ),
        )
        .orderBy(asc(knowledgeRelationTypes.id))
        .for("update");
}

/** Lock the types of thing among `keys`, as `lockRelations` does relations. */
async function lockTypes(
    tx: Tx,
    ownerId: string,
    keys: readonly string[],
): Promise<void> {
    if (keys.length === 0) return;
    await tx
        .select({ id: knowledgeEntityTypes.id })
        .from(knowledgeEntityTypes)
        .where(
            and(
                inArray(knowledgeEntityTypes.key, [...new Set(keys)]),
                or(
                    isNull(knowledgeEntityTypes.userId),
                    eq(knowledgeEntityTypes.userId, ownerId),
                ),
                eq(knowledgeEntityTypes.status, "active"),
            ),
        )
        .orderBy(asc(knowledgeEntityTypes.id))
        .for("update");
}

/** Whether a deletion would take a fact the owner gained since it was proposed. */
async function deletesNewFacts(
    tx: Tx,
    ownerId: string,
    { change, factIds = [] }: StoredChange,
): Promise<boolean> {
    if (change.op !== "reject_record" && change.op !== "delete_person") {
        return false;
    }
    const seen = new Set(factIds);
    const now = await factsNamingRecords(tx, ownerId, [change.record]);
    return now.some((fact) => !seen.has(fact.id));
}

/**
 * Apply one stored change if the state it was proposed on still holds:
 * stale (`changed`) if not, stale (`conflict`) if the vocabulary refuses
 * it now, in a savepoint so a refusal leaves nothing behind.
 */
async function applyStoredChangeInTx(
    tx: Tx,
    ownerId: string,
    actorId: string,
    stored: StoredChange,
    at: string,
): Promise<{ outcome: ChangeOutcome } & Pick<Applied, "replan" | "corrected">> {
    const change = stored.change as ProposedChange;
    await lockRelations(tx, ownerId, relationKeysOf(change));
    await lockTypes(tx, ownerId, typeKeysOf(change));
    if (
        (await changeFingerprint(tx, ownerId, change)) !== stored.fingerprint ||
        (await deletesNewFacts(tx, ownerId, stored))
    ) {
        return {
            outcome: { state: "stale", at, by: actorId, reason: "changed" },
        };
    }
    try {
        const { into, replan, corrected } = await tx.transaction(
            async (savepoint) => {
                const applied = await applyChangeInTx(
                    savepoint as Tx,
                    ownerId,
                    actorId,
                    change,
                );
                if (
                    applied.actedOn !== undefined &&
                    stateDigest(applied.actedOn) !== stored.fingerprint
                ) {
                    throw new AppError(
                        ErrorCode.CONFLICT,
                        "What the change is about changed meanwhile",
                        409,
                        { reason: "problemChanged" },
                    );
                }
                return applied;
            },
        );
        return {
            outcome: {
                state: "applied",
                at,
                by: actorId,
                ...(into ? { into } : {}),
            },
            replan,
            corrected,
        };
    } catch (error) {
        if (!(error instanceof AppError)) throw error;
        const details = (error.details ?? {}) as { reason?: unknown };
        return {
            outcome: {
                state: "stale",
                at,
                by: actorId,
                reason:
                    details.reason === "problemChanged"
                        ? "changed"
                        : "conflict",
            },
        };
    }
}

/** Refuse a decision about a change the proposal does not have, or one this version cannot apply. */
async function requireDecidable(
    actorId: string,
    proposalId: string,
    decision: "apply" | "decline",
    indexes: readonly number[],
): Promise<void> {
    const row = await ownRow(actorId, proposalId);
    const scope = scopeOf(actorId, row.userId);
    const changes = readChanges(row.changes);
    const outcomes = readOutcomes(row.outcomes, changes.length);
    for (const index of indexes) {
        const stored = changes[index];
        if (!stored) {
            throw new AppError(
                ErrorCode.INVALID_INPUT,
                "No such change in the proposal",
                400,
                { index },
            );
        }
        if (
            decision === "apply" &&
            !outcomes[index] &&
            (!isKnown(stored) || !takesOp(scope, stored.change.op))
        ) {
            throw new AppError(
                ErrorCode.INVALID_INPUT,
                "This version does not know the change; it can only be declined",
                400,
                { index },
            );
        }
    }
}

/**
 * Apply or decline changes of a proposal as the person whose agent sent it
 * (404 for anyone else's), each in its own transaction: the
 * Organization-people lock, whether they may still change that Almanac, the
 * proposal's row, then the relations or types the change names (records
 * change only under the first lock), checked against
 * the state it was proposed on (else it is stale and nothing happens), the
 * change, and its outcome recorded in the same row. A change decided
 * already keeps what became of it, so sending the same request again does
 * nothing twice. A change the proposal does not have, or of an operation this
 * version cannot apply, refuses the request (400) before any is decided.
 * `via`: the client of the agent that passes on the decision.
 */
export async function decideProposalChanges(
    actorId: string,
    proposalId: string,
    decision: "apply" | "decline",
    indexes: readonly number[],
    via?: string | null,
): Promise<{ index: number; outcome: ChangeOutcome }[]> {
    const decided: { index: number; outcome: ChangeOutcome }[] = [];
    const asked = [...new Set(indexes)].sort((a, b) => a - b);
    await requireDecidable(actorId, proposalId, decision, asked);
    const through = via ? { via: via.slice(0, MAX_CLIENT_ID) } : {};
    for (const index of asked) {
        let replan: Iterable<string> | undefined;
        let corrected: CorrectedRecording | null | undefined;
        const outcome = await retryOnDeadlock(() =>
            db.transaction(async (tx) => {
                replan = undefined;
                corrected = undefined;
                if (decision === "apply") await lockOrgPeople(tx);
                const [target] = await tx
                    .select({ ownerId: almanacChangeProposals.userId })
                    .from(almanacChangeProposals)
                    .where(
                        and(
                            eq(almanacChangeProposals.id, proposalId),
                            eq(almanacChangeProposals.authorUserId, actorId),
                        ),
                    )
                    .limit(1);
                if (!target) throw proposalNotFound();
                const ownerId = await requireAlmanacOf(actorId, target.ownerId);
                const [row] = await tx
                    .select()
                    .from(almanacChangeProposals)
                    .where(
                        and(
                            eq(almanacChangeProposals.id, proposalId),
                            eq(almanacChangeProposals.userId, ownerId),
                            eq(almanacChangeProposals.authorUserId, actorId),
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
                const at = now.toISOString();
                let outcome: ChangeOutcome;
                let rejectedName: string | undefined;
                if (decision === "decline") {
                    outcome = { state: "declined", at, by: actorId };
                } else if (
                    !isKnown(stored) ||
                    !takesOp(scopeOf(actorId, ownerId), stored.change.op)
                ) {
                    throw new AppError(
                        ErrorCode.INVALID_INPUT,
                        "This version does not know the change; it can only be declined",
                        400,
                        { index },
                    );
                } else {
                    if (stored.change.op === "reject_record") {
                        const { record } = stored.change;
                        const records = await recordsOf(tx, ownerId, [record]);
                        rejectedName = records.get(record)?.name;
                    }
                    ({ outcome, replan, corrected } =
                        await applyStoredChangeInTx(
                            tx,
                            ownerId,
                            actorId,
                            stored,
                            at,
                        ));
                }
                outcome = { ...outcome, ...through };
                outcomes[index] = outcome;
                await tx
                    .update(almanacChangeProposals)
                    .set({
                        // The thing is gone and its name remembered: history says it.
                        ...(isKnown(stored) &&
                        stored.change.op === "reject_record" &&
                        outcome.state === "applied" &&
                        rejectedName
                            ? {
                                  changes: storedChanges(
                                      changes.with(index, {
                                          ...stored,
                                          labels: {
                                              [stored.change.record]:
                                                  rejectedName,
                                          },
                                      }),
                                  ),
                              }
                            : {}),
                        outcomes: storedOutcomes(outcomes),
                        openChanges: outcomes.filter((entry) => !entry).length,
                        updatedAt: now,
                    })
                    .where(eq(almanacChangeProposals.id, row.id));
                return outcome;
            }),
        );
        if (replan) await replanExports(replan);
        if (corrected) {
            await notifyItemChanged(corrected.recordingId);
            await refreshSummaryAfterCorrections(corrected);
        }
        decided.push({ index, outcome });
    }
    return decided;
}

/** A proposal as a backup carries it. */
export const proposalArchiveSchema = z.object({
    id: z.string().min(1).max(64),
    authorUserId: z.string().max(100).nullable(),
    clientId: z.string().max(200).nullable(),
    title: z.string().min(1).max(MAX_PROPOSAL_TITLE),
    createdAt: timeSchema,
    updatedAt: timeSchema,
    changes: z.array(readChangeSchema).min(1).max(MAX_PROPOSAL_CHANGES),
    outcomes: z.array(outcomeSchema.nullable()).max(MAX_PROPOSAL_CHANGES),
});

/** One proposal of {@link proposalArchiveSchema}. */
export type ProposalArchive = z.infer<typeof proposalArchiveSchema>;

/** Every proposal for `ownerId`'s Almanac, for their full backup. */
export async function collectProposalArchive(
    ownerId: string,
): Promise<ProposalArchive[]> {
    const rows = await db
        .select()
        .from(almanacChangeProposals)
        .where(eq(almanacChangeProposals.userId, ownerId))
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
 * Bring an Almanac's proposals back from its backup, as history: a
 * change nobody decided is stale (`restored`), since the Almanac it was
 * proposed on is not the one restored. Keys and ids follow `mapId`; an author
 * or decider unknown here is left out, and a member's own are all theirs. A proposal already here (a restore
 * run again) stays as it is. Returns how many came back.
 */
export async function restoreProposalsInTx(
    tx: Tx,
    ownerId: string,
    proposals: readonly ProposalArchive[],
    mapId: (id: string) => string,
    scope: ProposalScope = "org",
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
    const accountHere = (id: string | null): string | null => {
        if (id === null) return null;
        // The member may have another id on this instance.
        if (scope === "personal") return ownerId;
        return known.has(id) ? id : null;
    };
    const restoredAt = new Date().toISOString();
    const mapChange = (change: ProposedChange): ProposedChange => {
        if (isStatementChange(change)) return mapStatement(change, mapId);
        if (isCreation(change)) return mapCreation(change, mapId);
        if (isOrganizationChange(change)) {
            return mapOrganizationChange(change, mapId);
        }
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
            case "merge_types":
                return {
                    ...change,
                    from: change.from.map(mapId),
                    into: mapId(change.into),
                };
            case "keep_type":
            case "rename_type":
                return { ...change, type: mapId(change.type) };
            case "merge_records":
                return {
                    ...change,
                    from: change.from.map(mapId),
                    into: mapId(change.into),
                    nameFrom: change.nameFrom && mapId(change.nameFrom),
                    keepFacts: change.keepFacts.map(mapId),
                };
            case "not_duplicates":
                return { ...change, records: change.records.map(mapId) };
            case "reject_record":
            case "delete_person":
            case "set_email":
                return { ...change, record: mapId(change.record) };
            case "person_to_thing":
                return {
                    ...change,
                    record: mapId(change.record),
                    type: mapId(change.type),
                    dropFacts: change.dropFacts.map(mapId),
                };
            case "reshape_relation":
                return {
                    ...change,
                    relation: mapId(change.relation),
                    subjectTypes: change.subjectTypes.map(mapId),
                    objectTypes: change.objectTypes.map(mapId),
                    dropFacts: change.dropFacts.map(mapId),
                };
            case "update_record":
                return {
                    ...change,
                    record: mapId(change.record),
                    ...(change.type ? { type: mapId(change.type) } : {}),
                };
            default:
                return { ...change, relation: mapId(change.relation) };
        }
    };
    const rows = proposals.map((proposal) => ({
        id: proposal.id,
        userId: ownerId,
        authorUserId:
            scope === "personal" ? ownerId : accountHere(proposal.authorUserId),
        clientId: proposal.clientId,
        title: encryptText(proposal.title),
        changes: storedChanges(
            // Nothing restored is applied, so the facts seen are not needed.
            proposal.changes.map((change) => {
                if (!isKnown(change)) return change;
                const { factIds: _factIds, ...stored } = change;
                return {
                    ...stored,
                    ...(stored.about ? { about: stored.about.map(mapId) } : {}),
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
                };
            }),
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
                    by: accountHere(outcome.by),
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
