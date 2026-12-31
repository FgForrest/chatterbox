import { createHash } from "node:crypto";
import { and, eq, isNull, ne, notInArray, or } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/db";
import { insertAudioItem, recordingItemJoin } from "@/db/items";
import { purgeMeetSourceInTx } from "@/db/queries/meet-roster-lifecycle";
import {
    aiEnhancements,
    chatterItems,
    plaudConnections,
    recordings,
    transcriptions,
    userSettings,
    users,
} from "@/db/schema";
import { generateIngestWaveform } from "@/lib/audio/ingest-waveform";
import { sniffAudio } from "@/lib/audio/sniff";
import { userCuratesOrganizationNow } from "@/lib/authz/curator";
import { encryptText } from "@/lib/encryption/fields";
import { env } from "@/lib/env";
import {
    AppError,
    describeErrorForLog,
    ErrorCode,
    mapErrorToAppError,
} from "@/lib/errors";
import { notifyLibraryChanged } from "@/lib/events/personal";
import { exportRecordingSidecarsIfEnabled } from "@/lib/export/document-sidecars";
import { type AppLocale, normalizeLocale } from "@/lib/i18n/config";
import { audioReplacedInTx } from "@/lib/knowledge/transcript-rewrite";
import { sendNewRecordingBarkNotification } from "@/lib/notifications/bark";
import { sendNewRecordingEmail } from "@/lib/notifications/email";
import { requestArrivalInTx } from "@/lib/pipeline/arrival";
import { PlaudTokenRejection } from "@/lib/plaud/client";
import { createPlaudClient } from "@/lib/plaud/client-factory";
import {
    findInlineContent,
    isReady,
    parseSummary,
    parseTranscript,
    segmentsToTurns,
    selectContentItems,
} from "@/lib/plaud/content";
import { markPlaudConnectionInvalidated } from "@/lib/plaud/persist-connection";
import {
    clearSyncStall,
    recordSyncFailure,
    SYNC_STALLED,
} from "@/lib/plaud/sync-status";
import { buildRecordingStagingPath } from "@/lib/recordings/filename";
import { importedDetectedLanguage } from "@/lib/recordings/language";
import { enqueueStorageReconciliationJob } from "@/lib/recordings/storage-reconciliation-job";
import { notifyItemChanged } from "@/lib/sharing/notify";
import { createMediaStorage } from "@/lib/storage/factory";
import type { StorageProvider } from "@/lib/storage/types";
import {
    upsertEnhancement,
    upsertTranscription,
} from "@/lib/transcription/persist";
import { emitEvent } from "@/lib/webhooks/emit";
import type { PlaudRecording } from "@/types/plaud";

const SYNC_CONFIG = {
    PAGE_SIZE: 50,
    BATCH_CONCURRENCY: 5,
    MAX_PAGES: 400,
    /** How deep to look for recordings that lack Plaud's own content. */
    CONTENT_GAP_PAGES: 20,
    /** One run stores or imports at most about this many recordings. */
    MAX_STORED_PER_RUN: 1000,
    /** One run tries at most about this many recordings that fail. */
    MAX_FAILED_PER_RUN: 200,
    /** The whole list is read again after this long. */
    WHOLE_LIST_INTERVAL_MS: 24 * 60 * 60_000,
} as const;

/**
 * Recordings that failed in a run cut short by its failures, per user. The next
 * run leaves them out, so that it gets further. Only an aid: a restart tries
 * them all again.
 */
const failedInCutRun = new Map<string, Set<string>>();

interface SyncResult {
    newRecordings: number;
    updatedRecordings: number;
    errors: string[];
    /**
     * Set when sync ended at one of the expected-state early returns
     * (no connection yet, suspended) rather than an operational failure.
     * `errors` still carries the user-facing message for the client, but
     * these aren't bugs -- the callers use this not to report them.
     */
    skipped?: "no_connection" | "suspended";
    /** True when this call coalesced into an already-running in-process sync. */
    inProgress?: boolean;
    /**
     * True when Plaud rejected the stored token (HTTP 401) during this sync,
     * so the user must reconnect. Surfaced to the client so the dashboard can
     * show a reconnect banner.
     */
    needsReconnect?: boolean;
    errorCode?: ErrorCode;
}

// Above the 15 minutes after which S3 storage gives up a silent upload.
const STALL_LIMIT_MS = 20 * 60_000;
const STALL_CHECK_MS = 60_000;

/** What a running sync is doing, so that one that stops can be named. */
class SyncProgress {
    readonly startedAt = Date.now();
    private lastActivityAt = this.startedAt;
    private readonly steps = new Map<string, string>();
    stalled = false;
    /** Known once the run has read the connection. */
    connectionId?: string;

    /** Record the step `key` (a recording, or the run itself) is at. */
    step(key: string, name: string): void {
        this.active();
        this.steps.set(key, name);
    }

    /** The current step is still moving. */
    active(): void {
        this.lastActivityAt = Date.now();
    }

    done(key: string): void {
        this.active();
        this.steps.delete(key);
    }

    idleMs(): number {
        return Date.now() - this.lastActivityAt;
    }

    describe(): string {
        const steps = [...new Set(this.steps.values())].join(",");
        return `since=${new Date(this.startedAt).toISOString()} idle=${Math.round(this.idleMs() / 1000)}s steps=${steps}`;
    }
}

// Per-user in-flight dedup within one process. Cross-process correctness
// is enforced by `enforcePlaudSyncRateLimit` at the route boundary.
const inFlightSyncs = new Map<
    string,
    { progress: SyncProgress; result: Promise<SyncResult> }
>();

interface SyncContext {
    userId: string;
    progress: SyncProgress;
    /** Master opt-in: import Plaud's native transcript/summary on sync (#204). */
    importPlaudContent: boolean;
    emailNotifications: boolean;
    barkNotifications: boolean;
    notificationEmail: string | null;
    locale: AppLocale | null;
    barkPushUrl: string | null;
}

