import { createHash } from "node:crypto";
import {
    and,
    asc,
    desc,
    eq,
    gt,
    inArray,
    isNotNull,
    isNull,
    sql,
} from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import {
    chatterItems,
    folderShares,
    itemProcessing,
    recordingChangeProposals,
    recordingFolderAssignments,
    recordingFolders,
    recordings,
    users,
} from "@/db/schema";
import { decryptText, encryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import {
    addRecordingToFolder,
    createFolder,
    moveRecordingBetweenFolders,
} from "@/lib/folders/folders";
import { lookupHash } from "@/lib/knowledge/lookup-hash";
import { isOrgAccount } from "@/lib/org/config";
import {
    ownRecordingDetails,
    type PrivateFolder,
    privateFolders,
} from "@/lib/recordings/care";
import {
    type FilingTarget,
    MAX_CLIENT_ID,
    MAX_RECORDING_CHANGES,
    MAX_RECORDING_PROPOSAL_TITLE,
    outcomeNow,
    type RecordingChange,
    type RecordingChangeOp,
    type RecordingChangeOutcome,
    readChanges,
    readOutcomes,
    recordingIdsOf,
    type StaleReason,
    type StoredChange,
    storedChanges,
    storedChangesSchema,
    storedOutcomes,
    storedOutcomesSchema,
} from "@/lib/recordings/change-proposal-store";
import { normalizeRecordingTitle } from "@/lib/recordings/filename";
import { renameRecording } from "@/lib/recordings/rename";

/** A person's proposals that may wait for them at once. */
export const MAX_OPEN_RECORDING_PROPOSALS = 20;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** A title exactly as it is, unlike `lookupHash`; stored only inside the encrypted changes. */
function titleHashOf(title: string): string {
    return createHash("sha256").update(title).digest("hex");
}

/** What is wrong with one proposed change. */
export interface RecordingChangeIssue {
    change: number;
    reason:
        | "recording_not_found"
        | "folder_not_found"
        | "root_folder"
        | "shared_folder"
        | "already_filed"
        | "already_there"
        | "not_in_folder"
        | "invalid_name"
        | "same_title"
        | "claimed_twice";
    message: string;
}

interface CheckContext {
    details: Awaited<ReturnType<typeof ownRecordingDetails>>;
    folders: ReadonlyMap<string, PrivateFolder>;
}

type Problem = Omit<RecordingChangeIssue, "change">;

function folderProblem(
    folder: PrivateFolder | undefined,
    id: string,
    asParent = false,
): Problem | null {
    if (!folder) {
        return {
            reason: "folder_not_found",
            message: `${id} is not a folder of the person's own private tree`,
        };
    }
    if (folder.root && !asParent) {
        return {
            reason: "root_folder",
            message: "Every recording appears in the root; name a folder in it",
        };
    }
    if (folder.sharedWithPeople) {
        return {
            reason: "shared_folder",
            message: `${id} is shared with people, so filing there changes who can open a recording; the person does that in the app`,
        };
    }
    return null;
}

function targetProblem(
    target: FilingTarget,
    { folders }: CheckContext,
): Problem | null {
    return "id" in target
        ? folderProblem(folders.get(target.id), target.id)
        : folderProblem(folders.get(target.parent), target.parent, true);
}

/** The folder a target already is, when there is one. */
function existingTarget(
    target: FilingTarget,
    folders: ReadonlyMap<string, PrivateFolder>,
): PrivateFolder | undefined {
    if ("id" in target) return folders.get(target.id);
    if (!target.name) return undefined;
    const name = lookupHash(target.name);
    return [...folders.values()].find(
        (folder) =>
            folder.parentId === target.parent &&
            lookupHash(folder.name) === name,
    );
}

function changeProblem(
    change: RecordingChange,
    context: CheckContext,
): Problem | null {
    const recording = context.details.get(change.recording);
    if (!recording) {
        return {
            reason: "recording_not_found",
            message: `${change.recording} is not a recording of the person's own`,
        };
    }
    if (change.op === "rename") {
        if (!change.title) {
            return { reason: "invalid_name", message: "The title is empty" };
        }
        return change.title === recording.title
            ? { reason: "same_title", message: "It is called that already" }
            : null;
    }
    const target = targetProblem(change.folder, context);
    if (target) return target;
    if (!("id" in change.folder)) {
        if (!change.folder.name) {
            return {
                reason: "invalid_name",
                message: "The folder's name is empty",
            };
        }
        // Found by its name when applied, so it must do as it is.
        const existing = existingTarget(change.folder, context.folders);
        const problem = existing && folderProblem(existing, existing.id);
        if (problem) return problem;
    }
    if (change.op === "file") {
        return recording.folderIds.length > 0
            ? {
                  reason: "already_filed",
                  message: `It is in ${recording.folderIds.join(", ")}; use \`move\``,
              }
            : null;
    }
    if (!recording.folderIds.includes(change.from)) {
        return {
            reason: "not_in_folder",
            message: `It is not directly in ${change.from}`,
        };
    }
    const from = folderProblem(context.folders.get(change.from), change.from);
    if (from) return from;
    const existing = existingTarget(change.folder, context.folders);
    return existing && recording.folderIds.includes(existing.id)
        ? { reason: "already_there", message: "It is in that folder already" }
        : null;
}

function cleaned(change: RecordingChange): RecordingChange {
    const oneLine = (value: string) => value.trim().replace(/\s+/g, " ");
    const reason = change.reason?.trim() || null;
    if (change.op === "rename") {
        return {
            ...change,
            title: normalizeRecordingTitle(change.title),
            reason,
        };
    }
    return {
        ...change,
        folder:
            "id" in change.folder
                ? change.folder
                : { ...change.folder, name: oneLine(change.folder.name) },
        reason,
    };
}

async function requirePerson(userId: string): Promise<void> {
    if (await isOrgAccount(userId)) {
        throw new AppError(
            ErrorCode.FORBIDDEN,
            "The Organization account has no recordings of its own to order",
            403,
        );
    }
}

/**
 * Store what a person's agent proposes for the person's own recordings.
 * Nothing changes until they apply it in Review. Refused with every problem
 * found (400, `details.issues`), or while {@link MAX_OPEN_RECORDING_PROPOSALS}
 * of theirs wait (409).
 */
export async function proposeRecordingChanges(input: {
    userId: string;
    clientId: string | null;
    title: string;
    changes: readonly RecordingChange[];
}): Promise<{ id: string }> {
    const { userId } = input;
    await requirePerson(userId);
    const title = input.title.trim().replace(/\s+/g, " ");
    if (!title || title.length > MAX_RECORDING_PROPOSAL_TITLE) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            `A proposal needs a title of at most ${MAX_RECORDING_PROPOSAL_TITLE} characters`,
            400,
        );
    }
    if (
        input.changes.length === 0 ||
        input.changes.length > MAX_RECORDING_CHANGES
    ) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            `A proposal carries 1 to ${MAX_RECORDING_CHANGES} changes`,
            400,
        );
    }
    const changes = input.changes.map(cleaned);
    const [details, folders] = await Promise.all([
        ownRecordingDetails(
            userId,
            changes.map(({ recording }) => recording),
        ),
        privateFolders(userId),
    ]);
    const context: CheckContext = {
        details,
        folders: new Map(folders.map((folder) => [folder.id, folder])),
    };
    const issues: RecordingChangeIssue[] = [];
    const claimed = new Set<string>();
    for (const [index, change] of changes.entries()) {
        const problem = changeProblem(change, context);
        if (problem) issues.push({ change: index, ...problem });
        const claim = `${change.op === "rename" ? "title" : "place"} ${change.recording}`;
        if (claimed.has(claim)) {
            issues.push({
                change: index,
                reason: "claimed_twice",
                message:
                    "Another change of this proposal files, moves or renames the same recording",
            });
        }
        claimed.add(claim);
    }
    if (issues.length > 0) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "The proposal was not stored; see `issues`",
            400,
            { issues },
        );
    }
    const stored = changes.map((change): StoredChange => {
        const recording = details.get(change.recording);
        return change.op === "rename" && recording
            ? { change, titleHash: titleHashOf(recording.title) }
            : { change };
    });
    const recordingIds = recordingIdsOf(stored);
    const id = await db.transaction(async (tx) => {
        // First, as deleting the account does: one proposal at a time, so the
        // limit below holds.
        await tx
            .select({ id: users.id })
            .from(users)
            .where(eq(users.id, userId))
            .for("no key update");
        // Deleting a recording takes what is said of it out of proposals
        // under its lock, so none is stored about one deleted meanwhile.
        const live = await tx
            .select({ id: recordings.id })
            .from(recordings)
            .where(
                and(
                    inArray(recordings.id, recordingIds),
                    eq(recordings.userId, userId),
                    isNull(recordings.deletedAt),
                ),
            )
            .orderBy(asc(recordings.id))
            .for("share");
        if (live.length !== recordingIds.length) {
            throw new AppError(
                ErrorCode.CONFLICT,
                "A recording was deleted meanwhile; read them again",
                409,
            );
        }
        const [waiting] = await tx
            .select({ open: sql<number>`count(*)::int` })
            .from(recordingChangeProposals)
            .where(
                and(
                    eq(recordingChangeProposals.userId, userId),
                    gt(recordingChangeProposals.openChanges, 0),
                ),
            );
        if ((waiting?.open ?? 0) >= MAX_OPEN_RECORDING_PROPOSALS) {
            throw new AppError(
                ErrorCode.CONFLICT,
                `At most ${MAX_OPEN_RECORDING_PROPOSALS} proposals wait at once; the person decides some in the app first`,
                409,
            );
        }
        const [row] = await tx
            .insert(recordingChangeProposals)
            .values({
                userId,
                clientId: input.clientId?.slice(0, MAX_CLIENT_ID) ?? null,
                title: encryptText(title),
                changes: storedChanges(stored),
                recordingIds,
                openChanges: stored.length,
            })
            .returning({ id: recordingChangeProposals.id });
        return row?.id;
    });
    if (!id) throw new Error("The proposal was not stored");
    return { id };
}

