import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { summarizeLearnSeenSources } from "@/db/queries/learn-seen-sources";
import { chatterItems, learnSeenNames } from "@/db/schema";
import { decryptText, encryptText } from "@/lib/encryption/fields";
import { domainLookupHash } from "@/lib/knowledge/lookup-hash";
import {
    type NewRecordName,
    newRecordLookupForms,
} from "@/lib/learn/new-record-names";
import { recordNameKey } from "@/lib/learn/new-refs";
import type { NewRecordSighting } from "@/lib/learn/validate-new-records";
import { sharedItemCondition } from "@/lib/sharing/shared";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type View = typeof learnSeenNames.$inferSelect.firstView;
type Sources = typeof learnSeenNames.$inferSelect.itemSources;
export type LearnSeenName = NewRecordName & { itemSources: Sources };

type MemoryKey = { hash: string; kind: NewRecordName["kind"]; typeKey: string };

function memoryKey(
    scopeUserId: string,
    { name, kind, typeKey }: NewRecordName,
): MemoryKey {
    return { hash: nameHash(scopeUserId, name), kind, typeKey: typeKey ?? "" };
}

function nameHash(scope: string, name: string) {
    return domainLookupHash(
        "learn-seen-name-v1",
        `${scopeKey(scope)}:${recordNameKey(name)}`,
    );
}

function formHashes(scope: string, name: string) {
    return newRecordLookupForms(name).map((form) =>
        domainLookupHash(
            "learn-seen-name-form-v1",
            `${scopeKey(scope)}:${form}`,
        ),
    );
}

function scopeKey(scope: string) {
    return Buffer.from(scope).toString("hex");
}

function visibleSources(scopeUserId: string, view: View) {
    return and(
        isNull(chatterItems.deletedAt),
        isNull(chatterItems.contentReapedAt),
        or(
            eq(chatterItems.userId, scopeUserId),
            view === "org" ? sharedItemCondition(scopeUserId) : undefined,
        ),
    );
}

/** Sightings from a different live item in exactly the run's scope. */
export async function listLearnNameSightings(
    scopeUserId: string,
    itemId: string,
    view: View,
    candidates: readonly NewRecordName[],
    executor: Pick<typeof db, "execute"> = db,
): Promise<(NewRecordName & { itemId: string })[]> {
    if (!candidates.length) return [];
    const hashes = [
        ...new Set(candidates.map(({ name }) => nameHash(scopeUserId, name))),
    ];
    const forms = [
        ...new Set(
            candidates.flatMap(({ name }) => formHashes(scopeUserId, name)),
        ),
    ];
    const visible = visibleSources(scopeUserId, view);
    const rows = await executor.execute<{
        name: string;
        kind: NewRecordName["kind"];
        type_key: string;
        item_id: string;
    }>(sql`
        SELECT memory.name, memory.kind, memory.type_key, source.item_id
        FROM ${learnSeenNames} AS memory
        CROSS JOIN LATERAL (
            SELECT sources.item_id
            FROM jsonb_object_keys(memory.item_sources) AS sources(item_id)
            JOIN ${chatterItems} ON ${chatterItems.id} = sources.item_id
            WHERE sources.item_id <> ${itemId} AND ${visible}
              AND (memory.item_sources -> sources.item_id) ? ${view}
            LIMIT 1
        ) AS source
        WHERE memory.user_id = ${scopeUserId}
          AND (memory.name_hash = ANY(ARRAY(
                   SELECT jsonb_array_elements_text(${JSON.stringify(hashes)}::jsonb)
               )::varchar[])
               OR memory.word_form_hashes && ARRAY(
                   SELECT jsonb_array_elements_text(${JSON.stringify(forms)}::jsonb)
               )::varchar[])
    `);
    return rows.map(({ name, kind, type_key, item_id }) => ({
        name: decryptText(name),
        kind,
        typeKey: type_key || null,
        itemId: item_id,
    }));
}

/**
 * Holds the stored rows these names, or other forms of them, were seen under,
 * in the order every writer of the memory takes them.
 */
