import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, ne, or } from "drizzle-orm";
import { db } from "@/db";
import { recordingAudioPathsInTx } from "@/db/queries/recording-storage";
import {
    forgetStorageDeletions,
    queueStorageDeletionInTx,
    UNCERTAIN_WRITE_MARGIN_MS,
} from "@/db/queries/storage-deletions";
import { asyncJobs, recordings } from "@/db/schema";
import {
    audioExtension,
    buildRecordingStorageFilename,
} from "@/lib/recordings/filename";
import {
    copyExistingRecordingFiles,
    deleteOldRecordingFiles,
    recordingFileKeys,
} from "@/lib/recordings/storage-files";
import { STORAGE_RECONCILIATION_TIMEOUT_MS } from "@/lib/recordings/storage-reconciliation-job";
import { awaitStorageOperation } from "@/lib/storage/abortable";
import { createPlainStorage } from "@/lib/storage/factory";
import type { StorageProvider } from "@/lib/storage/types";

const MAX_FILENAME_CANDIDATES = 1_000;
/** Bounds how long slow storage keeps the recording locked while its files are looked up. */
const CHECK_FILES_UNDER_LOCK_MS = 10_000;
const STORAGE_FILENAME_UNIQUE =
    "recordings_user_id_storage_filename_stem_unique";

export interface RecordingStorageState {
    id: string;
    userId: string;
    title: string;
    storagePath: string;
    storageFilename: string | null;
}

export interface RecordingStorageReconciliation {
    deferred?: boolean;
    changed: boolean;
    storagePath: string;
    storageFilename: string;
}

/** Whether the database's exact on-disk key matches the recording title. */
export function recordingStorageNeedsReconciliation(
    state: RecordingStorageState,
): boolean {
    if (!state.storageFilename) return true;
    if (
        !storageFilenameMatchesTitle(
            state.storageFilename,
            state.title,
            audioExtension(state.storagePath),
        )
    ) {
        return true;
    }
    return state.storagePath !== `${state.userId}/${state.storageFilename}`;
}

/** A reserved name may be the base title or one of its numeric collisions. */
export function storageFilenameMatchesTitle(
    filename: string,
    title: string,
    extension: string,
): boolean {
    if (filename === buildRecordingStorageFilename(title, extension)) {
        return true;
    }
    const dot = filename.lastIndexOf(".");
    const stem = dot === -1 ? filename : filename.slice(0, dot);
    const match = /-(\d+)$/.exec(stem);
    if (!match) return false;
    const index = Number(match[1]);
    return (
        Number.isInteger(index) &&
        index > 0 &&
        index < MAX_FILENAME_CANDIDATES &&
        filename === buildRecordingStorageFilename(title, extension, index)
    );
}

function isStorageFilenameConflict(error: unknown): boolean {
    const direct = error as { code?: unknown; constraint?: unknown };
    const cause = (error as { cause?: unknown }).cause as
        | { code?: unknown; constraint?: unknown }
        | undefined;
    return (
        (direct.code === "23505" &&
            direct.constraint === STORAGE_FILENAME_UNIQUE) ||
        (cause?.code === "23505" &&
            cause.constraint === STORAGE_FILENAME_UNIQUE)
    );
}

async function storageKeyExists(
    storage: StorageProvider,
    audioPath: string,
): Promise<boolean> {
    const results = await Promise.all(
        recordingFileKeys(audioPath).map((key) => storage.exists(key)),
    );
    return results.some(Boolean);
}

async function reserveStorageFilename(
    state: RecordingStorageState,
    storage: StorageProvider,
    cutAt: Date | null,
): Promise<string> {
    const extension = audioExtension(state.storagePath);
    for (let index = 0; index < MAX_FILENAME_CANDIDATES; index++) {
        const candidate = buildRecordingStorageFilename(
            state.title,
            extension,
            index,
        );
        const candidatePath = `${state.userId}/${candidate}`;
        const [holder] = await db
            .select({ id: recordings.id })
            .from(recordings)
            .where(
                and(
                    eq(recordings.userId, state.userId),
                    ne(recordings.id, state.id),
                    isNull(recordings.deletedAt),
                    or(
                        eq(recordings.storageFilename, candidate),
                        eq(recordings.storagePath, candidatePath),
                    ),
                ),
            )
            .limit(1);
        if (holder) continue;
        if (
            candidatePath !== state.storagePath &&
            (await storageKeyExists(storage, candidatePath))
        ) {
            continue;
        }

        try {
            const currentNameCondition = state.storageFilename
                ? eq(recordings.storageFilename, state.storageFilename)
                : isNull(recordings.storageFilename);
            const [reserved] = await db
                .update(recordings)
                .set({ storageFilename: candidate, updatedAt: new Date() })
                .where(
                    and(
                        eq(recordings.id, state.id),
                        eq(recordings.userId, state.userId),
                        eq(recordings.storagePath, state.storagePath),
                        cutAt
                            ? eq(recordings.cutAt, cutAt)
                            : isNull(recordings.cutAt),
                        currentNameCondition,
                        isNull(recordings.deletedAt),
                    ),
                )
                .returning({ storageFilename: recordings.storageFilename });
            if (!reserved?.storageFilename) {
                throw new Error(
                    `Recording ${state.id} changed while its storage filename was being reserved`,
                );
            }
            return reserved.storageFilename;
        } catch (error) {
            if (isStorageFilenameConflict(error)) continue;
            throw error;
        }
    }
    throw new Error(
        `Unable to allocate a readable storage filename for recording ${state.id}`,
    );
}