/** Where a change puts a recording, as the app shows it. */
export interface FilingTargetView {
    /** Null while the folder is not there. */
    id: string | null;
    /** The names from below the root; null when the folder is gone. */
    path: string[] | null;
    /** Applying makes the folder. */
    isNew: boolean;
    /** What is filed there is copied out by an export. */
    exported: boolean;
}

/** One change of a proposal, with what is true of its recording now. */
export interface RecordingChangeView {
    index: number;
    op: RecordingChangeOp;
    recording: {
        id: string;
        /** Null when it is gone. */
        title: string | null;
        titledByPerson: boolean;
        inOrganization: boolean;
        /** Particular people can open it, or are invited to. */
        sharedWithPeople: boolean;
        recordedAt: string | null;
        durationMs: number | null;
    };
    from: string[] | null;
    folder: FilingTargetView | null;
    newTitle: string | null;
    /** It waits for a folder: filing it may start its processing. */
    startsProcessing: boolean;
    reason: string | null;
    state: "open" | RecordingChangeOutcome["state"];
    staleReason: StaleReason | null;
    decidedAt: string | null;
    /** The client of the agent that passed on the decision; null when it was made in the app. */
    decidedVia: string | null;
}

export interface RecordingProposalView {
    id: string;
    title: string;
    clientId: string | null;
    createdAt: string;
    openChanges: number;
    changes: RecordingChangeView[];
}