export async function lockLearnNamesInTx(
    tx: Tx,
    scopeUserId: string,
    names: readonly NewRecordName[],
): Promise<void> {
    if (!names.length) return;
    const hashes = names.map(({ name }) => nameHash(scopeUserId, name));
    const forms = names.flatMap(({ name }) => formHashes(scopeUserId, name));
    await tx
        .select({ hash: learnSeenNames.nameHash })
        .from(learnSeenNames)
        .where(
            and(
                eq(learnSeenNames.userId, scopeUserId),
                or(
                    inArray(learnSeenNames.nameHash, [...new Set(hashes)]),
                    sql`${learnSeenNames.wordFormHashes} && ARRAY(
                        SELECT jsonb_array_elements_text(${JSON.stringify([...new Set(forms)])}::jsonb)
                    )::varchar[]`,
                ),
            ),
        )
        .orderBy(
            sql`${learnSeenNames.nameHash} collate "C"`,
            sql`${learnSeenNames.kind} collate "C"`,
            sql`${learnSeenNames.typeKey} collate "C"`,
        )
        .for("update");
}

/** Rechecks the previous sightings used by validation and holds them through commit. */
export async function lockLearnNameSightingsInTx(
    tx: Tx,
    scopeUserId: string,
    view: View,
    sightings: readonly NewRecordSighting[],
): Promise<boolean> {
    if (!sightings.length) return true;
    const expected = sightings.map((sighting) => ({
        ...memoryKey(scopeUserId, sighting),
        itemId: sighting.itemId,
    }));
    const rows = await tx
        .select({
            hash: learnSeenNames.nameHash,
            kind: learnSeenNames.kind,
            typeKey: learnSeenNames.typeKey,
            sources: learnSeenNames.itemSources,
        })
        .from(learnSeenNames)
        .where(
            and(
                eq(learnSeenNames.userId, scopeUserId),
                or(
                    ...expected.map(({ hash, kind, typeKey }) =>
                        and(
                            eq(learnSeenNames.nameHash, hash),
                            eq(learnSeenNames.kind, kind),
                            eq(learnSeenNames.typeKey, typeKey),
                        ),
                    ),
                ),
            ),
        )
        .orderBy(
            sql`${learnSeenNames.nameHash} collate "C"`,
            sql`${learnSeenNames.kind} collate "C"`,
            sql`${learnSeenNames.typeKey} collate "C"`,
        )
        .for("share");
    const items = await tx
        .select({ id: chatterItems.id })
        .from(chatterItems)
        .where(
            and(
                visibleSources(scopeUserId, view),
                inArray(chatterItems.id, [
                    ...new Set(expected.map(({ itemId }) => itemId)),
                ]),
            ),
        );
    const liveItems = new Set(items.map(({ id }) => id));
    return expected.every(
        ({ hash, kind, typeKey, itemId }) =>
            liveItems.has(itemId) &&
            rows.some(
                (row) =>
                    row.hash === hash &&
                    row.kind === kind &&
                    row.typeKey === typeKey &&
                    Object.hasOwn(row.sources[itemId] ?? {}, view),
            ),
    );
}

/** Merges new sightings and holds their recurrence witnesses in the same row order. */
export async function writeLearnNameMemoryInTx(
    tx: Tx,
    scopeUserId: string,
    view: View,
    names: readonly LearnSeenName[],
    witnesses: readonly NewRecordSighting[],
): Promise<boolean> {
    if (!witnesses.length) {
        await upsertLearnSeenNamesInTx(tx, scopeUserId, names);
        return true;
    }

    type Entry = MemoryKey & {
        name?: LearnSeenName;
        witnesses: NewRecordSighting[];
    };
    const entries = new Map<string, Entry>();
    function entryFor(name: NewRecordName): Entry {
        const key = memoryKey(scopeUserId, name);
        const id = JSON.stringify([key.hash, key.kind, key.typeKey]);
        const entry = entries.get(id) ?? { ...key, witnesses: [] };
        entries.set(id, entry);
        return entry;
    }
    for (const name of names) entryFor(name).name = name;
    for (const witness of witnesses) entryFor(witness).witnesses.push(witness);

    const ordered = [...entries.values()].sort(
        (a, b) =>
            compareBytes(a.hash, b.hash) ||
            compareBytes(a.kind, b.kind) ||
            compareBytes(a.typeKey, b.typeKey),
    );
    const batch: Entry[] = [];
    for (const entry of ordered) {
        if (
            batch.length > 0 &&
            Boolean(entry.name) !== Boolean(batch[0]?.name)
        ) {
            if (!(await applyBatch())) return false;
            batch.length = 0;
        }
        batch.push(entry);
    }
    return applyBatch();

    async function applyBatch(): Promise<boolean> {
        const writes = batch.flatMap(({ name }) => (name ? [name] : []));
        if (writes.length)
            await upsertLearnSeenNamesInTx(tx, scopeUserId, writes);
        return lockLearnNameSightingsInTx(
            tx,
            scopeUserId,
            view,
            batch.flatMap((entry) => entry.witnesses),
        );
    }
}

