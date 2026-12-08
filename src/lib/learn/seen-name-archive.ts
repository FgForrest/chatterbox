import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import {
    type LearnSeenName,
    upsertLearnSeenNamesInTx,
} from "@/db/queries/learn-seen-names";
import { chatterItems, recordings } from "@/db/schema";
import { retryOnDeadlock } from "@/lib/deadlock-retry";
import { AppError, ErrorCode } from "@/lib/errors";
import {
    type ArchiveScope,
    archivedItemCondition,
    scopeUserId,
} from "@/lib/export/archive-scope";
import { MAX_ALMANAC_NAME_LENGTH } from "@/lib/knowledge/name-limits";
import { newRecordNameIdentity } from "@/lib/learn/new-record-names";

export const LEARN_SEEN_RESTORE_MAX_BYTES = 32 * 1024 * 1024;
const MAX_RESTORE_ITEMS = 10_000;

const itemId = z.string().min(1).max(160);
const source = z
    .object({
        itemId,
        view: z.enum(["private", "org"]),
        firstSeenAt: z.iso.datetime(),
        lastSeenAt: z.iso.datetime(),
    })
    .refine(
        (value) =>
            Date.parse(value.firstSeenAt) <= Date.parse(value.lastSeenAt),
    );
const archivedName = z
    .object({
        kind: z.enum(["person", "entity"]),
        typeKey: z.string().min(1).max(64).nullable(),
        name: z.string().trim().min(1),
        sources: z.array(source).min(1),
    })
    .refine((value) => (value.kind === "person") === (value.typeKey === null));

export const seenNameRestoreInput = z.object({
    archive: z.object({
        version: z.literal(1),
        scope: z.enum(["personal", "organization"]),
        names: z.array(archivedName),
    }),
    idMap: z.record(itemId, itemId),
});

type RestoreInput = z.infer<typeof seenNameRestoreInput>;
export type SeenNameArchive = RestoreInput["archive"];
type Source = z.infer<typeof source>;

function addSource(held: LearnSeenName, id: string, source: Source) {
    const { view } = source;
    const first = new Date(source.firstSeenAt).toISOString();
    const last = new Date(source.lastSeenAt).toISOString();
    const previous = Object.hasOwn(held.itemSources, id)
        ? held.itemSources[id]
        : undefined;
    const times = previous?.[view];
    Object.defineProperty(held.itemSources, id, {
        value: {
            ...previous,
            [view]: {
                firstSeenAt:
                    times && times.firstSeenAt < first
                        ? times.firstSeenAt
                        : first,
                lastSeenAt:
                    times && times.lastSeenAt > last ? times.lastSeenAt : last,
            },
        },
        configurable: true,
        enumerable: true,
    });
}

/** Restores only sightings with an eligible, explicitly mapped destination item. */
export async function restoreSeenNameArchive(
    scope: ArchiveScope,
    { archive, idMap }: RestoreInput,
) {
    if (archive.scope !== scope.kind) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Learn name archive scope does not match",
            400,
        );
    }
    const mappedIds = new Map(Object.entries(idMap));
    const eligibleNames = archive.names.filter(
        ({ name }) => name.length <= MAX_ALMANAC_NAME_LENGTH,
    );
    const targetIds = [
        ...new Set(
            eligibleNames.flatMap(({ sources }) =>
                sources.flatMap(({ itemId }) => {
                    const mapped = mappedIds.get(itemId);
                    return mapped ? [mapped] : [];
                }),
            ),
        ),
    ];
    if (targetIds.length > MAX_RESTORE_ITEMS) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Restore Learn names in smaller chunks",
            400,
        );
    }

    return retryOnDeadlock(() =>
        db.transaction(async (tx) => {
            const userId = scopeUserId(scope);
            const eligible = and(
                archivedItemCondition(scope),
                isNull(chatterItems.contentReapedAt),
                inArray(chatterItems.kind, ["audio", "mail"]),
                inArray(chatterItems.id, targetIds),
            );
            const items = new Map<string, string>();
            if (targetIds.length) {
                const audio = await tx
                    .select({ id: recordings.id })
                    .from(recordings)
                    .innerJoin(chatterItems, eq(recordings.id, chatterItems.id))
                    .where(eligible)
                    .orderBy(sql`${recordings.id} collate "C"`)
                    .for("share", { of: recordings });
                const itemsLocked = await tx
                    .select({ id: chatterItems.id })
                    .from(chatterItems)
                    .where(eligible)
                    .orderBy(sql`${chatterItems.id} collate "C"`)
                    .for("share");
                const audioLocked = new Set(audio.map(({ id }) => id));
                const lockedIds = itemsLocked.map(({ id }) => id);
                for (const row of await tx
                    .select({
                        id: chatterItems.id,
                        userId: chatterItems.userId,
                        kind: chatterItems.kind,
                    })
                    .from(chatterItems)
                    .where(
                        and(eligible, inArray(chatterItems.id, lockedIds)),
                    )) {
                    if (row.kind !== "audio" || audioLocked.has(row.id)) {
                        items.set(row.id, row.userId);
                    }
                }
            }
            const names = new Map<string, LearnSeenName>();
            let skippedSources = 0;
            for (const { kind, typeKey, name, sources } of eligibleNames) {
                for (const hit of sources) {
                    const id = mappedIds.get(hit.itemId);
                    const owner = id ? items.get(id) : undefined;
                    if (
                        !id ||
                        !owner ||
                        (hit.view === "private"
                            ? owner !== userId
                            : scope.kind !== "organization")
                    ) {
                        skippedSources++;
                        continue;
                    }
                    const identity = newRecordNameIdentity({
                        kind,
                        typeKey,
                        name,
                    });
                    const held = names.get(identity) ?? {
                        kind,
                        typeKey,
                        name,
                        itemSources: {},
                    };
                    addSource(held, id, hit);
                    names.set(identity, held);
                }
            }
            await upsertLearnSeenNamesInTx(tx, userId, [...names.values()]);
            return {
                restored: names.size,
                skippedSources,
                skippedNames: archive.names.length - eligibleNames.length,
            };
        }),
    );
}