type ProposalRow = typeof recordingChangeProposals.$inferSelect;

function pathOf(
    folders: ReadonlyMap<string, PrivateFolder>,
    id: string,
): string[] | null {
    if (!folders.has(id)) return null;
    const path: string[] = [];
    const seen = new Set<string>();
    let current = folders.get(id);
    while (current && !current.root && !seen.has(current.id)) {
        seen.add(current.id);
        path.unshift(current.name);
        current = current.parentId ? folders.get(current.parentId) : undefined;
    }
    return path;
}

async function viewsOf(
    userId: string,
    rows: readonly ProposalRow[],
): Promise<RecordingProposalView[]> {
    if (rows.length === 0) return [];
    const ids = [...new Set(rows.flatMap((row) => row.recordingIds))];
    const [details, folderList, facts] = await Promise.all([
        ownRecordingDetails(userId, ids),
        privateFolders(userId),
        db
            .select({
                id: recordings.id,
                recordedAt: chatterItems.occurredAt,
                durationMs: recordings.duration,
                waits: sql<boolean>`coalesce(${itemProcessing.phases} -> 'categorize' ->> 'reason' = 'needs_folder' and ${itemProcessing.phases} -> 'categorize' ->> 'state' = 'waiting', false)`,
            })
            .from(recordings)
            .innerJoin(chatterItems, eq(chatterItems.id, recordings.id))
            .leftJoin(
                itemProcessing,
                and(
                    eq(itemProcessing.itemId, recordings.id),
                    eq(itemProcessing.view, "private"),
                ),
            )
            .where(
                and(eq(recordings.userId, userId), inArray(recordings.id, ids)),
            ),
    ]);
    const folders = new Map(folderList.map((folder) => [folder.id, folder]));
    const known = new Map(facts.map((row) => [row.id, row]));

    function targetView(target: FilingTarget): FilingTargetView {
        const existing = existingTarget(target, folders);
        if (existing) {
            return {
                id: existing.id,
                path: pathOf(folders, existing.id),
                isNew: false,
                exported: existing.exported,
            };
        }
        const parent = "id" in target ? null : folders.get(target.parent);
        if ("id" in target || !parent || !target.name) {
            return { id: null, path: null, isNew: false, exported: false };
        }
        return {
            id: null,
            path: [...(pathOf(folders, parent.id) ?? []), target.name],
            isNew: true,
            exported: parent.exported,
        };
    }

    return rows.map((row) => {
        const changes = readChanges(row.changes);
        const outcomes = readOutcomes(row.outcomes, changes.length);
        return {
            id: row.id,
            title: decryptText(row.title),
            clientId: row.clientId,
            createdAt: row.createdAt.toISOString(),
            openChanges: row.openChanges,
            changes: changes.map(({ change }, index): RecordingChangeView => {
                const detail = details.get(change.recording);
                const fact = detail ? known.get(change.recording) : undefined;
                const outcome = outcomes[index];
                return {
                    index,
                    op: change.op,
                    recording: {
                        id: change.recording,
                        title: detail?.title ?? null,
                        titledByPerson: detail?.titledByPerson ?? false,
                        inOrganization: detail?.inOrganization ?? false,
                        sharedWithPeople: detail?.sharedWithPeople ?? false,
                        recordedAt: fact?.recordedAt.toISOString() ?? null,
                        durationMs: fact?.durationMs ?? null,
                    },
                    from:
                        change.op === "move"
                            ? pathOf(folders, change.from)
                            : null,
                    folder:
                        change.op === "rename"
                            ? null
                            : targetView(change.folder),
                    newTitle:
                        change.op === "rename" ? change.title || null : null,
                    startsProcessing:
                        change.op === "file" &&
                        !outcome &&
                        fact?.waits === true,
                    reason: change.reason || null,
                    state: outcome?.state ?? "open",
                    staleReason: outcome?.reason ?? null,
                    decidedAt: outcome?.at ?? null,
                    decidedVia: outcome?.via ?? null,
                };
            }),
        };
    });
}

