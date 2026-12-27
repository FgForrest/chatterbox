import {
    and,
    desc,
    eq,
    inArray,
    isNotNull,
    isNull,
    or,
    type SQL,
    sql,
} from "drizzle-orm";
import { db } from "@/db";
import { itemSharedWithPeopleCondition } from "@/db/queries/item-shares";
import {
    asyncJobs,
    chatterItems,
    folderExportConfigurations,
    recordingFolderAssignments,
    recordingFolders,
    recordings,
    transcriptions,
} from "@/db/schema";
import { decryptText } from "@/lib/encryption/fields";
import { listPersonalFolderOrganization } from "@/lib/folders/folders";
import { applicableExportConfigurationIds } from "@/lib/folders/hierarchy";
import {
    isUnusedFolder,
    privateFolderUse,
} from "@/lib/folders/private-folder-use";
import { recordingsNeedingReview } from "@/lib/learn/pending";
import { getOrgUserId, isOrgScopeEnabled } from "@/lib/org/config";
import { sharedFolderIds } from "@/lib/sharing/folder-shares";
import { sharedRecordingCondition } from "@/lib/sharing/shared";
import type { TaskViewer } from "@/lib/tasks/access";
import { recordingsAwaitingTaskReview } from "@/lib/tasks/tasks";
import { parseSpeakerTurns } from "@/lib/transcription/diarization";
import { TRANSCRIPTION_JOB_KIND } from "@/lib/transcription/transcription-job";

/** What a person's own recordings are looked over for. */
export const RECORDING_CARE_KINDS = [
    "unfiled",
    "no_transcript",
    "awaiting_review",
    "empty",
    "possible_duplicate",
] as const;
export type RecordingCareKind = (typeof RECORDING_CARE_KINDS)[number];

/** A recording shorter than this is as good as empty. */
export const EMPTY_BELOW_MS = 10_000;
/** A transcript of at most this many characters says next to nothing. */
export const EMPTY_TEXT_CHARS = 40;
/** Room for so little speech with its speaker labels, 600 bytes, as `encryptText` stores it: prefix, IV and tag (69), then hex. */
const SHORT_CIPHERTEXT_LENGTH = 69 + 600 * 2;
/** Others named for one recording at most. */
const MAX_TWINS = 10;

/** A recording that may be the same as another one, and why. */
export interface RecordingTwin {
    id: string;
    because: "same_audio" | "same_time";
}

/** One recording to look at. The title is decrypted by whoever shows it. */
export interface RecordingCareItem {
    id: string;
    kinds: RecordingCareKind[];
    recordedAt: Date;
    durationMs: number;
    /** What waits, for `awaiting_review`. */
    review: ("learn" | "tasks")[];
    twins: RecordingTwin[];
}

interface OwnRecording {
    id: string;
    recordedAt: Date;
    durationMs: number;
    /** When it reached the app. */
    addedAt: Date;
    downloadedAt: Date | null;
    md5: string;
    audioReaped: boolean;
    transcriptReaped: boolean;
}

/** SQL over `recordings`: the user's own, live ones. */
function ownLive(userId: string): SQL {
    return and(
        eq(recordings.userId, userId),
        isNull(recordings.deletedAt),
        isNull(chatterItems.deletedAt),
    ) as SQL;
}

function ownRecordings(userId: string): Promise<OwnRecording[]> {
    return db
        .select({
            id: recordings.id,
            recordedAt: chatterItems.occurredAt,
            durationMs: recordings.duration,
            addedAt: recordings.createdAt,
            downloadedAt: recordings.downloadedAt,
            md5: recordings.fileMd5,
            audioReaped: sql<boolean>`${recordings.audioReapedAt} is not null`,
            transcriptReaped: sql<boolean>`${chatterItems.contentReapedAt} is not null`,
        })
        .from(recordings)
        .innerJoin(chatterItems, eq(chatterItems.id, recordings.id))
        .where(ownLive(userId))
        .orderBy(desc(chatterItems.occurredAt), desc(recordings.id));
}

/** Items filed in some folder, as the processing of a new recording counts it: a root is no folder. */
async function filedRecordings(userId: string): Promise<Set<string>> {
    const rows = await db
        .selectDistinct({ id: recordingFolderAssignments.itemId })
        .from(recordingFolderAssignments)
        .innerJoin(
            recordingFolders,
            eq(recordingFolders.id, recordingFolderAssignments.folderId),
        )
        .where(
            and(
                eq(recordingFolderAssignments.userId, userId),
                isNotNull(recordingFolders.parentId),
            ),
        );
    return new Set(rows.map(({ id }) => id));
}