/** A freshly-synced recording that Plaud may hold transcript/summary content
 * for. Collected during the sync loop and drained by the import pass. */
interface ImportCandidate {
    recordingId: string;
    plaudFileId: string;
    isTrans: boolean;
    isSummary: boolean;
    /** Recording length in milliseconds, per `PlaudRecording.duration`. */
    durationMs: number;
    transcriptSuppressed: boolean;
    summarySuppressed: boolean;
    /** The audio Plaud listed with it, which its transcript is made from. */
    audioMd5: string | null;
}

async function storagePathHeldByOtherRecording(
    userId: string,
    storagePath: string,
    exceptRecordingId: string,
): Promise<boolean> {
    const [other] = await db
        .select({ id: recordings.id })
        .from(recordings)
        .where(
            and(
                eq(recordings.userId, userId),
                eq(recordings.storagePath, storagePath),
                ne(recordings.id, exceptRecordingId),
            ),
        )
        .limit(1);
    return Boolean(other);
}

async function resolveStorageKey(
    userId: string,
    existingRecording: { id: string; storagePath: string | null } | undefined,
    fileExtension: string,
    recordingId: string,
): Promise<string> {
    if (existingRecording?.storagePath) {
        const shared = await storagePathHeldByOtherRecording(
            userId,
            existingRecording.storagePath,
            existingRecording.id,
        );
        if (!shared) return existingRecording.storagePath;
    }
    return buildRecordingStagingPath(userId, recordingId, fileExtension);
}

async function queueStorageReconciliation(
    userId: string,
    recordingId: string,
): Promise<void> {
    try {
        await enqueueStorageReconciliationJob({ userId, recordingId });
    } catch (error) {
        console.error(
            `Could not queue storage filename reconciliation for recording ${recordingId}:`,
            error,
        );
    }
}

/** When Plaud last changed a recording, by the time its list is sorted by. */
function editedAt(recording: PlaudRecording): number {
    return recording.source === "v4"
        ? recording.edit_time
        : recording.version_ms;
}

/**
 * The database refused the data (SQLSTATE class 22, 23 or 42). After any other
 * error, such as a lost connection, the write may have been committed.
 */
function isRefusedByDatabase(error: unknown): boolean {
    const { code, cause } = error as {
        code?: unknown;
        cause?: { code?: unknown };
    };
    return [code, cause?.code].some(
        (value) =>
            typeof value === "string" && /^(22|23|42)[0-9A-Z]{3}$/.test(value),
    );
}

/** Delete the audio of a new recording that got no row. Never throws. */
async function discardUnusedAudio(
    storage: StorageProvider,
    recordingId: string,
    storageKey: string,
): Promise<void> {
    try {
        await storage.deleteFile(storageKey);
    } catch {
        console.error(
            `[sync] Could not clean up the audio of recording ${recordingId}`,
        );
    }
}

/**
 * Build an import candidate for a freshly-synced recording, or `undefined`
 * when there's nothing to import — the recording is trashed, or Plaud reports
 * neither a transcript (`is_trans`) nor a summary (`is_summary`).
 */
function buildImportCandidate(
    recordingId: string,
    plaudRecording: PlaudRecording,
    suppression?: {
        contentReapedAt: Date | null;
        summaryReapedAt: Date | null;
    },
): ImportCandidate | undefined {
    if (plaudRecording.is_trash) return undefined;
    if (!plaudRecording.is_trans && !plaudRecording.is_summary) {
        return undefined;
    }
    return {
        recordingId,
        plaudFileId: plaudRecording.id,
        isTrans: plaudRecording.is_trans,
        isSummary: plaudRecording.is_summary,
        durationMs: plaudRecording.duration,
        transcriptSuppressed: suppression?.contentReapedAt != null,
        summarySuppressed: suppression?.summaryReapedAt != null,
        audioMd5: plaudRecording.file_md5 ?? null,
    };
}

async function loadPlaudContentGaps(
    { userId }: Pick<SyncContext, "userId">,
    recordingId: string,
    flags: {
        isTrans: boolean;
        isSummary: boolean;
        transcriptSuppressed?: boolean;
        summarySuppressed?: boolean;
    },
): Promise<{
    needsTranscript: boolean;
    needsSummary: boolean;
    hasPlaudTranscript: boolean;
}> {
    let needsTranscript = false;
    let hasPlaudTranscript = false;
    if (flags.isTrans && !flags.transcriptSuppressed) {
        const [existing] = await db
            .select({ id: transcriptions.id })
            .from(transcriptions)
            .where(
                and(
                    eq(transcriptions.recordingId, recordingId),
                    eq(transcriptions.userId, userId),
                    eq(transcriptions.source, "plaud"),
                ),
            )
            .limit(1);
        if (existing) hasPlaudTranscript = true;
        else needsTranscript = true;
    }

    let needsSummary = false;
    if (flags.isSummary && !flags.summarySuppressed) {
        const [existing] = await db
            .select({ id: aiEnhancements.id })
            .from(aiEnhancements)
            .where(
                and(
                    eq(aiEnhancements.itemId, recordingId),
                    eq(aiEnhancements.userId, userId),
                    eq(aiEnhancements.source, "plaud"),
                ),
            )
            .limit(1);
        if (!existing) needsSummary = true;
    }

    return { needsTranscript, needsSummary, hasPlaudTranscript };
}