/** Decided proposals Review lists as history. */
const HISTORY = 30;

/** A person's proposals as Review shows them: those that wait first, then the latest decided. */
export async function listRecordingProposals(
    userId: string,
): Promise<RecordingProposalView[]> {
    const rows = await db
        .select()
        .from(recordingChangeProposals)
        .where(eq(recordingChangeProposals.userId, userId))
        .orderBy(
            desc(sql`${recordingChangeProposals.openChanges} > 0`),
            desc(recordingChangeProposals.createdAt),
            asc(recordingChangeProposals.id),
        )
        .limit(MAX_OPEN_RECORDING_PROPOSALS + HISTORY);
    return viewsOf(userId, rows);
}

/** A page of a person's proposals for their agent, newest first. */
export async function recordingProposalsPage(
    userId: string,
    {
        state,
        offset,
        limit,
    }: { state: "open" | "decided" | "all"; offset: number; limit: number },
): Promise<{ proposals: RecordingProposalView[]; more: boolean }> {
    const { openChanges } = recordingChangeProposals;
    const filter = {
        open: gt(openChanges, 0),
        decided: eq(openChanges, 0),
        all: undefined,
    }[state];
    const rows = await db
        .select()
        .from(recordingChangeProposals)
        .where(and(eq(recordingChangeProposals.userId, userId), filter))
        .orderBy(
            desc(recordingChangeProposals.createdAt),
            asc(recordingChangeProposals.id),
        )
        .offset(offset)
        .limit(limit + 1);
    return {
        proposals: await viewsOf(userId, rows.slice(0, limit)),
        more: rows.length > limit,
    };
}