/** Where one attempt keeps its copies: never shared, as two attempts may move one recording. */
function newMoveKey(state: RecordingStorageState): string {
    return `${state.userId}/.renaming/${state.id}-${randomUUID()}.${audioExtension(state.storagePath)}`;
}

/**
 * Remove what an unfinished move left at the name reserved for this recording, before another name
 * is reserved and this one is free for others.
 */
async function clearReservedName(
    storage: StorageProvider,
    state: RecordingStorageState,
): Promise<void> {
    await db.transaction(async (tx) => {
        const [latest] = await tx
            .select({
                storagePath: recordings.storagePath,
                storageFilename: recordings.storageFilename,
            })
            .from(recordings)
            .where(
                and(
                    eq(recordings.id, state.id),
                    eq(recordings.userId, state.userId),
                    isNull(recordings.deletedAt),
                ),
            )
            .for("update");
        if (
            latest?.storagePath !== state.storagePath ||
            latest.storageFilename !== state.storageFilename
        )
            return;
        const paths = await recordingAudioPathsInTx(tx, state);
        const originals = new Set(recordingFileKeys(state.storagePath));
        await deleteOldRecordingFiles(
            storage,
            paths
                .slice(1)
                .flatMap(recordingFileKeys)
                .filter((key) => !originals.has(key)),
            state.id,
        );
    });
}

/**
 * Remove files moved to their new name by a transaction that failed, unless it was committed all
 * the same. The name is this recording's only as long as its row holds it.
 */
async function undoMoves(
    storage: StorageProvider,
    state: RecordingStorageState,
    storageFilename: string,
    movedKeys: string[],
): Promise<void> {
    const newPath = `${state.userId}/${storageFilename}`;
    await db.transaction(async (tx) => {
        const [latest] = await tx
            .select({
                storagePath: recordings.storagePath,
                storageFilename: recordings.storageFilename,
            })
            .from(recordings)
            .where(
                and(
                    eq(recordings.id, state.id),
                    eq(recordings.userId, state.userId),
                    isNull(recordings.deletedAt),
                ),
            )
            .for("update");
        if (
            latest?.storageFilename !== storageFilename ||
            latest.storagePath === newPath
        )
            return;
        const originals = new Set(recordingFileKeys(latest.storagePath));
        await deleteOldRecordingFiles(
            storage,
            movedKeys.filter((key) => !originals.has(key)),
            state.id,
        );
    });
}

/**
 * Move a recording's audio and existing sidecars to its canonical title-based
 * key and make that key authoritative in PostgreSQL. The files are copied to a
 * place of their own first and get the new name under the recording's lock, so
 * a copy that finishes late touches nothing in use. Deferred, with the files
 * left where they were, when the recording is being cut or its files changed
 * or were removed during the copy.
 */
