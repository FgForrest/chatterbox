import { and, eq, sql } from "drizzle-orm";
import type { db } from "@/db";
import {
    purgeMeetSourceInTx,
    withdrawMeetSourcesInTx,
} from "@/db/queries/meet-roster-lifecycle";
import { learnSeenNames, users } from "@/db/schema";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type View = typeof learnSeenNames.$inferSelect.firstView;
type Sources = typeof learnSeenNames.$inferSelect.itemSources;

/** Computes distinct-item count and the first and last sightings. */
export function summarizeLearnSeenSources(itemSources: Sources) {
    const sources = Object.keys(itemSources)
        .sort()
        .flatMap((id) =>
            (["org", "private"] as const).flatMap((view) => {
                const times = itemSources[id]?.[view];
                return times ? [{ id, view, ...times }] : [];
            }),
        );
    const first = sources.reduce<(typeof sources)[number] | undefined>(
        (held, source) =>
            !held || source.firstSeenAt < held.firstSeenAt ? source : held,
        undefined,
    );
    const last = sources.reduce<(typeof sources)[number] | undefined>(
        (held, source) =>
            !held || source.lastSeenAt > held.lastSeenAt ? source : held,
        undefined,
    );
    if (!first || !last) return null;
    return {
        itemSources,
        seenCount: Object.keys(itemSources).length,
        firstItemId: first.id,
        firstView: first.view,
        firstSeenAt: new Date(first.firstSeenAt),
        lastItemId: last.id,
        lastView: last.view,
        lastSeenAt: new Date(last.lastSeenAt),
    };
}

/** Removes one or more items' sightings, retaining observations from surviving sources. */
export async function removeLearnSeenSourcesInTx(
    tx: Tx,
    scopeUserId: string,
    itemIds: readonly string[],
    view?: View,
): Promise<void> {
    if (!itemIds.length) return;
    if (view === "org") await withdrawMeetSourcesInTx(tx, scopeUserId, itemIds);
    const rows = await tx
        .select({
            kind: learnSeenNames.kind,
            typeKey: learnSeenNames.typeKey,
            nameHash: learnSeenNames.nameHash,
            itemSources: learnSeenNames.itemSources,
        })
        .from(learnSeenNames)
        .where(
            and(
                eq(learnSeenNames.userId, scopeUserId),
                sql`${learnSeenNames.itemSources} ?| ARRAY(
                    SELECT jsonb_array_elements_text(${JSON.stringify(itemIds)}::jsonb)
                )`,
            ),
        )
        .orderBy(
            sql`${learnSeenNames.nameHash} collate "C"`,
            sql`${learnSeenNames.kind} collate "C"`,
            sql`${learnSeenNames.typeKey} collate "C"`,
        )
        .for("update");
    const removing = new Set(itemIds);
    for (const row of rows) {
        const sources = Object.fromEntries(
            Object.entries(row.itemSources).flatMap(([itemId, views]) => {
                if (!removing.has(itemId)) return [[itemId, views]];
                if (!view) return [];
                const remaining = { ...views };
                delete remaining[view];
                return Object.keys(remaining).length
                    ? [[itemId, remaining]]
                    : [];
            }),
        );
        const identity = and(
            eq(learnSeenNames.userId, scopeUserId),
            eq(learnSeenNames.nameHash, row.nameHash),
            eq(learnSeenNames.kind, row.kind),
            eq(learnSeenNames.typeKey, row.typeKey),
        );
        const summary = summarizeLearnSeenSources(sources);
        if (summary) {
            await tx.update(learnSeenNames).set(summary).where(identity);
        } else {
            await tx.delete(learnSeenNames).where(identity);
        }
    }
}

/** Purges the owner's item from its personal and Organization memory. */
export async function purgeItemLearnSeenSourcesInTx(
    tx: Tx,
    ownerUserId: string,
    itemId: string,
): Promise<void> {
    await purgeMeetSourceInTx(tx, ownerUserId, itemId);
    const orgUserId = await learnSeenOrganizationScopeInTx(tx);
    const scopes = new Set([ownerUserId, orgUserId ?? ownerUserId]);
    for (const scope of [...scopes].sort()) {
        await removeLearnSeenSourcesInTx(tx, scope, [itemId]);
    }
}

/** Finds the Organization storage scope for cleanup, including after a mode switch. */
export async function learnSeenOrganizationScopeInTx(
    tx: Tx,
): Promise<string | null> {
    const [organization] = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.role, "org"))
        .limit(1);
    return organization?.id ?? null;
}