/** A person's own proposal, by id; 404 for anyone else's. */
export async function ownRecordingProposal(
    userId: string,
    proposalId: string,
): Promise<RecordingProposalView> {
    const rows = await db
        .select()
        .from(recordingChangeProposals)
        .where(
            and(
                eq(recordingChangeProposals.id, proposalId),
                eq(recordingChangeProposals.userId, userId),
            ),
        )
        .limit(1);
    const [view] = await viewsOf(userId, rows);
    if (!view) {
        throw new AppError(ErrorCode.NOT_FOUND, "Proposal not found", 404);
    }
    return view;
}

/** How many changes to their recordings wait for a person. */
export async function openRecordingChangeCount(
    userId: string,
): Promise<number> {
    const [row] = await db
        .select({
            open: sql<number>`coalesce(sum(${recordingChangeProposals.openChanges}), 0)::int`,
        })
        .from(recordingChangeProposals)
        .where(
            and(
                eq(recordingChangeProposals.userId, userId),
                gt(recordingChangeProposals.openChanges, 0),
            ),
        );
    return row?.open ?? 0;
}

/** Ends an apply under its locks: the change was decided meanwhile, or no longer fits. */
class NotApplied extends Error {
    constructor(readonly outcome: RecordingChangeOutcome) {
        super("The change was not applied");
    }
}

interface OpenProposal {
    id: string;
    stored: StoredChange;
    outcomes: (RecordingChangeOutcome | null)[];
}

/** The change `index` of a person's proposal; with `lock`, its row is held until the transaction ends. */
async function readChange(
    executor: Pick<typeof db, "select">,
    userId: string,
    proposalId: string,
    index: number,
    lock: boolean,
): Promise<OpenProposal> {
    const query = executor
        .select()
        .from(recordingChangeProposals)
        .where(
            and(
                eq(recordingChangeProposals.id, proposalId),
                eq(recordingChangeProposals.userId, userId),
            ),
        )
        .limit(1);
    const [row] = await (lock ? query.for("update") : query);
    if (!row) {
        throw new AppError(ErrorCode.NOT_FOUND, "Proposal not found", 404);
    }
    const changes = readChanges(row.changes);
    const stored = changes[index];
    if (!stored) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "No such change in the proposal",
            400,
            { index },
        );
    }
    return {
        id: row.id,
        stored,
        outcomes: readOutcomes(row.outcomes, changes.length),
    };
}

