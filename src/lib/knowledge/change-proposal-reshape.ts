/**
 * A relation given another shape by a proposal over MCP
 * (`change-proposals.ts`): other types of subject or object, or one value
 * instead of many. It stays the same relation, so its facts and what members
 * and suggestions adopted as it stay with it.
 *
 * The owner's facts the new shape has no place for block the proposal until
 * the agent names them. Members' go or become earlier values without a word:
 * naming them would tell the curator of private facts.
 */

import { and, asc, eq } from "drizzle-orm";
import type { db } from "@/db";
import { knowledgeFacts } from "@/db/schema";
import { AppError, ErrorCode } from "@/lib/errors";
import { factsCurrentAfterDeleting } from "@/lib/knowledge/fact-chains";
import {
    misfittingFacts,
    type RelationReshape,
    type RelationType,
    reshapeRelationInTx,
} from "@/lib/knowledge/vocabulary";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Pick<typeof db, "select">;

/** Another shape for one of the owner's relations. */
export type ReshapeChange = {
    op: "reshape_relation";
    relation: string;
    /** The owner's facts that go because the new shape has no place for them. */
    dropFacts: string[];
    reason: string;
} & RelationReshape;

/** What a new shape does to the owner's facts of the relation. */
interface ReshapeEffect {
    /** Those it does not take. */
    misfits: string[];
    /**
     * Where it keeps one value: those left current beside each other, or
     * those to choose from when all of them are named to go.
     */
    crowded: string[];
    /** Those named to go that need not. */
    needless: string[];
    /** Earlier values current again once the named ones go. */
    restored: string[];
    /** Where one of several values has to stay: those to choose from, and what stays. */
    settled: { among: string[]; stays: string[] }[];
}

/** What applying `change` now does to the owner's facts, the named ones gone. */
export async function reshapeEffect(
    executor: Executor,
    ownerId: string,
    change: ReshapeChange,
): Promise<ReshapeEffect> {
    const facts = await executor
        .select({
            id: knowledgeFacts.id,
            subjectKey: knowledgeFacts.subjectKey,
            replacedByFactId: knowledgeFacts.replacedByFactId,
            updatedAt: knowledgeFacts.updatedAt,
        })
        .from(knowledgeFacts)
        .where(
            and(
                eq(knowledgeFacts.userId, ownerId),
                eq(knowledgeFacts.relationKey, change.relation),
            ),
        )
        .orderBy(asc(knowledgeFacts.id));
    const misfits = (
        await misfittingFacts(
            executor,
            change.relation,
            {
                ...change,
                objectKind:
                    change.objectTypes.length > 0 ? "entity" : "literal",
            },
            ownerId,
        )
    ).map((fact) => fact.id);
    const keepsOne = change.cardinality === "one";
    const unfit = new Set(misfits);
    const dropped = new Set(change.dropFacts);
    const mayGo = new Set(misfits);
    const settled: ReshapeEffect["settled"] = [];
    const crowded: string[] = [];
    const restored: string[] = [];
    for (const group of Map.groupBy(
        facts,
        (fact) => fact.subjectKey,
    ).values()) {
        const current = group
            .filter((fact) => fact.replacedByFactId === null)
            .map((fact) => fact.id);
        const left = factsCurrentAfterDeleting(group, change.dropFacts, false);
        restored.push(...left.filter((id) => !current.includes(id)));
        if (!keepsOne) continue;
        const among = factsCurrentAfterDeleting(group, misfits, false);
        if (among.length < 2) continue;
        // An earlier value may go only when what replaced it goes too and would bring it back.
        for (const { id } of group) {
            if (!dropped.has(id)) continue;
            const others = change.dropFacts.filter((other) => other !== id);
            if (factsCurrentAfterDeleting(group, others, false).includes(id)) {
                mayGo.add(id);
            }
        }
        const stays = left.filter((id) => !unfit.has(id));
        settled.push({ among, stays });
        if (among.every((id) => dropped.has(id))) crowded.push(...among);
        else if (stays.length > 1) crowded.push(...stays);
    }
    return {
        misfits,
        crowded,
        needless: change.dropFacts.filter((id) => !mayGo.has(id)),
        restored,
        settled,
    };
}

