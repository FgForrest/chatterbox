/**
 * Which facts of a waiting review the Almanac holds already, asked when the
 * review is read or finished. The run compared them too, but a fact about a
 * speaker nobody had named yet had no subject to compare, and another review
 * may have confirmed one since.
 */

import {
    and,
    eq,
    exists,
    inArray,
    isNotNull,
    isNull,
    or,
    type SQL,
} from "drizzle-orm";
import { db } from "@/db";
import {
    knowledgeEntities,
    knowledgeFactEvidence,
    knowledgeFacts,
    mailParticipants,
    people,
    transcriptSpeakers,
} from "@/db/schema";
import { decryptJsonField } from "@/lib/encryption/fields";
import { nodeKey } from "@/lib/knowledge/fact-rules";
import { objectKeyOf } from "@/lib/knowledge/facts";
import { readableScopes } from "@/lib/knowledge/scope";
import { speakerKey } from "@/lib/knowledge/speaker-label-rules";
import type { LearnObject, LearnSubject } from "@/lib/learn/output";
import {
    type FactKnownTo,
    needsLearnReview,
    withoutKnownFacts,
} from "@/lib/learn/review-policy";

type Executor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

interface FactPayload {
    subject: LearnSubject;
    relationKey: string;
    object: LearnObject;
}

/** A fact held under each subject (`nodeKey`), the run's own scope first. */
export type HeldFacts = ReadonlyMap<string, { factId: string }>;

/** The records the payloads name that were merged away, and what each became. */
async function mergedInto(
    executor: Executor,
    payloads: readonly FactPayload[],
    scopes: readonly string[],
): Promise<Map<string, string>> {
    const personIds = new Set<string>();
    const entityIds = new Set<string>();
    for (const side of payloads.flatMap((one) => [one.subject, one.object])) {
        if ("personId" in side) personIds.add(side.personId);
        if ("entityId" in side) entityIds.add(side.entityId);
    }
    const moved = new Map<string, string>();
    if (personIds.size > 0) {
        const rows = await executor
            .select({ id: people.id, into: people.mergedIntoId })
            .from(people)
            .where(
                and(
                    inArray(people.id, [...personIds]),
                    inArray(people.userId, [...scopes]),
                    isNotNull(people.mergedIntoId),
                ),
            );
        for (const row of rows) if (row.into) moved.set(row.id, row.into);
    }
    if (entityIds.size > 0) {
        const rows = await executor
            .select({
                id: knowledgeEntities.id,
                into: knowledgeEntities.mergedIntoId,
            })
            .from(knowledgeEntities)
            .where(
                and(
                    inArray(knowledgeEntities.id, [...entityIds]),
                    inArray(knowledgeEntities.userId, [...scopes]),
                    isNotNull(knowledgeEntities.mergedIntoId),
                ),
            );
        for (const row of rows) if (row.into) moved.set(row.id, row.into);
    }
    return moved;
}

/**
 * The facts `scopes` hold with each item's relation and object, by item id:
 * current ones the Almanac shows, under every subject. `ownScope` is the
 * scope the review writes, whose fact wins over another scope's.
 */
export async function heldFactsFor(
    executor: Executor,
    items: readonly { id: string; payload: FactPayload }[],
    scopes: readonly string[],
    ownScope: string,
): Promise<{
    held: Map<string, HeldFacts>;
    subjectKeyOf: (node: { personId: string } | { entityId: string }) => string;
}> {
    const moved = await mergedInto(
        executor,
        items.map((item) => item.payload),
        scopes,
    );
    const live = <T extends { personId: string } | { entityId: string }>(
        node: T,
    ) =>
        "personId" in node
            ? { personId: moved.get(node.personId) ?? node.personId }
            : { entityId: moved.get(node.entityId) ?? node.entityId };
    const subjectKeyOf = (node: { personId: string } | { entityId: string }) =>
        nodeKey(live(node));

    const wanted = new Map<string, { relationKey: string; key: string }>();
    for (const { id, payload } of items) {
        const { object, relationKey } = payload;
        // A record this review proposes to add has no facts yet.
        if ("newRef" in object) continue;
        const key =
            "literal" in object
                ? literalKeyOf(object.literal)
                : objectKeyOf(live(object));
        if (key) wanted.set(id, { relationKey, key });
    }
    const held = new Map<string, HeldFacts>();
    if (wanted.size === 0) return { held, subjectKeyOf };

    const pairs: SQL[] = [];
    for (const { relationKey, key } of wanted.values()) {
        const pair = and(
            eq(knowledgeFacts.relationKey, relationKey),
            eq(knowledgeFacts.objectKey, key),
        );
        if (pair) pairs.push(pair);
    }
    const rows = await executor
        .select({
            id: knowledgeFacts.id,
            userId: knowledgeFacts.userId,
            subjectKey: knowledgeFacts.subjectKey,
            relationKey: knowledgeFacts.relationKey,
            objectKey: knowledgeFacts.objectKey,
        })
        .from(knowledgeFacts)
        .where(
            and(
                inArray(knowledgeFacts.userId, [...scopes]),
                isNull(knowledgeFacts.replacedByFactId),
                or(...pairs),
                or(
                    eq(knowledgeFacts.origin, "manual"),
                    exists(
                        executor
                            .select({ id: knowledgeFactEvidence.id })
                            .from(knowledgeFactEvidence)
                            .where(
                                and(
                                    eq(
                                        knowledgeFactEvidence.factId,
                                        knowledgeFacts.id,
                                    ),
                                    eq(
                                        knowledgeFactEvidence.status,
                                        "supported",
                                    ),
                                ),
                            ),
                    ),
                ),
            ),
        );
    for (const [id, want] of wanted) {
        const bySubject = new Map<string, { factId: string }>();
        for (const row of rows) {
            if (
                row.relationKey !== want.relationKey ||
                row.objectKey !== want.key ||
                (bySubject.has(row.subjectKey) && row.userId !== ownScope)
            )
                continue;
            bySubject.set(row.subjectKey, { factId: row.id });
        }
        if (bySubject.size > 0) held.set(id, bySubject);
    }
    return { held, subjectKeyOf };
}