async function writeOutcomeInTx(
    tx: Tx,
    userId: string,
    { id, outcomes }: OpenProposal,
    index: number,
    outcome: RecordingChangeOutcome,
): Promise<void> {
    await tx
        .update(recordingChangeProposals)
        .set({
            ...storedOutcomes(outcomes.with(index, outcome)),
            updatedAt: new Date(),
        })
        .where(
            and(
                eq(recordingChangeProposals.id, id),
                eq(recordingChangeProposals.userId, userId),
            ),
        );
}

/** Record what became of a change that changes nothing; one decided already keeps its outcome. */
async function settle(
    userId: string,
    proposalId: string,
    index: number,
    outcome: RecordingChangeOutcome,
): Promise<RecordingChangeOutcome> {
    return db.transaction(async (tx) => {
        const proposal = await readChange(tx, userId, proposalId, index, true);
        const earlier = proposal.outcomes[index];
        if (earlier) return earlier;
        await writeOutcomeInTx(tx, userId, proposal, index, outcome);
        return outcome;
    });
}

/** Whether a folder is a person's own, below the root, and shared with nobody. Under its row's lock, which inviting someone waits for. */
async function isPlainFolder(
    executor: Pick<typeof db, "select">,
    userId: string,
    folderId: string,
): Promise<boolean> {
    const [folder] = await executor
        .select({ id: recordingFolders.id })
        .from(recordingFolders)
        .where(
            and(
                eq(recordingFolders.id, folderId),
                eq(recordingFolders.userId, userId),
                isNotNull(recordingFolders.parentId),
                sql`not exists (select 1 from ${folderShares} where ${folderShares.folderId} = ${recordingFolders.id} and ${folderShares.state} in ('pending', 'accepted'))`,
            ),
        )
        .limit(1);
    return folder !== undefined;
}

/** Why a change no longer fits what it was proposed on; null when it does. */
async function staleness(
    executor: Pick<typeof db, "select">,
    userId: string,
    { change, titleHash }: StoredChange,
    folderId: string | null,
): Promise<StaleReason | null> {
    const [recording] = await executor
        .select({ title: chatterItems.title })
        .from(recordings)
        .innerJoin(chatterItems, eq(chatterItems.id, recordings.id))
        .where(
            and(
                eq(recordings.id, change.recording),
                eq(recordings.userId, userId),
                isNull(recordings.deletedAt),
            ),
        )
        .limit(1);
    if (!recording) return "gone";
    if (change.op === "rename") {
        if (!change.title) return "gone";
        return titleHashOf(decryptText(recording.title)) === titleHash
            ? null
            : "changed";
    }
    if (!("id" in change.folder) && !change.folder.name) return "gone";
    if (folderId && !(await isPlainFolder(executor, userId, folderId))) {
        return "conflict";
    }
    const placed = await executor
        .select({ folderId: recordingFolderAssignments.folderId })
        .from(recordingFolderAssignments)
        .innerJoin(
            recordingFolders,
            eq(recordingFolders.id, recordingFolderAssignments.folderId),
        )
        .where(
            and(
                eq(recordingFolderAssignments.itemId, change.recording),
                eq(recordingFolderAssignments.userId, userId),
                eq(recordingFolders.userId, userId),
                isNotNull(recordingFolders.parentId),
            ),
        );
    if (change.op === "file") return placed.length > 0 ? "changed" : null;
    if (!placed.some((place) => place.folderId === change.from)) {
        return "changed";
    }
    return (await isPlainFolder(executor, userId, change.from))
        ? null
        : "conflict";
}

/** How a decision reached the app. */
interface DecidedThrough {
    /** The tab that asked for it. */
    origin?: string;
    /** The client of the person's agent that passed it on. */
    via?: string | null;
}

