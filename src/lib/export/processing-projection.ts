import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { db } from "@/db";
import { queryItemScopeFolderIds } from "@/db/queries/folder-scope";
import {
    chatterItems,
    itemProcessing,
    processingProfileRevisions,
    processingProfiles,
} from "@/db/schema";
import { decryptText } from "@/lib/encryption/fields";
import {
    type ArchiveScope,
    archivedItemCondition,
    archivedProfileCondition,
    archiveIdsCondition,
    scopeUserId,
} from "@/lib/export/archive-scope";
import { pipelineDriver } from "@/lib/pipeline/driver";
import { effectiveProfilePinSql } from "@/lib/pipeline/effective-profile";
import { scopeFingerprint } from "@/lib/pipeline/scope-fingerprint";

type Executor = Pick<typeof db, "select" | "execute">;

export interface ArchiveRunReference {
    profileRevisionId: string | null;
    inputs: Record<string, unknown> | null;
}

/** Project run references for a curator reading included Organization items. */
export async function createArchiveProcessingProjection(
    orgUserId: string,
    revisionIds: ReadonlySet<string>,
    executor: Executor,
) {
    const [profiles, revisions] = await Promise.all([
        executor
            .select({
                id: processingProfiles.id,
                name: processingProfiles.name,
            })
            .from(processingProfiles)
            .where(
                and(
                    eq(processingProfiles.ownerUserId, orgUserId),
                    eq(processingProfiles.scope, "organization"),
                    isNull(processingProfiles.deletedAt),
                ),
            ),
        revisionIds.size > 0
            ? executor
                  .select({
                      id: processingProfileRevisions.id,
                      profileId: processingProfileRevisions.profileId,
                  })
                  .from(processingProfileRevisions)
                  .where(
                      archiveIdsCondition(
                          processingProfileRevisions.id,
                          [...revisionIds],
                          true,
                      ),
                  )
            : [],
    ]);
    const profilesById = new Map(
        profiles.map((profile) => [profile.id, profile]),
    );
    const revisionOwner = new Map(
        revisions.map((revision) => [revision.id, revision.profileId]),
    );
    const fingerprints = new Map<string, Promise<string>>();

    function readableProfileId(id: string | null) {
        return id && profilesById.has(id) ? id : null;
    }

    function readableRevisionId(id: string | null) {
        const owner = id ? revisionOwner.get(id) : undefined;
        return owner && profilesById.has(owner) ? id : null;
    }

    async function project(
        run: ArchiveRunReference,
        itemId: string,
        ownerUserId: string,
    ) {
        const profileId = run.profileRevisionId
            ? revisionOwner.get(run.profileRevisionId)
            : undefined;
        const profile = profileId ? profilesById.get(profileId) : undefined;
        const storedScope = run.inputs?.scopeFingerprint;
        let scopeChanged = false;
        if (typeof storedScope === "string") {
            let current = fingerprints.get(itemId);
            if (!current) {
                current = queryItemScopeFolderIds(
                    { itemId, view: "org", ownerUserId, orgUserId },
                    executor,
                ).then(scopeFingerprint);
                fingerprints.set(itemId, current);
            }
            scopeChanged = storedScope !== (await current);
        }
        return {
            profileId: profile?.id ?? null,
            profileName: profile ? decryptText(profile.name) : null,
            profileVisibility: profile
                ? "readable"
                : profileId
                  ? "hidden"
                  : "unresolved",
            profileRevisionId: profile ? run.profileRevisionId : null,
            scopeChanged,
        };
    }

    return { project, readableProfileId, readableRevisionId };
}

/** Find Organization revisions presented on the included items' processing panels. */
export async function collectArchivePanelRevisionIds(
    scope: ArchiveScope,
    itemIds: ReadonlySet<string>,
    executor: Pick<typeof db, "selectDistinct">,
): Promise<Set<string>> {
    if (itemIds.size === 0) return new Set();
    const pin = effectiveProfilePinSql(itemProcessing);
    const rows = await executor
        .selectDistinct({ id: processingProfileRevisions.id })
        .from(itemProcessing)
        .innerJoin(
            chatterItems,
            and(
                eq(chatterItems.id, itemProcessing.itemId),
                eq(chatterItems.userId, itemProcessing.userId),
            ),
        )
        .innerJoin(processingProfiles, eq(processingProfiles.id, pin.profileId))
        .innerJoin(
            processingProfileRevisions,
            and(
                eq(processingProfileRevisions.id, pin.profileRevisionId),
                eq(processingProfileRevisions.profileId, processingProfiles.id),
            ),
        )
        .where(
            and(
                archiveIdsCondition(chatterItems.id, [...itemIds], true),
                archivedItemCondition(scope),
                archivedProfileCondition(scope),
                isNull(processingProfiles.deletedAt),
                inArray(chatterItems.kind, ["audio", "mail"]),
                eq(
                    itemProcessing.view,
                    pipelineDriver(scopeUserId(scope)).view,
                ),
                sql`${itemProcessing.phases}->'categorize'->>'reason' is distinct from ${"legacy"}`,
            ),
        );
    return new Set(rows.map(({ id }) => id));
}