/** Why a new shape cannot be given now. */
export interface ReshapeIssue {
    reason:
        | "object_kind"
        | "nothing_changes"
        | "unknown_type"
        | "does_not_fit"
        | "clash"
        | "refused";
    relation?: string;
    type?: string;
    factIds?: string[];
    message: string;
}

/** Most facts an issue lists; the message counts them all. */
const LISTED_FACTS = 50;

const sameTypes = (one: readonly string[], other: readonly string[]) =>
    new Set(one).size === new Set(other).size &&
    one.every((key) => other.includes(key));

/** Every reason not to give `relation` its new shape; the same when proposing and when applying. */
export async function reshapeIssues(
    executor: Executor,
    ownerId: string,
    change: ReshapeChange,
    relation: Pick<
        RelationType,
        "subjectTypes" | "objectTypes" | "objectKind" | "cardinality"
    >,
    knownTypes: ReadonlySet<string>,
): Promise<ReshapeIssue[]> {
    const about = { relation: change.relation };
    const unknown = [...change.subjectTypes, ...change.objectTypes].filter(
        (key) => !knownTypes.has(key),
    );
    if (unknown.length > 0) {
        return [...new Set(unknown)].map((type) => ({
            reason: "unknown_type",
            type,
            message: "Not a type of thing this Almanac knows",
        }));
    }
    if (
        (relation.objectKind === "literal") !==
        (change.objectTypes.length === 0)
    ) {
        return [
            {
                ...about,
                reason: "object_kind",
                message:
                    "A relation to text cannot become one to things, or the reverse; create another relation",
            },
        ];
    }
    if (
        sameTypes(relation.subjectTypes, change.subjectTypes) &&
        sameTypes(relation.objectTypes, change.objectTypes) &&
        relation.cardinality === change.cardinality
    ) {
        return [
            {
                ...about,
                reason: "nothing_changes",
                message: "The relation has this shape already",
            },
        ];
    }
    const { misfits, crowded, needless } = await reshapeEffect(
        executor,
        ownerId,
        change,
    );
    const issues: ReshapeIssue[] = [];
    const dropped = new Set(change.dropFacts);
    const unnamed = misfits.filter((id) => !dropped.has(id));
    if (unnamed.length > 0) {
        issues.push({
            ...about,
            reason: "does_not_fit",
            factIds: unnamed.slice(0, LISTED_FACTS),
            message: `The new shape does not take ${unnamed.length} facts of the relation; widen it, move them to another relation first, or name them in \`drop_facts\` to delete them`,
        });
    }
    const beside = crowded.filter((id) => !unnamed.includes(id));
    if (beside.length > 0) {
        issues.push({
            ...about,
            reason: "clash",
            factIds: beside.slice(0, LISTED_FACTS),
            message:
                "The relation would keep one value and these stand beside each other; name in `drop_facts` those that go, leaving one of each subject",
        });
    }
    if (needless.length > 0) {
        issues.push({
            ...about,
            reason: "refused",
            message: `These facts have a place in the new shape or are not this relation's, so they are not dropped: ${needless.join(", ")}`,
        });
    }
    return issues;
}

/** Give the relation its new shape inside the caller's transaction, once its fingerprint held. */
export async function applyReshapeInTx(
    tx: Tx,
    ownerId: string,
    change: ReshapeChange,
): Promise<void> {
    const { misfits, crowded, needless } = await reshapeEffect(
        tx,
        ownerId,
        change,
    );
    if (
        crowded.length > 0 ||
        needless.length > 0 ||
        misfits.some((id) => !change.dropFacts.includes(id))
    ) {
        throw new AppError(
            ErrorCode.CONFLICT,
            "The relation has facts its new shape has no place for",
            409,
        );
    }
    await reshapeRelationInTx(tx, {
        ownerUserId: ownerId,
        key: change.relation,
        shape: change,
        dropFacts: change.dropFacts,
    });
}