/** Recordings with a transcript, and those whose every transcript says next to nothing. */
async function transcripts(
    userId: string,
): Promise<{ transcribed: Set<string>; blank: Set<string> }> {
    const rows = await db
        .select({
            id: transcriptions.recordingId,
            // `octet_length` knows a stored size without reading the text, which `length` would.
            text: sql<
                string | null
            >`case when octet_length(${transcriptions.text}) <= ${SHORT_CIPHERTEXT_LENGTH} then ${transcriptions.text} end`,
        })
        .from(transcriptions)
        .where(eq(transcriptions.userId, userId));
    const transcribed = new Set(rows.map(({ id }) => id));
    const blank = new Set(transcribed);
    for (const { id, text } of rows) {
        if (
            text === null ||
            spokenLength(decryptText(text)) > EMPTY_TEXT_CHARS
        ) {
            blank.delete(id);
        }
    }
    return { transcribed, blank };
}

/** Characters said, without the speaker labels of a dialog. */
function spokenLength(text: string): number {
    const turns = parseSpeakerTurns(text) ?? [{ text }];
    return turns.reduce((total, turn) => total + turn.text.trim().length, 0);
}

/** The user's own recordings a transcription runs for, whoever started it: of a shared one it may be a curator. */
async function beingTranscribed(userId: string): Promise<Set<string>> {
    const rows = await db
        .select({ id: recordings.id })
        .from(asyncJobs)
        .innerJoin(
            recordings,
            or(
                eq(asyncJobs.subjectId, recordings.id),
                eq(asyncJobs.subjectId, sql`'org:' || ${recordings.id}`),
            ),
        )
        .where(
            and(
                eq(recordings.userId, userId),
                eq(asyncJobs.kind, TRANSCRIPTION_JOB_KIND),
                inArray(asyncJobs.status, ["pending", "processing"]),
            ),
        );
    return new Set(rows.map(({ id }) => id));
}

/**
 * An upload whose own date is unknown is dated by when it was uploaded: the
 * two times are one, and it was added before it could have been recorded.
 */
function datedByUpload({
    recordedAt,
    addedAt,
    downloadedAt,
    durationMs,
}: Omit<OwnRecording, "audioReaped" | "transcriptReaped">): boolean {
    return (
        downloadedAt?.getTime() === recordedAt.getTime() ||
        addedAt.getTime() - recordedAt.getTime() < durationMs / 2
    );
}

/**
 * Pairs that may be one recording: the same audio, or two that run at the
 * same time for at least half of the longer one (a recorder and a browser on
 * one meeting). Uploads of an unknown date are compared by audio only.
 */
export function recordingTwins(
    own: readonly Omit<OwnRecording, "audioReaped" | "transcriptReaped">[],
): Map<string, RecordingTwin[]> {
    const twins = new Map<string, RecordingTwin[]>();
    const add = (id: string, twin: RecordingTwin) => {
        const known = twins.get(id) ?? [];
        if (known.length >= MAX_TWINS) return;
        if (known.some((other) => other.id === twin.id)) return;
        twins.set(id, [...known, twin]);
    };

    const byAudio = new Map<string, string[]>();
    for (const { id, md5 } of own) {
        if (md5) byAudio.set(md5, [...(byAudio.get(md5) ?? []), id]);
    }
    for (const copies of byAudio.values()) {
        for (const id of copies) {
            for (const other of copies.slice(0, MAX_TWINS + 1)) {
                if (other !== id) add(id, { id: other, because: "same_audio" });
            }
        }
    }

    const oldestFirst = [...own]
        .filter((each) => each.durationMs > 0 && !datedByUpload(each))
        .sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime());
    for (const [index, one] of oldestFirst.entries()) {
        const start = one.recordedAt.getTime();
        const end = start + one.durationMs;
        // A later start than halfway through can no longer cover half of `one`.
        const lastStart = start + one.durationMs / 2;
        for (let next = index + 1; next < oldestFirst.length; next++) {
            const other = oldestFirst[next];
            if (!other || other.recordedAt.getTime() > lastStart) break;
            const otherStart = other.recordedAt.getTime();
            const shared =
                Math.min(end, otherStart + other.durationMs) - otherStart;
            if (shared * 2 >= Math.max(one.durationMs, other.durationMs)) {
                add(one.id, { id: other.id, because: "same_time" });
                add(other.id, { id: one.id, because: "same_time" });
            }
        }
    }
    return twins;
}

