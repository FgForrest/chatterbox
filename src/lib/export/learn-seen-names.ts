import { eq } from "drizzle-orm";
import { db } from "@/db";
import { learnSeenNames } from "@/db/schema";
import { decryptText } from "@/lib/encryption/fields";
import { type ArchiveScope, scopeUserId } from "@/lib/export/archive-scope";
import type { SeenNameArchive } from "@/lib/learn/seen-name-archive";

/** Exports scoped sightings for items included in the archive. */
export async function collectSeenNameArchive(
    scope: ArchiveScope,
    archivedItems: ReadonlySet<string>,
): Promise<SeenNameArchive | null> {
    if (!archivedItems.size) return null;
    const rows = await db
        .select({
            kind: learnSeenNames.kind,
            typeKey: learnSeenNames.typeKey,
            name: learnSeenNames.name,
            sources: learnSeenNames.itemSources,
        })
        .from(learnSeenNames)
        .where(eq(learnSeenNames.userId, scopeUserId(scope)));
    const names = rows.flatMap(({ kind, typeKey, name, sources }) => {
        const included = Object.entries(sources).flatMap(([id, views]) => {
            if (!archivedItems.has(id)) return [];
            return (["private", "org"] as const).flatMap((view) => {
                const times = views[view];
                return times ? [{ itemId: id, view, ...times }] : [];
            });
        });
        return included.length
            ? [
                  {
                      kind,
                      typeKey: typeKey || null,
                      name: decryptText(name),
                      sources: included,
                  },
              ]
            : [];
    });
    return names.length ? { version: 1, scope: scope.kind, names } : null;
}
