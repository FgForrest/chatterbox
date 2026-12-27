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
import { AppError, ErrorCode, isUniqueViolation } from "@/lib/errors";
import {
    addRecordingToFolder,
    createFolder,
    deleteFolder,
    moveFolder,
    moveRecordingBetweenFolders,
    renameFolder,
} from "@/lib/folders/folders";
import { descendantFolderIds } from "@/lib/folders/hierarchy";
import {
    isUnusedFolder,
    keepJoinedMeetingPlacementsInTx,
    type PrivateFolderUse,
    privateFolderUse,
} from "@/lib/folders/private-folder-use";
import { lookupHash } from "@/lib/knowledge/lookup-hash";
import { normalizeName } from "@/lib/knowledge/name-match";
import { lockOrgPeopleShared } from "@/lib/knowledge/org-people";
import { speakerKey } from "@/lib/knowledge/speaker-label-rules";
import { cleanNewPersonName } from "@/lib/learn/new-record-names";
import { isOrgAccount } from "@/lib/org/config";
import {
    ownRecordingDetails,
    type PrivateFolder,
    privateFolders,
} from "@/lib/recordings/care";
import {
    isDecidedLast,
    WAITS_FOR_OTHERS,
    WAITS_FOR_REVIEW,
} from "@/lib/recordings/change-consent";
import {
    type FilingTarget,
    type FolderChange,
    isFolderChange,
    MAX_CLIENT_ID,
    MAX_RECORDING_CHANGES,
    MAX_RECORDING_PROPOSAL_TITLE,
    outcomeNow,
    type RecordingChange,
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
import {
    isBelow,
    type OrganizationFiling,
    type OrganizationFolder,
    organizationDeletesInTime,
    organizationFilingProblem,
    organizationFilingStaleness,
    organizationFolders,
    refusalMayBeTransient,
    restrictedFolderReaders,
    shareProblems,
} from "@/lib/recordings/organization-filing";
import { renameRecording } from "@/lib/recordings/rename";
import { answerRecordingSpeaker } from "@/lib/recordings/speaker-answer";
import {
    answerKey,
    findQuote,
    namedPeopleVisible,
    recordingsWaitingToBeShared,
    type SpeakerChange,
    type SpeakerCheckContext,
    speakerAnswerInTx,
    speakerAnswers,
    speakerCheckContext,
    speakerProblem,
    speakerStaleness,
    visiblePeopleNames,
} from "@/lib/recordings/speaker-proposals";
import type { ShareGateProblem } from "@/lib/sharing/share-gate";
import { sharingOrgUserId } from "@/lib/sharing/writer";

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
        | "already_shared"
        | "folder_not_open"
        | "restricted_folder"
        | "not_in_folder"
        | "invalid_name"
        | "same_title"
        | "name_taken"
        | "inside_itself"
        | "folder_in_use"
        | "folder_deleted"
        | "claimed_twice"
        | "transcript_changed"
        | "speaker_not_found"
        | "already_named"
        | "person_not_found"
        | "private_person"
        | "person_exists"
        | "quote_not_found";
    message: string;
}

interface CheckContext {
    details: Awaited<ReturnType<typeof ownRecordingDetails>>;
    folders: ReadonlyMap<string, PrivateFolder>;
    /** What the folders to delete hold. */
    use: ReadonlyMap<string, PrivateFolderUse>;
    changes: readonly RecordingChange[];
    speakers: SpeakerCheckContext;
    /** The Organization's folders; read only for a change that needs them. */
    organization: ReadonlyMap<string, OrganizationFolder>;
    /** Recordings that wait to be shared with the Organization. */
    waiting: ReadonlySet<string>;
}

/** One about a recording as a whole. */
type ItemChange = Exclude<
    RecordingChange,
    FolderChange | SpeakerChange | OrganizationFiling
>;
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