/** The viewer's own recordings, newest first, with what about each asks for a person's attention (`kinds`, often none). */
export async function recordingCare(
    viewer: TaskViewer,
): Promise<RecordingCareItem[]> {
    const { userId } = viewer;
    const [own, filed, { transcribed, blank }, running, learn, tasks] =
        await Promise.all([
            ownRecordings(userId),
            filedRecordings(userId),
            transcripts(userId),
            beingTranscribed(userId),
            recordingsNeedingReview(userId),
            recordingsAwaitingTaskReview(viewer),
        ]);
    const taskReview = new Set(tasks.map(({ recordingId }) => recordingId));
    const twins = recordingTwins(own);

    return own.map((recording): RecordingCareItem => {
        const { id, durationMs } = recording;
        const review: RecordingCareItem["review"] = [];
        if (learn.has(id)) review.push("learn");
        if (taskReview.has(id)) review.push("tasks");
        const found: Record<RecordingCareKind, boolean> = {
            unfiled: !filed.has(id),
            // Without its audio there is nothing left to transcribe.
            no_transcript:
                !transcribed.has(id) &&
                !running.has(id) &&
                !recording.audioReaped &&
                !recording.transcriptReaped,
            awaiting_review: review.length > 0,
            empty: durationMs < EMPTY_BELOW_MS || blank.has(id),
            possible_duplicate: twins.has(id),
        };
        const kinds = RECORDING_CARE_KINDS.filter((kind) => found[kind]);
        return {
            id,
            kinds,
            recordedAt: recording.recordedAt,
            durationMs,
            review,
            twins: twins.get(id) ?? [],
        };
    });
}

/** The user's own items filed directly in a private folder of theirs, or in one of the Organization; null when there is no such folder. The private root is none. */
export async function ownItemsInFolder(
    userId: string,
    folderId: string,
): Promise<Set<string> | null> {
    const orgUserId = isOrgScopeEnabled() ? await getOrgUserId() : null;
    const rows = await db
        .select({ itemId: recordingFolderAssignments.itemId })
        .from(recordingFolders)
        .leftJoin(
            recordingFolderAssignments,
            and(
                eq(recordingFolderAssignments.folderId, recordingFolders.id),
                eq(recordingFolderAssignments.userId, userId),
            ),
        )
        .where(
            and(
                eq(recordingFolders.id, folderId),
                or(
                    and(
                        eq(recordingFolders.userId, userId),
                        isNotNull(recordingFolders.parentId),
                    ),
                    orgUserId
                        ? eq(recordingFolders.userId, orgUserId)
                        : undefined,
                ),
            ),
        );
    if (rows.length === 0) return null;
    return new Set(rows.flatMap(({ itemId }) => itemId ?? []));
}

/** What a list of the user's own recordings shows of each. */
export interface OwnRecordingDetail {
    title: string;
    titledByPerson: boolean;
    /** The private folders it is in, without the root. */
    folderIds: string[];
    /** The folders of the Organization it is in, its root included. */
    organizationPlacements: {
        folderId: string;
        /** Only the folder's own readers can open it by this one. */
        withheld: boolean;
    }[];
    inOrganization: boolean;
    /** Particular people can open it, or are invited to: shared itself, or by a folder it is in. */
    sharedWithPeople: boolean;
}