async function hasUnseenPlaudContentGaps(
    userId: string,
    seenRecordingIds: Set<string>,
): Promise<boolean> {
    const conditions = [
        eq(recordings.userId, userId),
        isNull(recordings.deletedAt),
        isNull(recordings.cutAt),
        ne(recordings.deviceSn, "local"),
        or(
            and(
                isNull(transcriptions.id),
                isNull(chatterItems.contentReapedAt),
            ),
            and(
                isNull(aiEnhancements.id),
                isNull(chatterItems.summaryReapedAt),
            ),
        ),
    ];
    if (seenRecordingIds.size > 0) {
        conditions.push(notInArray(recordings.id, [...seenRecordingIds]));
    }

    const [row] = await db
        .select({ id: recordings.id })
        .from(recordings)
        .innerJoin(chatterItems, recordingItemJoin)
        .leftJoin(
            transcriptions,
            and(
                eq(transcriptions.recordingId, recordings.id),
                eq(transcriptions.userId, userId),
                eq(transcriptions.source, "plaud"),
            ),
        )
        .leftJoin(
            aiEnhancements,
            and(
                eq(aiEnhancements.itemId, recordings.id),
                eq(aiEnhancements.userId, userId),
                eq(aiEnhancements.source, "plaud"),
            ),
        )
        .where(and(...conditions))
        .limit(1);

    return Boolean(row);
}