/** `objectKeyOf` of words, or null for words no fact could hold. */
function literalKeyOf(literal: string): string | null {
    try {
        return objectKeyOf({ literal });
    } catch {
        return null;
    }
}

/** The run a waiting review belongs to, as far as its speakers go. */
interface ReviewedRun {
    userId: string;
    scopeUserId: string;
    itemId: string;
    transcriptionId: string | null;
    view: "private" | "org";
}

/** Who the labels of a run's transcript, or a mail's participants, are now. */
async function answeredLabels(
    executor: Executor,
    run: ReviewedRun,
): Promise<Map<string, string | null>> {
    if (run.transcriptionId === null) {
        const rows = await executor
            .select({
                label: mailParticipants.ref,
                personId: mailParticipants.personId,
            })
            .from(mailParticipants)
            .where(
                and(
                    eq(mailParticipants.itemId, run.itemId),
                    eq(mailParticipants.userId, run.userId),
                    isNotNull(mailParticipants.personId),
                ),
            );
        return new Map(rows.map((row) => [row.label, row.personId]));
    }
    const rows = await executor
        .select({
            label: transcriptSpeakers.label,
            personId: transcriptSpeakers.personId,
            markedUnknown: transcriptSpeakers.markedUnknown,
        })
        .from(transcriptSpeakers)
        .where(
            and(
                eq(transcriptSpeakers.userId, run.userId),
                eq(transcriptSpeakers.transcriptionId, run.transcriptionId),
                or(
                    eq(transcriptSpeakers.status, "confirmed"),
                    eq(transcriptSpeakers.markedUnknown, true),
                ),
            ),
        );
    return new Map(
        rows.map((row) => [
            speakerKey(row.label),
            row.markedUnknown ? null : row.personId,
        ]),
    );
}

/**
 * For each fact of a waiting review, whether the Almanac holds it (`true`),
 * or for whom it would when its speaker is still to be named: the ids of
 * those people, for the review to follow as the reviewer picks someone.
 */
export async function factsKnownTo(
    executor: Executor,
    run: ReviewedRun,
    items: readonly { id: string; kind: string; payload: unknown }[],
    orgUserId: string | null,
): Promise<Map<string, FactKnownTo>> {
    const facts = items.flatMap((item) => {
        const payload = item.payload as Partial<FactPayload> | null;
        return item.kind === "fact" && payload?.subject && payload.object
            ? [{ id: item.id, payload: payload as FactPayload }]
            : [];
    });
    const known = new Map<string, FactKnownTo>();
    if (facts.length === 0) return known;
    const { held, subjectKeyOf } = await heldFactsFor(
        executor,
        facts,
        readableScopes(
            {
                kind: "recording",
                ownerUserId: run.userId,
                shared: run.view === "org",
            },
            orgUserId,
        ),
        run.scopeUserId,
    );
    if (held.size === 0) return known;
    const answered = await answeredLabels(executor, run);
    for (const { id, payload } of facts) {
        const bySubject = held.get(id);
        const { subject } = payload;
        if (!bySubject || "newRef" in subject) continue;
        if (!("speakerLabel" in subject)) {
            if (bySubject.has(subjectKeyOf(subject))) known.set(id, true);
            continue;
        }
        const label =
            run.transcriptionId === null
                ? subject.speakerLabel
                : speakerKey(subject.speakerLabel);
        if (answered.has(label)) {
            const personId = answered.get(label);
            if (personId && bySubject.has(nodeKey({ personId })))
                known.set(id, true);
            continue;
        }
        const personIds = [...bySubject.keys()].flatMap((key) =>
            key.startsWith("p:") ? [key.slice(2)] : [],
        );
        if (personIds.length > 0) known.set(id, personIds);
    }
    return known;
}

/**
 * How many stored items of one ready run still wait for the reviewer, the
 * facts the Almanac holds already left out.
 */
export async function countWaitingFindings(
    run: ReviewedRun,
    rows: readonly {
        id: string;
        kind: string;
        payload: unknown;
        choice: unknown;
    }[],
    orgUserId: string | null,
): Promise<number> {
    const hasFacts = rows.some((row) => row.kind === "fact");
    // Counted on every status poll, so only what the count depends on is
    // decrypted: speakers, and with facts also who a new record is.
    const items = rows.map((row) => {
        const needed =
            row.kind === "speaker" ||
            row.kind === "fact" ||
            (hasFacts && row.kind === "new_record");
        return {
            id: row.id,
            kind: row.kind,
            payload: needed ? decryptJsonField<unknown>(row.payload) : null,
            choice: needed ? decryptJsonField<unknown>(row.choice) : null,
        };
    });
    const known = await factsKnownTo(db, run, items, orgUserId);
    return withoutKnownFacts(
        items.map((item) => ({ ...item, knownTo: known.get(item.id) })),
    ).filter(needsLearnReview).length;
}
