/**
 * The facts a People or entity page shows about one person or entity: the
 * current ones the viewer may read (their own scope's and the
 * Organization's), grouped by relation, each with the other side's name,
 * and where it was said or written, from evidence on recordings and mail
 * the viewer can open.
 */

import { and, asc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "@/db";
import {
    type ChatterItemKind,
    chatterItems,
    knowledgeEntities,
    knowledgeFactEvidence,
    knowledgeFacts,
    knowledgeRelationTypes,
    people,
    recordings,
} from "@/db/schema";
import { decryptText } from "@/lib/encryption/fields";
import type { KnowledgeTarget } from "@/lib/knowledge/aliases";
import { entitiesVisibleTo } from "@/lib/knowledge/entities";
import { readWordings } from "@/lib/knowledge/fact-wordings";
import {
    orgOwnedCondition,
    visibleOwnerCondition,
} from "@/lib/knowledge/org-people";
import { peopleVisibleTo } from "@/lib/knowledge/people";
import { vocabularyVisibleTo } from "@/lib/knowledge/vocabulary";
import { getOrgUserId } from "@/lib/org/config";
import { hasAudio } from "@/lib/recordings/audio-availability";
import { sharedItemCondition } from "@/lib/sharing/shared";

export interface FactSide {
    kind: "person" | "entity" | "literal";
    /** Absent for text. */
    id?: string;
    text: string;
}

export interface PageEvidence {
    /** The recording or mail. */
    recordingId: string;
    kind: ChatterItemKind;
    audioAvailable: boolean;
    title: string;
    /** When the recording began or the mail was sent, ISO 8601. */
    recordedAt: string;
    /** Where in the recording; null for evidence in a mail. */
    startMs: number | null;
    /**
     * Written only in a quoted part of the mail: an earlier writer's words,
     * not the sender's.
     */
    quoted: boolean;
    /** Where the viewer opens it: their own, or the Organization's view. */
    view: "private" | "org";
}

export interface PageFact {
    id: string;
    /** Whether the page's person or entity is the fact's subject. */
    direction: "subject" | "object";
    other: FactSide;
    scope: "personal" | "org";
    origin: "recording" | "mail" | "manual";
    /** The names of relations since merged into this one that stated it. */
    earlierWordings: string[];
    evidence: PageEvidence[];
}

export interface PageRelation {
    key: string;
    label: string;
    facts: PageFact[];
}

function nodeOf(personId: string | null, entityId: string | null) {
    return personId
        ? { kind: "person" as const, id: personId }
        : { kind: "entity" as const, id: entityId ?? "" };
}

/**
 * Where each of `factIds` was said or written, on recordings and mail the
 * viewer can open: their own, or shared ones.
 */
async function evidenceByFactFor(
    viewerUserId: string,
    orgUserId: string | null,
    factIds: readonly string[],
): Promise<Map<string, PageEvidence[]>> {
    if (factIds.length === 0) return new Map();
    const evidence = await db
        .select({
            factId: knowledgeFactEvidence.factId,
            itemId: chatterItems.id,
            itemOwner: chatterItems.userId,
            kind: chatterItems.kind,
            title: chatterItems.title,
            audioId: recordings.id,
            audioReapedAt: recordings.audioReapedAt,
            audioDeletedAt: recordings.deletedAt,
            startTime: chatterItems.occurredAt,
            startMs: knowledgeFactEvidence.startMs,
            provenance: knowledgeFactEvidence.provenance,
        })
        .from(knowledgeFactEvidence)
        .innerJoin(
            chatterItems,
            eq(chatterItems.id, knowledgeFactEvidence.itemId),
        )
        .leftJoin(
            recordings,
            and(
                eq(recordings.id, chatterItems.id),
                eq(recordings.userId, chatterItems.userId),
            ),
        )
        .where(
            and(
                inArray(knowledgeFactEvidence.factId, [...factIds]),
                eq(knowledgeFactEvidence.status, "supported"),
                isNull(chatterItems.deletedAt),
                or(
                    eq(chatterItems.userId, viewerUserId),
                    orgUserId ? sharedItemCondition(orgUserId) : undefined,
                ),
            ),
        );
    const evidenceByFact = new Map<string, PageEvidence[]>();
    for (const row of evidence) {
        const list = evidenceByFact.get(row.factId) ?? [];
        const quoted = row.provenance === "quoted";
        const same = list.find(
            (item) =>
                item.recordingId === row.itemId && item.startMs === row.startMs,
        );
        if (same) {
            // Written by the sender somewhere in the mail too.
            same.quoted &&= quoted;
        } else {
            list.push({
                recordingId: row.itemId,
                kind: row.kind,
                audioAvailable: hasAudio(row),
                title: decryptText(row.title),
                recordedAt: row.startTime.toISOString(),
                startMs: row.startMs,
                quoted,
                view: row.itemOwner === viewerUserId ? "private" : "org",
            });
        }
        evidenceByFact.set(row.factId, list);
    }
    return evidenceByFact;
}

/** Facts with a relation, or naming a person or thing on either side. */
function factsAbout(about: { relationKey: string } | KnowledgeTarget) {
    if ("relationKey" in about) {
        return eq(knowledgeFacts.relationKey, about.relationKey);
    }
    return "personId" in about
        ? or(
              eq(knowledgeFacts.subjectPersonId, about.personId),
              eq(knowledgeFacts.objectPersonId, about.personId),
          )
        : or(
              eq(knowledgeFacts.subjectEntityId, about.entityId),
              eq(knowledgeFacts.objectEntityId, about.entityId),
          );
}

/** The facts about `target` that `viewerUserId` may read, by relation. */
export async function factsForPage(
    viewerUserId: string,
    orgUserId: string | null,
    target: KnowledgeTarget,
): Promise<PageRelation[]> {
    const facts = await db
        .select({
            id: knowledgeFacts.id,
            ownerIsOrg: orgOwnedCondition(knowledgeFacts.userId),
            subjectPersonId: knowledgeFacts.subjectPersonId,
            subjectEntityId: knowledgeFacts.subjectEntityId,
            relationKey: knowledgeFacts.relationKey,
            objectPersonId: knowledgeFacts.objectPersonId,
            objectEntityId: knowledgeFacts.objectEntityId,
            objectLiteral: knowledgeFacts.objectLiteral,
            origin: knowledgeFacts.origin,
            earlierWordings: knowledgeFacts.earlierWordings,
        })
        .from(knowledgeFacts)
        .where(
            and(
                factsAbout(target),
                isNull(knowledgeFacts.replacedByFactId),
                visibleOwnerCondition(knowledgeFacts.userId, viewerUserId),
            ),
        );
    if (facts.length === 0) return [];

    const evidenceByFact = await evidenceByFactFor(
        viewerUserId,
        orgUserId,
        facts.map((fact) => fact.id),
    );

    const sides = facts.map((fact) => {
        const subject = nodeOf(fact.subjectPersonId, fact.subjectEntityId);
        const isSubject =
            "personId" in target
                ? subject.kind === "person" && subject.id === target.personId
                : subject.kind === "entity" && subject.id === target.entityId;
        return {
            fact,
            direction: isSubject ? ("subject" as const) : ("object" as const),
            other: isSubject
                ? fact.objectLiteral
                    ? null
                    : nodeOf(fact.objectPersonId, fact.objectEntityId)
                : subject,
        };
    });
    const personIds = sides.flatMap((side) =>
        side.other?.kind === "person" ? [side.other.id] : [],
    );
    const entityIds = sides.flatMap((side) =>
        side.other?.kind === "entity" ? [side.other.id] : [],
    );
    const [personRows, entityRows, vocabulary] = await Promise.all([
        personIds.length > 0
            ? db
                  .select({ id: people.id, name: people.displayName })
                  .from(people)
                  .where(
                      and(
                          inArray(people.id, personIds),
                          peopleVisibleTo(viewerUserId),
                      ),
                  )
            : [],
        entityIds.length > 0
            ? db
                  .select({
                      id: knowledgeEntities.id,
                      name: knowledgeEntities.name,
                  })
                  .from(knowledgeEntities)
                  .where(
                      and(
                          inArray(knowledgeEntities.id, entityIds),
                          entitiesVisibleTo(viewerUserId),
                      ),
                  )
            : [],
        vocabularyVisibleTo(viewerUserId),
    ]);
    const names = new Map(
        [...personRows, ...entityRows].map((row) => [
            row.id,
            decryptText(row.name),
        ]),
    );
    const labels = new Map(
        vocabulary.relationTypes.map((relation) => [
            relation.key,
            relation.label,
        ]),
    );

    const byRelation = new Map<string, PageRelation>();
    for (const { fact, direction, other } of sides) {
        const evidenceList = evidenceByFact.get(fact.id) ?? [];
        // A fact from recordings or mail shows while the viewer can see
        // where it was said.
        if (fact.origin !== "manual" && evidenceList.length === 0) continue;
        let otherSide: FactSide;
        if (!other) {
            otherSide = {
                kind: "literal",
                text: decryptText(fact.objectLiteral ?? ""),
            };
        } else {
            const name = names.get(other.id);
            // The other side is someone the viewer may not see.
            if (name === undefined) continue;
            otherSide = { kind: other.kind, id: other.id, text: name };
        }
        const relation = byRelation.get(fact.relationKey) ?? {
            key: fact.relationKey,
            label: labels.get(fact.relationKey) ?? fact.relationKey,
            facts: [],
        };
        relation.facts.push({
            id: fact.id,
            direction,
            other: otherSide,
            scope: fact.ownerIsOrg ? "org" : "personal",
            origin: fact.origin,
            earlierWordings: readWordings(fact.earlierWordings),
            evidence: evidenceList.sort((a, b) =>
                b.recordedAt.localeCompare(a.recordedAt),
            ),
        });
        byRelation.set(fact.relationKey, relation);
    }
    return [...byRelation.values()].sort((a, b) =>
        a.label.localeCompare(b.label),
    );
}

/** One of an Almanac's facts, as it is listed under a proposal. */
export interface RelationPageFact {
    id: string;
    relation: { key: string; label: string };
    subject: FactSide;
    object: FactSide;
    origin: "recording" | "mail" | "manual";
    evidence: PageEvidence[];
}

/** How many facts `ownedFacts` reads at a time, and at most. */
const RELATION_FACT_BATCH = 200;
const RELATION_FACT_SCAN = 2000;

type RelationFactRow = {
    id: string;
    relationKey: string;
    subjectPersonId: string | null;
    subjectEntityId: string | null;
    objectPersonId: string | null;
    objectEntityId: string | null;
    objectLiteral: string | null;
    origin: RelationPageFact["origin"];
};

const relationFactColumns = {
    id: knowledgeFacts.id,
    relationKey: knowledgeFacts.relationKey,
    subjectPersonId: knowledgeFacts.subjectPersonId,
    subjectEntityId: knowledgeFacts.subjectEntityId,
    objectPersonId: knowledgeFacts.objectPersonId,
    objectEntityId: knowledgeFacts.objectEntityId,
    objectLiteral: knowledgeFacts.objectLiteral,
    origin: knowledgeFacts.origin,
};

/** Those of `facts` the viewer may read, with where each was said. */
async function readableRelationFacts(
    viewerUserId: string,
    ownerId: string,
    facts: readonly RelationFactRow[],
): Promise<RelationPageFact[]> {
    const evidenceByFact = await evidenceByFactFor(
        viewerUserId,
        await getOrgUserId(),
        facts.map((fact) => fact.id),
    );
    const nodes = facts.flatMap((fact) => [
        nodeOf(fact.subjectPersonId, fact.subjectEntityId),
        ...(fact.objectLiteral
            ? []
            : [nodeOf(fact.objectPersonId, fact.objectEntityId)]),
    ]);
    const personIds = [
        ...new Set(
            nodes.flatMap((node) => (node.kind === "person" ? [node.id] : [])),
        ),
    ];
    const entityIds = [
        ...new Set(
            nodes.flatMap((node) => (node.kind === "entity" ? [node.id] : [])),
        ),
    ];
    const relationKeys = [...new Set(facts.map((fact) => fact.relationKey))];
    const [relationRows, personRows, entityRows] = await Promise.all([
        relationKeys.length > 0
            ? db
                  .select({
                      key: knowledgeRelationTypes.key,
                      label: knowledgeRelationTypes.label,
                  })
                  .from(knowledgeRelationTypes)
                  .where(
                      and(
                          inArray(knowledgeRelationTypes.key, relationKeys),
                          or(
                              isNull(knowledgeRelationTypes.userId),
                              visibleOwnerCondition(
                                  knowledgeRelationTypes.userId,
                                  ownerId,
                              ),
                          ),
                      ),
                  )
            : [],
        personIds.length > 0
            ? db
                  .select({ id: people.id, name: people.displayName })
                  .from(people)
                  .where(
                      and(
                          inArray(people.id, personIds),
                          peopleVisibleTo(viewerUserId),
                      ),
                  )
            : [],
        entityIds.length > 0
            ? db
                  .select({
                      id: knowledgeEntities.id,
                      name: knowledgeEntities.name,
                  })
                  .from(knowledgeEntities)
                  .where(
                      and(
                          inArray(knowledgeEntities.id, entityIds),
                          entitiesVisibleTo(viewerUserId),
                      ),
                  )
            : [],
    ]);
    const names = new Map(
        [...personRows, ...entityRows].map((row) => [
            row.id,
            decryptText(row.name),
        ]),
    );
    const relationLabels = new Map(
        relationRows.map((row) => [row.key, decryptText(row.label)]),
    );
    const sideOf = (node: ReturnType<typeof nodeOf>): FactSide | null => {
        const name = names.get(node.id);
        return name === undefined
            ? null
            : { kind: node.kind, id: node.id, text: name };
    };
    const readable: RelationPageFact[] = [];
    for (const fact of facts) {
        const evidence = evidenceByFact.get(fact.id) ?? [];
        if (fact.origin !== "manual" && evidence.length === 0) continue;
        const subject = sideOf(
            nodeOf(fact.subjectPersonId, fact.subjectEntityId),
        );
        const object: FactSide | null = fact.objectLiteral
            ? { kind: "literal", text: decryptText(fact.objectLiteral) }
            : sideOf(nodeOf(fact.objectPersonId, fact.objectEntityId));
        if (!subject || !object) continue;
        readable.push({
            id: fact.id,
            relation: {
                key: fact.relationKey,
                label: relationLabels.get(fact.relationKey) ?? fact.relationKey,
            },
            subject,
            object,
            origin: fact.origin,
            evidence: evidence.sort((a, b) =>
                b.recordedAt.localeCompare(a.recordedAt),
            ),
        });
    }
    return readable;
}

/**
 * Those of the owner's facts `factIds` the viewer may read: a fact
 * from recordings or mail while they can open where it was said.
 */
export async function readableOwnedFacts(
    viewerUserId: string,
    ownerId: string,
    factIds: readonly string[],
): Promise<Map<string, RelationPageFact>> {
    if (factIds.length === 0) return new Map();
    const rows: RelationFactRow[] = await db
        .select(relationFactColumns)
        .from(knowledgeFacts)
        .where(
            and(
                eq(knowledgeFacts.userId, ownerId),
                inArray(knowledgeFacts.id, [...new Set(factIds)]),
            ),
        );
    const readable = await readableRelationFacts(viewerUserId, ownerId, rows);
    return new Map(readable.map((fact) => [fact.id, fact]));
}

/**
 * The owner's current facts of one relation, or about one person or
 * thing, the viewer may read,
 * at most `limit`, each with where it was said or written, read in id
 * order a batch at a time and at most {@link RELATION_FACT_SCAN} of them.
 * `total` counts every one, those the viewer cannot read included.
 */
export async function ownedFacts(
    viewerUserId: string,
    ownerId: string,
    about: { relationKey: string } | KnowledgeTarget,
    limit: number,
): Promise<{ facts: RelationPageFact[]; total: number }> {
    const current = and(
        eq(knowledgeFacts.userId, ownerId),
        factsAbout(about),
        isNull(knowledgeFacts.replacedByFactId),
    );
    const [counted] = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(knowledgeFacts)
        .where(current);
    const readable: RelationPageFact[] = [];
    let after: string | null = null;
    let scanned = 0;
    while (readable.length < limit && scanned < RELATION_FACT_SCAN) {
        const batch: RelationFactRow[] = await db
            .select(relationFactColumns)
            .from(knowledgeFacts)
            .where(
                and(current, after ? gt(knowledgeFacts.id, after) : undefined),
            )
            .orderBy(asc(knowledgeFacts.id))
            .limit(RELATION_FACT_BATCH);
        const last = batch.at(-1);
        if (!last) break;
        scanned += batch.length;
        after = last.id;
        const found = await readableRelationFacts(viewerUserId, ownerId, batch);
        readable.push(...found.slice(0, limit - readable.length));
        if (batch.length < RELATION_FACT_BATCH) break;
    }
    return { facts: readable, total: counted?.total ?? 0 };
}