async function processRecording(
    listedRecording: PlaudRecording,
    context: SyncContext,
    plaudClient: Awaited<ReturnType<typeof createPlaudClient>>,
    storage: StorageProvider,
    seenRecordingIds: Set<string>,
): Promise<{
    status: "new" | "updated" | "skipped" | "error";
    recordingId?: string;
    filename?: string;
    error?: string;
    importCandidate?: ImportCandidate;
}> {
    let plaudRecording = listedRecording;
    try {
        const [existing] = await db
            .select({
                recording: recordings,
                contentReapedAt: chatterItems.contentReapedAt,
                summaryReapedAt: chatterItems.summaryReapedAt,
            })
            .from(recordings)
            .innerJoin(chatterItems, recordingItemJoin)
            .where(
                and(
                    eq(recordings.plaudFileId, plaudRecording.id),
                    eq(recordings.userId, context.userId),
                ),
            )
            .limit(1);
        const existingRecording = existing?.recording;

        if (existingRecording) seenRecordingIds.add(existingRecording.id);
        const recordingId = existingRecording?.id ?? nanoid();

        const listedVersion = plaudRecording.version_ms;
        const versionKey = listedVersion.toString();
        const storedVersion = Number(existingRecording?.plaudVersion);
        if (storedVersion > listedVersion) return { status: "skipped" };

        if (existingRecording?.cutAt) return { status: "skipped" };

        // An explicitly erased audio blob stays erased even when Plaud's
        // metadata version changes. The user can restore it from the erase
        // menu; background sync must never silently recreate deleted data.
        if (existingRecording?.audioReapedAt) {
            if (context.importPlaudContent && !existingRecording.deletedAt) {
                const importCandidate = buildImportCandidate(
                    existingRecording.id,
                    plaudRecording,
                    existing,
                );
                if (importCandidate) {
                    const gaps = await loadPlaudContentGaps(
                        context,
                        existingRecording.id,
                        {
                            isTrans: importCandidate.isTrans,
                            isSummary: importCandidate.isSummary,
                            transcriptSuppressed:
                                importCandidate.transcriptSuppressed,
                            summarySuppressed:
                                importCandidate.summarySuppressed,
                        },
                    );
                    if (gaps.needsTranscript || gaps.needsSummary) {
                        return {
                            status: "skipped",
                            recordingId: existingRecording.id,
                            importCandidate,
                        };
                    }
                }
            }
            return { status: "skipped" };
        }

        if (
            existingRecording &&
            (existingRecording.plaudVersion === versionKey ||
                storedVersion === listedVersion)
        ) {
            if (context.importPlaudContent && !existingRecording.deletedAt) {
                const importCandidate = buildImportCandidate(
                    existingRecording.id,
                    plaudRecording,
                    existing,
                );
                if (importCandidate) {
                    const gaps = await loadPlaudContentGaps(
                        context,
                        existingRecording.id,
                        {
                            isTrans: importCandidate.isTrans,
                            isSummary: importCandidate.isSummary,
                            transcriptSuppressed:
                                importCandidate.transcriptSuppressed,
                            summarySuppressed:
                                importCandidate.summarySuppressed,
                        },
                    );
                    if (gaps.needsTranscript || gaps.needsSummary) {
                        return {
                            status: "skipped",
                            recordingId: existingRecording.id,
                            importCandidate,
                        };
                    }
                }
            }
            return { status: "skipped" };
        }

        // Tombstone: suppress resurrection of user-deleted recordings (#56).
        if (existingRecording?.deletedAt) {
            return { status: "skipped" };
        }

        context.progress.step(plaudRecording.id, "download-audio");
        const isV4 = plaudRecording.source === "v4";
        if (isV4) {
            plaudRecording = await plaudClient.hydrateRecording(plaudRecording);
        }

        const audioBuffer = await plaudClient.downloadRecording(
            plaudRecording.id,
            false,
        );

        if (isV4 || !plaudRecording.filesize) {
            plaudRecording = {
                ...plaudRecording,
                filesize: audioBuffer.length,
                file_md5: isV4
                    ? createHash("md5").update(audioBuffer).digest("hex")
                    : plaudRecording.file_md5,
            };
        }

        context.progress.step(plaudRecording.id, "store-audio");
        const sniffed = sniffAudio(audioBuffer);
        const fileExtension = sniffed.extension;
        const storageKey = await resolveStorageKey(
            context.userId,
            existingRecording,
            fileExtension,
            recordingId,
        );
        const contentType = sniffed.contentType;
        // A new version written over the audio a recording already serves
        // is written only under its lock, once the recording is known to be
        // still its owner's to change: a share landing during the download
        // must not have its audio replaced. A fresh key serves nobody yet.
        const overwrites =
            existingRecording !== undefined &&
            storageKey === existingRecording.storagePath;
        const [waveformPeaks] = await Promise.all([
            generateIngestWaveform(audioBuffer),
            overwrites
                ? Promise.resolve()
                : storage.uploadFile(storageKey, audioBuffer, contentType),
        ]);

        const recordingData = {
            userId: context.userId,
            deviceSn: plaudRecording.serial_number,
            plaudFileId: plaudRecording.id,
            duration: plaudRecording.duration,
            endTime: new Date(plaudRecording.end_time),
            filesize: plaudRecording.filesize,
            fileMd5: plaudRecording.file_md5,
            storageType: env.DEFAULT_STORAGE_TYPE,
            storagePath: storageKey,
            audioEncryption: null,
            waveformPeaks,
            downloadedAt: new Date(),
            plaudVersion: versionKey,
            timezone: plaudRecording.timezone,
            zonemins: plaudRecording.zonemins,
            scene: plaudRecording.scene,
            isTrash: plaudRecording.is_trash,
            // The blob was just (re-)uploaded, so any retention marker on
            // this recording is stale. Reached only when Plaud reports a
            // new version -- the skip above returns early otherwise, which
            // is what stops sync from quietly re-downloading everything a
            // retention sweep has reaped.
            audioReapedAt: null,
        };
        const title = encryptText(plaudRecording.filename);
        const occurredAt = new Date(plaudRecording.start_time);

        if (existingRecording) {
            // Re-check under FOR UPDATE: a concurrent DELETE may have
            // tombstoned the row during the download/upload above.
            const update = await db.transaction(async (tx) => {
                const [locked] = await tx
                    .select({
                        deletedAt: recordings.deletedAt,
                        cutAt: recordings.cutAt,
                        audioReapedAt: recordings.audioReapedAt,
                        storagePath: recordings.storagePath,
                        titleEditedAt: chatterItems.titleEditedAt,
                        fileMd5: recordings.fileMd5,
                        plaudVersion: recordings.plaudVersion,
                        occurredAt: chatterItems.occurredAt,
                        endTime: recordings.endTime,
                        duration: recordings.duration,
                        deviceSn: recordings.deviceSn,
                        timezone: recordings.timezone,
                        zonemins: recordings.zonemins,
                        scene: recordings.scene,
                    })
                    .from(recordings)
                    .innerJoin(chatterItems, recordingItemJoin)
                    .where(
                        and(
                            eq(recordings.id, existingRecording.id),
                            eq(recordings.userId, context.userId),
                        ),
                    )
                    .for("update")
                    .limit(1);

                if (
                    !locked ||
                    locked.deletedAt ||
                    locked.cutAt ||
                    locked.audioReapedAt ||
                    Number(locked.plaudVersion) >= listedVersion
                ) {
                    return {
                        updated: false,
                        discardStagedAudio:
                            !overwrites && locked?.storagePath !== storageKey,
                    };
                }
                if (overwrites) {
                    await storage.uploadFile(
                        storageKey,
                        audioBuffer,
                        contentType,
                    );
                }

                // A title a person set is kept over Plaud's filename. Read
                // under the lock, so a rename committed during the download
                // above still wins.
                const now = new Date();
                const start =
                    isV4 && !plaudRecording.v4HasStartTime
                        ? locked.occurredAt
                        : occurredAt;
                const duration =
                    isV4 && !plaudRecording.v4HasDuration
                        ? locked.duration
                        : recordingData.duration;
                const end = isV4
                    ? plaudRecording.v4HasStartTime ||
                      plaudRecording.v4HasDuration
                        ? new Date(start.getTime() + duration)
                        : locked.endTime
                    : recordingData.endTime;
                if (
                    locked.fileMd5 !== recordingData.fileMd5 ||
                    locked.occurredAt.getTime() !== start.getTime() ||
                    locked.endTime.getTime() !== end.getTime()
                ) {
                    await purgeMeetSourceInTx(
                        tx,
                        context.userId,
                        existingRecording.id,
                    );
                }
                await tx
                    .update(recordings)
                    .set({
                        ...recordingData,
                        ...(isV4 && {
                            duration,
                            endTime: end,
                            deviceSn:
                                plaudRecording.serial_number || locked.deviceSn,
                            timezone: plaudRecording.timezone_iana
                                ? plaudRecording.timezone
                                : locked.timezone,
                            zonemins: plaudRecording.timezone_iana
                                ? plaudRecording.zonemins
                                : locked.zonemins,
                            scene: locked.scene,
                        }),
                        updatedAt: now,
                    })
                    .where(
                        and(
                            eq(recordings.id, existingRecording.id),
                            eq(recordings.userId, context.userId),
                        ),
                    );
                await tx
                    .update(chatterItems)
                    .set({
                        ...(locked.titleEditedAt ||
                        (isV4 && !plaudRecording.filename.trim())
                            ? {}
                            : { title }),
                        occurredAt: start,
                        updatedAt: now,
                    })
                    .where(
                        and(
                            eq(chatterItems.id, existingRecording.id),
                            eq(chatterItems.userId, context.userId),
                        ),
                    );
                // The transcripts it keeps were made from the old audio.
                await audioReplacedInTx(tx, existingRecording.id, {
                    from: locked.fileMd5,
                    to: plaudRecording.file_md5,
                });
                return { updated: true, discardStagedAudio: false };
            });

            if (!update.updated) {
                // Best-effort cleanup of the orphaned blob, when one was
                // written beside the recording's audio.
                try {
                    if (update.discardStagedAudio)
                        await storage.deleteFile(storageKey);
                } catch (cleanupError) {
                    console.error(
                        `Failed to clean up orphaned storage object ${storageKey} after concurrent delete:`,
                        cleanupError,
                    );
                }
                return { status: "skipped" };
            }

            await queueStorageReconciliation(
                context.userId,
                existingRecording.id,
            );

            await emitEvent(
                "recording.updated",
                context.userId,
                existingRecording.id,
            );
            await notifyItemChanged(existingRecording.id);
            return {
                status: "updated",
                recordingId: existingRecording.id,
                filename: plaudRecording.filename,
                importCandidate: buildImportCandidate(
                    existingRecording.id,
                    plaudRecording,
                    existing,
                ),
            };
        }

        const canCurate = await userCuratesOrganizationNow(context.userId);
        const newRecording = await insertAudioItem(
            db,
            {
                id: recordingId,
                ...recordingData,
                title,
                occurredAt,
            },
            {
                pipeline: "arrival",
                lockOrganizationTree: false,
                initializeInTx: (tx, input) =>
                    requestArrivalInTx(tx, { ...input, canCurate }),
            },
        ).catch(async (error) => {
            // An insert that did commit keeps its audio.
            if (isRefusedByDatabase(error)) {
                await discardUnusedAudio(storage, recordingId, storageKey);
            }
            throw error;
        });

        seenRecordingIds.add(newRecording.id);

        await queueStorageReconciliation(context.userId, newRecording.id);

        await emitEvent("recording.synced", context.userId, newRecording.id);

        return {
            status: "new",
            recordingId: newRecording.id,
            filename: plaudRecording.filename,
            importCandidate: buildImportCandidate(
                newRecording.id,
                plaudRecording,
            ),
        };
    } catch (error) {
        if (
            listedRecording.source === "v4" &&
            error instanceof AppError &&
            error.code === ErrorCode.PLAUD_INVALID_TOKEN
        ) {
            throw error;
        }
        // An `AppError` can carry a piece of Plaud's answer.
        console.error(
            `[sync] Failed to sync Plaud recording ${plaudRecording.id}:`,
            error instanceof AppError ? describeErrorForLog(error) : error,
        );
        const mapped = mapErrorToAppError(error);
        const message =
            mapped.code === ErrorCode.PLAUD_API_ERROR ||
            mapped.code === ErrorCode.PLAUD_WORKSPACE_UNAVAILABLE
                ? "Plaud could not complete the request."
                : mapped.message;
        return {
            status: "error",
            error: `Failed to sync ${plaudRecording.filename}: ${message}`,
        };
    } finally {
        context.progress.done(listedRecording.id);
    }
}

