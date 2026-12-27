import { and, desc, eq, exists, gte, inArray, isNull, ne } from "drizzle-orm";
import { db } from "@/db";
import {
    lockCareRecords,
    shareRecordHasOtherSources,
    shareRecordWasMerged,
} from "@/db/queries/almanac-share";
import {
    type AlmanacAdditionKind,
    almanacShareChanges,
    almanacShareEvents,
    chatterItems,
    knowledgeAliases,
    knowledgeEntities,
    knowledgeFacts,
    people,
    personEmails,
    transcriptCorrections,
    users,
} from "@/db/schema";
import { retryOnDeadlock } from "@/lib/deadlock-retry";
import { decryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import { requireCareCurator } from "@/lib/knowledge/care-access";
import { forgetProposedNamesInTx } from "@/lib/knowledge/change-proposal-erasure";
import { deleteEntityInTx } from "@/lib/knowledge/entities";
import { deleteFactsInTx } from "@/lib/knowledge/fact-chains";
import {
    lockOrgPeople,
    lockRecordingsNaming,
    recordingSharedCondition,
} from "@/lib/knowledge/org-people";
import { deletePersonInTx } from "@/lib/knowledge/people";
import { bumpScopeInTx } from "@/lib/knowledge/scope-generation";
import { type ShareRow, shareRowsInTx } from "@/lib/knowledge/share-provenance";
import { vocabularyVisibleTo } from "@/lib/knowledge/vocabulary";
import { forgetPeopleInRecordingProposalsInTx } from "@/lib/recordings/change-proposal-erasure";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Reader = Pick<typeof db, "select" | "execute">;
type Change = typeof almanacShareChanges.$inferSelect;
export type KeptReason = NonNullable<Change["keptReason"]>;
export interface ShareAddition {
    id: string;
    kind: AlmanacAdditionKind;
    targetId: string;
    personId: string | null;
    entityId: string | null;
    label: string | null;
    /** Of a fact, what it says of the two in `label`. */
    relation: { key: string; label: string } | null;
    removedAt: string | null;
    keptReason: KeptReason | null;
}
export interface SharedAdditionsGroup {
    id: string;
    item: { id: string; title: string } | null;
    sharer: string | null;
    createdAt: string;
    undoneAt: string | null;
    additions: ShareAddition[];
    nextOffset: number | null;
}
export interface ShareUndoResult {
    removed: string[];
    kept: { id: string; reason: KeptReason }[];
}

/** What each addition is called now; none for one that is gone. */
async function additionLabels(
    scope: string,
    changes: Change[],
): Promise<Map<string, Pick<ShareAddition, "label" | "relation">>> {
    const ids = (kind: AlmanacAdditionKind) =>
        changes.filter((row) => row.kind === kind).map((row) => row.targetId);
    const [aliases, emails, corrections, facts] = await Promise.all([
        ids("alias").length
            ? db
                  .select()
                  .from(knowledgeAliases)
                  .where(
                      and(
                          eq(knowledgeAliases.userId, scope),
                          inArray(knowledgeAliases.id, ids("alias")),
                      ),
                  )
            : [],
        ids("email").length
            ? db
                  .select()
                  .from(personEmails)
                  .where(
                      and(
                          eq(personEmails.userId, scope),
                          inArray(personEmails.emailHash, ids("email")),
                      ),
                  )
            : [],
        ids("correction").length
            ? db
                  .select()
                  .from(transcriptCorrections)
                  .where(
                      and(
                          eq(transcriptCorrections.userId, scope),
                          inArray(transcriptCorrections.id, ids("correction")),
                      ),
                  )
            : [],
        ids("fact").length
            ? db
                  .select()
                  .from(knowledgeFacts)
                  .where(
                      and(
                          eq(knowledgeFacts.userId, scope),
                          inArray(knowledgeFacts.id, ids("fact")),
                      ),
                  )
            : [],
    ]);
    const personIds = [
        ...new Set([
            ...ids("person"),
            ...facts
                .flatMap((row) => [row.subjectPersonId, row.objectPersonId])
                .filter((id): id is string => Boolean(id)),
        ]),
    ];
    const entityIds = [
        ...new Set([
            ...ids("entity"),
            ...facts
                .flatMap((row) => [row.subjectEntityId, row.objectEntityId])
                .filter((id): id is string => Boolean(id)),
        ]),
    ];
    const [persons, entities] = await Promise.all([
        personIds.length
            ? db
                  .select()
                  .from(people)
                  .where(
                      and(
                          eq(people.userId, scope),
                          inArray(people.id, personIds),
                      ),
                  )
            : [],
        entityIds.length
            ? db
                  .select()
                  .from(knowledgeEntities)
                  .where(
                      and(
                          eq(knowledgeEntities.userId, scope),
                          inArray(knowledgeEntities.id, entityIds),
                      ),
                  )
            : [],
    ]);
    const names = new Map([
        ...persons.map(
            (row) => [row.id, decryptText(row.displayName)] as const,
        ),
        ...entities.map((row) => [row.id, decryptText(row.name)] as const),
    ]);
    const relations = new Map(
        facts.length > 0
            ? (await vocabularyVisibleTo(scope)).relationTypes.map(
                  ({ key, label }) => [key, { key, label }],
              )
            : [],
    );
    const labels = new Map<string, Pick<ShareAddition, "label" | "relation">>();
    for (const row of changes) {
        let label: string | null = null;
        let relation: ShareAddition["relation"] = null;
        if (row.kind === "person" || row.kind === "entity")
            label = names.get(row.targetId) ?? null;
        else if (row.kind === "alias") {
            const alias = aliases.find((alias) => alias.id === row.targetId);
            label = alias ? decryptText(alias.text) : null;
        } else if (row.kind === "email") {
            const email = emails.find(
                (email) => email.emailHash === row.targetId,
            );
            label = email ? decryptText(email.email) : null;
        } else if (row.kind === "correction") {
            const correction = corrections.find(
                (correction) => correction.id === row.targetId,
            );
            label = correction
                ? [
                      decryptText(correction.heard),
                      correction.replacement
                          ? decryptText(correction.replacement)
                          : names.get(
                                correction.targetPersonId ??
                                    correction.targetEntityId ??
                                    "",
                            ),
                  ]
                      .filter(Boolean)
                      .join(" → ")
                : null;
        } else {
            const fact = facts.find((fact) => fact.id === row.targetId);
            relation = relations.get(fact?.relationKey ?? "") ?? null;
            label = fact
                ? [
                      names.get(
                          fact.subjectPersonId ?? fact.subjectEntityId ?? "",
                      ),
                      fact.objectLiteral
                          ? decryptText(fact.objectLiteral)
                          : names.get(
                                fact.objectPersonId ??
                                    fact.objectEntityId ??
                                    "",
                            ),
                  ]
                      .filter(Boolean)
                      .join(" · ")
                : null;
        }
        if (label) labels.set(row.id, { label, relation });
    }
    return labels;
}

/** The recording or mail of a share, as the Organization sees it now; null once it is not shared. */
async function sharedItem(
    itemId: string | null,
): Promise<{ id: string; title: string } | null> {
    if (!itemId) return null;
    const [item] = await db
        .select({ id: chatterItems.id, title: chatterItems.title })
        .from(chatterItems)
        .where(
            and(
                eq(chatterItems.id, itemId),
                isNull(chatterItems.deletedAt),
                recordingSharedCondition(chatterItems.id),
            ),
        )
        .limit(1);
    return item ? { id: item.id, title: decryptText(item.title) } : null;
}

async function sharerName(userId: string | null): Promise<string | null> {
    if (!userId) return null;
    const [sharer] = await db
        .select({ name: users.name })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
    return sharer?.name ?? null;
}

/** Show only the item's current Organization view, never the sharer's private title after withdrawal. */
export async function getSharedAdditions(
    actorId: string,
    eventId: string,
    additionOffset = 0,
): Promise<SharedAdditionsGroup> {
    const scope = await requireCareCurator(actorId);
    const [event] = await db
        .select({
            id: almanacShareEvents.id,
            itemId: almanacShareEvents.itemId,
            sharedByUserId: almanacShareEvents.sharedByUserId,
            createdAt: almanacShareEvents.createdAt,
            undoneAt: almanacShareEvents.undoneAt,
        })
        .from(almanacShareEvents)
        .where(
            and(
                eq(almanacShareEvents.userId, scope),
                eq(almanacShareEvents.id, eventId),
                exists(
                    db
                        .select({ id: almanacShareChanges.id })
                        .from(almanacShareChanges)
                        .where(
                            and(
                                eq(almanacShareChanges.userId, scope),
                                eq(almanacShareChanges.eventId, eventId),
                                eq(almanacShareChanges.added, true),
                            ),
                        ),
                ),
            ),
        )
        .limit(1);
    if (!event)
        throw new AppError(ErrorCode.NOT_FOUND, "Share event not found", 404);
    const changes = await db
        .select()
        .from(almanacShareChanges)
        .where(
            and(
                eq(almanacShareChanges.userId, scope),
                eq(almanacShareChanges.eventId, event.id),
                eq(almanacShareChanges.added, true),
            ),
        )
        .orderBy(almanacShareChanges.id)
        .offset(additionOffset)
        .limit(101);
    const [item, sharer] = await Promise.all([
        sharedItem(event.itemId),
        sharerName(event.sharedByUserId),
    ]);
    const page = changes.slice(0, 100);
    const labels = await additionLabels(scope, page);
    return {
        id: event.id,
        item,
        sharer,
        createdAt: event.createdAt.toISOString(),
        undoneAt: event.undoneAt?.toISOString() ?? null,
        additions: page.map((row) => ({
            id: row.id,
            kind: row.kind,
            targetId: row.targetId,
            personId: row.recordPersonId,
            entityId: row.recordEntityId,
            label: labels.get(row.id)?.label ?? null,
            relation: labels.get(row.id)?.relation ?? null,
            removedAt: row.removedAt?.toISOString() ?? null,
            keptReason: row.keptReason,
        })),
        nextOffset: changes.length > 100 ? additionOffset + 100 : null,
    };
}

/** Most additions an undo shows by name. */
const SHOWN_ADDITIONS = 100;

/** What undoing additions of a share would do, for the curator who decides. */
export interface ShareUndoView {
    /** The recording or mail while it is shared. */
    item: { id: string; title: string } | null;
    sharer: string | null;
    sharedAt: string;
    /** What goes, at most the first hundred. */
    additions: Pick<ShareAddition, "kind" | "label" | "relation">[];
    kept: { reason: KeptReason; count: number }[];
}

/** Undoing `additionIds` of a share, or all of it, as a curator sees it before deciding; the caller checked they are one. */
export async function shareUndoView(
    scope: string,
    eventId: string,
    additionIds: readonly string[] | null,
): Promise<ShareUndoView | null> {
    const preview = await previewShareUndo(db, scope, eventId, additionIds);
    if (!preview) return null;
    const shown = preview.removed.slice(0, SHOWN_ADDITIONS);
    const [item, sharer, labels] = await Promise.all([
        sharedItem(preview.itemId),
        sharerName(preview.sharedByUserId),
        additionLabels(scope, shown),
    ]);
    return {
        item,
        sharer,
        sharedAt: preview.createdAt.toISOString(),
        additions: shown.map((row) => ({
            kind: row.kind,
            label: labels.get(row.id)?.label ?? null,
            relation: labels.get(row.id)?.relation ?? null,
        })),
        kept: [
            ...Map.groupBy(preview.kept, ({ reason }) => reason).entries(),
        ].map(([reason, rows]) => ({ reason, count: rows.length })),
    };
}

/** How long after a share an agent is offered what it added, as folders point at problems it brought. */
const RECENT_SHARE_DAYS = 14;
/** Most shares an agent is offered at once. */
const RECENT_SHARES = 100;

/** A share that added something still there, for a curator's agent. */
export interface RecentShare {
    id: string;
    itemId: string | null;
    sharedAt: string;
    /** What it added and is not taken back, at most the first hundred. */
    additions: Pick<
        ShareAddition,
        "id" | "kind" | "targetId" | "personId" | "entityId" | "label"
    >[];
    total: number;
}

/** The latest shares, not undone, that added something to the Organization's Almanac; `more` when older ones are left out. */
export async function recentShareAdditions(
    actorId: string,
): Promise<{ shares: RecentShare[]; more: boolean }> {
    const scope = await requireCareCurator(actorId);
    const since = new Date(Date.now() - RECENT_SHARE_DAYS * 86_400_000);
    const there = and(
        eq(almanacShareChanges.userId, scope),
        eq(almanacShareChanges.added, true),
        isNull(almanacShareChanges.removedAt),
    );
    const events = await db
        .select()
        .from(almanacShareEvents)
        .where(
            and(
                eq(almanacShareEvents.userId, scope),
                isNull(almanacShareEvents.undoneAt),
                gte(almanacShareEvents.createdAt, since),
                exists(
                    db
                        .select({ id: almanacShareChanges.id })
                        .from(almanacShareChanges)
                        .where(
                            and(
                                there,
                                eq(
                                    almanacShareChanges.eventId,
                                    almanacShareEvents.id,
                                ),
                            ),
                        ),
                ),
            ),
        )
        .orderBy(desc(almanacShareEvents.createdAt), almanacShareEvents.id)
        .limit(RECENT_SHARES + 1);
    const listed = events.slice(0, RECENT_SHARES);
    const changes =
        listed.length > 0
            ? await db
                  .select()
                  .from(almanacShareChanges)
                  .where(
                      and(
                          there,
                          inArray(
                              almanacShareChanges.eventId,
                              listed.map(({ id }) => id),
                          ),
                      ),
                  )
                  .orderBy(almanacShareChanges.id)
            : [];
    const byEvent = Map.groupBy(changes, ({ eventId }) => eventId);
    const shown = new Map(
        listed.map(({ id }) => [
            id,
            (byEvent.get(id) ?? []).slice(0, SHOWN_ADDITIONS),
        ]),
    );
    const labels = await additionLabels(scope, [...shown.values()].flat());
    return {
        shares: listed.map((event) => ({
            id: event.id,
            itemId: event.itemId,
            sharedAt: event.createdAt.toISOString(),
            additions: (shown.get(event.id) ?? []).map((row) => ({
                id: row.id,
                kind: row.kind,
                targetId: row.targetId,
                personId: row.recordPersonId,
                entityId: row.recordEntityId,
                label: labels.get(row.id)?.label ?? null,
            })),
            total: byEvent.get(event.id)?.length ?? 0,
        })),
        more: events.length > RECENT_SHARES,
    };
}

async function currentRow(
    tx: Pick<typeof db, "select">,
    scope: string,
    change: Change,
): Promise<ShareRow | undefined> {
    const target =
        change.kind === "person"
            ? { personId: change.targetId }
            : change.kind === "entity"
              ? { entityId: change.targetId }
              : change.kind === "fact"
                ? { factId: change.targetId }
                : change.kind === "correction"
                  ? { correctionId: change.targetId }
                  : change.recordPersonId
                    ? { personId: change.recordPersonId }
                    : { entityId: change.recordEntityId ?? "" };
    return (await shareRowsInTx(tx, scope, target)).find(
        (row) => row.kind === change.kind && row.id === change.targetId,
    );
}

type ShareEventRow = typeof almanacShareEvents.$inferSelect;

/** What undoing additions of a share would remove, and what it would keep and why. */
interface UndoPlan {
    removable: Map<string, Change>;
    reasons: Map<string, KeptReason>;
}

/** Decide about each of `selected`, additions of one share: only what nobody touched or uses goes. */
async function planUndo(
    executor: Reader,
    scope: string,
    event: ShareEventRow,
    selected: readonly Change[],
): Promise<UndoPlan> {
    const removable = new Map<string, Change>();
    const reasons = new Map<string, KeptReason>();
    for (const change of selected) {
        if (change.removedAt) continue;
        if (
            (change.kind === "person" || change.kind === "entity") &&
            (await shareRecordWasMerged(
                executor,
                scope,
                change.kind,
                change.targetId,
            ))
        ) {
            reasons.set(change.id, "merged");
            continue;
        }
        const current = await currentRow(executor, scope, change);
        if (!current) {
            reasons.set(change.id, "gone");
            continue;
        }
        const [later] = await executor
            .select({ id: almanacShareChanges.id })
            .from(almanacShareChanges)
            .innerJoin(
                almanacShareEvents,
                eq(almanacShareEvents.id, almanacShareChanges.eventId),
            )
            .where(
                and(
                    eq(almanacShareChanges.userId, scope),
                    eq(almanacShareChanges.kind, change.kind),
                    eq(almanacShareChanges.targetId, change.targetId),
                    ne(almanacShareChanges.eventId, event.id),
                    gte(almanacShareEvents.createdAt, event.createdAt),
                ),
            )
            .limit(1);
        if (later) {
            reasons.set(change.id, "later_share");
            continue;
        }
        if (current.fingerprint !== change.fingerprint) {
            reasons.set(change.id, "changed");
            continue;
        }
        removable.set(change.id, change);
    }
    for (const change of [...removable.values()].filter(
        (row) => row.kind === "fact",
    )) {
        const [dependent] = await executor
            .select({ id: knowledgeFacts.id })
            .from(knowledgeFacts)
            .where(eq(knowledgeFacts.replacedByFactId, change.targetId))
            .limit(1);
        if (dependent) {
            removable.delete(change.id);
            reasons.set(change.id, "other_source");
        }
    }
    for (const change of [...removable.values()].filter(
        (row) => row.kind === "correction",
    )) {
        const aliases = await executor
            .select({ id: knowledgeAliases.id })
            .from(knowledgeAliases)
            .where(eq(knowledgeAliases.correctionId, change.targetId));
        if (
            aliases.some(
                (alias) =>
                    ![...removable.values()].some(
                        (row) =>
                            row.kind === "alias" && row.targetId === alias.id,
                    ),
            )
        ) {
            removable.delete(change.id);
            reasons.set(change.id, "other_source");
        }
    }
    const targets = (kind: AlmanacAdditionKind) =>
        [...removable.values()]
            .filter((row) => row.kind === kind)
            .map((row) => row.targetId);
    for (const change of [...removable.values()].filter(
        (row) => row.kind === "person" || row.kind === "entity",
    )) {
        if (
            await shareRecordHasOtherSources(executor, {
                scope,
                kind: change.kind as "person" | "entity",
                id: change.targetId,
                itemId: event.itemId,
                since: event.createdAt,
                facts: targets("fact"),
                corrections: targets("correction"),
                aliases: targets("alias"),
                emails: targets("email"),
            })
        ) {
            removable.delete(change.id);
            reasons.set(change.id, "other_source");
        }
    }
    return { removable, reasons };
}

/** The share `eventId` recorded in `scope`, and what it added there. */
async function shareAdditions(
    executor: Reader,
    scope: string,
    eventId: string,
): Promise<{ event: ShareEventRow; additions: Change[] } | null> {
    const [event] = await executor
        .select()
        .from(almanacShareEvents)
        .where(
            and(
                eq(almanacShareEvents.userId, scope),
                eq(almanacShareEvents.id, eventId),
            ),
        )
        .limit(1);
    if (!event) return null;
    const additions = await executor
        .select()
        .from(almanacShareChanges)
        .where(
            and(
                eq(almanacShareChanges.userId, scope),
                eq(almanacShareChanges.eventId, eventId),
                eq(almanacShareChanges.added, true),
            ),
        )
        .orderBy(almanacShareChanges.id);
    return { event, additions };
}

/** What undoing additions of a share would do. */
export interface ShareUndoPreview {
    itemId: string | null;
    createdAt: Date;
    sharedByUserId: string | null;
    removed: Change[];
    kept: { id: string; reason: KeptReason }[];
}

/** What undoing a share, or only `additionIds` of it, would do now; null when there is no such share or addition. */
export async function previewShareUndo(
    executor: Reader,
    scope: string,
    eventId: string,
    additionIds: readonly string[] | null,
): Promise<ShareUndoPreview | null> {
    const found = await shareAdditions(executor, scope, eventId);
    if (!found) return null;
    const { event, additions } = found;
    const selected = selectedOf(additions, additionIds);
    if (!selected) return null;
    const { removable, reasons } = event.undoneAt
        ? { removable: new Map<string, Change>(), reasons: new Map() }
        : await planUndo(executor, scope, event, selected);
    return {
        itemId: event.itemId,
        createdAt: event.createdAt,
        sharedByUserId: event.sharedByUserId,
        removed: [...removable.values()],
        kept: [...reasons].map(([id, reason]) => ({ id, reason })),
    };
}

/** The additions asked for, all of them for null; null when one of them is not there. */
function selectedOf(
    additions: readonly Change[],
    ids: readonly string[] | null,
): Change[] | null {
    if (!ids) return [...additions];
    const wanted = new Set(ids);
    const selected = additions.filter((row) => wanted.has(row.id));
    return selected.length === wanted.size ? selected : null;
}

/** Undo only untouched additions. Persistent outcomes make retries idempotent across processes. */
export async function undoShareAdditions(
    actorId: string,
    eventId: string,
    additionId?: string,
): Promise<ShareUndoResult> {
    const scope = await requireCareCurator(actorId);
    return retryOnDeadlock(() =>
        db.transaction(async (tx) => {
            await lockOrgPeople(tx);
            await requireCareCurator(actorId);
            const { result } = await undoShareAdditionsInTx(
                tx,
                scope,
                actorId,
                eventId,
                additionId ? [additionId] : null,
            );
            return result;
        }),
    );
}

/**
 * `undoShareAdditions` inside the caller's transaction, under the
 * Organization-people lock, the curator checked: of the whole share for
 * null `additionIds`. Also returns what this call itself removed (`undone`)
 * and the accounts whose knowledge changed.
 */
export async function undoShareAdditionsInTx(
    tx: Tx,
    scope: string,
    actorId: string,
    eventId: string,
    additionIds: readonly string[] | null,
): Promise<{
    result: ShareUndoResult;
    undone: string[];
    scopes: Set<string>;
}> {
    const [event] = await tx
        .select()
        .from(almanacShareEvents)
        .where(
            and(
                eq(almanacShareEvents.userId, scope),
                eq(almanacShareEvents.id, eventId),
            ),
        )
        .for("update")
        .limit(1);
    if (!event)
        throw new AppError(ErrorCode.NOT_FOUND, "Share event not found", 404);
    const changes = await tx
        .select()
        .from(almanacShareChanges)
        .where(
            and(
                eq(almanacShareChanges.userId, scope),
                eq(almanacShareChanges.eventId, eventId),
                eq(almanacShareChanges.added, true),
            ),
        )
        .orderBy(almanacShareChanges.id);
    const selected = selectedOf(changes, additionIds);
    if (!selected)
        throw new AppError(
            ErrorCode.NOT_FOUND,
            "Share addition not found",
            404,
        );
    const result: ShareUndoResult = {
        removed: selected.filter((row) => row.removedAt).map((row) => row.id),
        kept: [],
    };
    if (event.undoneAt) {
        for (const row of selected) {
            if (row.removedAt) continue;
            result.kept.push({
                id: row.id,
                reason: row.keptReason ?? "gone",
            });
        }
        return { result, undone: [], scopes: new Set() };
    }
    await lockRecordingsNaming(tx, {
        personIds: changes.flatMap((r) =>
            r.recordPersonId ? [r.recordPersonId] : [],
        ),
        entityIds: changes.flatMap((r) =>
            r.recordEntityId ? [r.recordEntityId] : [],
        ),
        factIds: changes
            .filter((r) => r.kind === "fact")
            .map((r) => r.targetId),
    });
    await lockCareRecords(
        tx,
        scope,
        changes.filter((r) => r.kind === "person").map((r) => r.targetId),
        changes.filter((r) => r.kind === "entity").map((r) => r.targetId),
    );
    const { removable, reasons } = await planUndo(tx, scope, event, selected);
    // Before their nicknames and facts go, by which it finds what proposals say of them.
    const forgotten = [...removable.values()].flatMap((row) =>
        row.kind === "person" ? [row.targetId] : [],
    );
    await forgetProposedNamesInTx(tx, null, forgotten);
    await forgetPeopleInRecordingProposalsInTx(tx, null, forgotten);
    const scopes = new Set([scope]);
    for (const kind of [
        "alias",
        "email",
        "correction",
        "fact",
        "person",
        "entity",
    ] as const) {
        for (const change of [...removable.values()].filter(
            (row) => row.kind === kind,
        )) {
            if (kind === "person")
                for (const s of await deletePersonInTx(
                    tx,
                    actorId,
                    change.targetId,
                ))
                    scopes.add(s);
            else if (kind === "entity")
                for (const s of await deleteEntityInTx(
                    tx,
                    actorId,
                    change.targetId,
                ))
                    scopes.add(s);
            else if (kind === "fact")
                await deleteFactsInTx(tx, [change.targetId]);
            else if (kind === "email")
                await tx
                    .delete(personEmails)
                    .where(
                        and(
                            eq(personEmails.userId, scope),
                            eq(personEmails.emailHash, change.targetId),
                        ),
                    );
            else {
                const table =
                    kind === "alias" ? knowledgeAliases : transcriptCorrections;
                await tx
                    .delete(table)
                    .where(
                        and(
                            eq(table.userId, scope),
                            eq(table.id, change.targetId),
                        ),
                    );
            }
            await tx
                .update(almanacShareChanges)
                .set({
                    removedAt: new Date(),
                    removedByUserId: actorId,
                    keptReason: null,
                })
                .where(
                    and(
                        eq(almanacShareChanges.userId, scope),
                        eq(almanacShareChanges.id, change.id),
                    ),
                );
            result.removed.push(change.id);
        }
    }
    for (const [id, reason] of reasons) {
        await tx
            .update(almanacShareChanges)
            .set({ keptReason: reason })
            .where(
                and(
                    eq(almanacShareChanges.userId, scope),
                    eq(almanacShareChanges.id, id),
                ),
            );
        result.kept.push({ id, reason });
    }
    if (!additionIds)
        await tx
            .update(almanacShareEvents)
            .set({
                undoneAt: new Date(),
                undoneByUserId: actorId,
            })
            .where(
                and(
                    eq(almanacShareEvents.userId, scope),
                    eq(almanacShareEvents.id, eventId),
                ),
            );
    await bumpScopeInTx(tx, scopes);
    return { result, undone: [...removable.keys()], scopes };
}
