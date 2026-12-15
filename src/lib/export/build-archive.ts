import { PassThrough, Readable, Transform } from "node:stream";
import { ZipArchive } from "archiver";
import {
    and,
    eq,
    exists,
    getTableColumns,
    inArray,
    isNotNull,
    isNull,
    or,
    type SQL,
    sql,
} from "drizzle-orm";
import { ZodError } from "zod";
import { db } from "@/db";
import {
    type AudioItemRow,
    audioItemColumns,
    recordingItemJoin,
} from "@/db/items";
import {
    type ArchivedScreenshot,
    archiveScreenshotIsCurrent,
    archiveScreenshotProjection,
} from "@/db/queries/archive-screenshots";
import {
    aiEnhancements,
    aiUsageEvents,
    almanacDuplicateDismissals,
    apiCredentials,
    chatterItems,
    folderDefaultProfiles,
    itemProcessing,
    knowledgeAliases,
    knowledgeEntities,
    knowledgeEntityNotes,
    knowledgeEntityTypes,
    knowledgeFactEvidence,
    knowledgeFacts,
    knowledgeRelationTypes,
    knowledgeVocabularyProposals,
    knowledgeVocabularyProposalVotes,
    learnReviewItems,
    learnRuns,
    mailPendingShares,
    people,
    personEmails,
    personNotes,
    processingProfileRevisions,
    processingProfiles,
    recordingFolderAssignments,
    recordingFolders,
    recordings,
    summaryRemarks,
    transcriptCorrections,
    transcriptions,
    transcriptSpeakerRejections,
    transcriptSpeakers,
    users,
} from "@/db/schema";
import { decryptBuffer } from "@/lib/encryption";
import { decryptJsonField, decryptText } from "@/lib/encryption/fields";
import { env } from "@/lib/env";
import { AppError, ErrorCode } from "@/lib/errors";
import {
    type ArchiveScope,
    archivedItemCondition,
    archivedProfileCondition,
    archivedRecordingCondition,
    archiveIdsCondition,
    isPublishedArchive,
    publishedArchivePlacementCondition,
    scopeUserId,
} from "@/lib/export/archive-scope";
import { collectArchivedFolderShares } from "@/lib/export/folder-shares";
import { collectArchivedItemShares } from "@/lib/export/item-shares";
import { collectSeenNameArchive } from "@/lib/export/learn-seen-names";
import { collectMeetIdentityArchive } from "@/lib/export/meet-identities";
import {
    type ArchivedMeeting,
    collectArchivedMeetings,
} from "@/lib/export/meetings";
import {
    type ArchiveRunReference,
    collectArchivePanelRevisionIds,
    createArchiveProcessingProjection,
} from "@/lib/export/processing-projection";
import { collectRestrictedFolderArchive } from "@/lib/export/restricted-folders";
import {
    type ArchivedTrimProposal,
    collectTrimProposals,
} from "@/lib/export/trim-proposal";
import { collectCareArchive } from "@/lib/knowledge/care-archive";
import { orgOwnedCondition } from "@/lib/knowledge/org-people";
import { readVocabularyProposalInbox } from "@/lib/knowledge/vocabulary";
import { filterArchivedSpeakerCandidates } from "@/lib/learn/speaker-candidate-visibility";
import {
    collectArchivedMail,
    createSharedArchiveMasker,
    projectArchivedMailSummaries,
} from "@/lib/mail/archive";
import {
    parseProfileSettings,
    processingProfilePanelAutomation,
} from "@/lib/profiles/settings";
import { readStoredScreenshot } from "@/lib/recording-sessions/screenshot-storage";
import { awaitStorageOperation } from "@/lib/storage/abortable";
import type { StorageProvider } from "@/lib/storage/types";
import {
    type ArchivedTaskUpdate,
    archivedAssigneeIds,
    followsForArchive,
    personalTasksForArchive,
    taskHomeMovesForArchive,
    taskMentionsForArchive,
    taskReviewsForArchive,
    tasksForArchive,
    taskUpdatesForArchive,
} from "@/lib/tasks/archive";
import { readTranscriptTurns } from "@/lib/transcription/read-turns";
import { resolvePrimaryTranscript } from "@/lib/v1/serialize";

export interface ArchiveResult {
    recordingCount: number;
    fileSize: number;
}

interface ManifestRecording {
    trim?: ArchivedTrimProposal;
    id: string;
    confirmedLanguage: string | null;
    cutAt?: string | null;
    calendarEventId?: string | null;
    calendarSeriesId?: string | null;
    /** Whose recording it is: in the Organization's archive only. */
    owner?: { id: string; name: string | null; email: string };
    filename: string;
    startTime: string;
    endTime: string;
    duration: number;
    filesize: number;
    deviceSn: string;
    audio: { included: boolean; path: string | null; reason?: string };
    transcript: { included: boolean; path: string | null };
    transcripts: {
        included: boolean;
        path: string | null;
        count: number;
    };
    summary: { included: boolean; path: string | null };
    summaries: { included: boolean; path: string | null; count: number };
    screenshots: {
        included: boolean;
        path: string | null;
        count: number;
        reason?: string;
    };
    aiUsage?: { included: boolean; path: string | null; count: number };
    tasks?: { included: boolean; path: string | null; count: number };
    taskUpdates?: { included: boolean; path: string | null; count: number };
}

type ArchiveAudio = Pick<
    AudioItemRow,
    "id" | "userId" | "storagePath" | "fileMd5" | "filesize" | "audioReapedAt"
>;

type ScreenshotArchivePlan = {
    entry: ManifestRecording;
    userId: string;
    folder: string;
    screenshots: ArchivedScreenshot[];
};

function screenshotArchivePath(shot: ArchivedScreenshot) {
    const seconds = Math.floor(shot.offsetMs / 1000);
    const minute = String(Math.floor(seconds / 60)).padStart(2, "0");
    const second = String(seconds % 60).padStart(2, "0");
    const ordinal = String(shot.ordinal).padStart(2, "0");
    const extension = shot.mimeType === "image/webp" ? "webp" : "jpg";
    return `screenshots/${ordinal}-${minute}m${second}s.${extension}`;
}

function* screenshotChunks(image: Buffer) {
    const chunkSize = 64 * 1024;
    for (let offset = 0; offset < image.length; offset += chunkSize)
        yield image.subarray(offset, offset + chunkSize);
}

type ScreenshotArchiveRow = {
    ordinal: number;
    offset_ms: number;
    captured_at: string;
    width: number;
    height: number;
    mime_type: ArchivedScreenshot["mimeType"];
} & ({ file: string } | { file: null; reason: string });

function liveArchiveRecordingCondition(scope: ArchiveScope) {
    return and(
        archivedRecordingCondition(scope),
        isPublishedArchive(scope)
            ? and(
                  eq(chatterItems.userId, recordings.userId),
                  eq(chatterItems.kind, "audio"),
                  isNull(chatterItems.deletedAt),
              )
            : undefined,
    );
}

async function stillPublishedAudio(
    scope: ArchiveScope,
    recording: ArchiveAudio,
) {
    const [current] = await db
        .select({ id: recordings.id })
        .from(recordings)
        .innerJoin(chatterItems, recordingItemJoin)
        .where(
            and(
                liveArchiveRecordingCondition(scope),
                eq(recordings.id, recording.id),
                eq(recordings.userId, recording.userId),
                isNull(recordings.audioReapedAt),
                eq(recordings.fileMd5, recording.fileMd5),
                eq(recordings.filesize, recording.filesize),
                eq(recordings.storagePath, recording.storagePath),
            ),
        );
    return current !== undefined;
}

const PUBLISHED_KNOWLEDGE_SIDECARS = new Set([
    "knowledge/entities.json",
    "knowledge/facts.json",
    "knowledge/people.json",
    "knowledge/vocabulary.json",
]);

const REVISION_CHANGED_REASON =
    "Screenshot is no longer available at the archived revision";

const UNAVAILABLE_AUDIO = {
    included: false,
    path: null,
    reason: "Audio is no longer available",
};

// Which transcript `transcript.txt` renders when a recording has more than
// one. `resolvePrimaryTranscript` falls back to "riffado" and then to the
// first row, so this only decides the head of that order.
const ARCHIVE_PRIMARY_SOURCE = "plaud";

function audioExtension(storagePath: string): string {
    const match = storagePath.match(/\.([a-z0-9]+)$/i);
    return match ? match[1].toLowerCase() : "mp3";
}

/** Filesystem-safe, stable folder name per recording inside the archive. */
function folderName(recording: { id: string; occurredAt: Date }): string {
    const iso = recording.occurredAt.toISOString().replace(/[:.]/g, "-");
    return `${iso}_${recording.id}`;
}

/**
 * Streams a full-data archive of `scope` into `destinationStorage` at
 * `storageKey`. Audio is streamed recording-by-recording straight out of
 * `sourceStorage` into the zip and back out to the destination -- at no
 * point is the whole archive, or more than one recording's audio, held
 * in memory.
 *
 * Source and destination are separate providers because they need not be
 * the same place: `BACKUP_STORAGE_PATH` puts archives on a different
 * disk from the recordings, which is the point of having a backup. They
 * are the same object when it is unset.
 *
 * A recording whose audio can't be read (deleted from storage, transient
 * error) doesn't fail the whole export: it's noted in the manifest and
 * skipped, so the user still gets everything else.
 */