async function processBatch(
    batch: PlaudRecording[],
    context: SyncContext,
    plaudClient: Awaited<ReturnType<typeof createPlaudClient>>,
    storage: StorageProvider,
    seenRecordingIds: Set<string>,
): Promise<{
    newCount: number;
    updatedCount: number;
    errors: string[];
    failedIds: string[];
    newRecordingIds: string[];
    newRecordingNames: string[];
    importCandidates: ImportCandidate[];
    connectionError?: AppError;
}> {
    const results = await Promise.allSettled(
        batch.map((rec) =>
            processRecording(
                rec,
                context,
                plaudClient,
                storage,
                seenRecordingIds,
            ),
        ),
    );

    let newCount = 0;
    let updatedCount = 0;
    let connectionError: AppError | undefined;
    const errors: string[] = [];
    const failedIds: string[] = [];
    const newRecordingIds: string[] = [];
    const newRecordingNames: string[] = [];
    const importCandidates: ImportCandidate[] = [];

    for (const [index, result] of results.entries()) {
        if (result.status === "fulfilled") {
            const { status, recordingId, filename, error, importCandidate } =
                result.value;
            if (status === "new" && recordingId) {
                newCount++;
                newRecordingIds.push(recordingId);
                if (filename) newRecordingNames.push(filename);
            } else if (status === "updated") {
                updatedCount++;
            } else if (status === "error" && error) {
                errors.push(error);
                failedIds.push(batch[index].id);
            }
            if (importCandidate) importCandidates.push(importCandidate);
        } else if (
            result.reason instanceof AppError &&
            result.reason.code === ErrorCode.PLAUD_INVALID_TOKEN
        ) {
            connectionError = result.reason;
        } else {
            errors.push(`Batch processing error: ${result.reason}`);
        }
    }

    return {
        newCount,
        updatedCount,
        errors,
        failedIds,
        newRecordingIds,
        newRecordingNames,
        importCandidates,
        connectionError,
    };
}

/** Users whose earlier sync is stuck in this process and still holds their slot. */
export function usersWithStuckSync(): string[] {
    return [...inFlightSyncs]
        .filter(([, { progress }]) => progress.stalled)
        .map(([userId]) => userId);
}

function stalledResult(): SyncResult {
    return {
        newRecordings: 0,
        updatedRecordings: 0,
        errors: ["Sync failed: the sync stopped responding."],
        errorCode: ErrorCode.INTERNAL_ERROR,
    };
}

/**
 * Paginated, batched sync. Coalesces concurrent same-user calls in-process.
 *
 * Gives up waiting for a run that makes no progress for `STALL_LIMIT_MS`, so
 * that it cannot hold up other users. That run keeps the user's slot until it
 * ends: it may hold a row lock and a database connection, and every new run
 * beside it would take another.
 */
export async function syncRecordingsForUser(
    userId: string,
): Promise<SyncResult> {
    const inFlight = inFlightSyncs.get(userId);
    if (inFlight?.progress.stalled) {
        console.warn(
            `[sync] user=${userId} not started, an earlier sync is stuck ${inFlight.progress.describe()}`,
        );
        return stalledResult();
    }
    if (inFlight) {
        const shared = await inFlight.result;
        return { ...shared, inProgress: true };
    }

    const progress = new SyncProgress();
    const result = stopWaitingWhenStalled(
        userId,
        progress,
        runAndReport(userId, progress),
    );
    inFlightSyncs.set(userId, { progress, result });
    return result;
}

