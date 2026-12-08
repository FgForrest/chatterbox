import { type AnyColumn, and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { chatterItems, processingProfiles, recordings } from "@/db/schema";
import {
    organizationPublicationPlacement,
    sharedItemCondition,
    sharedRecordingCondition,
} from "@/lib/sharing/shared";

/**
 * Whose content a backup or an export carries: one person's own, or the
 * Organization's. Delegated backups carry only published material.
 */
export type ArchiveScope =
    | { kind: "personal"; userId: string }
    | { kind: "organization"; orgUserId: string; publishedOnly?: true };

/** The account a scope's own knowledge rows (`userId`) belong to. */
export function scopeUserId(scope: ArchiveScope): string {
    return scope.kind === "personal" ? scope.userId : scope.orgUserId;
}

/** A curator backup uses the publication boundary even for Organization-owned content. */
export function isPublishedArchive(scope: ArchiveScope): boolean {
    return scope.kind === "organization" && scope.publishedOnly === true;
}

/** Bind a published archive's ID list as one PostgreSQL array. */
export function archiveIdsCondition(
    column: AnyColumn,
    ids: readonly string[],
    publishedOnly: boolean,
) {
    return publishedOnly
        ? sql`${column} = any(${sql.param(ids)}::text[])`
        : inArray(column, ids);
}

/** Match a placement in an open Organization folder eligible for a curator backup. */
export function publishedArchivePlacementCondition(orgUserId: string) {
    return organizationPublicationPlacement(orgUserId, true);
}

/**
 * SQL predicate on `recordings`: the live recordings a scope carries. A
 * person's own, shared ones included; for the Organization, every shared
 * one and every recording owned by the Organization account.
 */
export function archivedRecordingCondition(scope: ArchiveScope) {
    return and(
        scope.kind === "personal"
            ? eq(recordings.userId, scope.userId)
            : scope.publishedOnly
              ? sharedItemCondition(scope.orgUserId, recordings.id, true)
              : or(
                    eq(recordings.userId, scope.orgUserId),
                    sharedRecordingCondition(scope.orgUserId),
                ),
        isNull(recordings.deletedAt),
    );
}

/** `archivedRecordingCondition` on `chatter_items`: items of every kind. */
export function archivedItemCondition(scope: ArchiveScope) {
    return and(
        scope.kind === "personal"
            ? eq(chatterItems.userId, scope.userId)
            : scope.publishedOnly
              ? sharedItemCondition(scope.orgUserId, chatterItems.id, true)
              : or(
                    eq(chatterItems.userId, scope.orgUserId),
                    sharedItemCondition(scope.orgUserId),
                ),
        isNull(chatterItems.deletedAt),
    );
}

/** SQL predicate on `processing_profiles`: profiles owned by this scope. */
export function archivedProfileCondition(scope: ArchiveScope) {
    return and(
        eq(processingProfiles.ownerUserId, scopeUserId(scope)),
        eq(
            processingProfiles.scope,
            scope.kind === "personal" ? "personal" : "organization",
        ),
    );
}
