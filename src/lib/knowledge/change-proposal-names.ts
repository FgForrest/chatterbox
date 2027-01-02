/**
 * Changes to what people and things are called, as a proposal over MCP asks
 * for them: a nickname added, a nickname or misheard form removed, a
 * correction in a transcript taken back. The names are `ownerId`'s own; the
 * record may be one of the Organization's in a member's Almanac, as a nickname
 * there is theirs alone.
 *
 * What is removed is found by its text and record, so nobody has to handle ids
 * of names. The text is stored; erasing the person takes it out
 * (`forgetProposedNamesInTx`). The words of a correction are read when shown.
 */

import { and, eq, inArray, isNull, not } from "drizzle-orm";
import type { db } from "@/db";
import {
    chatterItems,
    recordings,
    transcriptCorrections,
    transcriptions,
} from "@/db/schema";
import { decryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import {
    addAliasInTx,
    cleanAliasText,
    type KnowledgeTarget,
    ownedNames,
    removeOwnedNameInTx,
    resolveTargetInTx,
} from "@/lib/knowledge/aliases";
import type {
    PreparedStatement,
    RecordRef,
    StatementIssue,
} from "@/lib/knowledge/change-proposal-statements";
import { revertCorrectionInTx } from "@/lib/knowledge/corrections";
import { normalizeLabelForLookup } from "@/lib/knowledge/lookup-hash";
import { recordingSharedCondition } from "@/lib/knowledge/org-people";
import { bumpScopeInTx } from "@/lib/knowledge/scope-generation";
import type { RecordingView } from "@/lib/sharing/view";
import { sharingOrgUserId } from "@/lib/sharing/writer";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Pick<typeof db, "select">;

/** A change to a name or a correction. */
export type NameChange =
    | { op: "add_name"; target: RecordRef; name: string; reason: string }
    | { op: "remove_name"; target: RecordRef; name: string; reason: string }
    | {
          op: "revert_correction";
          correction: string;
          /** Whom or what it points at, filled in when proposed. */
          target?: RecordRef;
          reason: string;
      };

/** The operations of {@link NameChange}. */
export const NAME_OPS = [
    "add_name",
    "remove_name",
    "revert_correction",
] as const satisfies readonly NameChange["op"][];

/** Whether `change` changes a name or a correction. */
export function isNameChange(change: { op: string }): change is NameChange {
    return NAME_OPS.some((op) => op === change.op);
}

/** The change with its ids as `mapId` has them, for a restore. */
export function mapNameChange(
    change: NameChange,
    mapId: (id: string) => string,
): NameChange {
    const target = change.target && {
        ...change.target,
        id: mapId(change.target.id),
    };
    if (change.op === "revert_correction") {
        return {
            ...change,
            correction: mapId(change.correction),
            ...(target ? { target } : {}),
        };
    }
    return { ...change, target: target ?? change.target };
}

function targetOf(ref: RecordRef): KnowledgeTarget {
    return ref.kind === "person" ? { personId: ref.id } : { entityId: ref.id };
}

const nameClaim = (target: RecordRef, name: string) =>
    `name|${target.id}|${normalizeLabelForLookup(name)}`;

interface CorrectionRow {
    id: string;
    kind: "correct" | "link" | "fix";
    heard: string;
    replacement: string | null;
    target: RecordRef | null;
    transcriptionId: string;
    recordingId: string;
    recordingOwnerId: string;
    recordingTitle: string;
}

/**
 * The owner's corrections among `ids` that whoever decides about them may
 * open and take back: the Organization's in recordings shared now, a member's
 * in their own that are not, since a shared one reads by the Organization's.
 */
async function readableCorrections(
    executor: Executor,
    ownerId: string,
    organization: boolean,
    ids: readonly string[],
): Promise<Map<string, CorrectionRow>> {
    if (ids.length === 0) return new Map();
    const rows = await executor
        .select({
            id: transcriptCorrections.id,
            kind: transcriptCorrections.kind,
            heard: transcriptCorrections.heard,
            replacement: transcriptCorrections.replacement,
            personId: transcriptCorrections.targetPersonId,
            entityId: transcriptCorrections.targetEntityId,
            transcriptionId: transcriptions.id,
            recordingId: recordings.id,
            recordingOwnerId: transcriptions.userId,
            recordingTitle: chatterItems.title,
        })
        .from(transcriptCorrections)
        .innerJoin(
            transcriptions,
            eq(transcriptions.id, transcriptCorrections.transcriptionId),
        )
        .innerJoin(recordings, eq(recordings.id, transcriptions.recordingId))
        .innerJoin(chatterItems, eq(chatterItems.id, recordings.id))
        .where(
            and(
                eq(transcriptCorrections.userId, ownerId),
                inArray(transcriptCorrections.id, [...new Set(ids)]),
                isNull(chatterItems.deletedAt),
                organization
                    ? recordingSharedCondition(recordings.id)
                    : and(
                          eq(transcriptions.userId, ownerId),
                          not(recordingSharedCondition(recordings.id)),
                      ),
            ),
        );
    return new Map(
        rows.map(({ personId, entityId, ...row }) => {
            let target: RecordRef | null = null;
            if (personId) target = { kind: "person", id: personId };
            else if (entityId) target = { kind: "entity", id: entityId };
            return [
                row.id,
                {
                    ...row,
                    heard: decryptText(row.heard),
                    replacement: row.replacement
                        ? decryptText(row.replacement)
                        : null,
                    recordingTitle: decryptText(row.recordingTitle),
                    target,
                },
            ];
        }),
    );
}

/** The state a change to a name acts on: the names it meets, or the correction. */
export async function nameChangeState(
    executor: Executor,
    ownerId: string,
    change: NameChange,
): Promise<unknown> {
    if (change.op === "revert_correction") {
        const [row] = await executor
            .select({
                id: transcriptCorrections.id,
                heard: transcriptCorrections.heardHmac,
                personId: transcriptCorrections.targetPersonId,
                entityId: transcriptCorrections.targetEntityId,
            })
            .from(transcriptCorrections)
            .where(
                and(
                    eq(transcriptCorrections.id, change.correction),
                    eq(transcriptCorrections.userId, ownerId),
                ),
            );
        return { correction: row ?? null };
    }
    return {
        names: await ownedNames(
            executor,
            ownerId,
            targetOf(change.target),
            change.name,
        ),
    };
}

/** A change as it is stored, with what it reaches, or why it cannot be. */
export async function prepareNameChange(
    executor: typeof db,
    ownerId: string,
    actorId: string,
    change: NameChange,
    nameOf: (ref: RecordRef) => Promise<string | null>,
): Promise<PreparedStatement> {
    const refuse = (issue: StatementIssue): PreparedStatement => ({
        issues: [issue],
    });
    if (change.op === "revert_correction") {
        const row = (
            await readableCorrections(executor, ownerId, ownerId !== actorId, [
                change.correction,
            ])
        ).get(change.correction);
        if (!row) {
            return refuse({
                reason: "unknown_correction",
                message:
                    "Not one of this Almanac's own corrections in a recording the person can open (and, of their own, one not shared now); `list_mishearings` lists them",
            });
        }
        const taught = row.target
            ? await ownedNames(
                  executor,
                  ownerId,
                  targetOf(row.target),
                  row.heard,
              )
            : [];
        return {
            change: {
                ...change,
                ...(row.target ? { target: row.target } : {}),
            },
            reach: {
                records: row.target ? [row.target.id] : [],
                relations: [],
                claims: [`correction|${row.id}`],
                // The form it taught may go with it.
                voids:
                    row.target && taught.length > 0
                        ? [nameClaim(row.target, row.heard)]
                        : [],
            },
            counts: {},
        };
    }
    let name: string;
    let target: RecordRef;
    try {
        name = cleanAliasText(change.name);
    } catch (error) {
        if (!(error instanceof AppError)) throw error;
        return refuse({ reason: "refused", message: error.message });
    }
    try {
        const resolved = await resolveTargetInTx(
            executor,
            ownerId,
            targetOf(change.target),
        );
        target =
            "personId" in resolved
                ? { kind: "person", id: resolved.personId }
                : { kind: "entity", id: resolved.entityId };
    } catch (error) {
        if (!(error instanceof AppError)) throw error;
        return refuse({
            reason: "unknown_record",
            record: change.target.id,
            message: "Not a person or thing this Almanac knows",
        });
    }
    const held = await ownedNames(executor, ownerId, targetOf(target), name);
    const adds = change.op === "add_name";
    if (
        adds &&
        (held.some(({ kind }) => kind === "alias") ||
            normalizeLabelForLookup((await nameOf(target)) ?? "") ===
                normalizeLabelForLookup(name))
    ) {
        return refuse({
            reason: "nothing_changes",
            record: target.id,
            message: "The record has this name already",
        });
    }
    if (!adds && held.length === 0) {
        return refuse({
            reason: "unknown_name",
            record: target.id,
            message:
                "The record has no such nickname or misheard form in this Almanac; `get_entity` lists its other names, and its own name is changed with `update_record`",
        });
    }
    return {
        change: { ...change, target, name },
        reach: {
            records: [target.id],
            relations: [],
            claims: [nameClaim(target, name)],
        },
        counts: {},
    };
}

/** A recording whose transcript reads differently once the change is committed. */
export interface CorrectedRecording {
    recordingId: string;
    ownerUserId: string;
    view: RecordingView;
}

/**
 * Apply a change to a name inside the caller's transaction, under the
 * Organization-people lock, once its fingerprint held.
 */
export async function applyNameChangeInTx(
    tx: Tx,
    ownerId: string,
    actorId: string,
    change: NameChange,
): Promise<CorrectedRecording | null> {
    const organization = ownerId !== actorId;
    if (change.op === "revert_correction") {
        const row = (
            await readableCorrections(tx, ownerId, organization, [
                change.correction,
            ])
        ).get(change.correction);
        if (!row) {
            throw new AppError(
                ErrorCode.NOT_FOUND,
                "Correction not found",
                404,
            );
        }
        await revertCorrectionInTx(tx, {
            userId: row.recordingOwnerId,
            transcriptionId: row.transcriptionId,
            actorUserId: actorId,
            orgUserId: organization ? ownerId : await sharingOrgUserId(),
            actsForOrganization: organization,
            correctionId: row.id,
        });
        return {
            recordingId: row.recordingId,
            ownerUserId: row.recordingOwnerId,
            view: organization ? "org" : "private",
        };
    }
    const target = targetOf(change.target);
    if (change.op === "remove_name") {
        await removeOwnedNameInTx(tx, ownerId, target, change.name);
    } else if (
        !(await addAliasInTx(tx, ownerId, target, change.name, actorId))
    ) {
        throw new AppError(
            ErrorCode.CONFLICT,
            "They already have that name",
            409,
        );
    }
    await bumpScopeInTx(tx, [ownerId]);
    return null;
}

/** A name a proposal adds or removes. */
export interface NameView {
    /** Empty once the person is erased. */
    text: string;
    /** While open, of a removal: every one of it is a form transcription misheard. */
    misheard?: boolean;
}

/** A correction a proposal takes back, as it is now. */
export interface CorrectionView {
    heard: string;
    /** Null where the words stay as heard and only point at someone. */
    replacement: string | null;
    recording: { id: string; title: string; view: RecordingView };
}

/** The part of an open change's view that says what is there now. */
export async function nameViews(
    executor: Executor,
    viewerId: string,
    ownerId: string,
    open: readonly NameChange[],
): Promise<Map<NameChange, { name?: NameView; correction?: CorrectionView }>> {
    const organization = ownerId !== viewerId;
    const corrections = await readableCorrections(
        executor,
        ownerId,
        organization,
        open.flatMap((change) =>
            change.op === "revert_correction" ? [change.correction] : [],
        ),
    );
    const views = new Map<
        NameChange,
        { name?: NameView; correction?: CorrectionView }
    >();
    for (const change of open) {
        if (change.op === "revert_correction") {
            const row = corrections.get(change.correction);
            if (!row) continue;
            views.set(change, {
                correction: {
                    heard: row.heard,
                    replacement: row.replacement,
                    recording: {
                        id: row.recordingId,
                        title: row.recordingTitle,
                        view: organization ? "org" : "private",
                    },
                },
            });
        } else if (change.op === "remove_name" && change.name) {
            const held = await ownedNames(
                executor,
                ownerId,
                targetOf(change.target),
                change.name,
            );
            views.set(change, {
                name: {
                    text: change.name,
                    misheard:
                        held.length > 0 &&
                        held.every(({ kind }) => kind === "heard_as"),
                },
            });
        }
    }
    return views;
}