async function runAndReport(
    userId: string,
    progress: SyncProgress,
): Promise<SyncResult> {
    try {
        const result = await runSyncRecordingsForUser(userId, progress);
        if (!result.skipped) {
            const code = result.errorCode ? ` code=${result.errorCode}` : "";
            console.log(
                `[sync] user=${userId} duration=${Date.now() - progress.startedAt}ms new=${result.newRecordings} updated=${result.updatedRecordings} errors=${result.errors.length}${code}`,
            );
        }
        const { connectionId, stalled } = progress;
        // `needsReconnect` is set when Plaud rejected the sign-in: the
        // connection has its own mark for that.
        const rejected = result.needsReconnect !== undefined;
        if (connectionId && result.errorCode && !rejected) {
            await recordSyncFailure(userId, connectionId, result.errorCode);
        } else if (connectionId && stalled && !result.errorCode) {
            await clearSyncStall(userId, connectionId);
        }
        // Once for the whole sync; an updated recording announced itself.
        if (result.newRecordings > 0) await notifyLibraryChanged(userId);
        return result;
    } finally {
        inFlightSyncs.delete(userId);
    }
}

async function stopWaitingWhenStalled(
    userId: string,
    progress: SyncProgress,
    run: Promise<SyncResult>,
): Promise<SyncResult> {
    let timer: ReturnType<typeof setInterval> | undefined;
    const stalled = new Promise<SyncResult>((resolve) => {
        timer = setInterval(() => {
            if (progress.idleMs() < STALL_LIMIT_MS) return;
            progress.stalled = true;
            console.error(
                `[sync] user=${userId} stuck, no longer waiting for it ${progress.describe()}`,
            );
            // Not awaited: nothing here may wait.
            if (progress.connectionId) {
                void recordSyncFailure(
                    userId,
                    progress.connectionId,
                    SYNC_STALLED,
                );
            }
            // What it stored before it got stuck.
            void notifyLibraryChanged(userId).catch(() => {});
            resolve(stalledResult());
        }, STALL_CHECK_MS);
        timer.unref?.();
    });
    try {
        return await Promise.race([run, stalled]);
    } finally {
        clearInterval(timer);
    }
}