/** What is wrong with where something goes; only a folder may go right into the root. */
function targetProblem(
    target: FilingTarget,
    { folders, changes }: CheckContext,
    rootToo = false,
): Problem | null {
    const id = "id" in target ? target.id : target.parent;
    const problem = folderProblem(
        folders.get(id),
        id,
        rootToo || !("id" in target),
    );
    if (problem) return problem;
    if (!("id" in target)) {
        if (!target.name) {
            return {
                reason: "invalid_name",
                message: "The folder's name is empty",
            };
        }
        // Found by its name when applied, so it must do as it is.
        const existing = existingTarget(target, folders);
        const problem = existing && folderProblem(existing, existing.id);
        if (problem) return problem;
    }
    const goesInto = existingTarget(target, folders)?.id ?? id;
    return changes.some(
        (change) =>
            change.op === "delete_folder" &&
            (change.subject === id || change.subject === goesInto),
    )
        ? {
              reason: "folder_deleted",
              message: "This proposal deletes the folder it goes into",
          }
        : null;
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

/** Why a folder would still be in use once the rest of the proposal is applied. */
function inUseProblem(
    folderId: string,
    index: number,
    { use, changes }: CheckContext,
): Problem | null {
    const held = use.get(folderId);
    if (!held) return null;
    const leaves = new Set<string>();
    for (const [at, change] of changes.entries()) {
        if (change.op === "move" && change.from === folderId) {
            leaves.add(change.recording);
        } else if (
            change.op === "move_folder" ||
            // Deleted in the order they are given.
            (change.op === "delete_folder" && at < index)
        ) {
            leaves.add(change.subject);
        }
    }
    const items = held.items.filter((id) => !leaves.has(id)).length;
    const folders = held.subfolders.filter((id) => !leaves.has(id)).length;
    if (items === 0 && folders === 0 && !held.other) return null;
    return {
        reason: "folder_in_use",
        message: `Only a folder nothing uses can be deleted; ${folderId} still has ${items} items (recordings, mail or meetings) and ${folders} subfolders${held.other ? ", and tasks, an export, a share, settings of its own, a mail address in use or what others shared" : ""} after this proposal. Move out its recordings and subfolders in the same proposal, subfolders to delete before it; the rest the person does in the app`,
    };
}

function folderChangeProblem(
    change: FolderChange,
    index: number,
    context: CheckContext,
): Problem | null {
    const { folders } = context;
    const subject = folders.get(change.subject);
    if (!subject) return folderProblem(undefined, change.subject);
    if (subject.root) {
        return {
            reason: "root_folder",
            message: "The root cannot be renamed, moved or deleted",
        };
    }
    const taken = (name: string, parentId: string | null) =>
        [...folders.values()].some(
            (folder) =>
                folder.id !== subject.id &&
                folder.parentId === parentId &&
                lookupHash(folder.name) === lookupHash(name),
        );
    const nameTaken: Problem = {
        reason: "name_taken",
        message:
            "A folder of that name is there already; move what is in one into the other instead",
    };
    switch (change.op) {
        case "rename_folder":
            if (!change.name) {
                return { reason: "invalid_name", message: "The name is empty" };
            }
            if (change.name === subject.name) {
                return {
                    reason: "same_title",
                    message: "It is called that already",
                };
            }
            return taken(change.name, subject.parentId) ? nameTaken : null;
        case "move_folder": {
            const problem = targetProblem(change.folder, context, true);
            if (problem) return problem;
            const existing = existingTarget(change.folder, folders);
            const into =
                existing?.id ??
                ("id" in change.folder
                    ? change.folder.id
                    : change.folder.parent);
            if (
                descendantFolderIds([...folders.values()], subject.id).has(into)
            ) {
                return {
                    reason: "inside_itself",
                    message: "A folder cannot go into itself or its subfolders",
                };
            }
            if (existing?.id === subject.parentId) {
                return {
                    reason: "already_there",
                    message: "It is in that folder already",
                };
            }
            return existing && taken(subject.name, existing.id)
                ? nameTaken
                : null;
        }
        case "delete_folder":
            return inUseProblem(subject.id, index, context);
    }
}

function changeProblem(
    change: Exclude<RecordingChange, FolderChange>,
    context: CheckContext,
): Problem | null {
    const recording = context.details.get(change.recording);
    if (!recording) {
        return {
            reason: "recording_not_found",
            message: `${change.recording} is not a recording of the person's own`,
        };
    }
    if (change.op === "name_speaker") {
        return speakerProblem(change, recording, context.speakers);
    }
    if (change.op === "file_in_organization") {
        return organizationFilingProblem(
            change,
            recording,
            context.organization,
            context.waiting.has(change.recording),
        );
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
    if (change.op === "delete_folder" || change.op === "file_in_organization") {
        return { ...change, reason };
    }
    if (change.op === "name_speaker") {
        const { person } = change;
        return {
            ...change,
            label: speakerKey(change.label),
            person:
                "id" in person
                    ? person
                    : { name: cleanNewPersonName(person.name) },
            quote: oneLine(change.quote),
            reason,
        };
    }
    if (change.op === "rename_folder") {
        return { ...change, name: oneLine(change.name), reason };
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

/** What a change decides, which no other of its proposal may decide too. */
function claimsOf(change: RecordingChange): string[] {
    switch (change.op) {
        case "file":
        case "move":
            return [`place ${change.recording}`];
        case "rename":
            return [`title ${change.recording}`];
        case "name_speaker":
            return [`speaker ${change.label} of ${change.recording}`];
        case "file_in_organization":
            return [`organization place ${change.recording}`];
        case "rename_folder":
            return [`folder name ${change.subject}`];
        case "move_folder":
            return [`folder place ${change.subject}`];
        case "delete_folder":
            return [
                `folder name ${change.subject}`,
                `folder place ${change.subject}`,
            ];
    }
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
 * Store what a person's agent proposes for the person's own recordings and
 * private folders. Nothing changes until they apply it. Refused with every problem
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
    const toShare = changes.flatMap((change) =>
        change.op === "file_in_organization" ? change.recording : [],
    );
    const [details, folderList, organizationList, waiting] = await Promise.all([
        ownRecordingDetails(
            userId,
            changes.flatMap((change) =>
                isFolderChange(change) ? [] : change.recording,
            ),
        ),
        privateFolders(userId),
        toShare.length > 0 ? organizationFolders(userId) : [],
        recordingsWaitingToBeShared(userId, toShare),
    ]);
    const folders = new Map(folderList.map((folder) => [folder.id, folder]));
    const organization = new Map(
        organizationList.map((folder) => [folder.id, folder]),
    );
    const context: CheckContext = {
        details,
        folders,
        use: await privateFolderUse(
            db,
            userId,
            changes.flatMap((change) =>
                change.op === "delete_folder" && folders.has(change.subject)
                    ? change.subject
                    : [],
            ),
        ),
        changes,
        speakers: await speakerCheckContext(userId, changes, details),
        organization,
        waiting,
    };
    const issues: RecordingChangeIssue[] = [];
    const claimed = new Set<string>();
    for (const [index, change] of changes.entries()) {
        const problem = isFolderChange(change)
            ? folderChangeProblem(change, index, context)
            : changeProblem(change, context);
        if (problem) issues.push({ change: index, ...problem });
        const claims = claimsOf(change);
        if (claims.some((claim) => claimed.has(claim))) {
            issues.push({
                change: index,
                reason: "claimed_twice",
                message:
                    "Another change of this proposal decides the same thing about this recording or folder",
            });
        }
        for (const claim of claims) claimed.add(claim);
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
        if (isFolderChange(change)) {
            const folder = folders.get(change.subject);
            return folder?.parentId
                ? {
                      change,
                      was: { name: folder.name, parent: folder.parentId },
                  }
                : { change };
        }
        if (change.op === "name_speaker") {
            const { transcripts, answers } = context.speakers;
            const transcript = transcripts.get(change.recording);
            const answered = answers.get(
                answerKey(change.transcript, change.label),
            );
            const quoted = transcript && findQuote(transcript, change.quote);
            return {
                change,
                ...(answered ? { answered } : {}),
                ...(quoted ? { quoted } : {}),
            };
        }
        if (change.op === "file_in_organization") {
            const restricted =
                organization.get(change.folder)?.restricted ?? false;
            return { change, organization: { restricted } };
        }
        const recording = details.get(change.recording);
        return change.op === "rename" && recording
            ? { change, titleHash: titleHashOf(recording.title) }
            : { change };
    });
    const recordingIds = recordingIdsOf(stored);
    const id = await db.transaction(async (tx) => {
        // Deleting a person takes what is said of them out of proposals under
        // this lock, so none is stored that names someone deleted meanwhile.
        if (changes.some(({ op }) => op === "name_speaker")) {
            await lockOrgPeopleShared(tx);
        }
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
        if (!(await namedPeopleVisible(tx, userId, changes))) {
            throw new AppError(
                ErrorCode.CONFLICT,
                "The Almanac changed meanwhile; read it again and propose anew",
                409,
            );
        }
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

/** Where a change puts a recording or a folder, as the app shows it. */
export interface FilingTargetView {
    /** Null while the folder is not there. */
    id: string | null;
    /** The names from below the root, none for the root; null when the folder is gone. */
    path: string[] | null;
    /** Applying makes the folder. */
    isNew: boolean;
    /** What is filed there is copied out by an export. */
    exported: boolean;
}

interface ChangeStateView {
    index: number;
    reason: string | null;
    state: "open" | RecordingChangeOutcome["state"];
    staleReason: StaleReason | null;
    decidedAt: string | null;
    /** The client of the agent that passed on the decision; null when it was made in the app. */
    decidedVia: string | null;
}

interface RecordingView {
    id: string;
    /** Null when it is gone. */
    title: string | null;
    titledByPerson: boolean;
    inOrganization: boolean;
    /** Particular people can open it, or are invited to. */
    sharedWithPeople: boolean;
    recordedAt: string | null;
    durationMs: number | null;
}

/** A change to a recording, with what is true of it now. */
export interface ItemChangeView extends ChangeStateView {
    op: ItemChange["op"];
    recording: RecordingView;
    from: string[] | null;
    folder: FilingTargetView | null;
    newTitle: string | null;
    /** It waits for a folder: filing it may start its processing. */
    startsProcessing: boolean;
}

/** A name for a speaker of a recording, with what is true of both now. */
export interface SpeakerChangeView extends ChangeStateView {
    op: SpeakerChange["op"];
    recording: RecordingView;
    folder: null;
    speaker: {
        /** The label of the transcript, as "speaker_1". */
        label: string;
        /** Who a person said it is, while the change is open. */
        name: string | null;
        /** A person said nobody knows them, while the change is open. */
        markedUnknown: boolean;
    };
    person: {
        /** Null when they are gone, or were forgotten. */
        name: string | null;
        /** Applying makes them, unless somebody of that name is there by then. */
        isNew: boolean;
    };
    /** What is said that tells who it is; null when forgotten. */
    quote: { text: string; label: string; startMs: number | null } | null;
    /** The recording waits to be shared with the Organization, which named speakers may let happen. */
    waitsToBeShared: boolean;
}

/** A change to a private folder, with what is true of it now. */
export interface FolderChangeView extends ChangeStateView {
    op: FolderChange["op"];
    subject: {
        id: string;
        /** As it is now; as it was once the change is decided or the folder gone. */
        name: string;
        /** The names from below the root down to it; null when it is gone. */
        path: string[] | null;
        /** Particular people have it, or are invited to. */
        sharedWithPeople: boolean;
        /** An export of its own or of a folder above copies it out. */
        exported: boolean;
        /** Something is in it or uses it, so it cannot be deleted. */
        inUse: boolean;
    };
    /** The folder it goes into; only of a move. */
    folder: FilingTargetView | null;
    newName: string | null;
    /** Moving it makes an export copy it out, or stop. */
    startsExport: boolean;
    endsExport: boolean;
}

/** A recording that goes into a folder of the Organization, with who can open it then. */
export interface OrganizationFilingView extends ChangeStateView {
    op: OrganizationFiling["op"];
    recording: RecordingView;
    /** The folder of the Organization it leaves. */
    from: string[] | null;
    folder: FilingTargetView;
    /**
     * Who can open it that could not before: `everyone` in the Organization,
     * the `members` of a restricted folder and the curators, or `nobody_new`.
     * Null once it is decided or cannot be filed there.
     */
    gains: "everyone" | "members" | "nobody_new" | null;
    /** The members, without the person. */
    members: string[];
    /** The folder is a restricted one; as proposed when it is gone. */
    restricted: boolean;
    /** It waits for a folder: filing it may start its processing. */
    startsProcessing: boolean;
    /** What it still needs before everyone can open it; null when that was not looked up. */
    problems: ShareGateProblem[] | null;
    /** While it is there, the Organization's rules delete what is old. */
    deletedInTime: boolean;
    /** It was applied, and waits for its processing and review. */
    waitsToBeShared: boolean;
}

/** One change of a proposal. */
export type RecordingChangeView =
    | OrganizationFilingView
    | ItemChangeView
    | SpeakerChangeView
    | FolderChangeView;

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
    folders: ReadonlyMap<
        string,
        Pick<PrivateFolder, "id" | "parentId" | "name" | "root">
    >,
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

/** Recordings whose share requirements one read looks up: each takes several queries and decrypts its transcripts. */
const MAX_REQUIREMENTS_READ = 100;

/** What the views of filings into the Organization tell, read only when there are some. */
async function organizationFilings(
    userId: string,
    filings: readonly {
        change: OrganizationFiling;
        open: boolean;
        /** Say what it needs before it can be shared. */
        requirements: boolean;
    }[],
) {
    if (filings.length === 0) {
        return {
            folders: new Map<string, OrganizationFolder>(),
            readers: new Map<string, string[]>(),
            problems: new Map<string, ShareGateProblem[]>(),
            deletesInTime: false,
        };
    }
    const folders = new Map(
        (await organizationFolders(userId)).map((folder) => [
            folder.id,
            folder,
        ]),
    );
    const possible = filings.flatMap(({ change, open, requirements }) => {
        const folder = folders.get(change.folder);
        return open && folder?.canFile ? { change, folder, requirements } : [];
    });
    const [readers, problems, deletesInTime] = await Promise.all([
        restrictedFolderReaders(
            userId,
            possible.flatMap(({ folder }) =>
                folder.restricted ? folder.id : [],
            ),
        ),
        shareProblems(
            userId,
            possible
                .flatMap(({ change, folder, requirements }) =>
                    requirements && !folder.restricted && change.from === null
                        ? change.recording
                        : [],
                )
                .slice(0, MAX_REQUIREMENTS_READ),
        ),
        organizationDeletesInTime(),
    ]);
    return { folders, readers, problems, deletesInTime };
}

async function viewsOf(
    userId: string,
    rows: readonly ProposalRow[],
    /** The changes whose share requirements the caller needs; all of them when left out. */
    needed?: readonly number[],
): Promise<RecordingProposalView[]> {
    if (rows.length === 0) return [];
    const ids = [...new Set(rows.flatMap((row) => row.recordingIds))];
    const read = rows.map((row) => {
        const changes = readChanges(row.changes);
        return {
            row,
            changes,
            outcomes: readOutcomes(row.outcomes, changes.length),
        };
    });
    const toDelete = read.flatMap(({ changes, outcomes }) =>
        changes.flatMap(({ change }, index) =>
            change.op === "delete_folder" && !outcomes[index]
                ? change.subject
                : [],
        ),
    );
    const named = read.flatMap(({ changes }) =>
        changes.flatMap(({ change, answered }) =>
            change.op === "name_speaker" ? { change, answered } : [],
        ),
    );
    const filings = read.flatMap(({ changes, outcomes }) =>
        changes.flatMap(({ change }, index) =>
            change.op === "file_in_organization"
                ? {
                      change,
                      open: !outcomes[index],
                      requirements: needed?.includes(index) ?? true,
                  }
                : [],
        ),
    );
    const organization = await organizationFilings(userId, filings);
    const [answers, waiting] = await Promise.all([
        speakerAnswers(
            db,
            userId,
            named.map(({ change }) => change.transcript),
        ),
        recordingsWaitingToBeShared(
            userId,
            [...named, ...filings].map(({ change }) => change.recording),
        ),
    ]);
    const peopleNames = await visiblePeopleNames(userId, [
        ...named.flatMap(({ change: { person } }) =>
            "id" in person ? person.id : (person.made ?? []),
        ),
        ...[...answers.values()].flatMap(({ person }) => person ?? []),
    ]);
    const [details, folderList, use, facts] = await Promise.all([
        ownRecordingDetails(userId, ids),
        privateFolders(userId),
        privateFolderUse(db, userId, toDelete),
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

    function folderChangeView(
        { change, was }: { change: FolderChange; was?: StoredChange["was"] },
        state: ChangeStateView,
    ): FolderChangeView {
        const folder = folders.get(change.subject);
        const open = state.state === "open";
        const above = folder?.parentId
            ? folders.get(folder.parentId)
            : undefined;
        const into =
            change.op === "move_folder"
                ? (existingTarget(change.folder, folders) ??
                  ("id" in change.folder
                      ? undefined
                      : folders.get(change.folder.parent)))
                : undefined;
        return {
            ...state,
            op: change.op,
            subject: {
                id: change.subject,
                name: (open && folder?.name) || (was?.name ?? ""),
                path: folder ? pathOf(folders, folder.id) : null,
                sharedWithPeople: folder?.sharedWithPeople ?? false,
                exported: folder?.exported ?? false,
                inUse:
                    use.has(change.subject) &&
                    !isUnusedFolder(use.get(change.subject)),
            },
            folder:
                change.op === "move_folder" ? targetView(change.folder) : null,
            newName: change.op === "rename_folder" ? change.name : null,
            startsExport:
                folder !== undefined &&
                (into?.exportedBy ?? []).some(
                    (id) => !folder.exportedBy.includes(id),
                ),
            endsExport:
                into !== undefined &&
                (above?.exportedBy ?? []).some(
                    (id) => !into.exportedBy.includes(id),
                ),
        };
    }

    function speakerChangeView(
        { change, quoted }: { change: SpeakerChange } & StoredChange,
        state: ChangeStateView,
        recording: RecordingView,
    ): SpeakerChangeView {
        const { person, label } = change;
        const open = state.state === "open";
        const answered = open
            ? answers.get(answerKey(change.transcript, label))
            : undefined;
        const id = "id" in person ? person.id : person.made;
        const known = id ? peopleNames.get(id) : undefined;
        // One made as the person's own is made again for what the Organization has.
        const isNew =
            "name" in person &&
            person.name !== "" &&
            (!person.made ||
                (open &&
                    recording.inOrganization &&
                    known?.organization === false));
        return {
            ...state,
            op: change.op,
            recording,
            folder: null,
            speaker: {
                label,
                name: answered?.person
                    ? (peopleNames.get(answered.person)?.name ?? null)
                    : null,
                markedUnknown: answered?.unknown ?? false,
            },
            person: {
                name: isNew ? person.name : (known?.name ?? null),
                isNew,
            },
            quote: change.quote
                ? {
                      text: change.quote,
                      label: quoted?.label ?? "",
                      startMs: quoted?.ms ?? null,
                  }
                : null,
            waitsToBeShared: open && waiting.has(change.recording),
        };
    }

    function organizationFilingView(
        { op, folder: folderId, from, recording: id }: OrganizationFiling,
        was: StoredChange["organization"],
        state: ChangeStateView,
        recording: RecordingView,
        waitsForFolder: boolean,
    ): OrganizationFilingView {
        const open = state.state === "open";
        const folder = organization.folders.get(folderId);
        function gains(): OrganizationFilingView["gains"] {
            if (!open || !folder?.canFile || recording.title === null) {
                return null;
            }
            // Opened or restricted since: applying it finds it out of date.
            if (folder.restricted !== was?.restricted) return null;
            const placements = details.get(id)?.organizationPlacements ?? [];
            if (from === null) {
                if (placements.length > 0 || waiting.has(id)) return null;
                return folder.restricted ? "members" : "everyone";
            }
            const leaves = placements.some(
                (place) => place.folderId === from && !place.withheld,
            );
            const thereOrBelow = placements.some(
                (place) =>
                    place.folderId === folderId ||
                    (place.folderId !== from &&
                        !place.withheld &&
                        isBelow(
                            organization.folders,
                            place.folderId,
                            folderId,
                        )),
            );
            return leaves && !thereOrBelow ? "nobody_new" : null;
        }
        const gained = gains();
        return {
            ...state,
            op,
            recording,
            from: from === null ? null : pathOf(organization.folders, from),
            folder: {
                id: folder?.id ?? null,
                path: folder ? pathOf(organization.folders, folder.id) : null,
                isNew: false,
                exported: folder?.exported ?? false,
            },
            gains: gained,
            members:
                gained === "members"
                    ? (organization.readers.get(folderId) ?? [])
                    : [],
            restricted: folder?.restricted ?? was?.restricted ?? false,
            startsProcessing:
                waitsForFolder &&
                (gained === "everyone" || gained === "members"),
            problems:
                gained === "everyone"
                    ? (organization.problems.get(id) ?? null)
                    : [],
            deletedInTime: gained === "everyone" && organization.deletesInTime,
            waitsToBeShared: state.state === "applied" && waiting.has(id),
        };
    }

    return read.map(({ row, changes, outcomes }) => {
        return {
            id: row.id,
            title: decryptText(row.title),
            clientId: row.clientId,
            createdAt: row.createdAt.toISOString(),
            openChanges: row.openChanges,
            changes: changes.map((stored, index): RecordingChangeView => {
                const { change, was } = stored;
                const state: ChangeStateView = {
                    index,
                    reason: change.reason || null,
                    state: outcomes[index]?.state ?? "open",
                    staleReason: outcomes[index]?.reason ?? null,
                    decidedAt: outcomes[index]?.at ?? null,
                    decidedVia: outcomes[index]?.via ?? null,
                };
                if (isFolderChange(change)) {
                    return folderChangeView({ change, was }, state);
                }
                const detail = details.get(change.recording);
                const fact = detail ? known.get(change.recording) : undefined;
                const recording: RecordingView = {
                    id: change.recording,
                    title: detail?.title ?? null,
                    titledByPerson: detail?.titledByPerson ?? false,
                    inOrganization: detail?.inOrganization ?? false,
                    sharedWithPeople: detail?.sharedWithPeople ?? false,
                    recordedAt: fact?.recordedAt.toISOString() ?? null,
                    durationMs: fact?.durationMs ?? null,
                };
                if (change.op === "name_speaker") {
                    return speakerChangeView(
                        { ...stored, change },
                        state,
                        recording,
                    );
                }
                if (change.op === "file_in_organization") {
                    return organizationFilingView(
                        change,
                        stored.organization,
                        state,
                        recording,
                        fact?.waits === true,
                    );
                }
                return {
                    ...state,
                    op: change.op,
                    recording,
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
                        state.state === "open" &&
                        fact?.waits === true,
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

/**
 * A person's own proposal, by id; 404 for anyone else's. With `needed`, only
 * those changes say what a recording needs before it can be shared.
 */
export async function ownRecordingProposal(
    userId: string,
    proposalId: string,
    needed?: readonly number[],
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
    const [view] = await viewsOf(userId, rows, needed);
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

/** A refusal that says to try again: the tree is busy, or another change comes first. */
function isRetryable(error: unknown): error is AppError {
    return error instanceof AppError && error.details?.retryable === true;
}

/** Ends an apply under its locks: the change was decided meanwhile, or no longer fits. */
class NotApplied extends Error {
    constructor(readonly outcome: RecordingChangeOutcome) {
        super("The change was not applied");
    }
}

/** Refuse to delete a folder that another open change of its proposal is yet to empty: decided now, the deletion would be lost. */
function assertNotEmptiedLater(
    { changes, outcomes }: OpenProposal,
    index: number,
): void {
    const change = changes[index]?.change;
    if (change?.op !== "delete_folder") return;
    const waits = changes.some((other, at) => {
        if (at === index || outcomes[at]) return false;
        return isFolderChange(other.change)
            ? other.change.op !== "rename_folder" &&
                  other.was?.parent === change.subject
            : other.change.op === "move" &&
                  other.change.from === change.subject;
    });
    if (waits) {
        throw new AppError(
            ErrorCode.CONFLICT,
            "The folder is not empty yet; apply the changes that move out what is in it first",
            409,
            { retryable: true, waitsFor: WAITS_FOR_OTHERS },
        );
    }
}

interface OpenProposal {
    id: string;
    changes: StoredChange[];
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
        changes,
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

/**
 * Remember the person made for a new name in every change of the proposal
 * that has it, so the next one is about them whatever they are called by then.
 */
async function rememberPersonInTx(
    tx: Tx,
    userId: string,
    proposalId: string,
    index: number,
    personId: string,
): Promise<void> {
    const { id, changes, stored } = await readChange(
        tx,
        userId,
        proposalId,
        index,
        true,
    );
    const { change } = stored;
    if (change.op !== "name_speaker" || "id" in change.person) return;
    const name = normalizeName(change.person.name);
    for (const { change: other } of changes) {
        if (
            other.op === "name_speaker" &&
            "name" in other.person &&
            normalizeName(other.person.name) === name
        ) {
            other.person.made = personId;
        }
    }
    await tx
        .update(recordingChangeProposals)
        .set({ changes: storedChanges(changes) })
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

/** Why a change to a folder no longer fits what it was proposed on; null when it does. The function that applies it checks where it goes. */
async function folderStaleness(
    executor: Pick<typeof db, "select">,
    userId: string,
    change: FolderChange,
    was: StoredChange["was"],
): Promise<StaleReason | null> {
    const [folder] = await executor
        .select({
            name: recordingFolders.name,
            parentId: recordingFolders.parentId,
        })
        .from(recordingFolders)
        .where(
            and(
                eq(recordingFolders.id, change.subject),
                eq(recordingFolders.userId, userId),
                isNotNull(recordingFolders.parentId),
            ),
        )
        .limit(1);
    if (!folder) return "gone";
    if (change.op === "move_folder") {
        return folder.parentId === was?.parent ? null : "changed";
    }
    if (decryptText(folder.name) !== was?.name) return "changed";
    if (change.op === "rename_folder") return null;
    const use = await privateFolderUse(executor, userId, [change.subject]);
    return isUnusedFolder(use.get(change.subject)) ? null : "not_empty";
}

/** Why a change no longer fits what it was proposed on; null when it does. */
async function staleness(
    executor: Pick<typeof db, "select">,
    userId: string,
    { change, titleHash, was, answered, organization }: StoredChange,
    folderId: string | null,
): Promise<StaleReason | null> {
    if (isFolderChange(change)) {
        return folderStaleness(executor, userId, change, was);
    }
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
    if (change.op === "name_speaker") {
        return speakerStaleness(executor, userId, { change, answered });
    }
    if (change.op === "rename") {
        if (!change.title) return "gone";
        return titleHashOf(decryptText(recording.title)) === titleHash
            ? null
            : "changed";
    }
    if (change.op === "file_in_organization") {
        return organizationFilingStaleness(
            executor,
            userId,
            change,
            organization,
        );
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
            (change.op === "file" || change.op === "move") &&
            "id" in change.folder
                ? change.folder.id
                : null;
        // Before a folder is made for nothing; the guard decides.
        const stale = await staleness(db, userId, stored, known);
        if (stale === "not_empty") assertNotEmptiedLater(proposal, index);
        if (stale) throw new NotApplied(outcomeNow("stale", stale));
        const decide = (folderId: string | null) => async (tx: Tx) => {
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
            if (stale === "not_empty") assertNotEmptiedLater(current, index);
            if (stale) throw new NotApplied(outcomeNow("stale", stale));
            await writeOutcomeInTx(tx, userId, current, index, applied);
            written = true;
            return current;
        };
        const guarded = (folderId: string | null) => async (tx: Tx) => {
            await decide(folderId)(tx);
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
        if (change.op === "name_speaker") {
            const { person } = change;
            await answerRecordingSpeaker({
                recordingId: change.recording,
                userId,
                transcriptionId: change.transcript,
                revision: change.revision,
                label: change.label,
                // The guard says who, under the locks.
                answer:
                    "id" in person
                        ? { kind: "name", personId: person.id }
                        : { kind: "name", displayName: person.name },
                actorUserId: userId,
                orgUserId: await sharingOrgUserId(),
                origin,
                guard: async (tx, scopeUserId) => {
                    const { stored: now } = await decide(null)(tx);
                    const answer =
                        now.change.op === "name_speaker"
                            ? await speakerAnswerInTx(
                                  tx,
                                  userId,
                                  scopeUserId,
                                  now.change,
                              )
                            : null;
                    if (!answer) {
                        throw new NotApplied(outcomeNow("stale", "conflict"));
                    }
                    return answer;
                },
                named: (tx, personId) =>
                    rememberPersonInTx(tx, userId, proposalId, index, personId),
            });
            return applied;
        }
        if (change.op === "rename_folder") {
            await renameFolder({
                userId,
                folderId: change.subject,
                name: change.name,
                origin,
                guard: guarded(null),
            });
            return applied;
        }
        if (change.op === "delete_folder") {
            await deleteFolder(userId, change.subject, {
                origin,
                guard: async (tx) => {
                    await guarded(null)(tx);
                    await keepJoinedMeetingPlacementsInTx(
                        tx,
                        userId,
                        change.subject,
                    );
                },
            });
            return applied;
        }
        if (change.op === "file_in_organization") {
            const filing = {
                userId,
                recordingId: change.recording,
                origin,
                guard: guarded(null),
            };
            if (change.from === null) {
                await addRecordingToFolder({
                    ...filing,
                    folderId: change.folder,
                });
            } else {
                await moveRecordingBetweenFolders({
                    ...filing,
                    fromFolderId: change.from,
                    toFolderId: change.folder,
                });
            }
            if (!written) throw new NotApplied(outcomeNow("stale", "changed"));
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
        if (change.op === "move_folder") {
            await moveFolder({
                userId,
                folderId: change.subject,
                parentId: folderId,
                origin,
                guard: guarded(null),
            });
            return applied;
        }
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
        // Its speakers or its review come first; it waits for them.
        if (
            error instanceof AppError &&
            error.code === ErrorCode.SHARE_REQUIREMENTS_UNMET
        ) {
            throw new AppError(error.code, error.message, error.statusCode, {
                ...error.details,
                retryable: true,
                waitsFor: WAITS_FOR_REVIEW,
            });
        }
        // Nobody could say whether the person curates: not a refusal.
        if (
            change.op === "file_in_organization" &&
            error instanceof AppError &&
            error.code === ErrorCode.RESTRICTED_FOLDER_NO_ACCESS &&
            (await refusalMayBeTransient(userId))
        ) {
            throw new AppError(
                ErrorCode.SERVICE_UNAVAILABLE,
                "The person's access could not be verified now",
                503,
                { retryable: true },
            );
        }
        // Refused by the rules of the app, or a folder of that name is there; a
        // failure of the app or a busy tree leaves it open.
        if (
            isUniqueViolation(error) ||
            (error instanceof AppError &&
                error.statusCode < 500 &&
                !isRetryable(error))
        ) {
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
 * else's), one by one, folders to delete and what goes into the Organization
 * last. One that cannot be decided
 * right now stays open and is left out of the answer, or thrown when none was
 * decided: one that cannot be applied does not stop the others,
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
        const { changes } = await readChange(
            db,
            userId,
            proposalId,
            last,
            false,
        );
        const late = (index: number) =>
            Number(isDecidedLast(changes[index]?.change.op));
        asked.sort((a, b) => late(a) - late(b) || a - b);
    }
    let waiting: AppError | null = null;
    for (const index of asked) {
        try {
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
        } catch (error) {
            if (!isRetryable(error)) throw error;
            waiting ??= error;
        }
    }
    if (waiting && decided.length === 0) throw waiting;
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
        if (isFolderChange(change)) {
            const subject = mapId(change.subject);
            return change.op === "move_folder"
                ? { ...change, subject, folder: mapTarget(change.folder) }
                : { ...change, subject };
        }
        const recording = mapId(change.recording);
        if (change.op === "rename") return { ...change, recording };
        if (change.op === "file_in_organization") {
            return {
                ...change,
                recording,
                folder: mapId(change.folder),
                from: change.from && mapId(change.from),
            };
        }
        if (change.op === "name_speaker") {
            const { person } = change;
            return {
                ...change,
                recording,
                transcript: mapId(change.transcript),
                person:
                    "id" in person
                        ? { id: mapId(person.id) }
                        : {
                              ...person,
                              ...(person.made
                                  ? { made: mapId(person.made) }
                                  : {}),
                          },
            };
        }
        const folder = mapTarget(change.folder);
        return change.op === "move"
            ? { ...change, recording, folder, from: mapId(change.from) }
            : { ...change, recording, folder };
    };
    const rows = proposals.map((proposal) => {
        const changes = proposal.changes.map(
            ({ change, was, answered, ...rest }): StoredChange => ({
                ...rest,
                ...(answered
                    ? {
                          answered: {
                              ...answered,
                              person: answered.person && mapId(answered.person),
                          },
                      }
                    : {}),
                ...(was ? { was: { ...was, parent: mapId(was.parent) } } : {}),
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
