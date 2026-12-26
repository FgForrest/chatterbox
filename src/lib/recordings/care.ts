import {
    and,
    desc,
    eq,
    inArray,
    isNotNull,
    isNull,
    type SQL,
    sql,
} from "drizzle-orm";
import { db } from "@/db";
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
import { recordingsNeedingReview } from "@/lib/learn/pending";
import { getOrgUserId } from "@/lib/org/config";
import { sharedFolderIds } from "@/lib/sharing/folder-shares";
import { sharedRecordingCondition } from "@/lib/sharing/shared";
import { recordingJobSubject } from "@/lib/sharing/view";
import type { TaskViewer } from "@/lib/tasks/access";
import { recordingsAwaitingTaskReview } from "@/lib/tasks/tasks";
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
/** The longest `encryptText` of {@link EMPTY_TEXT_CHARS} characters, at 4 bytes each: prefix, IV and tag (69), then hex. */
const EMPTY_CIPHERTEXT_LENGTH = 69 + EMPTY_TEXT_CHARS * 4 * 2;
/** Recordings one is compared with at most, so wrong lengths cannot make every pair one. */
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
            >`case when octet_length(${transcriptions.text}) <= ${EMPTY_CIPHERTEXT_LENGTH} then ${transcriptions.text} end`,
        })
        .from(transcriptions)
        .where(eq(transcriptions.userId, userId));
    const transcribed = new Set(rows.map(({ id }) => id));
    const blank = new Set(transcribed);
    for (const { id, text } of rows) {
        if (
            text === null ||
            decryptText(text).trim().length > EMPTY_TEXT_CHARS
        ) {
            blank.delete(id);
        }
    }
    return { transcribed, blank };
}

async function beingTranscribed(userId: string): Promise<Set<string>> {
    const rows = await db
        .select({ subject: asyncJobs.subjectId })
        .from(asyncJobs)
        .where(
            and(
                eq(asyncJobs.userId, userId),
                eq(asyncJobs.kind, TRANSCRIPTION_JOB_KIND),
                inArray(asyncJobs.status, ["pending", "processing"]),
            ),
        );
    return new Set(rows.flatMap(({ subject }) => subject ?? []));
}

/**
 * An upload whose own date is unknown is dated by when it was uploaded: it
 * would have been added before it could have been recorded.
 */
function datedByUpload({
    recordedAt,
    addedAt,
    durationMs,
}: Pick<OwnRecording, "recordedAt" | "addedAt" | "durationMs">): boolean {
    return addedAt.getTime() - recordedAt.getTime() < durationMs / 2;
}

/**
 * Pairs that may be one recording: the same audio, or two that run at the
 * same time for at least half of the longer one (a recorder and a browser on
 * one meeting). Uploads of an unknown date are compared by audio only.
 */
export function recordingTwins(
    own: readonly Pick<
        OwnRecording,
        "id" | "recordedAt" | "addedAt" | "durationMs" | "md5"
    >[],
): Map<string, RecordingTwin[]> {
    const twins = new Map<string, RecordingTwin[]>();
    const paired = new Set<string>();
    const pair = (a: string, b: string, because: RecordingTwin["because"]) => {
        const key = a < b ? `${a} ${b}` : `${b} ${a}`;
        if (paired.has(key)) return;
        const ofA = twins.get(a) ?? [];
        const ofB = twins.get(b) ?? [];
        if (ofA.length >= MAX_TWINS || ofB.length >= MAX_TWINS) return;
        paired.add(key);
        twins.set(a, [...ofA, { id: b, because }]);
        twins.set(b, [...ofB, { id: a, because }]);
    };

    const byAudio = new Map<string, string>();
    for (const { id, md5 } of own) {
        if (!md5) continue;
        const first = byAudio.get(md5);
        if (first === undefined) byAudio.set(md5, id);
        else pair(first, id, "same_audio");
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
                pair(one.id, other.id, "same_time");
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
        const transcribing =
            running.has(recordingJobSubject(id, "private")) ||
            running.has(recordingJobSubject(id, "org"));
        const found: Record<RecordingCareKind, boolean> = {
            unfiled: !filed.has(id),
            // Without its audio there is nothing left to transcribe.
            no_transcript:
                !transcribed.has(id) &&
                !transcribing &&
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

/** The items filed directly in a private folder of the user's; null when they have no such folder. The root is none. */
export async function itemsInPrivateFolder(
    userId: string,
    folderId: string,
): Promise<Set<string> | null> {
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
                eq(recordingFolders.userId, userId),
                isNotNull(recordingFolders.parentId),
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
    inOrganization: boolean;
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
            })
            .from(recordings)
            .innerJoin(chatterItems, eq(chatterItems.id, recordings.id))
            .where(and(ownLive(userId), inArray(recordings.id, wanted))),
        db
            .select({
                id: recordingFolderAssignments.itemId,
                folderId: recordingFolderAssignments.folderId,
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
                    eq(recordingFolders.userId, userId),
                    isNotNull(recordingFolders.parentId),
                ),
            ),
    ]);
    const folders = new Map<string, string[]>();
    for (const { id, folderId } of placements) {
        folders.set(id, [...(folders.get(id) ?? []), folderId]);
    }
    return new Map(
        rows.map(({ id, title, ...row }) => [
            id,
            {
                ...row,
                title: decryptText(title),
                folderIds: folders.get(id) ?? [],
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
    return folders.map((folder) => ({
        id: folder.id,
        parentId: folder.parentId,
        name: folder.name,
        root: folder.kind === "private",
        recordings: filed.get(folder.id) ?? 0,
        sharedWithPeople: shared.has(folder.id),
        exported:
            applicableExportConfigurationIds(folders, folder.id, configurations)
                .length > 0,
    }));
}