async function runSyncRecordingsForUser(
    userId: string,
    progress: SyncProgress,
): Promise<SyncResult> {
    progress.step("run", "connect");
    const result: SyncResult = {
        newRecordings: 0,
        updatedRecordings: 0,
        errors: [],
    };
    let connectionId: string | undefined;

    try {
        const [connection] = await db
            .select()
            .from(plaudConnections)
            .where(eq(plaudConnections.userId, userId))
            .limit(1);

        if (!connection) {
            result.errors.push("No Plaud connection found");
            result.skipped = "no_connection";
            return result;
        }

        const [settings] = await db
            .select()
            .from(userSettings)
            .where(eq(userSettings.userId, userId))
            .limit(1);
        const [user] = await db
            .select({
                email: users.email,
                suspendedAt: users.suspendedAt,
                uiLocale: users.uiLocale,
            })
            .from(users)
            .where(eq(users.id, userId))
            .limit(1);

        if (user?.suspendedAt) {
            result.errors.push("User is suspended");
            result.skipped = "suspended";
            return result;
        }

        const context: SyncContext = {
            userId,
            progress,
            importPlaudContent: settings?.importPlaudContent ?? false,
            emailNotifications: settings?.emailNotifications ?? false,
            barkNotifications: settings?.barkNotifications ?? false,
            notificationEmail:
                settings?.notificationEmail || user?.email || null,
            locale: normalizeLocale(user?.uiLocale),
            barkPushUrl: settings?.barkPushUrl || null,
        };

        connectionId = connection.id;
        progress.connectionId = connection.id;
        let refreshRejection: PlaudTokenRejection | undefined;
        const plaudClient = await createPlaudClient(connection, {
            onRefreshRejected: (error) => {
                refreshRejection = error;
            },
            onActivity: () => progress.active(),
        });
        const storage = createMediaStorage();
        const allNewRecordingNames: string[] = [];
        const importCandidates: ImportCandidate[] = [];
        const seenRecordingIds = new Set<string>();

        let page = 0;
        let consecutiveEmptyPages = 0;
        let consecutiveRepeatedPages = 0;
        const failedIds = new Set<string>();
        let readWholeList = true;
        let cut = false;
        const listedIds = new Set<string>();
        const startedAt = new Date();
        const { listReadAt } = connection;
        const wholeListDue =
            !listReadAt ||
            startedAt.getTime() - listReadAt.getTime() >=
                SYNC_CONFIG.WHOLE_LIST_INTERVAL_MS;
        const skippedFailures = failedInCutRun.get(userId);
        const failedNow = new Set<string>();

        while (page < SYNC_CONFIG.MAX_PAGES) {
            const skip = page * SYNC_CONFIG.PAGE_SIZE;
            progress.step("run", "list-recordings");
            const recordingsResponse = await plaudClient.getRecordings(
                skip,
                SYNC_CONFIG.PAGE_SIZE,
                0,
                "edit_time",
                true,
            );

            const plaudRecordings = recordingsResponse.data_file_list;

            if (plaudRecordings.length === 0) {
                break;
            }

            const listedBefore = listedIds.size;
            for (const { id } of plaudRecordings) listedIds.add(id);
            if (listedIds.size === listedBefore) {
                // The list can shift by a page while a page is being stored.
                if (++consecutiveRepeatedPages >= 2) {
                    readWholeList = false;
                    break;
                }
            } else {
                consecutiveRepeatedPages = 0;
            }

            progress.step("run", "recordings");
            let pageNew = 0;
            let pageUpdated = 0;
            let pageCandidateCount = 0;

            const toSync = plaudRecordings.filter(({ id }) => {
                if (!skippedFailures?.has(id)) return true;
                failedIds.add(id);
                return false;
            });

            for (
                let i = 0;
                i < toSync.length;
                i += SYNC_CONFIG.BATCH_CONCURRENCY
            ) {
                const batch = toSync.slice(
                    i,
                    i + SYNC_CONFIG.BATCH_CONCURRENCY,
                );
                const batchResult = await processBatch(
                    batch,
                    context,
                    plaudClient,
                    storage,
                    seenRecordingIds,
                );

                pageNew += batchResult.newCount;
                pageUpdated += batchResult.updatedCount;
                pageCandidateCount += batchResult.importCandidates.length;
                result.newRecordings += batchResult.newCount;
                result.updatedRecordings += batchResult.updatedCount;
                result.errors.push(...batchResult.errors);
                for (const id of batchResult.failedIds) {
                    failedNow.add(id);
                    failedIds.add(id);
                }
                allNewRecordingNames.push(...batchResult.newRecordingNames);
                if (importCandidates.length < SYNC_CONFIG.MAX_STORED_PER_RUN) {
                    importCandidates.push(...batchResult.importCandidates);
                }
                if (batchResult.connectionError)
                    throw batchResult.connectionError;
                if (refreshRejection) throw refreshRejection;
            }

            page++;
            if (plaudRecordings.length < SYNC_CONFIG.PAGE_SIZE) break;

            const quiet =
                pageNew === 0 && pageUpdated === 0 && pageCandidateCount === 0;
            consecutiveEmptyPages = quiet ? consecutiveEmptyPages + 1 : 0;
            if (
                consecutiveEmptyPages >= 2 &&
                !wholeListDue &&
                // What was edited since the whole list was read may be new here.
                editedAt(plaudRecordings[plaudRecordings.length - 1]) <=
                    listReadAt.getTime() &&
                // Go on to what failed last time, however deep it is.
                failedIds.size >= connection.lastSyncFailedRecordings &&
                !(
                    context.importPlaudContent &&
                    page < SYNC_CONFIG.CONTENT_GAP_PAGES &&
                    (await hasUnseenPlaudContentGaps(userId, seenRecordingIds))
                )
            ) {
                readWholeList = false;
                break;
            }

            if (
                result.newRecordings + result.updatedRecordings >=
                    SYNC_CONFIG.MAX_STORED_PER_RUN ||
                failedNow.size >= SYNC_CONFIG.MAX_FAILED_PER_RUN
            ) {
                readWholeList = false;
                cut = true;
                break;
            }
        }
        if (page >= SYNC_CONFIG.MAX_PAGES && readWholeList) {
            console.warn(
                `[sync] user=${userId} list longer than ${SYNC_CONFIG.MAX_PAGES} pages, the rest is left out`,
            );
        }
        if (cut) {
            failedInCutRun.set(
                userId,
                new Set([...(skippedFailures ?? []), ...failedNow]),
            );
        } else {
            failedInCutRun.delete(userId);
        }

        progress.step("run", "finish");
        const resolvedWorkspaceId = plaudClient.workspaceId;
        const workspaceIdChanged =
            !!resolvedWorkspaceId &&
            resolvedWorkspaceId !== connection.workspaceId;
        await db
            .update(plaudConnections)
            .set({
                lastSync: new Date(),
                ...(readWholeList && { listReadAt: startedAt }),
                // A run cut short has not seen all of last time's failures.
                lastSyncFailedRecordings: cut
                    ? Math.max(
                          failedIds.size,
                          connection.lastSyncFailedRecordings,
                      )
                    : failedIds.size,
                lastSyncErrorCode: null,
                lastSyncErrorAt: null,
                ...(workspaceIdChanged
                    ? { workspaceId: resolvedWorkspaceId }
                    : {}),
            })
            .where(
                and(
                    eq(plaudConnections.id, connection.id),
                    eq(plaudConnections.userId, userId),
                ),
            );

        if (
            context.emailNotifications &&
            context.notificationEmail &&
            result.newRecordings > 0
        ) {
            try {
                await sendNewRecordingEmail(
                    context.notificationEmail,
                    result.newRecordings,
                    allNewRecordingNames,
                    context.locale,
                );
            } catch (error) {
                console.error("Failed to send email notification:", error);
                result.errors.push("Email notification failed");
            }
        }

        if (
            context.barkNotifications &&
            context.barkPushUrl &&
            result.newRecordings > 0
        ) {
            try {
                const success = await sendNewRecordingBarkNotification(
                    context.barkPushUrl,
                    result.newRecordings,
                    allNewRecordingNames,
                );
                if (!success) {
                    result.errors.push("Bark notification failed or timed out");
                }
            } catch (error) {
                console.error("Failed to send Bark notification:", error);
                result.errors.push("Bark notification failed");
            }
        }

        // Import Plaud-native transcript/summary content (#204). Runs after
        // all recording rows are committed; never throws out of sync.
        if (context.importPlaudContent && importCandidates.length > 0) {
            await importPlaudContent(
                importCandidates,
                context,
                plaudClient,
                result,
            );
            if (refreshRejection) throw refreshRejection;
        }

        const successfulBearerCiphertext =
            plaudClient.lastSuccessfulBearerCiphertext;
        if (successfulBearerCiphertext) {
            await db
                .update(plaudConnections)
                .set({ invalidatedAt: null })
                .where(
                    and(
                        eq(plaudConnections.id, connection.id),
                        eq(plaudConnections.userId, userId),
                        eq(
                            plaudConnections.bearerToken,
                            successfulBearerCiphertext,
                        ),
                    ),
                );
        }

        return result;
    } catch (error) {
        result.errorCode =
            error instanceof AppError ? error.code : ErrorCode.INTERNAL_ERROR;
        const errorMessage =
            error instanceof Error ? error.message : String(error);

        if (
            error instanceof AppError &&
            error.code === ErrorCode.PLAUD_INVALID_TOKEN &&
            connectionId
        ) {
            result.needsReconnect = false;
            if (
                !(
                    error instanceof PlaudTokenRejection &&
                    error.bearerCiphertext
                )
            ) {
                result.errorCode = ErrorCode.PLAUD_UPSTREAM_ERROR;
                result.errors.push(`Sync failed: ${errorMessage}`);
                return result;
            }
            try {
                result.needsReconnect = await markPlaudConnectionInvalidated({
                    userId,
                    connectionId,
                    bearerToken: error.bearerCiphertext,
                });
            } catch {
                console.error("Failed to mark Plaud connection as invalidated");
                result.errorCode = ErrorCode.INTERNAL_ERROR;
                result.errors.push(
                    "Sync failed: Failed to mark Plaud connection as invalidated.",
                );
                return result;
            }
            if (!result.needsReconnect) {
                result.errorCode = ErrorCode.PLAUD_UPSTREAM_ERROR;
            }
            result.errors.push(
                result.needsReconnect === false
                    ? "The Plaud connection changed during this sync. Please try again."
                    : "Plaud rejected the stored token. Reconnect your Plaud account.",
            );
            return result;
        }

        result.errors.push(`Sync failed: ${errorMessage}`);
        return result;
    }
}