function viaOf(via: DecidedThrough["via"]): { via?: string } {
    return via ? { via: via.slice(0, MAX_CLIENT_ID) } : {};
}

/**
 * Apply one change through the function that does it in the app. Its `guard`
 * locks the proposal last, checks the change against what it was proposed on
 * and writes the outcome in the transaction that makes the change, so
 * neither is ever there without the other.
 */
async function applyChange(
    userId: string,
    proposalId: string,
    index: number,
    { origin, via }: DecidedThrough,
): Promise<RecordingChangeOutcome> {
    const proposal = await readChange(db, userId, proposalId, index, false);
    const earlier = proposal.outcomes[index];
    if (earlier) return earlier;
    const { stored } = proposal;
    const { change } = stored;
    const applied = { ...outcomeNow("applied"), ...viaOf(via) };
    let written = false;
    try {
        const known =
            change.op !== "rename" && "id" in change.folder
                ? change.folder.id
                : null;
        // Before a folder is made for nothing; the guard decides.
        const stale = await staleness(db, userId, stored, known);
        if (stale) throw new NotApplied(outcomeNow("stale", stale));
        const guarded = (folderId: string | null) => async (tx: Tx) => {
            const current = await readChange(
                tx,
                userId,
                proposalId,
                index,
                true,
            );
            const decided = current.outcomes[index];
            if (decided) throw new NotApplied(decided);
            const stale = await staleness(tx, userId, current.stored, folderId);
            if (stale) throw new NotApplied(outcomeNow("stale", stale));
            await writeOutcomeInTx(tx, userId, current, index, applied);
            written = true;
        };
        if (change.op === "rename") {
            await renameRecording({
                recordingId: change.recording,
                ownerUserId: userId,
                actorUserId: userId,
                title: change.title,
                origin,
                guard: guarded(null),
            });
            return applied;
        }
        const folderId =
            "id" in change.folder
                ? change.folder.id
                : (
                      await createFolder({
                          userId,
                          parentId: change.folder.parent,
                          name: change.folder.name,
                          reuse: true,
                          origin,
                      })
                  ).id;
        if (change.op === "file") {
            await addRecordingToFolder({
                userId,
                recordingId: change.recording,
                folderId,
                origin,
                guard: guarded(folderId),
            });
        } else {
            await moveRecordingBetweenFolders({
                userId,
                recordingId: change.recording,
                fromFolderId: change.from,
                toFolderId: folderId,
                origin,
                guard: guarded(folderId),
            });
        }
        // Nothing was to be done, as when the folder it is in took the name
        // of the one proposed: the guard did not run.
        if (!written) throw new NotApplied(outcomeNow("stale", "changed"));
        return applied;
    } catch (error) {
        if (error instanceof NotApplied) {
            return settle(userId, proposalId, index, error.outcome);
        }
        // Refused by the rules of the app; a failure of the app leaves it open.
        if (error instanceof AppError && error.statusCode < 500) {
            return settle(
                userId,
                proposalId,
                index,
                outcomeNow("stale", "conflict"),
            );
        }
        throw error;
    }
}

/**
 * Apply or decline changes of a person's own proposal (404 for anyone
 * else's), one by one: one that cannot be applied does not stop the others,
 * and one decided already keeps what became of it, so sending the same
 * request again does nothing twice. A change the proposal does not have is
 * refused (400) before any is decided.
 */
export async function decideRecordingChanges(
    userId: string,
    proposalId: string,
    decision: "apply" | "decline",
    indexes: readonly number[],
    through: DecidedThrough = {},
): Promise<{ index: number; outcome: RecordingChangeOutcome }[]> {
    await requirePerson(userId);
    const decided: { index: number; outcome: RecordingChangeOutcome }[] = [];
    const asked = [...new Set(indexes)].sort((a, b) => a - b);
    const last = asked.at(-1);
    if (last !== undefined) {
        await readChange(db, userId, proposalId, last, false);
    }
    for (const index of asked) {
        decided.push({
            index,
            outcome:
                decision === "apply"
                    ? await applyChange(userId, proposalId, index, through)
                    : await settle(userId, proposalId, index, {
                          ...outcomeNow("declined"),
                          ...viaOf(through.via),
                      }),
        });
    }
    return decided;
}