/** Titles and folders of the user's own live recordings among `ids`. */
export async function ownRecordingDetails(
    userId: string,
    ids: readonly string[],
): Promise<Map<string, OwnRecordingDetail>> {
    if (ids.length === 0) return new Map();
    const orgUserId = await getOrgUserId();
    const wanted = [...new Set(ids)];
    const [rows, placements] = await Promise.all([
        db
            .select({
                id: recordings.id,
                title: chatterItems.title,
                titledByPerson: sql<boolean>`${chatterItems.titleEditedAt} is not null`,
                inOrganization: orgUserId
                    ? sql<boolean>`${sharedRecordingCondition(orgUserId)}`
                    : sql<boolean>`false`,
                sharedWithPeople: sql<boolean>`${itemSharedWithPeopleCondition(userId, orgUserId, recordings.id)}`,
            })
            .from(recordings)
            .innerJoin(chatterItems, eq(chatterItems.id, recordings.id))
            .where(and(ownLive(userId), inArray(recordings.id, wanted))),
        db
            .select({
                id: recordingFolderAssignments.itemId,
                folderId: recordingFolderAssignments.folderId,
                withheld: recordingFolderAssignments.withheld,
                treeUserId: recordingFolders.userId,
            })
            .from(recordingFolderAssignments)
            .innerJoin(
                recordingFolders,
                eq(recordingFolders.id, recordingFolderAssignments.folderId),
            )
            .where(
                and(
                    inArray(recordingFolderAssignments.itemId, wanted),
                    eq(recordingFolderAssignments.userId, userId),
                    or(
                        and(
                            eq(recordingFolders.userId, userId),
                            isNotNull(recordingFolders.parentId),
                        ),
                        orgUserId
                            ? eq(recordingFolders.userId, orgUserId)
                            : undefined,
                    ),
                ),
            ),
    ]);
    const folders = new Map<string, string[]>();
    const inOrg = new Map<
        string,
        OwnRecordingDetail["organizationPlacements"]
    >();
    for (const { id, folderId, withheld, treeUserId } of placements) {
        if (treeUserId === userId) {
            folders.set(id, [...(folders.get(id) ?? []), folderId]);
        } else {
            inOrg.set(id, [...(inOrg.get(id) ?? []), { folderId, withheld }]);
        }
    }
    return new Map(
        rows.map(({ id, title, ...row }) => [
            id,
            {
                ...row,
                title: decryptText(title),
                folderIds: folders.get(id) ?? [],
                organizationPlacements: inOrg.get(id) ?? [],
            },
        ]),
    );
}

/** A folder of the user's private tree, as it matters for filing. */
export interface PrivateFolder {
    id: string;
    parentId: string | null;
    name: string;
    root: boolean;
    /** Own live recordings filed directly in it. */
    recordings: number;
    sharedWithPeople: boolean;
    exported: boolean;
    /** Its own export or of a folder above, by configuration. */
    exportedBy: string[];
}

/** The user's private folders, without those other people shared with them. */
export async function privateFolders(userId: string): Promise<PrivateFolder[]> {
    const [{ folders }, shared, configurations, counts] = await Promise.all([
        listPersonalFolderOrganization(userId),
        sharedFolderIds(userId),
        db
            .select({
                id: folderExportConfigurations.id,
                folderId: folderExportConfigurations.folderId,
            })
            .from(folderExportConfigurations)
            .where(eq(folderExportConfigurations.userId, userId)),
        db
            .select({
                folderId: recordingFolderAssignments.folderId,
                count: sql<number>`count(*)::int`,
            })
            .from(recordingFolderAssignments)
            .innerJoin(
                recordings,
                eq(recordings.id, recordingFolderAssignments.itemId),
            )
            .innerJoin(chatterItems, eq(chatterItems.id, recordings.id))
            .where(
                and(
                    ownLive(userId),
                    eq(recordingFolderAssignments.userId, userId),
                ),
            )
            .groupBy(recordingFolderAssignments.folderId),
    ]);
    const filed = new Map(
        counts.map(({ folderId, count }) => [folderId, count]),
    );
    return folders.map((folder) => {
        const exportedBy = applicableExportConfigurationIds(
            folders,
            folder.id,
            configurations,
        );
        return {
            id: folder.id,
            parentId: folder.parentId,
            name: folder.name,
            root: folder.kind === "private",
            recordings: filed.get(folder.id) ?? 0,
            sharedWithPeople: shared.has(folder.id),
            exported: exportedBy.length > 0,
            exportedBy,
        };
    });
}

/** Those of the user's private folders that nothing is in and nothing uses, without the root: they can go. */
export async function unusedPrivateFolders(
    userId: string,
    folders: readonly PrivateFolder[],
): Promise<Set<string>> {
    const ids = folders.flatMap(({ id, root }) => (root ? [] : id));
    const use = await privateFolderUse(db, userId, ids);
    return new Set(ids.filter((id) => isUnusedFolder(use.get(id))));
}