export async function buildAndUploadExportArchive(input: {
    /** Whose content: one person's own, or the Organization's. */
    scope: ArchiveScope;
    /** Where the recordings' audio is read from. */
    sourceStorage: StorageProvider;
    /** Where raw mail messages and screenshots are read from: a byte-exact store, not the media store. */
    mailStorage: StorageProvider;
    /** Where the finished archive is written. */
    destinationStorage: StorageProvider;
    storageKey: string;
    /** Aborting destroys the in-flight zip/upload streams immediately, instead of letting them run to completion in the background after the caller has given up (e.g. on the worker's stall timeout). */
    signal?: AbortSignal;
    /**
     * Called on every unit of forward progress (a chunk of archive bytes
     * written, or a recording's metadata-only entries finished). Lets
     * the caller implement a stall timeout -- "no progress for N
     * minutes" -- instead of a fixed total-duration timeout that would
     * unfairly kill large-but-healthy exports.
     */
    onProgress?: () => void;
}): Promise<ArchiveResult> {
    const {
        scope,
        sourceStorage,
        mailStorage,
        destinationStorage,
        storageKey,
        signal,
        onProgress,
    } = input;

    if (signal?.aborted) {
        throw new Error("Export aborted before starting");
    }

    const userId = scopeUserId(scope);
    const publishedOnly = isPublishedArchive(scope);
    const archive = new ZipArchive({
        zlib: { level: 6 },
        highWaterMark: 64 * 1024,
    });
    const writerAbort = new AbortController();
    // Count bytes as they flow through rather than re-reading the
    // finished archive back out of storage just to learn its size. In the
    // transform, not a `data` listener: that would start the stream
    // flowing before the storage attaches its writer (LocalStorage checks
    // its directory first), and whatever came out in between was counted
    // but never stored -- a corrupt archive whose download promised more
    // bytes than the file had.
    let fileSize = 0;
    const passthrough = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
            fileSize += chunk.length;
            onProgress?.();
            callback(null, chunk);
        },
    });
    archive.pipe(passthrough);
    const activeAudioStreams = new Set<{
        rawStream: Readable;
        proxy: PassThrough;
    }>();

    const abortWriter = (error: unknown) => {
        if (writerAbort.signal.aborted) return;
        const reason =
            error instanceof Error ? error : new Error("Export failed");
        writerAbort.abort(reason);
        archive.abort();
        passthrough.destroy(reason);
        for (const { rawStream, proxy } of activeAudioStreams) {
            rawStream.destroy(reason);
            proxy.destroy(reason);
        }
        activeAudioStreams.clear();
    };
    const onAbort = () => abortWriter(new Error("Export aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    passthrough.on("error", abortWriter);
    archive.on("error", abortWriter);
    archive.on("warning", (err: Error) => {
        console.warn(
            `[export] archiver warning for user ${userId}`,
            publishedOnly ? err.name : err,
        );
    });

    function waitForWriter<T>(operation: () => Promise<T>): Promise<T> {
        return awaitStorageOperation(writerAbort.signal, operation);
    }

    let uploadPromise: Promise<string> | undefined;
    function startUpload() {
        writerAbort.signal.throwIfAborted();
        uploadPromise = destinationStorage.uploadStream(
            storageKey,
            passthrough,
            "application/zip",
        );
        void uploadPromise.catch(abortWriter);
    }

    function appendAcknowledged(
        name: string,
        value: Buffer | Readable,
        store = false,
    ) {
        const signal = writerAbort.signal;
        signal.throwIfAborted();
        return new Promise<void>((resolve, reject) => {
            const cleanup = () => {
                archive.off("entry", onEntry);
                archive.off("warning", onWarning);
                signal.removeEventListener("abort", onWriterAbort);
            };
            const onEntry = (entry: { name: string }) => {
                if (entry.name !== name) return;
                cleanup();
                resolve();
            };
            const onWarning = (error: Error) => {
                cleanup();
                if (value instanceof Readable) value.destroy();
                reject(error);
            };
            const onWriterAbort = () => {
                cleanup();
                if (value instanceof Readable) value.destroy();
                reject(signal.reason);
            };
            archive.on("entry", onEntry);
            archive.on("warning", onWarning);
            signal.addEventListener("abort", onWriterAbort, { once: true });
            try {
                archive.append(value, { name, store });
            } catch (error) {
                cleanup();
                if (value instanceof Readable) value.destroy();
                reject(error);
            }
        });
    }

    async function appendScreenshots({
        entry,
        userId,
        folder,
        screenshots,
    }: ScreenshotArchivePlan) {
        const rows: ScreenshotArchiveRow[] = [];
        const recording = {
            id: entry.id,
            userId,
            duration: entry.duration,
            cutAt: entry.cutAt ?? null,
        };
        let count = 0;
        for (const shot of screenshots) {
            writerAbort.signal.throwIfAborted();
            const metadata = {
                ordinal: shot.ordinal,
                offset_ms: shot.offsetMs,
                captured_at: new Date(shot.capturedAt).toISOString(),
                width: shot.width,
                height: shot.height,
                mime_type: shot.mimeType,
            };
            if (!(await archiveScreenshotIsCurrent(scope, recording, shot))) {
                rows.push({
                    ...metadata,
                    file: null,
                    reason: REVISION_CHANGED_REASON,
                });
                continue;
            }

            let image: Buffer;
            try {
                image = await waitForWriter(() =>
                    readStoredScreenshot(
                        { ...shot, userId },
                        writerAbort.signal,
                        mailStorage,
                    ),
                );
            } catch (error) {
                writerAbort.signal.throwIfAborted();
                rows.push({
                    ...metadata,
                    file: null,
                    reason:
                        error instanceof AppError &&
                        error.code === ErrorCode.RECORDING_NOT_FOUND
                            ? "Screenshot file not found"
                            : "Screenshot could not be read",
                });
                continue;
            }
            if (!(await archiveScreenshotIsCurrent(scope, recording, shot))) {
                rows.push({
                    ...metadata,
                    file: null,
                    reason: REVISION_CHANGED_REASON,
                });
                continue;
            }

            const file = screenshotArchivePath(shot);
            await appendAcknowledged(
                `${folder}/${file}`,
                Readable.from(screenshotChunks(image), { objectMode: false }),
                true,
            );
            rows.push({ ...metadata, file });
            count++;
            onProgress?.();
        }
        const path = `${folder}/screenshots.json`;
        await appendAcknowledged(
            path,
            Buffer.from(JSON.stringify(rows, null, 2)),
        );
        entry.screenshots = {
            included: true,
            path,
            count,
            ...(count < rows.length
                ? { reason: "Some screenshots could not be included" }
                : {}),
        };
    }

    async function appendEntry(name: string, value: Buffer) {
        writerAbort.signal.throwIfAborted();
        if (publishedOnly) {
            if (
                name.startsWith("knowledge/") &&
                !PUBLISHED_KNOWLEDGE_SIDECARS.has(name)
            ) {
                console.warn(
                    "[export] Skipped unapproved delegated knowledge sidecar",
                    name,
                );
                return;
            }
            await appendAcknowledged(name, value);
        } else {
            archive.append(value, { name });
        }
    }

    const audioSettled: Promise<void>[] = [];
    async function appendAudio(
        entry: ManifestRecording,
        storagePath: string,
        folder: string,
    ) {
        const audioExists = await waitForWriter(() =>
            sourceStorage.exists(storagePath).catch(() => false),
        );
        if (audioExists) {
            try {
                const rawStream = await waitForWriter(async () => {
                    const stream =
                        await sourceStorage.downloadStream(storagePath);
                    if (writerAbort.signal.aborted) stream.destroy();
                    return stream;
                });
                if (writerAbort.signal.aborted) rawStream.destroy();
                writerAbort.signal.throwIfAborted();
                const audioPath = `${folder}/audio.${audioExtension(storagePath)}`;

                // Proxy the raw storage stream through our own PassThrough
                // instead of appending it to the archive directly. A
                // mid-stream error on the raw stream (network drop,
                // storage hiccup) would otherwise surface as an archiver
                // `error` event and abort the *entire* archive -- the
                // try/catch above only covers stream *creation*, not
                // errors emitted while archiver is draining it. Ending
                // the proxy gracefully on such an error instead leaves
                // this one entry truncated (or empty) while every other
                // recording still makes it into the archive.
                const proxy = new PassThrough();
                const stream = { rawStream, proxy };
                const settled = new Promise<void>((resolve) => {
                    let done = false;
                    const finish = () => {
                        if (done) return;
                        done = true;
                        activeAudioStreams.delete(stream);
                        resolve();
                    };
                    rawStream.once("error", (err) => {
                        entry.audio = {
                            included: false,
                            path: null,
                            reason: publishedOnly
                                ? "Audio stream interrupted"
                                : `Audio stream interrupted: ${err instanceof Error ? err.message : String(err)}`,
                        };
                        // Gracefully end the proxy instead of letting the
                        // error propagate into archiver -- archiver treats
                        // a source-stream error as fatal to the whole
                        // archive. Ending early just truncates this one
                        // entry.
                        proxy.end();
                        finish();
                    });
                    proxy.once("error", finish);
                    proxy.once("close", finish);
                    proxy.once("end", finish);
                });
                audioSettled.push(settled);
                activeAudioStreams.add(stream);
                rawStream.pipe(proxy);

                // Audio is already compressed (mp3/opus/etc.) -- deflating
                // it again wastes CPU for near-zero size benefit. `store:
                // true` writes it uncompressed into the zip.
                archive.append(proxy, { name: audioPath, store: true });
                entry.audio = { included: true, path: audioPath };
            } catch (error) {
                writerAbort.signal.throwIfAborted();
                entry.audio = {
                    included: false,
                    path: null,
                    reason: publishedOnly
                        ? "Audio could not be read"
                        : error instanceof Error
                          ? error.message
                          : String(error),
                };
            }
        } else {
            entry.audio = {
                included: false,
                path: null,
                reason: "Audio file not found in storage",
            };
        }
    }

    async function waitForAudio() {
        await waitForWriter(() => Promise.all(audioSettled.splice(0)));
    }

    const plannedAudio: {
        entry: ManifestRecording;
        recording: ArchiveAudio;
        folder: string;
    }[] = [];
    const plannedScreenshots: ScreenshotArchivePlan[] = [];
    const collect = (executor: ArchiveExecutor) =>
        collectArchiveEntries(input, executor, {
            startUpload,
            appendEntry,
            planScreenshots: (plan) => plannedScreenshots.push(plan),
            appendAudio: async (entry, recording, folder) => {
                if (!publishedOnly) {
                    await appendAudio(entry, recording.storagePath, folder);
                } else if (recording.audioReapedAt) {
                    entry.audio = UNAVAILABLE_AUDIO;
                    onProgress?.();
                } else {
                    plannedAudio.push({ entry, recording, folder });
                }
            },
            waitForAudio,
        });
    try {
        const { manifest, mask } = publishedOnly
            ? await db.transaction(collect, {
                  isolationLevel: "repeatable read",
                  accessMode: "read only",
              })
            : await collect(db);
        for (const { entry, recording, folder } of plannedAudio) {
            writerAbort.signal.throwIfAborted();
            if (await stillPublishedAudio(scope, recording)) {
                writerAbort.signal.throwIfAborted();
                await appendAudio(entry, recording.storagePath, folder);
                await waitForAudio();
            } else {
                entry.audio = UNAVAILABLE_AUDIO;
            }
            onProgress?.();
        }
        for (const plan of plannedScreenshots) await appendScreenshots(plan);
        await appendEntry(
            "manifest.json",
            Buffer.from(stringifyArchiveJson(manifest, mask)),
        );
        await waitForWriter(() => archive.finalize());
        await waitForWriter(async () => uploadPromise);
        return { recordingCount: manifest.recordings.length, fileSize };
    } catch (error) {
        abortWriter(error);
        throw error;
    } finally {
        signal?.removeEventListener("abort", onAbort);
    }
}

type ArchiveExecutor =
    | typeof db
    | Parameters<Parameters<typeof db.transaction>[0]>[0];

function stringifyArchiveJson(value: unknown, mask?: (text: string) => string) {
    return JSON.stringify(
        value,
        mask
            ? (_key, field: unknown) =>
                  typeof field === "string" ? mask(field) : field
            : undefined,
        2,
    );
}

function archivedCalendarLink(
    recording: Pick<
        typeof recordings.$inferSelect,
        "calendarEventId" | "calendarSeriesId"
    >,
    agenda?: ArchivedMeeting,
) {
    return {
        ...(recording.calendarEventId &&
        recording.calendarEventId === agenda?.calendarEventId
            ? { calendarEventId: agenda.calendarEventId }
            : {}),
        ...(recording.calendarSeriesId &&
        recording.calendarSeriesId === agenda?.calendarSeriesId
            ? { calendarSeriesId: agenda.calendarSeriesId }
            : {}),
    };
}

async function collectArchiveEntries(
    {
        scope,
        mailStorage,
        signal,
        onProgress,
    }: Parameters<typeof buildAndUploadExportArchive>[0],
    executor: ArchiveExecutor,
    writer: {
        startUpload: () => void;
        appendEntry: (name: string, value: Buffer) => Promise<void>;
        planScreenshots: (plan: ScreenshotArchivePlan) => void;
        appendAudio: (
            entry: ManifestRecording,
            recording: ArchiveAudio,
            folder: string,
        ) => Promise<void>;
        waitForAudio: () => Promise<void>;
    },
) {
    const userId = scopeUserId(scope);
    const publishedOnly = isPublishedArchive(scope);
    const userRecordings = await executor
        .select({
            ...audioItemColumns,
            ownerName: users.name,
            ownerEmail: users.email,
            screenshots: archiveScreenshotProjection(),
        })
        .from(recordings)
        .innerJoin(chatterItems, recordingItemJoin)
        .innerJoin(users, eq(users.id, recordings.userId))
        .where(liveArchiveRecordingCondition(scope));

    const recordingIds = userRecordings.map((r) => r.id);
    const transcriptRecordingIds = publishedOnly
        ? userRecordings
              .filter((row) => row.contentReapedAt === null)
              .map((row) => row.id)
        : recordingIds;
    const summaryRecordingIds = publishedOnly
        ? userRecordings
              .filter((row) => row.summaryReapedAt === null)
              .map((row) => row.id)
        : recordingIds;
    const trimProposals = await collectTrimProposals(scope, recordingIds);
    const trimByRecording = new Map(
        trimProposals.map((trim) => [trim.recordingId, trim]),
    );

    const userUsage = publishedOnly
        ? []
        : await executor
              .select()
              .from(aiUsageEvents)
              .where(eq(aiUsageEvents.payerUserId, userId));
    const usageMap = new Map<string, typeof userUsage>();
    for (const usage of userUsage) {
        if (scope.kind !== "personal" || usage.itemId === null) continue;
        const group = usageMap.get(usage.itemId) ?? [];
        group.push(usage);
        usageMap.set(usage.itemId, group);
    }

    // The rows the recordings' owners hold.
    const userTranscriptions =
        transcriptRecordingIds.length > 0
            ? await executor
                  .select(getTableColumns(transcriptions))
                  .from(transcriptions)
                  .innerJoin(
                      recordings,
                      and(
                          eq(recordings.id, transcriptions.recordingId),
                          eq(recordings.userId, transcriptions.userId),
                      ),
                  )
                  .where(
                      publishedOnly
                          ? archiveIdsCondition(
                                transcriptions.recordingId,
                                transcriptRecordingIds,
                                true,
                            )
                          : archivedRecordingCondition(scope),
                  )
            : [];
    // Grouped, not keyed: `transcriptions_recording_user_source_unique` lets a
    // Plaud import and the user's own provider coexist for one recording, and
    // a map keyed on the recording keeps whichever row the query returned last
    // -- silently dropping the other from the backup.
    const transcriptionMap = new Map<string, typeof userTranscriptions>();
    for (const transcript of userTranscriptions) {
        const group = transcriptionMap.get(transcript.recordingId) ?? [];
        group.push(transcript);
        transcriptionMap.set(transcript.recordingId, group);
    }

    const userEnhancements =
        summaryRecordingIds.length > 0
            ? await executor
                  .select(getTableColumns(aiEnhancements))
                  .from(aiEnhancements)
                  .innerJoin(
                      recordings,
                      and(
                          eq(recordings.id, aiEnhancements.itemId),
                          eq(recordings.userId, aiEnhancements.userId),
                      ),
                  )
                  .where(
                      publishedOnly
                          ? archiveIdsCondition(
                                aiEnhancements.itemId,
                                summaryRecordingIds,
                                true,
                            )
                          : archivedRecordingCondition(scope),
                  )
            : [];
    // `summary` is a `text` column (encryptText); `actionItems`/`keyPoints`
    // are `jsonb` envelopes (encryptJsonField) -- same at-rest scheme the
    // summary API decrypts before returning to the client.
    const enhancementMap = new Map<
        string,
        Array<
            (typeof userEnhancements)[number] & {
                summary: string;
                actionItems: string[];
                keyPoints: string[];
            }
        >
    >();
    for (const enhancement of userEnhancements) {
        const group = enhancementMap.get(enhancement.itemId) ?? [];
        group.push({
            ...enhancement,
            summary: decryptText(enhancement.summary) ?? "",
            actionItems:
                decryptJsonField<string[]>(enhancement.actionItems) ?? [],
            keyPoints: decryptJsonField<string[]>(enhancement.keyPoints) ?? [],
        });
        enhancementMap.set(enhancement.itemId, group);
    }

    const taskMap = await tasksForArchive(
        scope,
        recordingIds,
        {
            proposals: !publishedOnly,
        },
        executor,
    );
    const archivedMail = await collectArchivedMail(scope, executor);
    const archivedMeetings = await collectArchivedMeetings(scope, executor);
    const agendaByRecording = new Map(
        archivedMeetings.flatMap((agenda) =>
            agenda.recordingItemId
                ? [[agenda.recordingItemId, agenda] as const]
                : [],
        ),
    );
    const archivedTranscriptIds = publishedOnly
        ? userTranscriptions.map((transcript) => transcript.id)
        : undefined;
    const mailIds = archivedMail.map((mail) => mail.id);
    const containedItemIds = new Set([
        ...archivedMeetings.flatMap((meeting) =>
            meeting.meetingItemId ? [meeting.meetingItemId] : [],
        ),
        ...recordingIds,
        ...mailIds,
    ]);
    const storedChoices = publishedOnly
        ? await collectProcessingChoices(scope, executor, containedItemIds)
        : undefined;
    const runReferences = [
        ...userTranscriptions,
        ...userEnhancements,
        ...archivedMail.flatMap((mail) => mail.summaries),
    ];
    const processingProjection = storedChoices
        ? await createArchiveProcessingProjection(
              userId,
              new Set(
                  [...runReferences, ...storedChoices.itemChoices].flatMap(
                      ({ profileRevisionId }) =>
                          profileRevisionId ? [profileRevisionId] : [],
                  ),
              ),
              executor,
          )
        : undefined;
    const projectedChoices =
        processingProjection && storedChoices
            ? {
                  ...storedChoices,
                  folderDefaults: storedChoices.folderDefaults.map(
                      (choice) => ({
                          ...choice,
                          profileId: processingProjection.readableProfileId(
                              choice.profileId,
                          ),
                      }),
                  ),
                  itemChoices: storedChoices.itemChoices.map((choice) => ({
                      ...choice,
                      profileId: processingProjection.readableProfileId(
                          choice.profileId,
                      ),
                      profileRevisionId:
                          processingProjection.readableRevisionId(
                              choice.profileRevisionId,
                          ),
                  })),
              }
            : undefined;
    const writtenRunRevisions = new Set<string>();
    async function runFields(
        run: ArchiveRunReference & {
            builtinPromptsVersion: string | null;
            producedByUserId: string | null;
            payerUserId: string | null;
        },
        itemId: string,
        ownerUserId: string,
    ) {
        if (processingProjection) {
            const readable = await processingProjection.project(
                run,
                itemId,
                ownerUserId,
            );
            if (readable.profileRevisionId)
                writtenRunRevisions.add(readable.profileRevisionId);
            return readable;
        }
        return {
            profileRevisionId: run.profileRevisionId,
            builtinPromptsVersion: run.builtinPromptsVersion,
            inputs: run.inputs,
            producedByUserId: run.producedByUserId,
            payerUserId: run.payerUserId,
        };
    }

    const mailTasks = await tasksForArchive(
        scope,
        mailIds,
        {
            proposals: !publishedOnly,
        },
        executor,
    );
    const [personalTasks, taskFollows] = await Promise.all([
        personalTasksForArchive(scope),
        followsForArchive(scope),
    ]);
    const archivedTaskIds = new Set(
        [...taskMap.values(), ...mailTasks.values(), personalTasks]
            .flat()
            .map((task) => task.id),
    );
    const taskUpdateMap = publishedOnly
        ? new Map<string, ArchivedTaskUpdate[]>()
        : await taskUpdatesForArchive(scope, recordingIds, archivedTaskIds);
    const mailTaskUpdateMap = publishedOnly
        ? new Map<string, ArchivedTaskUpdate[]>()
        : await taskUpdatesForArchive(scope, mailIds, archivedTaskIds);

    const meet =
        !publishedOnly && !env.IS_HOSTED
            ? await collectMeetIdentityArchive(
                  undefined,
                  scope,
                  recordingIds,
                  userTranscriptions,
              )
            : null;

    writer.startUpload();
    const maskArchive = publishedOnly
        ? createSharedArchiveMasker(executor, signal)
        : undefined;
    async function appendJson(name: string, value: unknown) {
        await writer.appendEntry(
            name,
            Buffer.from(
                stringifyArchiveJson(value, await maskArchive?.(value)),
            ),
        );
    }

    const manifest: {
        version: string;
        /** Whose content it carries; a restore must not mix the two. */
        scope: ArchiveScope["kind"];
        limitations?: string[];
        createdAt: string;
        userId: string;
        recordings: ManifestRecording[];
        knowledge?: {
            people: number;
            attributions: number;
            rejections?: number;
            corrections: number;
        };
        organization?: { folders: number; assignments: number };
        vocabulary?: {
            entityTypes: number;
            relationTypes: number;
            suggestedPhrases?: number;
        };
        entities?: { entities: number; aliases: number; notes: number };
        facts?: { facts: number; evidence: number };
        learn?: { runs: number; items: number };
        learnSeenNames?: { count: number; path: string };
        duplicateDismissals?: { count: number; path: string };
        careDecisions?: { path: string; provenance: "not-included" };
        profiles?: {
            profiles: number;
            revisions: number;
            path: string;
        };
        processing?: {
            folderDefaults: number;
            itemChoices: number;
            pendingOrganizationPlacements: number;
            path: string;
        };
        personalTasks?: { count: number; path: string };
        meetings?: { count: number; path: string };
        taskFollows?: { count: number; path: string };
        taskReviews?: { count: number; path: string };
        personShares?: { count: number; path: string };
        folderShares?: { count: number; path: string };
        restrictedFolders?: {
            folders: number;
            placements: number;
            path: string;
        };
        taskEvidence?: {
            mentions: { count: number; path: string | null };
            homeMoves: { count: number; path: string | null };
        };
        aiProviderRates?: { count: number; path: string };
        aiUsage?: { count: number; path: string };
        summaryRemarks?: { count: number; path: string };
        /** Mail of the pile: each a directory with message.eml and mail.json. */
        mail?: {
            id: string;
            subject: string;
            occurredAt: string;
            path: string;
            /**
             * Whether message.eml is in the archive: a restore needs it. When
             * it could not be read, why, as for a recording's audio.
             */
            raw: { included: boolean; reason?: string };
        }[];
    } = {
        version: "2.6",
        scope: scope.kind,
        ...(publishedOnly
            ? {
                  limitations: [
                      "Only content published in open Organization folders and the Organization Almanac is included.",
                      "Restricted folders, their audiences and withheld placements, and unpublished Organization-account items are omitted.",
                      "Raw mail and attachment files are omitted. Attachment metadata is included and secret mail addresses are masked.",
                      "Unaccepted tasks, task reviews, update proposals and task home-move history are omitted.",
                      "Account AI usage, provider rates and Learn review history are omitted.",
                      "Erased audio and reaped recording content are omitted.",
                      "Processing references, recording calendar links, task evidence and Almanac records follow the Organization reader's visibility.",
                      "Private Almanac notes, additional person email addresses, and Almanac review decisions are omitted.",
                      "Profiles include the current revision and revisions used by included items. Deleted profiles are omitted.",
                      "Learned facts require supported evidence from a published item in this archive.",
                  ],
              }
            : {}),
        createdAt: new Date().toISOString(),
        userId,
        recordings: [],
    };

    for (const recording of userRecordings) {
        // Per-recording DB/metadata work has no byte-stream progress of
        // its own to trigger the passthrough listener above -- mark
        // forward progress explicitly so a library with many small
        // (or audio-less) recordings doesn't false-positive a stall
        // while it's genuinely working through the list.
        onProgress?.();
        const folder = folderName(recording);
        const entry: ManifestRecording = {
            id: recording.id,
            ...(trimByRecording.has(recording.id)
                ? { trim: trimByRecording.get(recording.id) }
                : {}),
            confirmedLanguage: recording.confirmedLanguage ?? null,
            cutAt: recording.cutAt?.toISOString() ?? null,
            ...(!publishedOnly
                ? {
                      calendarEventId: recording.calendarEventId,
                      calendarSeriesId: recording.calendarSeriesId,
                  }
                : archivedCalendarLink(
                      recording,
                      agendaByRecording.get(recording.id),
                  )),
            ...(scope.kind === "organization"
                ? {
                      owner: {
                          id: recording.userId,
                          name: recording.ownerName,
                          email: recording.ownerEmail,
                      },
                  }
                : {}),
            filename: decryptText(recording.title),
            startTime: recording.occurredAt.toISOString(),
            endTime: recording.endTime.toISOString(),
            duration: recording.duration,
            filesize: recording.filesize,
            deviceSn: recording.deviceSn,
            audio: { included: false, path: null },
            transcript: { included: false, path: null },
            transcripts: { included: false, path: null, count: 0 },
            summary: { included: false, path: null },
            summaries: { included: false, path: null, count: 0 },
            screenshots: { included: false, path: null, count: 0 },
            aiUsage: { included: false, path: null, count: 0 },
        };

        const { id, userId, storagePath, fileMd5, filesize, audioReapedAt } =
            recording;
        if (recording.screenshots?.length) {
            writer.planScreenshots({
                entry,
                userId,
                folder,
                screenshots: recording.screenshots,
            });
        }
        await writer.appendAudio(
            entry,
            { id, userId, storagePath, fileMd5, filesize, audioReapedAt },
            folder,
        );

        const recordingTranscripts = transcriptionMap.get(recording.id) ?? [];
        // `transcript.txt` is the readable one and holds a single transcript,
        // so which one is a choice. It is made without consulting the user's
        // display preference on purpose: a backup whose bytes change because
        // somebody flipped a setting is a worse backup, and nothing is lost
        // either way -- `transcripts.json` beside it carries all of them.
        const primary = resolvePrimaryTranscript(
            recordingTranscripts,
            ARCHIVE_PRIMARY_SOURCE,
        );
        if (primary) {
            const transcriptPath = `${folder}/transcript.txt`;
            const text = decryptText(primary.text);
            const mask = await maskArchive?.(text);
            await writer.appendEntry(
                transcriptPath,
                Buffer.from(mask ? mask(text) : text, "utf-8"),
            );
            entry.transcript = { included: true, path: transcriptPath };
        }

        // The restorable record. `knowledge/people.json` keys every
        // attribution on a transcription id, so without the ids written down
        // beside the text the knowledge base names rows a restore cannot
        // find, and the turns it would be projected onto are gone too.
        if (recordingTranscripts.length > 0) {
            const transcriptsPath = `${folder}/transcripts.json`;
            await appendJson(
                transcriptsPath,
                await Promise.all(
                    recordingTranscripts.map(async (transcript) => ({
                        id: transcript.id,
                        recordingId: transcript.recordingId,
                        source: transcript.source,
                        provider: transcript.provider,
                        model: transcript.model,
                        detectedLanguage: transcript.detectedLanguage,
                        ...(await runFields(
                            transcript,
                            recording.id,
                            recording.userId,
                        )),
                        revision: transcript.revision,
                        ...(!publishedOnly
                            ? { audioMd5: transcript.audioMd5 }
                            : {}),
                        text: decryptText(transcript.text),
                        turns: readTranscriptTurns(transcript),
                        createdAt: transcript.createdAt.toISOString(),
                    })),
                ),
            );
            entry.transcripts = {
                included: true,
                path: transcriptsPath,
                count: recordingTranscripts.length,
            };
        }

        const recordingEnhancements = enhancementMap.get(recording.id) ?? [];
        const enhancement =
            recordingEnhancements.find((item) => item.source === "plaud") ??
            recordingEnhancements.find((item) => item.source === "riffado") ??
            recordingEnhancements[0];
        if (enhancement) {
            const summaryPath = `${folder}/summary.json`;
            await appendJson(summaryPath, {
                summary: enhancement.summary,
                editedAt: enhancement.editedAt?.toISOString() ?? null,
                editedByUserId: enhancement.editedByUserId ?? null,
                revision: enhancement.revision ?? 0,
                ...(scope.kind === "personal"
                    ? {
                          remarksAppliedCount:
                              enhancement.remarksAppliedCount ?? 0,
                      }
                    : {
                          correctedWithRemarks:
                              enhancement.remarksAppliedCount > 0,
                      }),
                actionItems: enhancement.actionItems,
                keyPoints: enhancement.keyPoints,
                source: enhancement.source,
                transcriptionId: enhancement.transcriptionId,
                provider: enhancement.provider,
                model: enhancement.model,
                ...(await runFields(
                    enhancement,
                    recording.id,
                    recording.userId,
                )),
                ...(!publishedOnly
                    ? {
                          outputLanguage: enhancement.outputLanguage,
                          outputFormatLocale: enhancement.outputFormatLocale,
                      }
                    : {}),
                createdAt: enhancement.createdAt.toISOString(),
            });
            entry.summary = { included: true, path: summaryPath };
        }
        if (recordingEnhancements.length > 0) {
            const summariesPath = `${folder}/summaries.json`;
            await appendJson(
                summariesPath,
                await Promise.all(
                    recordingEnhancements.map(async (item) => ({
                        id: item.id,
                        recordingId: item.itemId,
                        transcriptionId: item.transcriptionId,
                        source: item.source,
                        summary: item.summary,
                        editedAt: item.editedAt?.toISOString() ?? null,
                        editedByUserId: item.editedByUserId ?? null,
                        revision: item.revision ?? 0,
                        ...(scope.kind === "personal"
                            ? {
                                  remarksAppliedCount:
                                      item.remarksAppliedCount ?? 0,
                              }
                            : {
                                  correctedWithRemarks:
                                      item.remarksAppliedCount > 0,
                              }),
                        actionItems: item.actionItems,
                        keyPoints: item.keyPoints,
                        provider: item.provider,
                        model: item.model,
                        ...(await runFields(
                            item,
                            recording.id,
                            recording.userId,
                        )),
                        ...(!publishedOnly
                            ? {
                                  outputLanguage: item.outputLanguage,
                                  outputFormatLocale: item.outputFormatLocale,
                              }
                            : {}),
                        multiPassRounds: item.multiPassRounds,
                        multiPassUsed: item.multiPassUsed,
                        multiPassMerged: item.multiPassMerged,
                        createdAt: item.createdAt.toISOString(),
                    })),
                ),
            );
            entry.summaries = {
                included: true,
                path: summariesPath,
                count: recordingEnhancements.length,
            };
        }

        const recordingUsage = usageMap.get(recording.id) ?? [];
        if (recordingUsage.length > 0) {
            const usagePath = `${folder}/ai-usage.json`;
            await appendJson(
                usagePath,
                recordingUsage.map((usage) => ({
                    ...usage,
                    createdAt: usage.createdAt.toISOString(),
                })),
            );
            entry.aiUsage = {
                included: true,
                path: usagePath,
                count: recordingUsage.length,
            };
        }

        const recordingTaskList = taskMap.get(recording.id) ?? [];
        if (recordingTaskList.length > 0) {
            const tasksPath = `${folder}/tasks.json`;
            await appendJson(tasksPath, recordingTaskList);
            entry.tasks = {
                included: true,
                path: tasksPath,
                count: recordingTaskList.length,
            };
        }
        const recordingTaskUpdates = taskUpdateMap.get(recording.id) ?? [];
        if (recordingTaskUpdates.length > 0) {
            const updatesPath = `${folder}/task-updates.json`;
            await appendJson(updatesPath, recordingTaskUpdates);
            entry.taskUpdates = {
                included: true,
                path: updatesPath,
                count: recordingTaskUpdates.length,
            };
        }

        manifest.recordings.push(entry);
    }

    await writer.waitForAudio();

    // The knowledge base rides along as data, decrypted like everything else
    // in the archive. Export parity is the proof a user can leave, so a
    // backup that restores recordings but loses who was speaking in them is
    // not a backup of this feature at all.
    const knowledge = await collectKnowledgeBase(
        scope,
        archivedAssigneeIds(taskMap.values()),
        executor,
        archivedTranscriptIds,
    );
    if (
        knowledge.people.length > 0 ||
        knowledge.attributions.length > 0 ||
        (knowledge.rejections?.length ?? 0) > 0 ||
        knowledge.corrections.length > 0
    ) {
        await appendJson("knowledge/people.json", knowledge);
        manifest.knowledge = {
            people: knowledge.people.length,
            attributions: knowledge.attributions.length,
            ...(knowledge.rejections
                ? { rejections: knowledge.rejections.length }
                : {}),
            corrections: knowledge.corrections.length,
        };
    }

    // Mail rides along: the raw message as it arrived (decrypted), and what
    // was read from it.
    for (const mail of archivedMail) {
        onProgress?.();
        const directory = `mail/${folderName({
            id: mail.id,
            occurredAt: new Date(mail.occurredAt),
        })}`;
        const { rawStoragePath, ...rest } = mail;
        const summaries = processingProjection
            ? await projectArchivedMailSummaries(mail, processingProjection)
            : rest.summaries;
        if (publishedOnly) {
            for (const summary of summaries) {
                if (summary.profileRevisionId)
                    writtenRunRevisions.add(summary.profileRevisionId);
            }
        }
        const meta = {
            ...rest,
            summaries,
            segments: publishedOnly
                ? rest.segments.map((segment) =>
                      segment.knownItemId &&
                      !containedItemIds.has(segment.knownItemId)
                          ? { ...segment, knownItemId: null }
                          : segment,
                  )
                : rest.segments,
            tasks: mailTasks.get(mail.id) ?? [],
            taskUpdates: mailTaskUpdateMap.get(mail.id) ?? [],
        };
        let raw: { included: boolean; reason?: string } = {
            included: false,
            reason: "The message was not kept",
        };
        if (publishedOnly) {
            raw = {
                included: false,
                reason: "Raw mail is limited to the owner",
            };
        } else if (rawStoragePath) {
            try {
                await writer.appendEntry(
                    `${directory}/message.eml`,
                    decryptBuffer(
                        await mailStorage.downloadFile(rawStoragePath),
                    ),
                );
                raw = { included: true };
            } catch (error) {
                const reason =
                    error instanceof Error ? error.message : String(error);
                console.error(
                    `[export] could not read the raw message of mail ${mail.id}:`,
                    reason,
                );
                raw = { included: false, reason };
            }
        }
        await appendJson(`${directory}/mail.json`, meta);
        manifest.mail ??= [];
        manifest.mail.push({
            id: mail.id,
            subject: mail.subject,
            occurredAt: mail.occurredAt,
            path: directory,
            raw,
        });
    }

    if (scope.kind === "personal") {
        if (personalTasks.length) {
            const path = "tasks/personal.json";
            await appendJson(path, personalTasks);
            manifest.personalTasks = { count: personalTasks.length, path };
        }
        if (taskFollows.length) {
            const path = "tasks/follows.json";
            await appendJson(path, taskFollows);
            manifest.taskFollows = { count: taskFollows.length, path };
        }
    }
    if (archivedMeetings.length) {
        const path = "meetings/agendas.json";
        await appendJson(path, archivedMeetings);
        manifest.meetings = { count: archivedMeetings.length, path };
    }
    const taskReviews = publishedOnly
        ? []
        : await taskReviewsForArchive(scope, [...containedItemIds]);
    if (taskReviews.length) {
        const path = "tasks/reviews.json";
        await appendJson(path, taskReviews);
        manifest.taskReviews = { count: taskReviews.length, path };
    }
    if (scope.kind === "personal" && containedItemIds.size > 0) {
        const remarks = await executor
            .select()
            .from(summaryRemarks)
            .where(
                and(
                    eq(summaryRemarks.userId, scope.userId),
                    inArray(summaryRemarks.itemId, [...containedItemIds]),
                ),
            );
        if (remarks.length > 0) {
            const path = "summaries/remarks.json";
            await appendJson(
                path,
                remarks.map((remark) => ({
                    ...remark,
                    text: decryptText(remark.text),
                    createdAt: remark.createdAt.toISOString(),
                })),
            );
            manifest.summaryRemarks = { count: remarks.length, path };
        }
    }
    const personShares = await collectArchivedItemShares(
        scope,
        containedItemIds,
    );
    if (personShares.length > 0) {
        const path = "sharing/people.json";
        await appendJson(path, personShares);
        manifest.personShares = { count: personShares.length, path };
    }
    const folderShares = await collectArchivedFolderShares(scope);
    if (folderShares.length > 0) {
        const path = "sharing/folders.json";
        await appendJson(path, folderShares);
        manifest.folderShares = { count: folderShares.length, path };
    }
    const restrictedFolders = publishedOnly
        ? { folders: [], placements: [] }
        : await collectRestrictedFolderArchive(scope);
    if (
        restrictedFolders.folders.length ||
        restrictedFolders.placements.length
    ) {
        await appendJson("organization/restrictions.json", restrictedFolders);
        manifest.restrictedFolders = {
            folders: restrictedFolders.folders.length,
            placements: restrictedFolders.placements.length,
            path: "organization/restrictions.json",
        };
    }
    const processingChoices =
        projectedChoices ?? (await collectProcessingChoices(scope, executor));
    if (
        processingChoices.folderDefaults.length > 0 ||
        processingChoices.itemChoices.length > 0 ||
        processingChoices.pendingOrganizationPlacements.length > 0
    ) {
        const path = "processing/choices.json";
        await appendJson(path, processingChoices);
        manifest.processing = {
            folderDefaults: processingChoices.folderDefaults.length,
            itemChoices: processingChoices.itemChoices.length,
            pendingOrganizationPlacements:
                processingChoices.pendingOrganizationPlacements.length,
            path,
        };
    }
    const [taskMentions, taskHomeMoves] = await Promise.all([
        taskMentionsForArchive(
            scope,
            archivedTaskIds,
            containedItemIds,
            executor,
        ),
        publishedOnly
            ? []
            : taskHomeMovesForArchive(scope, archivedTaskIds, containedItemIds),
    ]);
    if (taskMentions.length > 0 || taskHomeMoves.length > 0) {
        const mentionsPath =
            taskMentions.length > 0 ? "tasks/mentions.json" : null;
        const homeMovesPath =
            taskHomeMoves.length > 0 ? "tasks/home-moves.json" : null;
        if (mentionsPath) {
            await appendJson(mentionsPath, taskMentions);
        }
        if (homeMovesPath) {
            await appendJson(homeMovesPath, taskHomeMoves);
        }
        manifest.taskEvidence = {
            mentions: { count: taskMentions.length, path: mentionsPath },
            homeMoves: { count: taskHomeMoves.length, path: homeMovesPath },
        };
    }

    const organization = await collectFolderOrganization(
        scope,
        containedItemIds,
        executor,
    );
    if (organization.folders.length > 0) {
        await appendJson("organization/folders.json", organization);
        manifest.organization = {
            folders: organization.folders.length,
            assignments: organization.assignments.length,
        };
    }

    // The user's own vocabulary, and the phrases they suggested to the
    // Organization (only the phrase went there).
    const vocabulary = await collectVocabulary(userId, executor, publishedOnly);
    if (
        vocabulary.entityTypes.length > 0 ||
        vocabulary.relationTypes.length > 0 ||
        vocabulary.suggestedPhrases.length > 0
    ) {
        await appendJson("knowledge/vocabulary.json", vocabulary);
        manifest.vocabulary = {
            entityTypes: vocabulary.entityTypes.length,
            relationTypes: vocabulary.relationTypes.length,
            ...(!publishedOnly
                ? { suggestedPhrases: vocabulary.suggestedPhrases.length }
                : {}),
        };
    }

    // Entities, every name the user gave or taught, and their notes on the
    // Organization's entities; the Organization's entities and people those
    // point at come along, as referenced people do in `people.json`.
    const entities = await collectEntities(
        scope,
        new Set(knowledge.people.map((person) => person.id)),
        executor,
        archivedTranscriptIds,
    );
    if (
        entities.entities.length > 0 ||
        entities.aliases.length > 0 ||
        entities.notes.length > 0
    ) {
        await appendJson("knowledge/entities.json", entities);
        manifest.entities = {
            entities: entities.entities.length,
            aliases: entities.aliases.length,
            notes: entities.notes.length,
        };
    }

    // Facts and where they were said, with the quotes; the Organization's
    // people and entities they name that the files above do not carry.
    const scopedEvidenceItemIds = publishedOnly
        ? [...containedItemIds]
        : undefined;
    const facts = await collectFacts(
        userId,
        {
            people: new Set([
                ...knowledge.people.map((person) => person.id),
                ...entities.people.map((person) => person.id),
            ]),
            entities: new Set(entities.entities.map((entity) => entity.id)),
        },
        executor,
        scopedEvidenceItemIds,
    );
    if (facts.facts.length > 0) {
        await appendJson("knowledge/facts.json", facts);
        manifest.facts = {
            facts: facts.facts.length,
            evidence: facts.evidence.length,
        };
    }

    // The user's Learn runs and what they proposed, the decisions taken
    // so far included. Dismissals are keyed hashes of this instance, which
    // no restore could match, so they stay behind.
    const learn = publishedOnly
        ? { runs: [], items: [] }
        : await collectLearn(userId);
    if (learn.runs.length > 0) {
        await appendJson("knowledge/learn.json", learn);
        manifest.learn = {
            runs: learn.runs.length,
            items: learn.items.length,
        };
    }
    const seenNames = publishedOnly
        ? null
        : await collectSeenNameArchive(
              scope,
              new Set([...manifest.recordings.map(({ id }) => id), ...mailIds]),
          );
    if (seenNames) {
        const path = "knowledge/learn-seen-names.json";
        await appendJson(path, seenNames);
        manifest.learnSeenNames = { count: seenNames.names.length, path };
    }

    if (meet) {
        const people = new Set(knowledge.people.map(({ id }) => id));
        for (const source of meet.sources) {
            source.answers = source.answers.filter(({ personId }) =>
                people.has(personId),
            );
        }
        meet.unlinks = meet.unlinks.filter(({ personId }) =>
            people.has(personId),
        );
        if (meet.sources.length || meet.unlinks.length)
            await appendJson("knowledge/meet-identities.json", meet);
    }

    const care = publishedOnly ? null : await collectCareArchive(scope);
    if (care) {
        const path = "knowledge/care-decisions.json";
        await appendJson(path, care);
        manifest.careDecisions = { path, provenance: "not-included" };
    }
    if (scope.kind === "organization" && !publishedOnly) {
        const dismissals = await executor
            .select()
            .from(almanacDuplicateDismissals)
            .where(eq(almanacDuplicateDismissals.userId, scope.orgUserId));
        if (dismissals.length > 0) {
            const path = "knowledge/duplicate-dismissals.json";
            await appendJson(path, dismissals);
            manifest.duplicateDismissals = { count: dismissals.length, path };
        }
    }

    const profiles = await collectProfiles(
        scope,
        {
            profileIds: new Set(
                [
                    ...processingChoices.folderDefaults,
                    ...processingChoices.itemChoices,
                ].flatMap((choice) =>
                    choice.profileId ? [choice.profileId] : [],
                ),
            ),
            revisionIds: new Set([
                ...trimProposals.flatMap((trim) =>
                    trim.proposal
                        ? [trim.proposal.profileRevisionId]
                        : trim.marker?.profileRevisionId
                          ? [trim.marker.profileRevisionId]
                          : [],
                ),
                ...(publishedOnly
                    ? writtenRunRevisions
                    : [...runReferences, ...learn.runs].flatMap((run) =>
                          run.profileRevisionId ? [run.profileRevisionId] : [],
                      )),
                ...processingChoices.itemChoices.flatMap((choice) =>
                    choice.profileRevisionId ? [choice.profileRevisionId] : [],
                ),
            ]),
        },
        publishedOnly
            ? await collectArchivePanelRevisionIds(
                  scope,
                  containedItemIds,
                  executor,
              )
            : new Set<string>(),
        executor,
    );
    if (
        profiles.profiles.length > 0 ||
        profiles.revisions.length > 0 ||
        profiles.externalProfileIds.length > 0 ||
        profiles.externalRevisionIds.length > 0
    ) {
        const path = "profiles/profiles.json";
        await appendJson(path, profiles);
        manifest.profiles = {
            profiles: profiles.profiles.length,
            revisions: profiles.revisions.length,
            path,
        };
    }

    // API keys stay out of the archive.
    const priced = publishedOnly
        ? []
        : await executor
              .select({
                  provider: apiCredentials.provider,
                  model: apiCredentials.defaultModel,
                  maxOutputTokens: apiCredentials.maxOutputTokens,
                  baseUrl: apiCredentials.baseUrl,
                  inputUsdPerMillion: apiCredentials.inputUsdPerMillion,
                  outputUsdPerMillion: apiCredentials.outputUsdPerMillion,
                  audioUsdPerHour: apiCredentials.audioUsdPerHour,
              })
              .from(apiCredentials)
              .where(
                  and(
                      eq(apiCredentials.userId, userId),
                      or(
                          isNotNull(apiCredentials.inputUsdPerMillion),
                          isNotNull(apiCredentials.audioUsdPerHour),
                          isNotNull(apiCredentials.maxOutputTokens),
                      ),
                  ),
              );
    if (priced.length > 0) {
        const path = "ai/provider-rates.json";
        await appendJson(path, priced);
        manifest.aiProviderRates = { count: priced.length, path };
    }

    if (userUsage.length > 0) {
        const path = "ai/usage.json";
        await appendJson(path, userUsage);
        manifest.aiUsage = { count: userUsage.length, path };
    }

    return { manifest, mask: await maskArchive?.(manifest) };
}

interface ArchivedFolderOrganization {
    folders: {
        id: string;
        parentId: string | null;
        name: string;
        kind: string;
        sortOrder: number;
        createdAt: string;
    }[];
    assignments: {
        recordingId: string;
        folderId: string;
        withheld: boolean;
        releasedAt?: string | null;
    }[];
}

interface ArchivedProcessingChoices {
    folderDefaults: {
        folderId: string;
        channel: "audio" | "mail";
        profileId: string | null;
        manualOnly: boolean;
    }[];
    itemChoices: {
        itemId: string;
        view: "private" | "org";
        profileId: string | null;
        profileRevisionId: string | null;
        manualOnly: boolean;
    }[];
    pendingOrganizationPlacements: {
        itemId: string;
        folderId: string;
        requestedAt: string;
        confirmedAt: string | null;
    }[];
}

async function collectProcessingChoices(
    scope: ArchiveScope,
    executor: ArchiveExecutor,
    itemIds?: ReadonlySet<string>,
): Promise<ArchivedProcessingChoices> {
    const userId = scopeUserId(scope);
    const publishedOnly = isPublishedArchive(scope);
    const [folderDefaults, itemChoices, pendingOrganizationPlacements] =
        await Promise.all([
            executor
                .select({
                    folderId: folderDefaultProfiles.folderId,
                    channel: folderDefaultProfiles.channel,
                    profileId: folderDefaultProfiles.profileId,
                    manualOnly: folderDefaultProfiles.manualOnly,
                })
                .from(folderDefaultProfiles)
                .innerJoin(
                    recordingFolders,
                    eq(recordingFolders.id, folderDefaultProfiles.folderId),
                )
                .where(
                    and(
                        eq(recordingFolders.userId, userId),
                        publishedOnly
                            ? isNull(recordingFolders.restrictedAt)
                            : undefined,
                        publishedOnly
                            ? isNull(recordingFolders.restrictingAt)
                            : undefined,
                    ),
                ),
            executor
                .select({
                    itemId: itemProcessing.itemId,
                    view: itemProcessing.view,
                    profileId: itemProcessing.profileId,
                    profileRevisionId: itemProcessing.profileRevisionId,
                    manualOnly: itemProcessing.manualOnly,
                })
                .from(itemProcessing)
                .innerJoin(
                    chatterItems,
                    and(
                        eq(chatterItems.id, itemProcessing.itemId),
                        eq(chatterItems.userId, itemProcessing.userId),
                    ),
                )
                .where(
                    and(
                        archivedItemCondition(scope),
                        itemIds
                            ? archiveIdsCondition(
                                  itemProcessing.itemId,
                                  [...itemIds],
                                  publishedOnly,
                              )
                            : undefined,
                        eq(
                            itemProcessing.view,
                            scope.kind === "personal" ? "private" : "org",
                        ),
                        or(
                            isNotNull(itemProcessing.profileId),
                            isNotNull(itemProcessing.profileRevisionId),
                            eq(itemProcessing.manualOnly, true),
                        ),
                    ),
                ),
            scope.kind === "personal"
                ? executor
                      .select({
                          itemId: mailPendingShares.itemId,
                          folderId: mailPendingShares.folderId,
                          createdAt: mailPendingShares.createdAt,
                          confirmedAt: mailPendingShares.confirmedAt,
                      })
                      .from(mailPendingShares)
                      .innerJoin(
                          chatterItems,
                          and(
                              eq(chatterItems.id, mailPendingShares.itemId),
                              eq(chatterItems.userId, mailPendingShares.userId),
                          ),
                      )
                      .where(
                          and(
                              eq(mailPendingShares.userId, scope.userId),
                              archivedItemCondition(scope),
                          ),
                      )
                : Promise.resolve([]),
        ]);
    return {
        folderDefaults,
        itemChoices,
        pendingOrganizationPlacements: pendingOrganizationPlacements.map(
            ({ createdAt, confirmedAt, ...placement }) => ({
                ...placement,
                requestedAt: createdAt.toISOString(),
                confirmedAt: confirmedAt?.toISOString() ?? null,
            }),
        ),
    };
}

// The scope's own tree: a person's Private folders and their filing in
// them, or the Organization's tree with every shared recording filed in it
// (an assignment row keeps its owner's id, whoever's folder it is in).
async function collectFolderOrganization(
    scope: ArchiveScope,
    activeRecordingIds: Set<string>,
    executor: ArchiveExecutor,
): Promise<ArchivedFolderOrganization> {
    const userId = scopeUserId(scope);
    const publishedOnly = isPublishedArchive(scope);
    const [folderRows, assignmentRows] = await Promise.all([
        executor
            .select({
                id: recordingFolders.id,
                parentId: recordingFolders.parentId,
                name: recordingFolders.name,
                kind: recordingFolders.kind,
                sortOrder: recordingFolders.sortOrder,
                createdAt: recordingFolders.createdAt,
            })
            .from(recordingFolders)
            .where(
                and(
                    eq(recordingFolders.userId, userId),
                    publishedOnly
                        ? isNull(recordingFolders.restrictedAt)
                        : undefined,
                    publishedOnly
                        ? isNull(recordingFolders.restrictingAt)
                        : undefined,
                ),
            ),
        executor
            .select({
                recordingId: recordingFolderAssignments.itemId,
                folderId: recordingFolderAssignments.folderId,
                withheld: recordingFolderAssignments.withheld,
                releasedAt: recordingFolderAssignments.releasedAt,
            })
            .from(recordingFolderAssignments)
            .innerJoin(
                recordingFolders,
                eq(recordingFolders.id, recordingFolderAssignments.folderId),
            )
            .where(
                scope.kind === "personal"
                    ? and(
                          eq(recordingFolderAssignments.userId, userId),
                          eq(recordingFolders.userId, userId),
                      )
                    : publishedOnly
                      ? publishedArchivePlacementCondition(userId)
                      : and(
                            eq(recordingFolders.userId, userId),
                            or(
                                eq(recordingFolderAssignments.userId, userId),
                                and(
                                    eq(
                                        recordingFolderAssignments.withheld,
                                        false,
                                    ),
                                    isNull(recordingFolders.restrictedAt),
                                ),
                            ),
                        ),
            ),
    ]);

    return {
        folders: folderRows.map((row) => ({
            id: row.id,
            parentId: row.parentId,
            name: decryptText(row.name),
            kind: row.kind,
            sortOrder: row.sortOrder,
            createdAt: row.createdAt.toISOString(),
        })),
        assignments: assignmentRows
            .filter((row) => activeRecordingIds.has(row.recordingId))
            .map(({ releasedAt, ...row }) => ({
                ...row,
                ...(!publishedOnly
                    ? { releasedAt: releasedAt?.toISOString() ?? null }
                    : {}),
            })),
    };
}

interface ArchivedKnowledgeBase {
    people: {
        id: string;
        displayName: string;
        primaryEmail: string | null;
        notes: string | null;
        mergedIntoId: string | null;
        /** An Organization person the archive's own rows point at. */
        organization: boolean;
        /** Who first named it: in the Organization's archive only. */
        createdByUserId?: string | null;
        createdAt: string;
    }[];
    attributions: {
        transcriptionId: string;
        label: string;
        personId: string | null;
        source: string;
        status: string;
        confidence: number | null;
        evidenceStartMs: number | null;
        markedUnknown: boolean;
        confirmedByUserId: string | null;
    }[];
    /** "This speaker is not that person", as said by a human. */
    rejections?: {
        transcriptionId: string;
        label: string;
        personId: string;
        createdAt: string;
    }[];
    /** The overlay on the archived transcripts, whose text stays as heard. */
    corrections: {
        transcriptionId: string;
        transcriptRevision: number;
        turnIndex: number;
        charStart: number;
        charEnd: number;
        heard: string;
        kind: string;
        targetPersonId: string | null;
        targetEntityId: string | null;
        replacement: string | null;
        preTicked?: boolean;
        createdAt?: string;
    }[];
}

// The transcripts an archive carries: those of its live recordings, as
// their owners hold them.
function archivedTranscriptIds(scope: ArchiveScope, executor: ArchiveExecutor) {
    return executor
        .select({ id: transcriptions.id })
        .from(transcriptions)
        .innerJoin(
            recordings,
            and(
                eq(recordings.id, transcriptions.recordingId),
                eq(recordings.userId, transcriptions.userId),
            ),
        )
        .where(archivedRecordingCondition(scope));
}

// The corrections an archive carries. A person's: their own, and of the
// Organization's on their own transcripts only those they made -- a
// recording they shared is still theirs, a colleague's work on it is not.
// The Organization's: its own, on the shared transcripts.
function exportedCorrections(
    scope: ArchiveScope,
    executor: ArchiveExecutor,
    included?: string[],
) {
    if (scope.kind === "organization") {
        return and(
            eq(transcriptCorrections.userId, scope.orgUserId),
            included
                ? archiveIdsCondition(
                      transcriptCorrections.transcriptionId,
                      included,
                      true,
                  )
                : inArray(
                      transcriptCorrections.transcriptionId,
                      archivedTranscriptIds(scope, executor),
                  ),
        );
    }
    return or(
        eq(transcriptCorrections.userId, scope.userId),
        and(
            orgOwnedCondition(transcriptCorrections.userId),
            eq(transcriptCorrections.createdByUserId, scope.userId),
            sql`${transcriptCorrections.transcriptionId} in (select ${transcriptions.id} from ${transcriptions} where ${transcriptions.userId} = ${scope.userId})`,
        ),
    );
}

// The rows naming speakers an archive carries: a person's own, or the
// owners' rows on the shared transcripts naming nobody or the
// Organization's people (a private person never leaves with them).
function exportedSpeakerRows(
    scope: ArchiveScope,
    table: typeof transcriptSpeakers | typeof transcriptSpeakerRejections,
    executor: ArchiveExecutor,
    included?: string[],
): SQL | undefined {
    if (scope.kind === "personal") return eq(table.userId, scope.userId);
    return and(
        included
            ? archiveIdsCondition(table.transcriptionId, included, true)
            : inArray(
                  table.transcriptionId,
                  archivedTranscriptIds(scope, executor),
              ),
        included
            ? exists(
                  executor
                      .select({ id: transcriptions.id })
                      .from(transcriptions)
                      .where(
                          and(
                              eq(transcriptions.id, table.transcriptionId),
                              eq(transcriptions.userId, table.userId),
                          ),
                      ),
              )
            : undefined,
        or(
            isNull(table.personId),
            sql`${table.personId} in (select ${people.id} from ${people} where ${orgOwnedCondition(people.userId)})`,
        ),
    );
}

// The knowledge base of one scope, decrypted for the archive.
//
// `primaryEmailHash` is deliberately not exported: it is derived from the
// email with a server secret and a restore can recompute it, while carrying
// it would pin the archive to one instance's secret.
async function collectKnowledgeBase(
    scope: ArchiveScope,
    /** People the archive names elsewhere: its tasks' assignees. */
    referencedPeople: readonly string[],
    executor: ArchiveExecutor,
    included?: string[],
): Promise<ArchivedKnowledgeBase> {
    const userId = scopeUserId(scope);
    const publishedOnly = isPublishedArchive(scope);
    const personColumns = {
        id: people.id,
        displayName: people.displayName,
        primaryEmail: people.primaryEmail,
        notes: people.notes,
        mergedIntoId: people.mergedIntoId,
        createdByUserId: people.createdByUserId,
        createdAt: people.createdAt,
    };
    const [peopleRows, attributionRows, rejectionRows, correctionRows] =
        await Promise.all([
            executor
                .select(personColumns)
                .from(people)
                .where(eq(people.userId, userId)),
            executor
                .select({
                    transcriptionId: transcriptSpeakers.transcriptionId,
                    label: transcriptSpeakers.label,
                    personId: transcriptSpeakers.personId,
                    source: transcriptSpeakers.source,
                    status: transcriptSpeakers.status,
                    confidence: transcriptSpeakers.confidence,
                    evidenceStartMs: transcriptSpeakers.evidenceStartMs,
                    markedUnknown: transcriptSpeakers.markedUnknown,
                    confirmedByUserId: transcriptSpeakers.confirmedByUserId,
                })
                .from(transcriptSpeakers)
                .where(
                    exportedSpeakerRows(
                        scope,
                        transcriptSpeakers,
                        executor,
                        included,
                    ),
                ),
            publishedOnly
                ? []
                : executor
                      .select({
                          transcriptionId:
                              transcriptSpeakerRejections.transcriptionId,
                          label: transcriptSpeakerRejections.label,
                          personId: transcriptSpeakerRejections.personId,
                          createdAt: transcriptSpeakerRejections.createdAt,
                      })
                      .from(transcriptSpeakerRejections)
                      .where(
                          exportedSpeakerRows(
                              scope,
                              transcriptSpeakerRejections,
                              executor,
                          ),
                      ),
            executor
                .select({
                    transcriptionId: transcriptCorrections.transcriptionId,
                    transcriptRevision:
                        transcriptCorrections.transcriptRevision,
                    turnIndex: transcriptCorrections.turnIndex,
                    charStart: transcriptCorrections.charStart,
                    charEnd: transcriptCorrections.charEnd,
                    heard: transcriptCorrections.heard,
                    kind: transcriptCorrections.kind,
                    personId: transcriptCorrections.targetPersonId,
                    targetEntityId: transcriptCorrections.targetEntityId,
                    replacement: transcriptCorrections.replacement,
                    preTicked: transcriptCorrections.preTicked,
                    createdAt: transcriptCorrections.createdAt,
                })
                .from(transcriptCorrections)
                .where(exportedCorrections(scope, executor, included)),
        ]);

    // Organization people the archive's rows name: a restore must still
    // know who spoke and whose a task is. A person carries those the person
    // created in full and only the name of a colleague's; both with this
    // person's own notes. Anything else the rows point at stays behind.
    const own = new Set(peopleRows.map((row) => row.id));
    const sharedIds = [
        ...new Set(
            [
                ...[
                    ...attributionRows,
                    ...rejectionRows,
                    ...correctionRows,
                ].map((row) => row.personId),
                ...referencedPeople,
            ].flatMap((personId) =>
                personId && !own.has(personId) ? [personId] : [],
            ),
        ),
    ];
    const sharedRows =
        sharedIds.length > 0
            ? await executor
                  .select(personColumns)
                  .from(people)
                  .where(
                      and(
                          archiveIdsCondition(
                              people.id,
                              sharedIds,
                              publishedOnly,
                          ),
                          orgOwnedCondition(people.userId),
                      ),
                  )
            : [];
    const overlay =
        !publishedOnly && sharedRows.length > 0
            ? await executor
                  .select({
                      personId: personNotes.personId,
                      notes: personNotes.notes,
                  })
                  .from(personNotes)
                  .where(
                      and(
                          eq(personNotes.userId, userId),
                          inArray(
                              personNotes.personId,
                              sharedRows.map((row) => row.id),
                          ),
                      ),
                  )
            : [];
    const overlayByPerson = new Map(
        overlay.map((row) => [row.personId, row.notes]),
    );
    const archivedRows = [
        ...peopleRows.map((row) => ({ ...row, organization: false })),
        ...sharedRows.map((row) => ({
            ...row,
            primaryEmail:
                row.createdByUserId === userId ? row.primaryEmail : null,
            notes: overlayByPerson.get(row.id) ?? null,
            organization: true,
        })),
    ];

    // A person's other addresses, as this scope knows them: a member's
    // knowledge that an address is an Organization person's stays theirs.
    const emailRows =
        !publishedOnly && archivedRows.length > 0
            ? await executor
                  .select({
                      personId: personEmails.personId,
                      email: personEmails.email,
                  })
                  .from(personEmails)
                  .where(
                      and(
                          eq(personEmails.userId, userId),
                          inArray(
                              personEmails.personId,
                              archivedRows.map((row) => row.id),
                          ),
                      ),
                  )
            : [];
    const emailsOf = new Map<string, string[]>();
    for (const row of emailRows) {
        emailsOf.set(row.personId, [
            ...(emailsOf.get(row.personId) ?? []),
            decryptText(row.email),
        ]);
    }

    return {
        people: archivedRows.map((row) => ({
            id: row.id,
            displayName: decryptText(row.displayName),
            primaryEmail: row.primaryEmail
                ? decryptText(row.primaryEmail)
                : null,
            ...(emailsOf.has(row.id) ? { emails: emailsOf.get(row.id) } : {}),
            notes: !publishedOnly && row.notes ? decryptText(row.notes) : null,
            mergedIntoId: row.mergedIntoId,
            organization: scope.kind === "organization" || row.organization,
            ...(scope.kind === "organization" && !publishedOnly
                ? { createdByUserId: row.createdByUserId }
                : {}),
            createdAt: row.createdAt.toISOString(),
        })),
        // Who confirmed a speaker is said only when it was this person.
        attributions:
            scope.kind === "personal"
                ? attributionRows.map((row) => ({
                      ...row,
                      confirmedByUserId:
                          row.confirmedByUserId === userId ? userId : null,
                  }))
                : attributionRows,
        ...(!publishedOnly
            ? {
                  rejections: rejectionRows.map((row) => ({
                      ...row,
                      createdAt: row.createdAt.toISOString(),
                  })),
              }
            : {}),
        corrections: correctionRows.map(
            ({ personId, preTicked, createdAt, ...row }) => ({
                ...row,
                targetPersonId: personId,
                heard: decryptText(row.heard),
                replacement: row.replacement
                    ? decryptText(row.replacement)
                    : null,
                ...(!publishedOnly
                    ? { preTicked, createdAt: createdAt.toISOString() }
                    : {}),
            }),
        ),
    };
}

interface ArchivedVocabulary {
    entityTypes: {
        key: string;
        label: string;
        adoptedAsKey: string | null;
        createdAt: string;
    }[];
    relationTypes: {
        key: string;
        label: string;
        subjectTypes: string[];
        objectTypes: string[];
        objectKind: string;
        cardinality: string;
        adoptedAsKey: string | null;
        createdAt: string;
    }[];
    suggestedPhrases: { phrase: string; status: string; count?: number }[];
}

// The user's private vocabulary, decrypted. The entity types it relates are
// core keys, the user's own, or the Organization's, whose keys stay stable.
async function collectVocabulary(
    userId: string,
    executor: ArchiveExecutor,
    publishedOnly: boolean,
): Promise<ArchivedVocabulary> {
    const [entityRows, relationRows, suggestedPhrases] = await Promise.all([
        executor
            .select({
                key: knowledgeEntityTypes.key,
                label: knowledgeEntityTypes.label,
                adoptedAsKey: knowledgeEntityTypes.adoptedAsKey,
                createdAt: knowledgeEntityTypes.createdAt,
            })
            .from(knowledgeEntityTypes)
            .where(eq(knowledgeEntityTypes.userId, userId)),
        executor
            .select({
                key: knowledgeRelationTypes.key,
                label: knowledgeRelationTypes.label,
                subjectTypes: knowledgeRelationTypes.subjectTypes,
                objectTypes: knowledgeRelationTypes.objectTypes,
                objectKind: knowledgeRelationTypes.objectKind,
                cardinality: knowledgeRelationTypes.cardinality,
                adoptedAsKey: knowledgeRelationTypes.adoptedAsKey,
                createdAt: knowledgeRelationTypes.createdAt,
            })
            .from(knowledgeRelationTypes)
            .where(eq(knowledgeRelationTypes.userId, userId)),
        publishedOnly
            ? readVocabularyProposalInbox(executor).then((rows) =>
                  rows.map(({ phrase, count, status }) => ({
                      phrase,
                      count,
                      status,
                  })),
              )
            : executor
                  .select({
                      phrase: knowledgeVocabularyProposals.phrase,
                      status: knowledgeVocabularyProposals.status,
                  })
                  .from(knowledgeVocabularyProposalVotes)
                  .innerJoin(
                      knowledgeVocabularyProposals,
                      eq(
                          knowledgeVocabularyProposals.id,
                          knowledgeVocabularyProposalVotes.proposalId,
                      ),
                  )
                  .where(eq(knowledgeVocabularyProposalVotes.userId, userId))
                  .then((rows) =>
                      rows.map((row) => ({
                          phrase: decryptText(row.phrase),
                          status: row.status,
                      })),
                  ),
    ]);
    return {
        entityTypes: entityRows.map((row) => ({
            ...row,
            label: decryptText(row.label),
            createdAt: row.createdAt.toISOString(),
        })),
        relationTypes: relationRows.map((row) => ({
            ...row,
            label: decryptText(row.label),
            createdAt: row.createdAt.toISOString(),
        })),
        suggestedPhrases,
    };
}

interface ArchivedEntities {
    entities: {
        id: string;
        typeKey: string;
        name: string;
        description: string | null;
        mergedIntoId: string | null;
        /** An Organization entity the archive's knowledge points at. */
        organization: boolean;
        /** Who first named it: in the Organization's archive only. */
        createdByUserId?: string | null;
        createdAt: string;
    }[];
    aliases: {
        personId: string | null;
        entityId: string | null;
        kind: string;
        text: string;
        language: string | null;
        provider: string | null;
        createdAt: string;
    }[];
    /** The user's private notes on Organization entities. */
    notes: { entityId: string; notes: string }[];
    /** Organization people the aliases name, when `people.json` has none. */
    people: { id: string; displayName: string; mergedIntoId: string | null }[];
}

// The names a person taught: their own, and those of the Organization's
// they taught before sharing. The Organization's: its own.
function exportedAliases(scope: ArchiveScope) {
    if (scope.kind === "organization") {
        return eq(knowledgeAliases.userId, scope.orgUserId);
    }
    return or(
        eq(knowledgeAliases.userId, scope.userId),
        and(
            orgOwnedCondition(knowledgeAliases.userId),
            eq(knowledgeAliases.createdByUserId, scope.userId),
        ),
    );
}

async function collectEntities(
    scope: ArchiveScope,
    archivedPeople: ReadonlySet<string>,
    executor: ArchiveExecutor,
    included?: string[],
): Promise<ArchivedEntities> {
    const userId = scopeUserId(scope);
    const entityColumns = {
        id: knowledgeEntities.id,
        typeKey: knowledgeEntities.typeKey,
        name: knowledgeEntities.name,
        description: knowledgeEntities.description,
        mergedIntoId: knowledgeEntities.mergedIntoId,
        createdByUserId: knowledgeEntities.createdByUserId,
        createdAt: knowledgeEntities.createdAt,
    };
    const [ownRows, aliasRows, noteRows, correctionRows] = await Promise.all([
        executor
            .select(entityColumns)
            .from(knowledgeEntities)
            .where(eq(knowledgeEntities.userId, userId)),
        executor
            .select({
                personId: knowledgeAliases.personId,
                entityId: knowledgeAliases.entityId,
                kind: knowledgeAliases.kind,
                text: knowledgeAliases.text,
                language: knowledgeAliases.language,
                provider: knowledgeAliases.provider,
                createdAt: knowledgeAliases.createdAt,
            })
            .from(knowledgeAliases)
            .where(exportedAliases(scope)),
        isPublishedArchive(scope)
            ? []
            : executor
                  .select({
                      entityId: knowledgeEntityNotes.entityId,
                      notes: knowledgeEntityNotes.notes,
                  })
                  .from(knowledgeEntityNotes)
                  .where(eq(knowledgeEntityNotes.userId, userId)),
        executor
            .select({ entityId: transcriptCorrections.targetEntityId })
            .from(transcriptCorrections)
            .where(
                and(
                    exportedCorrections(scope, executor, included),
                    isNotNull(transcriptCorrections.targetEntityId),
                ),
            ),
    ]);

    const own = new Set(ownRows.map((row) => row.id));
    const referencedIds = [
        ...new Set(
            [...aliasRows, ...noteRows, ...correctionRows].flatMap((row) =>
                row.entityId && !own.has(row.entityId) ? [row.entityId] : [],
            ),
        ),
    ];
    const referencedRows =
        referencedIds.length > 0
            ? await executor
                  .select(entityColumns)
                  .from(knowledgeEntities)
                  .where(
                      and(
                          archiveIdsCondition(
                              knowledgeEntities.id,
                              referencedIds,
                              isPublishedArchive(scope),
                          ),
                          orgOwnedCondition(knowledgeEntities.userId),
                      ),
                  )
            : [];
    const personIds = [
        ...new Set(
            aliasRows.flatMap((row) =>
                row.personId && !archivedPeople.has(row.personId)
                    ? [row.personId]
                    : [],
            ),
        ),
    ];
    const personRows =
        personIds.length > 0
            ? await executor
                  .select({
                      id: people.id,
                      displayName: people.displayName,
                      mergedIntoId: people.mergedIntoId,
                  })
                  .from(people)
                  .where(
                      and(
                          archiveIdsCondition(
                              people.id,
                              personIds,
                              isPublishedArchive(scope),
                          ),
                          orgOwnedCondition(people.userId),
                      ),
                  )
            : [];

    // A person's archive describes an Organization entity only when the
    // person created it; a colleague's goes by its name alone.
    const describes = (row: (typeof ownRows)[number], organization: boolean) =>
        scope.kind === "organization" ||
        !organization ||
        row.createdByUserId === userId;
    const archived = (
        row: (typeof ownRows)[number],
        organization: boolean,
    ) => ({
        id: row.id,
        typeKey: row.typeKey,
        name: decryptText(row.name),
        description:
            row.description && describes(row, organization)
                ? decryptText(row.description)
                : null,
        mergedIntoId: row.mergedIntoId,
        organization: scope.kind === "organization" || organization,
        ...(scope.kind === "organization" && !isPublishedArchive(scope)
            ? { createdByUserId: row.createdByUserId }
            : {}),
        createdAt: row.createdAt.toISOString(),
    });
    return {
        entities: [
            ...ownRows.map((row) => archived(row, false)),
            ...referencedRows.map((row) => archived(row, true)),
        ],
        aliases: aliasRows.map((row) => ({
            ...row,
            text: decryptText(row.text),
            createdAt: row.createdAt.toISOString(),
        })),
        notes: noteRows.map((row) => ({
            entityId: row.entityId,
            notes: decryptText(row.notes),
        })),
        people: personRows.map((row) => ({
            ...row,
            displayName: decryptText(row.displayName),
        })),
    };
}

interface ArchivedLearn {
    runs: {
        id: string;
        recordingId: string;
        transcriptionId: string | null;
        view: string;
        actorUserId: string | null;
        payerUserId: string | null;
        trigger: string;
        status: string;
        path: string | null;
        provider: string | null;
        model: string | null;
        transcriptRevision: number;
        profileRevisionId: string | null;
        builtinPromptsVersion: string | null;
        inputs: Record<string, unknown> | null;
        stats: Record<string, number> | null;
        errorCode: string | null;
        createdAt: string;
        startedAt: string | null;
        finishedAt: string | null;
        updatedAt: string;
    }[];
    items: {
        runId: string;
        kind: string;
        preTicked: boolean;
        decision: string | null;
        outcome: string | null;
        choice: unknown;
        version: number;
        dependsOnLabel: string | null;
        payload: unknown;
    }[];
}

// The runs proposing knowledge in the user's own scope: on their private
// recordings. The Organization's runs on a recording they shared are the
// Organization's, and go when it is withdrawn.
async function collectLearn(userId: string): Promise<ArchivedLearn> {
    const runs = await db
        .select({
            id: learnRuns.id,
            recordingId: learnRuns.itemId,
            transcriptionId: learnRuns.transcriptionId,
            view: learnRuns.view,
            actorUserId: learnRuns.actorUserId,
            payerUserId: learnRuns.payerUserId,
            trigger: learnRuns.trigger,
            status: learnRuns.status,
            path: learnRuns.path,
            provider: learnRuns.provider,
            model: learnRuns.model,
            transcriptRevision: learnRuns.transcriptRevision,
            profileRevisionId: learnRuns.profileRevisionId,
            builtinPromptsVersion: learnRuns.builtinPromptsVersion,
            inputs: learnRuns.inputs,
            stats: learnRuns.stats,
            errorCode: learnRuns.errorCode,
            createdAt: learnRuns.createdAt,
            startedAt: learnRuns.startedAt,
            finishedAt: learnRuns.finishedAt,
            updatedAt: learnRuns.updatedAt,
        })
        .from(learnRuns)
        .where(eq(learnRuns.scopeUserId, userId));
    const items =
        runs.length > 0
            ? await db
                  .select({
                      runId: learnReviewItems.runId,
                      kind: learnReviewItems.kind,
                      preTicked: learnReviewItems.preTicked,
                      decision: learnReviewItems.decision,
                      outcome: learnReviewItems.outcome,
                      choice: learnReviewItems.choice,
                      version: learnReviewItems.version,
                      dependsOnLabel: learnReviewItems.dependsOnLabel,
                      payload: learnReviewItems.payload,
                  })
                  .from(learnReviewItems)
                  .where(
                      inArray(
                          learnReviewItems.runId,
                          runs.map((run) => run.id),
                      ),
                  )
            : [];
    return {
        runs: runs.map((run) => ({
            ...run,
            createdAt: run.createdAt.toISOString(),
            startedAt: run.startedAt?.toISOString() ?? null,
            finishedAt: run.finishedAt?.toISOString() ?? null,
            updatedAt: run.updatedAt.toISOString(),
        })),
        items: await filterArchivedSpeakerCandidates(
            userId,
            runs,
            items.map((item) => ({
                ...item,
                payload: decryptJsonField(item.payload),
                choice: item.choice ? decryptJsonField(item.choice) : null,
            })),
        ),
    };
}

interface ArchivedProfiles {
    profiles: {
        id: string;
        scope: "personal" | "organization";
        channel: "audio" | "mail";
        name: string;
        description: string | null;
        isDefault: boolean;
        currentRevisionId?: string | null;
        version: number;
        createdBy?: string | null;
        updatedBy?: string | null;
        createdAt?: string;
        updatedAt: string;
        archivedAt: string | null;
        deletedAt?: string | null;
    }[];
    revisions: {
        id: string;
        profileId: string;
        settings: unknown;
        createdBy?: string | null;
        createdAt?: string;
    }[];
    externalProfileIds: string[];
    /** Revisions referenced by runs but owned by another archive scope. */
    externalRevisionIds: string[];
}

async function collectProfiles(
    scope: ArchiveScope,
    referenced: {
        profileIds: ReadonlySet<string>;
        revisionIds: ReadonlySet<string>;
    },
    panelRevisionIds: ReadonlySet<string>,
    executor: ArchiveExecutor,
): Promise<ArchivedProfiles> {
    const publishedOnly = isPublishedArchive(scope);
    const allRevisions = scope.kind === "organization" && !publishedOnly;
    const profileCondition = and(
        archivedProfileCondition(scope),
        publishedOnly ? isNull(processingProfiles.deletedAt) : undefined,
    );
    const profileRows = await executor
        .select({
            id: processingProfiles.id,
            scope: processingProfiles.scope,
            channel: processingProfiles.channel,
            name: processingProfiles.name,
            description: processingProfiles.description,
            isDefault: processingProfiles.isDefault,
            currentRevisionId: processingProfiles.currentRevisionId,
            version: processingProfiles.version,
            createdBy: processingProfiles.createdBy,
            updatedBy: processingProfiles.updatedBy,
            createdAt: processingProfiles.createdAt,
            updatedAt: processingProfiles.updatedAt,
            archivedAt: processingProfiles.archivedAt,
            deletedAt: processingProfiles.deletedAt,
        })
        .from(processingProfiles)
        .where(profileCondition);
    const revisionIds = [
        ...new Set([
            ...referenced.revisionIds,
            ...panelRevisionIds,
            ...profileRows.flatMap((profile) =>
                profile.currentRevisionId &&
                (!publishedOnly || profile.archivedAt === null)
                    ? [profile.currentRevisionId]
                    : [],
            ),
        ]),
    ];
    const revisionRows =
        allRevisions || revisionIds.length > 0
            ? await executor
                  .select({
                      id: processingProfileRevisions.id,
                      profileId: processingProfileRevisions.profileId,
                      channel: processingProfiles.channel,
                      currentRevisionId: processingProfiles.currentRevisionId,
                      archivedAt: processingProfiles.archivedAt,
                      settings: processingProfileRevisions.settings,
                      createdBy: processingProfileRevisions.createdBy,
                      createdAt: processingProfileRevisions.createdAt,
                  })
                  .from(processingProfileRevisions)
                  .innerJoin(
                      processingProfiles,
                      eq(
                          processingProfiles.id,
                          processingProfileRevisions.profileId,
                      ),
                  )
                  .where(
                      and(
                          profileCondition,
                          allRevisions
                              ? undefined
                              : or(
                                    archiveIdsCondition(
                                        processingProfileRevisions.id,
                                        revisionIds,
                                        publishedOnly,
                                    ),
                                    publishedOnly
                                        ? undefined
                                        : isNotNull(
                                              processingProfiles.deletedAt,
                                          ),
                                ),
                      ),
                  )
            : [];
    const archivedRevisionIds = new Set(
        revisionRows.map((revision) => revision.id),
    );
    return {
        profiles: profileRows.map(
            ({
                createdBy,
                updatedBy,
                currentRevisionId,
                createdAt,
                deletedAt,
                ...profile
            }) => ({
                ...profile,
                ...(!publishedOnly ? { createdBy, updatedBy } : {}),
                ...(!publishedOnly || profile.archivedAt === null
                    ? {
                          currentRevisionId,
                          createdAt: createdAt.toISOString(),
                          deletedAt: deletedAt?.toISOString() ?? null,
                      }
                    : {}),
                name: decryptText(profile.name),
                description: profile.description
                    ? decryptText(profile.description)
                    : null,
                updatedAt: profile.updatedAt.toISOString(),
                archivedAt: profile.archivedAt?.toISOString() ?? null,
            }),
        ),
        revisions: revisionRows.map(
            ({
                id,
                profileId,
                channel,
                currentRevisionId,
                archivedAt,
                settings,
                createdAt,
                createdBy,
            }) => {
                if (!publishedOnly) {
                    return {
                        id,
                        profileId,
                        settings: JSON.parse(decryptText(settings)) as unknown,
                        createdBy,
                        createdAt: createdAt.toISOString(),
                    };
                }
                const fullSettings =
                    archivedAt === null && id === currentRevisionId;
                if (!fullSettings && !panelRevisionIds.has(id)) {
                    return { id, profileId, settings: null };
                }
                let readable: unknown = null;
                try {
                    const parsed = parseProfileSettings(
                        channel,
                        JSON.parse(decryptText(settings)),
                    );
                    readable = fullSettings
                        ? parsed
                        : {
                              automatic:
                                  processingProfilePanelAutomation(parsed),
                          };
                } catch (error) {
                    if (!(error instanceof ZodError)) throw error;
                }
                return {
                    id,
                    profileId,
                    settings: readable,
                    ...(fullSettings
                        ? { createdAt: createdAt.toISOString() }
                        : {}),
                };
            },
        ),
        externalProfileIds: publishedOnly
            ? []
            : [...referenced.profileIds]
                  .filter(
                      (id) => !profileRows.some((profile) => profile.id === id),
                  )
                  .sort(),
        externalRevisionIds: publishedOnly
            ? []
            : [...referenced.revisionIds]
                  .filter((id) => !archivedRevisionIds.has(id))
                  .sort(),
    };
}

interface ArchivedFacts {
    facts: {
        id: string;
        subjectPersonId: string | null;
        subjectEntityId: string | null;
        relationKey: string;
        objectPersonId: string | null;
        objectEntityId: string | null;
        objectLiteral: string | null;
        origin: string;
        replacedByFactId: string | null;
        createdAt: string;
    }[];
    evidence: {
        factId: string;
        transcriptionId: string | null;
        recordingId: string;
        transcriptRevision: number;
        startMs: number | null;
        endMs: number | null;
        segmentIndex: number | null;
        charStart: number | null;
        charEnd: number | null;
        speakerLabel: string | null;
        dependsOnSpeaker?: boolean;
        /** In a mail: "quoted" (an earlier writer's words) or "unverified". */
        provenance: string | null;
        quote: string;
        status: string;
        confirmedAt?: string;
    }[];
    /** Organization people and entities the facts name, not archived elsewhere. */
    people: { id: string; displayName: string; mergedIntoId: string | null }[];
    entities: {
        id: string;
        typeKey: string;
        name: string;
        mergedIntoId: string | null;
    }[];
}

async function collectFacts(
    userId: string,
    archived: { people: ReadonlySet<string>; entities: ReadonlySet<string> },
    executor: ArchiveExecutor,
    itemIds?: readonly string[],
): Promise<ArchivedFacts> {
    const [storedFacts, evidenceRows] = await Promise.all([
        executor
            .select({
                id: knowledgeFacts.id,
                subjectPersonId: knowledgeFacts.subjectPersonId,
                subjectEntityId: knowledgeFacts.subjectEntityId,
                relationKey: knowledgeFacts.relationKey,
                objectPersonId: knowledgeFacts.objectPersonId,
                objectEntityId: knowledgeFacts.objectEntityId,
                objectLiteral: knowledgeFacts.objectLiteral,
                origin: knowledgeFacts.origin,
                replacedByFactId: knowledgeFacts.replacedByFactId,
                createdAt: knowledgeFacts.createdAt,
            })
            .from(knowledgeFacts)
            .where(eq(knowledgeFacts.userId, userId)),
        executor
            .select({
                factId: knowledgeFactEvidence.factId,
                transcriptionId: knowledgeFactEvidence.transcriptionId,
                recordingId: knowledgeFactEvidence.itemId,
                transcriptRevision: knowledgeFactEvidence.transcriptRevision,
                startMs: knowledgeFactEvidence.startMs,
                endMs: knowledgeFactEvidence.endMs,
                segmentIndex: knowledgeFactEvidence.segmentIndex,
                charStart: knowledgeFactEvidence.charStart,
                charEnd: knowledgeFactEvidence.charEnd,
                speakerLabel: knowledgeFactEvidence.speakerLabel,
                dependsOnSpeaker: knowledgeFactEvidence.dependsOnSpeaker,
                provenance: knowledgeFactEvidence.provenance,
                quote: knowledgeFactEvidence.quote,
                status: knowledgeFactEvidence.status,
                confirmedAt: knowledgeFactEvidence.confirmedAt,
            })
            .from(knowledgeFactEvidence)
            .where(
                and(
                    eq(knowledgeFactEvidence.userId, userId),
                    itemIds
                        ? eq(knowledgeFactEvidence.status, "supported")
                        : undefined,
                    itemIds
                        ? archiveIdsCondition(
                              knowledgeFactEvidence.itemId,
                              itemIds,
                              true,
                          )
                        : undefined,
                ),
            ),
    ]);
    const supportedFacts = new Set(evidenceRows.map((row) => row.factId));
    const factRows = itemIds
        ? storedFacts.filter(
              (row) =>
                  row.replacedByFactId === null &&
                  (row.origin === "manual" || supportedFacts.has(row.id)),
          )
        : storedFacts;
    const factIds = new Set(factRows.map((row) => row.id));
    const missing = (ids: (string | null)[], have: ReadonlySet<string>) => [
        ...new Set(ids.filter((id): id is string => !!id && !have.has(id))),
    ];
    const personIds = missing(
        factRows.flatMap((row) => [row.subjectPersonId, row.objectPersonId]),
        archived.people,
    );
    const entityIds = missing(
        factRows.flatMap((row) => [row.subjectEntityId, row.objectEntityId]),
        archived.entities,
    );
    const personRows =
        personIds.length > 0
            ? await executor
                  .select({
                      id: people.id,
                      displayName: people.displayName,
                      mergedIntoId: people.mergedIntoId,
                  })
                  .from(people)
                  .where(
                      and(
                          archiveIdsCondition(
                              people.id,
                              personIds,
                              itemIds !== undefined,
                          ),
                          orgOwnedCondition(people.userId),
                      ),
                  )
            : [];
    const entityRows =
        entityIds.length > 0
            ? await executor
                  .select({
                      id: knowledgeEntities.id,
                      typeKey: knowledgeEntities.typeKey,
                      name: knowledgeEntities.name,
                      mergedIntoId: knowledgeEntities.mergedIntoId,
                  })
                  .from(knowledgeEntities)
                  .where(
                      and(
                          archiveIdsCondition(
                              knowledgeEntities.id,
                              entityIds,
                              itemIds !== undefined,
                          ),
                          orgOwnedCondition(knowledgeEntities.userId),
                      ),
                  )
            : [];
    return {
        facts: factRows.map((row) => ({
            ...row,
            objectLiteral: row.objectLiteral
                ? decryptText(row.objectLiteral)
                : null,
            createdAt: row.createdAt.toISOString(),
        })),
        evidence: evidenceRows
            .filter((row) => !itemIds || factIds.has(row.factId))
            .map(({ dependsOnSpeaker, confirmedAt, ...row }) => ({
                ...row,
                quote: decryptText(row.quote),
                ...(!itemIds
                    ? {
                          dependsOnSpeaker,
                          confirmedAt: confirmedAt.toISOString(),
                      }
                    : {}),
            })),
        people: personRows.map((row) => ({
            ...row,
            displayName: decryptText(row.displayName),
        })),
        entities: entityRows.map((row) => ({
            ...row,
            name: decryptText(row.name),
        })),
    };
}