/**
 * Import Plaud-native transcript/summary content for recordings Plaud has
 * already processed. Runs after recording rows are committed, sequentially
 * and gently on the short-lived workspace token
 * (#203). Non-destructive: only fills gaps, never overwrites an existing
 * transcript/summary. Never throws out of sync; a dead token (401) stops the
 * pass, any other failure skips that one item.
 */
async function importPlaudContent(
    candidates: ImportCandidate[],
    context: SyncContext,
    plaudClient: Awaited<ReturnType<typeof createPlaudClient>>,
    result: SyncResult,
): Promise<void> {
    let tokenDead = false;

    for (const candidate of candidates) {
        if (tokenDead) break;
        context.progress.step("run", "import-content");
        let filled = false;
        try {
            const gaps = await loadPlaudContentGaps(
                context,
                candidate.recordingId,
                {
                    isTrans: candidate.isTrans,
                    isSummary: candidate.isSummary,
                    transcriptSuppressed: candidate.transcriptSuppressed,
                    summarySuppressed: candidate.summarySuppressed,
                },
            );
            if (!gaps.needsTranscript && !gaps.needsSummary) continue;

            const detail = await plaudClient.getFileDetail(
                candidate.plaudFileId,
            );
            const { transcript, summary } = selectContentItems(detail);

            // --- Transcript (coexists with the user's own; gap-fill only) ---
            const transcriptLink = transcript?.data_link;
            if (gaps.needsTranscript && isReady(transcript) && transcriptLink) {
                const parsed = parseTranscript(
                    await plaudClient.fetchContentLink(transcriptLink),
                );
                if (parsed.text.trim()) {
                    // `PlaudFileDetail.duration` carries no documented
                    // unit; the list payload's does, so use that.
                    const turns =
                        segmentsToTurns(
                            parsed.segments,
                            candidate.durationMs,
                        ) ?? undefined;
                    const { committed } = await upsertTranscription({
                        userId: context.userId,
                        recordingId: candidate.recordingId,
                        text: parsed.text,
                        detectedLanguage:
                            importedDetectedLanguage(parsed.language) ??
                            importedDetectedLanguage(transcript.language),
                        source: "plaud",
                        provider: "plaud",
                        model: "plaud-native",
                        turns,
                        audioMd5: candidate.audioMd5,
                    });
                    if (committed) {
                        filled = true;
                        await exportRecordingSidecarsIfEnabled(
                            context.userId,
                            candidate.recordingId,
                            "transcript",
                            "plaud",
                        );
                        await emitEvent(
                            "transcription.completed",
                            context.userId,
                            candidate.recordingId,
                        );
                    }
                }
            }

            const summaryLink = summary?.data_link;
            const inline = findInlineContent(detail, summary?.data_id);
            if (
                gaps.needsSummary &&
                isReady(summary) &&
                (inline || summaryLink)
            ) {
                const parsed = parseSummary(
                    inline ??
                        (await plaudClient.fetchContentLink(
                            summaryLink as string,
                        )),
                );
                if (parsed.summary.trim()) {
                    const [plaudTranscript] = await db
                        .select({ id: transcriptions.id })
                        .from(transcriptions)
                        .where(
                            and(
                                eq(
                                    transcriptions.recordingId,
                                    candidate.recordingId,
                                ),
                                eq(transcriptions.userId, context.userId),
                                eq(transcriptions.source, "plaud"),
                            ),
                        )
                        .limit(1);
                    if (plaudTranscript) {
                        const { committed } = await upsertEnhancement({
                            userId: context.userId,
                            recordingId: candidate.recordingId,
                            transcriptionId: plaudTranscript.id,
                            summary: parsed.summary,
                            keyPoints: parsed.keyPoints,
                            actionItems: parsed.actionItems,
                            source: "plaud",
                            provider: "plaud",
                            model: "plaud-native",
                        });
                        if (committed) {
                            filled = true;
                            await exportRecordingSidecarsIfEnabled(
                                context.userId,
                                candidate.recordingId,
                                "summary",
                                "plaud",
                            );
                        }
                    }
                }
            }
        } catch (error) {
            if (
                error instanceof AppError &&
                error.code === ErrorCode.PLAUD_INVALID_TOKEN
            ) {
                // Workspace token died mid-pass (#203). Stop; audio already
                // synced and the processing pipeline can use its configured
                // transcription path.
                tokenDead = true;
                result.errors.push(
                    "Plaud content import stopped: access token expired",
                );
            } else {
                const classifier =
                    error instanceof AppError
                        ? error.code
                        : error instanceof Error
                          ? error.constructor.name || error.name || "unknown"
                          : "unknown";
                result.errors.push(
                    `Plaud content import failed for ${candidate.plaudFileId} (${classifier})`,
                );
            }
        }
        if (filled) await notifyItemChanged(candidate.recordingId);
    }
}