const timeSchema = z.string().datetime();

/** A proposal as a backup carries it. */
export const recordingProposalArchiveSchema = z.object({
    id: z.string().min(1).max(64),
    clientId: z.string().max(MAX_CLIENT_ID).nullable(),
    title: z.string().min(1).max(MAX_RECORDING_PROPOSAL_TITLE),
    createdAt: timeSchema,
    updatedAt: timeSchema,
    changes: storedChangesSchema.shape.changes,
    outcomes: storedOutcomesSchema.shape.outcomes,
});
export type RecordingProposalArchive = z.infer<
    typeof recordingProposalArchiveSchema
>;

/** Every proposal for a person's recordings, for their backup. */
export async function collectRecordingProposals(
    userId: string,
): Promise<RecordingProposalArchive[]> {
    const rows = await db
        .select()
        .from(recordingChangeProposals)
        .where(eq(recordingChangeProposals.userId, userId))
        .orderBy(asc(recordingChangeProposals.createdAt));
    return rows.map((row) => {
        const changes = readChanges(row.changes);
        return {
            id: row.id,
            clientId: row.clientId,
            title: decryptText(row.title),
            createdAt: row.createdAt.toISOString(),
            updatedAt: row.updatedAt.toISOString(),
            changes,
            outcomes: readOutcomes(row.outcomes, changes.length),
        };
    });
}

/** Proposals restored per statement, well under the driver's parameter limit. */
const RESTORE_BATCH = 500;

/**
 * Bring a person's proposals back from their backup, as history: a change
 * nobody decided is stale (`restored`). Recordings and folders follow
 * `mapId`. A proposal already here stays as it is. Returns how many came back.
 */
export async function restoreRecordingProposalsInTx(
    tx: Tx,
    userId: string,
    proposals: readonly RecordingProposalArchive[],
    mapId: (id: string) => string,
): Promise<number> {
    const mapTarget = (target: FilingTarget): FilingTarget =>
        "id" in target
            ? { id: mapId(target.id) }
            : { ...target, parent: mapId(target.parent) };
    const mapChange = (change: RecordingChange): RecordingChange => {
        const recording = mapId(change.recording);
        if (change.op === "rename") return { ...change, recording };
        const folder = mapTarget(change.folder);
        return change.op === "move"
            ? { ...change, recording, folder, from: mapId(change.from) }
            : { ...change, recording, folder };
    };
    const rows = proposals.map((proposal) => {
        const changes = proposal.changes.map(
            ({ change, ...rest }): StoredChange => ({
                ...rest,
                change: mapChange(change),
            }),
        );
        return {
            id: proposal.id,
            userId,
            clientId: proposal.clientId,
            title: encryptText(proposal.title),
            changes: storedChanges(changes),
            recordingIds: recordingIdsOf(changes),
            ...storedOutcomes(
                changes.map(
                    (_, index) =>
                        proposal.outcomes[index] ??
                        outcomeNow("stale", "restored"),
                ),
            ),
            createdAt: new Date(proposal.createdAt),
            updatedAt: new Date(proposal.updatedAt),
        };
    });
    let restored = 0;
    for (let start = 0; start < rows.length; start += RESTORE_BATCH) {
        const inserted = await tx
            .insert(recordingChangeProposals)
            .values(rows.slice(start, start + RESTORE_BATCH))
            .onConflictDoNothing()
            .returning({ id: recordingChangeProposals.id });
        restored += inserted.length;
    }
    return restored;
}
