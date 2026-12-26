import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { almanacDuplicateDismissals } from "@/db/schema";
import { decryptJsonField } from "@/lib/encryption/fields";
import type { ArchiveScope } from "@/lib/export/archive-scope";
import {
    collectProposalArchive,
    proposalArchiveSchema,
} from "@/lib/knowledge/change-proposals";
import { rejectedNameOf } from "@/lib/knowledge/rejected-things";
import {
    collectRecordingProposals,
    recordingProposalArchiveSchema,
} from "@/lib/recordings/change-proposals";

/** Maximum UTF-8 restore request size, including an independently retryable archive chunk and ID map. */
export const CARE_RESTORE_MAX_BYTES = 32 * 1024 * 1024;

const content = z.object({
    kind: z.enum(["fact_conflict", "correction_conflict", "thin"]),
    records: z
        .array(
            z.object({
                id: z.string().min(1).max(64),
                kind: z.enum(["person", "entity"]),
                name: z.string().max(200),
            }),
        )
        .max(2000),
    relationKey: z.string().max(64).nullable(),
    heard: z.string().max(200).nullable(),
    values: z.array(z.string().max(500)).max(2000),
    lastAt: z.string().datetime().nullable(),
});
export const careArchiveSchema = z.object({
    version: z.literal(1),
    provenance: z.literal("not-included"),
    /** Set in a member's own backup: it restores to their Almanac only. */
    scope: z.literal("personal").optional(),
    duplicates: z
        .array(
            z.object({
                kind: z.enum(["person", "entity"]),
                left: z.string().min(1).max(64),
                right: z.string().min(1).max(64),
            }),
        )
        .max(100000),
    problems: z.array(content).max(100000),
    /** Things curators rejected for good; absent in archives made before them. */
    rejectedThings: z
        .array(
            z.object({
                name: z.string().min(1).max(200),
                typeKey: z.string().min(1).max(64),
                rejectedAt: z.string().datetime(),
            }),
        )
        .max(100000)
        .optional(),
    /** Agents' change proposals, as history; absent in archives made before them. */
    proposals: z.array(proposalArchiveSchema).max(10000).optional(),
    /** In a member's own backup: agents' proposals for their recordings, as history. */
    recordingProposals: z
        .array(recordingProposalArchiveSchema)
        .max(10000)
        .optional(),
});
export type CareArchive = z.infer<typeof careArchiveSchema>;

/**
 * Organization decisions are portable; share undo fingerprints are
 * deliberately not archived. A member's archive carries the proposals for
 * their own Almanac and recordings, if any: the rest is Care's.
 */
export async function collectCareArchive(
    scope: ArchiveScope,
): Promise<CareArchive | null> {
    if (scope.kind === "personal") {
        const [proposals, recordingProposals] = await Promise.all([
            collectProposalArchive(scope.userId),
            collectRecordingProposals(scope.userId),
        ]);
        if (proposals.length + recordingProposals.length === 0) return null;
        return {
            version: 1,
            provenance: "not-included",
            scope: "personal",
            duplicates: [],
            problems: [],
            proposals,
            ...(recordingProposals.length > 0 ? { recordingProposals } : {}),
        };
    }
    const [rows, proposals] = await Promise.all([
        db
            .select()
            .from(almanacDuplicateDismissals)
            .where(eq(almanacDuplicateDismissals.userId, scope.orgUserId)),
        collectProposalArchive(scope.orgUserId),
    ]);
    return {
        version: 1,
        provenance: "not-included",
        duplicates: rows.flatMap((row): CareArchive["duplicates"] =>
            row.kind === "person" && row.leftPersonId && row.rightPersonId
                ? [
                      {
                          kind: "person" as const,
                          left: row.leftPersonId,
                          right: row.rightPersonId,
                      },
                  ]
                : row.kind === "entity" && row.leftEntityId && row.rightEntityId
                  ? [
                        {
                            kind: "entity" as const,
                            left: row.leftEntityId,
                            right: row.rightEntityId,
                        },
                    ]
                  : [],
        ),
        problems: rows.flatMap((row) => {
            if (!row.problemData) return [];
            const parsed = content.safeParse(decryptJsonField(row.problemData));
            return parsed.success ? [parsed.data] : [];
        }),
        rejectedThings: rows.flatMap((row) => {
            const rejected = rejectedNameOf(row);
            return rejected
                ? [{ ...rejected, rejectedAt: row.createdAt.toISOString() }]
                : [];
        }),
        proposals,
    };
}