function compareBytes(a: string, b: string): number {
    return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

/** Saves names and merges their distinct item/view sightings under the scope key. */
export async function upsertLearnSeenNamesInTx(
    tx: Tx,
    scopeUserId: string,
    names: readonly LearnSeenName[],
): Promise<void> {
    const entries = names.flatMap(({ name, kind, typeKey, itemSources }) => {
        const summary = summarizeLearnSeenSources(itemSources);
        if (!summary) return [];
        return [
            {
                name_hash: nameHash(scopeUserId, name),
                word_form_hashes: formHashes(scopeUserId, name),
                name: encryptText(name),
                kind,
                type_key: typeKey ?? "",
                item_sources: itemSources,
                seen_count: summary.seenCount,
                first_item_id: summary.firstItemId,
                first_view: summary.firstView,
                first_seen_at: summary.firstSeenAt.toISOString(),
                last_item_id: summary.lastItemId,
                last_view: summary.lastView,
                last_seen_at: summary.lastSeenAt.toISOString(),
            },
        ];
    });
    if (!entries.length) return;
    await tx.execute(sql`
        INSERT INTO ${learnSeenNames} AS stored (
            user_id, name_hash, word_form_hashes, name, kind, type_key, item_sources,
            seen_count, first_item_id, first_view, first_seen_at, last_item_id, last_view, last_seen_at
        )
        SELECT ${scopeUserId}, batch.name_hash, batch.word_form_hashes, batch.name,
               batch.kind, batch.type_key, batch.item_sources, batch.seen_count,
               batch.first_item_id, batch.first_view, batch.first_seen_at, batch.last_item_id,
               batch.last_view, batch.last_seen_at
        FROM jsonb_to_recordset(${JSON.stringify(entries)}::jsonb) AS batch(
            name_hash varchar, word_form_hashes varchar[], name text, kind varchar,
            type_key varchar, item_sources jsonb, seen_count integer,
            first_item_id text, first_view varchar, first_seen_at timestamp,
            last_item_id text, last_view varchar, last_seen_at timestamp
        )
        -- Match the witness and cleanup order so concurrent transactions take row locks in the same order.
        ORDER BY batch.name_hash COLLATE "C", batch.kind COLLATE "C", batch.type_key COLLATE "C"
        ON CONFLICT (user_id, name_hash, kind, type_key) DO UPDATE SET
            (item_sources, seen_count, first_item_id, first_view, first_seen_at,
             last_item_id, last_view, last_seen_at) = (
                WITH by_view AS (
                    SELECT item.key AS id, sighting.key AS view,
                           min(sighting.value ->> 'firstSeenAt') AS first_at,
                           max(sighting.value ->> 'lastSeenAt') AS last_at
                    FROM (VALUES (stored.item_sources), (excluded.item_sources)) AS sources(items)
                    CROSS JOIN LATERAL jsonb_each(sources.items) AS item
                    CROSS JOIN LATERAL jsonb_each(item.value) AS sighting
                    GROUP BY item.key, sighting.key
                ), by_item AS (
                    SELECT id, jsonb_object_agg(view, jsonb_build_object(
                        'firstSeenAt', first_at, 'lastSeenAt', last_at
                    )) AS views
                    FROM by_view GROUP BY id
                ), first_hit AS (
                    SELECT * FROM by_view ORDER BY first_at, id COLLATE "C", view COLLATE "C" LIMIT 1
                ), last_hit AS (
                    SELECT * FROM by_view ORDER BY last_at DESC, id COLLATE "C", view COLLATE "C" LIMIT 1
                )
                SELECT merged.sources, merged.count,
                       first_hit.id, first_hit.view, first_hit.first_at::timestamp,
                       last_hit.id, last_hit.view, last_hit.last_at::timestamp
                FROM (SELECT jsonb_object_agg(id, views) AS sources, count(*)::integer AS count FROM by_item) AS merged
                CROSS JOIN first_hit CROSS JOIN last_hit
            )
        WHERE stored.user_id = ${scopeUserId}
    `);
}