export async function reconcileRecordingStorage(
    state: RecordingStorageState,
): Promise<RecordingStorageReconciliation> {
    const currentColumns = {
        storagePath: recordings.storagePath,
        storageFilename: recordings.storageFilename,
        cutAt: recordings.cutAt,
        fileMd5: recordings.fileMd5,
        downloadedAt: recordings.downloadedAt,
        audioReapedAt: recordings.audioReapedAt,
    };
    const recordingCondition = and(
        eq(recordings.id, state.id),
        eq(recordings.userId, state.userId),
        isNull(recordings.deletedAt),
    );
    const cutCondition = and(
        eq(asyncJobs.userId, state.userId),
        eq(asyncJobs.subjectId, state.id),
        eq(asyncJobs.kind, "recording.cut"),
        inArray(asyncJobs.status, ["pending", "processing"]),
    );
    const [current] = await db
        .select(currentColumns)
        .from(recordings)
        .where(recordingCondition)
        .limit(1);
    const deferred = (latest = current): RecordingStorageReconciliation => ({
        deferred: true,
        changed: false,
        storagePath: latest?.storagePath ?? state.storagePath,
        storageFilename: latest?.storageFilename ?? state.storageFilename ?? "",
    });
    if (!current || current.storagePath !== state.storagePath)
        return deferred();
    const [cut] = await db
        .select({ id: asyncJobs.id })
        .from(asyncJobs)
        .where(cutCondition)
        .limit(1);
    if (cut) return deferred();

    const storage = createPlainStorage();
    const reserveNewName = async () => {
        if (
            state.storageFilename &&
            state.storagePath !== `${state.userId}/${state.storageFilename}`
        )
            await clearReservedName(storage, state);
        return reserveStorageFilename(state, storage, current.cutAt);
    };
    const storageFilename =
        state.storageFilename &&
        storageFilenameMatchesTitle(
            state.storageFilename,
            state.title,
            audioExtension(state.storagePath),
        )
            ? state.storageFilename
            : await reserveNewName();
    const expectedStoragePath = `${state.userId}/${storageFilename}`;
    if (expectedStoragePath === state.storagePath) {
        return {
            changed: storageFilename !== state.storageFilename,
            storagePath: state.storagePath,
            storageFilename,
        };
    }

    const [shared] = state.storagePath
        ? await db
              .select({ id: recordings.id })
              .from(recordings)
              .where(
                  and(
                      eq(recordings.userId, state.userId),
                      eq(recordings.storagePath, state.storagePath),
                      ne(recordings.id, state.id),
                  ),
              )
              .limit(1)
        : [];

    // Nothing to move: lost, or on a volume that is not mounted now.
    if (
        state.storagePath &&
        !current.audioReapedAt &&
        !(await storage.exists(state.storagePath))
    )
        return {
            changed: false,
            storagePath: state.storagePath,
            storageFilename,
        };

    const copyPath = newMoveKey(state);
    const copyKeys = recordingFileKeys(copyPath);
    const oldKeys = recordingFileKeys(state.storagePath);
    const newKeys = recordingFileKeys(expectedStoragePath);
    const movedKeys: string[] = [];
    let copied: string[] = [];
    let result: RecordingStorageReconciliation;
    try {
        if (state.storagePath) {
            const dispatchDeadline = new Date(
                Date.now() + STORAGE_RECONCILIATION_TIMEOUT_MS,
            );
            await db.transaction(async (tx) => {
                for (const storageKey of copyKeys)
                    await queueStorageDeletionInTx(tx, {
                        ownerId: state.userId,
                        storageKey,
                        reason: "rename-copy",
                        dispatchDeadline,
                        notBefore: new Date(
                            dispatchDeadline.getTime() +
                                UNCERTAIN_WRITE_MARGIN_MS,
                        ),
                    });
            });
            copied = await copyExistingRecordingFiles(
                storage,
                state.storagePath,
                copyPath,
            );
            // Not under the lock: it can take seconds.
            for (const key of copied)
                await storage.flushFile?.(copyKeys[oldKeys.indexOf(key)]);
        }
        result = await db.transaction(async (tx) => {
            const [latest] = await tx
                .select(currentColumns)
                .from(recordings)
                .where(recordingCondition)
                .for("update");
            if (
                !latest ||
                latest.storagePath !== state.storagePath ||
                latest.storageFilename !== storageFilename ||
                latest.fileMd5 !== current.fileMd5 ||
                latest.cutAt?.getTime() !== current.cutAt?.getTime() ||
                latest.downloadedAt?.getTime() !==
                    current.downloadedAt?.getTime() ||
                latest.audioReapedAt?.getTime() !==
                    current.audioReapedAt?.getTime()
            )
                return deferred(latest);
            const [activeCut] = await tx
                .select({ id: asyncJobs.id })
                .from(asyncJobs)
                .where(cutCondition)
                .limit(1);
            if (activeCut) return deferred(latest);
            // The audio went missing after it was looked up.
            if (
                state.storagePath &&
                !latest.audioReapedAt &&
                !copied.includes(state.storagePath)
            )
                return deferred(latest);
            // An erased file must not live on in its copy.
            const present = await awaitStorageOperation(
                AbortSignal.timeout(CHECK_FILES_UNDER_LOCK_MS),
                () => Promise.all(copied.map((key) => storage.exists(key))),
            );
            if (!present.every(Boolean)) return deferred(latest);

            for (const key of copied) {
                if (!storage.moveFile)
                    throw new Error("The storage cannot move an object");
                const index = oldKeys.indexOf(key);
                movedKeys.push(newKeys[index]);
                await storage.moveFile(copyKeys[index], newKeys[index]);
            }
            await forgetStorageDeletions(tx, state.userId, copyKeys);
            await tx
                .update(recordings)
                .set({
                    storagePath: expectedStoragePath,
                    // Copied before the lock: maybe from before a conversion.
                    audioEncryption: null,
                    updatedAt: new Date(),
                })
                .where(recordingCondition);
            return {
                changed: true,
                storagePath: expectedStoragePath,
                storageFilename,
            };
        });
    } catch (error) {
        try {
            // They stay queued: a copy that timed out may still appear.
            await deleteOldRecordingFiles(storage, copyKeys, state.id);
            if (movedKeys.length > 0)
                await undoMoves(storage, state, storageFilename, movedKeys);
        } catch (cleanupError) {
            console.error(
                `Failed to remove the copied files of recording ${state.id}:`,
                cleanupError,
            );
        }
        throw error;
    }
    if (!result.changed) {
        if (await deleteOldRecordingFiles(storage, copyKeys, state.id))
            await forgetStorageDeletions(db, state.userId, copyKeys);
    } else if (!shared) {
        await deleteOldRecordingFiles(
            storage,
            copied.filter((key) => !newKeys.includes(key)),
            state.id,
        );
    }
    return result;
}
