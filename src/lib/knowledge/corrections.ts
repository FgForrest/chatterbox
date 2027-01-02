/**
 * Corrections accepted on a transcript: misheard names and terms put right
 * (`correct`), and nicknames or slang kept as spoken but pointed at who
 * they mean (`link`).
 *
 * An overlay: the stored transcript never changes, and reverting deletes
 * the row. Each correction is anchored to a turn and character offsets of
 * one transcript revision (`correction-anchors.ts`), and a rewrite of the
 * transcript re-anchors or drops it in the same transaction
 * (`correction-recheck.ts`).
 *
 * Corrections are the recording's content: while it is shared only the
 * organization account changes them, otherwise only its owner
 * (`writer-rule.ts`). A row lives in the scope that made it: the owner's
 * on a private recording, the Organization's on a shared one. One
 * transcript can so carry both. A shared recording reads the
 * Organization's alone, the owner included: the owner's corrections that
 * sharing could not publish wait, unseen, and where the Organization's
 * cover the same words at withdrawal, the Organization's win
 * (`withdrawKnowledgeInTx`). A private recording reads the owner's.
 */

import { and, asc, eq, inArray, isNull, not, or, sql } from "drizzle-orm";
import { db } from "@/db";
import {
    learnDismissals,
    recordings,
    transcriptCorrections,
    transcriptions,
} from "@/db/schema";
import { decryptText, encryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import {
    type KnowledgeTarget,
    resolveTargetInTx,
    teachHeardAsInTx,
} from "@/lib/knowledge/aliases";
import {
    type TranscriptVersion,
    transcriptChanged,
} from "@/lib/knowledge/attribution";
import {
    anchorMatches,
    anchorsOverlap,
    type CorrectionAnchor,
} from "@/lib/knowledge/correction-anchors";
import { domainLookupHash } from "@/lib/knowledge/lookup-hash";
import {
    orgOwnedCondition,
    recordingSharedCondition,
} from "@/lib/knowledge/org-people";
import { bumpScopeInTx } from "@/lib/knowledge/scope-generation";
import { lockTranscriptForChange } from "@/lib/knowledge/transcript-lock";
import { fixDismissalHmacs } from "@/lib/learn/fingerprint-hmac";
import { getOrgUserId } from "@/lib/org/config";
import { requestAdvanceInTx } from "@/lib/pipeline/trigger";
import { isRecordingShared } from "@/lib/sharing/shared";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const HEARD_DOMAIN = "correction-heard";

/** The keyed hash a correction keeps of the words it was heard as. */
export function correctionHeardHmac(heard: string): string {
    return domainLookupHash(HEARD_DOMAIN, heard);
}

/**
 * SQL predicate: the correction is in the scope a view of the transcript
 * reads: the Organization's while the recording is shared, the owner's
 * otherwise. `ownerAuthoredOnly` narrows the Organization's to those the
 * owner made: what leaves the instance as the owner's own content.
 */
function correctionsIn(
    ownerUserId: string,
    shared: boolean,
    ownerAuthoredOnly = false,
) {
    if (!shared) return eq(transcriptCorrections.userId, ownerUserId);
    return ownerAuthoredOnly
        ? and(
              orgOwnedCondition(transcriptCorrections.userId),
              eq(transcriptCorrections.createdByUserId, ownerUserId),
          )
        : orgOwnedCondition(transcriptCorrections.userId);
}

/**
 * Whether the transcript's recording is shared, as this instance decides
 * it: never where it shows no Organization (a `local` instance keeps a
 * recording once shared in its folders, and its owner's view private).
 */
async function transcriptShared(
    executor: Pick<typeof db, "select">,
    transcriptionId: string,
): Promise<boolean> {
    const orgUserId = await getOrgUserId();
    if (!orgUserId) return false;
    const [row] = await executor
        .select({ recordingId: transcriptions.recordingId })
        .from(transcriptions)
        .where(eq(transcriptions.id, transcriptionId))
        .limit(1);
    return row
        ? isRecordingShared(row.recordingId, orgUserId, executor)
        : false;
}

/** Long enough for any name or term, short enough to keep it one. */
const MAX_REPLACEMENT_LENGTH = 200;

export type CorrectionKind = "correct" | "link" | "fix";

/** What a person accepts; `fix` is the correction pass's alone. */
export type AcceptedCorrectionKind = Exclude<CorrectionKind, "fix">;

export interface Correction {
    id: string;
    transcriptRevision: number;
    turnIndex: number;
    charStart: number;
    charEnd: number;
    heard: string;
    kind: CorrectionKind;
    /** One of the two is set, except on a `fix` of plain words. */
    targetPersonId: string | null;
    targetEntityId: string | null;
    /** Null on a link, which shows the target's current name. */
    replacement: string | null;
    preTicked: boolean;
    /** The correction pass that made it (a `fix`). */
    passId: string | null;
}

interface Writer {
    /** The human accepting or reverting, recorded on what they accept. */
    actorUserId: string;
    /**
     * The organization account sharing is decided against
     * (`sharingOrgUserId`), or null when this instance shows none.
     */
    orgUserId: string | null;
    /** Whether the actor acts for the Organization; see `writerRefusal`. */
    actsForOrganization?: boolean;
}

export interface AcceptCorrectionArgs extends TranscriptVersion, Writer {
    anchor: CorrectionAnchor;
    kind: AcceptedCorrectionKind;
    target: KnowledgeTarget;
    /** Required for `correct`, ignored for `link`. */
    replacement?: string | null;
    /** Accepted by default in a review not yet finished (Phase 3). */
    preTicked?: boolean;
}

function correctionNotFound(): AppError {
    return new AppError(ErrorCode.NOT_FOUND, "Correction not found", 404);
}

function invalid(message: string, field: string): AppError {
    return new AppError(ErrorCode.INVALID_INPUT, message, 400, { field });
}

function cleanReplacement(
    kind: AcceptedCorrectionKind,
    replacement: string | null | undefined,
    heard: string,
): string | null {
    if (kind === "link") return null;
    const clean = replacement?.trim().normalize("NFC") ?? "";
    if (!clean) {
        throw invalid("A correction needs its replacement", "replacement");
    }
    if (clean.length > MAX_REPLACEMENT_LENGTH) {
        throw invalid("The replacement is too long", "replacement");
    }
    if (clean === heard) {
        throw invalid("The replacement is what was heard", "replacement");
    }
    return clean;
}

/**
 * Accept one correction on the transcript revision the person was looking
 * at. Refused, with nothing written: a changed transcript (409), words not
 * at the anchor (400), words already carrying a correction (409), a person
 * or entity the actor may not see (404; the Organization's alone on a
 * shared recording, which only the organization account changes), or an
 * actor who may not change the recording now. A merged-away target
 * resolves to its survivor.
 *
 * A `correct` a person confirmed (not pre-ticked) also teaches how the
 * transcription heard the name (`teachHeardAsInTx`). The caller took the
 * Organization-people lock (shared) first, and bumps the actor's scope and
 * asks for a new summary once, last, with everything else it changed (a
 * finished review). Returns the id.
 */
export async function acceptCorrectionInTx(
    tx: Tx,
    args: AcceptCorrectionArgs,
): Promise<string> {
    const { anchor, kind, actorUserId } = args;
    const replacement = cleanReplacement(kind, args.replacement, anchor.heard);
    const { revision, turns, language, provider, scopeUserId } =
        await lockTranscriptForChange(tx, args, args);
    if (revision !== args.revision) throw transcriptChanged();
    if (!anchorMatches(anchor, turns)) {
        throw invalid("Those words are not at that place", "anchor");
    }
    const onTurn = await tx
        .select({
            turnIndex: transcriptCorrections.turnIndex,
            charStart: transcriptCorrections.charStart,
            charEnd: transcriptCorrections.charEnd,
        })
        .from(transcriptCorrections)
        .where(
            and(
                eq(transcriptCorrections.transcriptionId, args.transcriptionId),
                eq(transcriptCorrections.turnIndex, anchor.turnIndex),
                // Only what the actor's view shows, the scope the writer
                // rule chose: a waiting private correction neither blocks
                // nor gives itself away.
                eq(transcriptCorrections.userId, scopeUserId),
            ),
        );
    if (onTurn.some((other) => anchorsOverlap(other, anchor))) {
        throw new AppError(
            ErrorCode.CONFLICT,
            "Those words already carry a correction",
            409,
        );
    }
    const target = await resolveTargetInTx(tx, scopeUserId, args.target);
    const [row] = await tx
        .insert(transcriptCorrections)
        .values({
            // The owner's scope on a private recording, the
            // Organization's on a shared one; the actor is the author.
            userId: scopeUserId,
            transcriptionId: args.transcriptionId,
            transcriptRevision: revision,
            turnIndex: anchor.turnIndex,
            charStart: anchor.charStart,
            charEnd: anchor.charEnd,
            heard: encryptText(anchor.heard),
            heardHmac: correctionHeardHmac(anchor.heard),
            kind,
            targetPersonId: "personId" in target ? target.personId : null,
            targetEntityId: "entityId" in target ? target.entityId : null,
            replacement: replacement ? encryptText(replacement) : null,
            preTicked: args.preTicked ?? false,
            createdByUserId: actorUserId,
        })
        .returning({ id: transcriptCorrections.id });
    const id = (row as { id: string }).id;
    if (kind === "correct" && !args.preTicked) {
        await teachHeardAsInTx(tx, {
            scopeUserId,
            target,
            heard: anchor.heard,
            language,
            provider,
            correctionId: id,
        });
    }
    return id;
}

/** What turning an automatic fix down turns down; nothing for another kind. */
function turnedDown(row: {
    kind: CorrectionKind;
    heard: string;
    replacement: string | null;
    targetPersonId: string | null;
    targetEntityId: string | null;
}): string[] {
    if (row.kind !== "fix" || !row.replacement) return [];
    let target: KnowledgeTarget | null = null;
    if (row.targetPersonId) target = { personId: row.targetPersonId };
    else if (row.targetEntityId) target = { entityId: row.targetEntityId };
    return fixDismissalHmacs(
        target,
        decryptText(row.heard),
        decryptText(row.replacement),
    );
}

/**
 * Take a correction back: the row goes, and the transcript reads as it was
 * heard. One made without asking (`fix`) is remembered as turned down, so
 * neither Learn nor the correction pass writes it on this recording again.
 * Only the actor's scope: 404 alike for a missing correction,
 * another account's, and one the owner made before sharing (until sharing
 * publishes it).
 */
export async function revertCorrection(args: RevertArgs): Promise<void> {
    await db.transaction((tx) => revertCorrectionInTx(tx, args));
}

type RevertArgs = Omit<TranscriptVersion, "revision"> &
    Writer & { correctionId: string };

/**
 * `revertCorrection` inside a caller's transaction. Returns the recording,
 * whose readers are told and whose summary is looked at once it committed.
 */
export async function revertCorrectionInTx(
    tx: Tx,
    args: RevertArgs,
): Promise<string> {
    const { recordingId, scopeUserId } = await lockTranscriptForChange(
        tx,
        args,
        args,
    );
    const deleted = await tx
        .delete(transcriptCorrections)
        .where(
            and(
                eq(transcriptCorrections.id, args.correctionId),
                eq(transcriptCorrections.userId, scopeUserId),
                eq(transcriptCorrections.transcriptionId, args.transcriptionId),
            ),
        )
        .returning({
            kind: transcriptCorrections.kind,
            heard: transcriptCorrections.heard,
            replacement: transcriptCorrections.replacement,
            targetPersonId: transcriptCorrections.targetPersonId,
            targetEntityId: transcriptCorrections.targetEntityId,
        });
    const [reverted] = deleted;
    if (!reverted) throw correctionNotFound();
    const dismissals = turnedDown(reverted);
    if (dismissals.length > 0) {
        await tx
            .insert(learnDismissals)
            .values(
                dismissals.map((fingerprintHmac) => ({
                    userId: scopeUserId,
                    itemId: recordingId,
                    fingerprintHmac,
                })),
            )
            .onConflictDoNothing();
    }
    // Private for either scope: only the owner's pipeline regenerates the summary.
    await requestAdvanceInTx(tx, {
        itemId: recordingId,
        userId: args.userId,
        view: "private",
        reason: "summary-input-changed",
    });
    await bumpScopeInTx(tx, [scopeUserId]);
    return recordingId;
}

/**
 * The corrections on one of `ownerUserId`'s transcripts, in reading order:
 * on a shared recording the Organization's (for the owner too), on a
 * private one the owner's. An Organization-scope correction targets only
 * the Organization's people and entities, as the organization account sees
 * no others.
 */
export async function listCorrections(
    ownerUserId: string,
    transcriptionId: string,
    executor: Pick<typeof db, "select"> = db,
    {
        shared,
        ownerAuthoredOnly = false,
    }: {
        /**
         * The sharing state the reader was authorized in; looked up when
         * not given.
         */
        shared?: boolean;
        /**
         * On a shared recording, only the Organization's corrections the
         * owner made: an export of the owner's own content carries no
         * colleague's.
         */
        ownerAuthoredOnly?: boolean;
    } = {},
): Promise<Correction[]> {
    const scope = shared ?? (await transcriptShared(executor, transcriptionId));
    const rows = await executor
        .select({
            id: transcriptCorrections.id,
            transcriptRevision: transcriptCorrections.transcriptRevision,
            turnIndex: transcriptCorrections.turnIndex,
            charStart: transcriptCorrections.charStart,
            charEnd: transcriptCorrections.charEnd,
            heard: transcriptCorrections.heard,
            kind: transcriptCorrections.kind,
            targetPersonId: transcriptCorrections.targetPersonId,
            targetEntityId: transcriptCorrections.targetEntityId,
            replacement: transcriptCorrections.replacement,
            preTicked: transcriptCorrections.preTicked,
            passId: transcriptCorrections.passId,
        })
        .from(transcriptCorrections)
        .innerJoin(
            transcriptions,
            eq(transcriptions.id, transcriptCorrections.transcriptionId),
        )
        .where(
            and(
                eq(transcriptions.userId, ownerUserId),
                eq(transcriptCorrections.transcriptionId, transcriptionId),
                correctionsIn(ownerUserId, scope, ownerAuthoredOnly),
            ),
        )
        .orderBy(
            asc(transcriptCorrections.turnIndex),
            asc(transcriptCorrections.charStart),
        );
    return rows.map(decodeLibraryCorrection);
}

/**
 * Which transcripts a library holds: an owner's (their live recordings,
 * each read in its view, the Organization's corrections where shared, or
 * with `ownerAuthoredOnly` only those of them the owner made), or the
 * Organization's (every live shared recording, the Organization's).
 */
export type CorrectionLibrary =
    | { ownerUserId: string; ownerAuthoredOnly?: boolean }
    | { organization: true };

/** Read encrypted corrections in the scope of each transcript's library view. */
export async function listLibraryCorrectionRows(
    library: CorrectionLibrary,
    transcriptIds?: readonly string[],
    executor: Pick<typeof db, "select"> = db,
) {
    if (transcriptIds?.length === 0) return [];
    const orgUserId = await getOrgUserId(executor);
    if (!orgUserId && "organization" in library) return [];
    const shared = orgUserId
        ? recordingSharedCondition(recordings.id)
        : sql`false`;
    const libraryScope =
        "organization" in library
            ? and(shared, orgOwnedCondition(transcriptCorrections.userId))
            : and(
                  eq(transcriptions.userId, library.ownerUserId),
                  or(
                      and(
                          shared,
                          correctionsIn(
                              library.ownerUserId,
                              true,
                              library.ownerAuthoredOnly,
                          ),
                      ),
                      and(
                          not(shared),
                          correctionsIn(library.ownerUserId, false),
                      ),
                  ),
              );
    return executor
        .select({
            transcriptionId: transcriptCorrections.transcriptionId,
            shared: sql<boolean>`${shared}`,
            ownerId: transcriptCorrections.userId,
            id: transcriptCorrections.id,
            transcriptRevision: transcriptCorrections.transcriptRevision,
            turnIndex: transcriptCorrections.turnIndex,
            charStart: transcriptCorrections.charStart,
            charEnd: transcriptCorrections.charEnd,
            heard: transcriptCorrections.heard,
            kind: transcriptCorrections.kind,
            targetPersonId: transcriptCorrections.targetPersonId,
            targetEntityId: transcriptCorrections.targetEntityId,
            replacement: transcriptCorrections.replacement,
            preTicked: transcriptCorrections.preTicked,
            passId: transcriptCorrections.passId,
        })
        .from(transcriptCorrections)
        .innerJoin(
            transcriptions,
            eq(transcriptions.id, transcriptCorrections.transcriptionId),
        )
        .innerJoin(recordings, eq(recordings.id, transcriptions.recordingId))
        .where(
            and(
                isNull(recordings.deletedAt),
                eq(recordings.userId, transcriptions.userId),
                transcriptIds
                    ? inArray(
                          transcriptCorrections.transcriptionId,
                          transcriptIds,
                      )
                    : undefined,
                libraryScope,
            ),
        )
        .orderBy(
            asc(transcriptCorrections.transcriptionId),
            asc(transcriptCorrections.turnIndex),
            asc(transcriptCorrections.charStart),
        );
}

/** Decode confirmed correction text after the library rows have been read. */
export function decodeLibraryCorrection(row: Correction): Correction {
    return {
        ...row,
        heard: decryptText(row.heard),
        replacement: row.replacement ? decryptText(row.replacement) : null,
    };
}

/** The corrections of one transcript in a library. */
export interface LibraryCorrections {
    /** The transcript's recording is the Organization's to read now. */
    shared: boolean;
    corrections: Correction[];
    /** Whose Almanac each correction is in, by its id. */
    owners: Map<string, string>;
}

/** Read confirmed corrections grouped by transcript and sharing scope. */
export async function listLibraryCorrections(
    library: CorrectionLibrary,
): Promise<Map<string, LibraryCorrections>> {
    const rows = await listLibraryCorrectionRows(library);
    const byTranscript = new Map<string, LibraryCorrections>();
    for (const { transcriptionId, shared: isShared, ownerId, ...row } of rows) {
        const held: LibraryCorrections = byTranscript.get(transcriptionId) ?? {
            shared: isShared,
            corrections: [],
            owners: new Map(),
        };
        held.corrections.push(decodeLibraryCorrection(row));
        held.owners.set(row.id, ownerId);
        byTranscript.set(transcriptionId, held);
    }
    return byTranscript;
}
