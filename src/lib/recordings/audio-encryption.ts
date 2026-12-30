import { createHash, randomUUID } from "node:crypto";
import { addAbortSignal, Readable } from "node:stream";
import { and, asc, eq, gt, isNull, ne } from "drizzle-orm";
import { db } from "@/db";
import { exportJobs, recordings } from "@/db/schema";
import { EncryptedObjectError } from "@/lib/encryption/segmented";
import { StorageObjectMissingError } from "@/lib/storage/errors";
import type { MediaStorage } from "@/lib/storage/media-storage";

const ENCRYPTED = 1;
const TEMPORARY_CONTENT_TYPE = "application/octet-stream";

const AUDIO_COLUMNS = {
    id: recordings.id,
    userId: recordings.userId,
    storagePath: recordings.storagePath,
    fileMd5: recordings.fileMd5,
    cutAt: recordings.cutAt,
    downloadedAt: recordings.downloadedAt,
};

/** A recording's audio as the row described it when the conversion looked. */
export type StoredAudio = Pick<
    typeof recordings.$inferSelect,
    keyof typeof AUDIO_COLUMNS
>;

/**
 * What happened to one recording: `skipped` when its audio changed or went meanwhile, `missing`
 * when storage has no object for it, `unreadable` when the object is encrypted under another key
 * or damaged, `postponed` when a backup started meanwhile. None of them touches the stored audio.
 */
export type AudioConversion =
    | "converted"
    | "already-encrypted"
    | "skipped"
    | "postponed"
    | "missing"
    | "unreadable";

/** Rows whose audio is stored and not known to be encrypted. */
export function audioToConvert() {
    return and(
        isNull(recordings.audioEncryption),
        isNull(recordings.deletedAt),
        isNull(recordings.audioReapedAt),
        ne(recordings.storagePath, ""),
    );
}

/** The user's next recording to convert after `afterId`, in id order. */
export async function nextAudioToConvert(
    userId: string,
    afterId: string,
): Promise<StoredAudio | null> {
    const [row] = await db
        .select(AUDIO_COLUMNS)
        .from(recordings)
        .where(
            and(
                eq(recordings.userId, userId),
                gt(recordings.id, afterId),
                audioToConvert(),
            ),
        )
        .orderBy(asc(recordings.id))
        .limit(1);
    return row ?? null;
}

/** A new place for the encrypted copy; never shared, as two workers may convert one recording. */
export function newConversionKey(audio: StoredAudio): string {
    return `${audio.userId}/.audio-encryption/${audio.id}-${randomUUID()}`;
}

/**
 * Whether a backup is reading audio: a local read ends when its file is replaced, which would cost
 * the backup that recording. One still queued opens its files later and does not count.
 */
export async function backupRunning(
    executor: Pick<typeof db, "select"> = db,
): Promise<boolean> {
    const [running] = await executor
        .select({ id: exportJobs.id })
        .from(exportJobs)
        .where(eq(exportJobs.status, "processing"))
        .limit(1);
    return running !== undefined;
}

/** Remove the copy a conversion left behind, if there is one. */
export async function discardConversionCopy(
    storage: MediaStorage,
    copyKey: string,
): Promise<void> {
    try {
        await storage.deleteFile(copyKey);
    } catch (error) {
        if (!(error instanceof StorageObjectMissingError)) throw error;
    }
}

interface Digest {
    size: number;
    sha256: string;
}

function measured(source: Readable, signal: AbortSignal) {
    // Nobody reads yet when the signal has already fired, and an unhandled error ends the process.
    source.on("error", () => {});
    // A read that hangs would never look at the signal.
    addAbortSignal(signal, source);
    const hash = createHash("sha256");
    let size = 0;
    async function* chunks() {
        for await (const chunk of source as AsyncIterable<Buffer>) {
            signal.throwIfAborted();
            hash.update(chunk);
            size += chunk.length;
            yield chunk;
        }
    }
    return {
        stream: Readable.from(chunks(), { objectMode: false }),
        digest: (): Digest => ({ size, sha256: hash.digest("hex") }),
    };
}

async function digestOf(
    storage: MediaStorage,
    key: string,
    signal: AbortSignal,
): Promise<Digest> {
    const { stream, digest } = measured(
        await storage.downloadStream(key),
        signal,
    );
    for await (const _ of stream);
    return digest();
}

/**
 * Settle a conversion under the recording's lock, which every writer and every deletion of its
 * audio takes too: only if neither the row nor the object changed since they were read.
 */
async function settle(
    storage: MediaStorage,
    audio: StoredAudio,
    version: string | undefined,
    copyKey: string | null,
    signal: AbortSignal,
): Promise<"settled" | "skipped" | "postponed"> {
    return db.transaction(async (tx) => {
        const owned = and(
            eq(recordings.id, audio.id),
            eq(recordings.userId, audio.userId),
        );
        const [locked] = await tx
            .select({
                ...AUDIO_COLUMNS,
                deletedAt: recordings.deletedAt,
                audioReapedAt: recordings.audioReapedAt,
            })
            .from(recordings)
            .where(owned)
            .for("update")
            .limit(1);
        if (
            !locked ||
            locked.deletedAt ||
            locked.audioReapedAt ||
            locked.storagePath !== audio.storagePath ||
            locked.fileMd5 !== audio.fileMd5 ||
            locked.cutAt?.getTime() !== audio.cutAt?.getTime() ||
            locked.downloadedAt?.getTime() !== audio.downloadedAt?.getTime()
        )
            return "skipped";
        const current = await storage.currentVersion(audio.storagePath, signal);
        // A store without usable versions leaves the row as the only witness.
        if (current && version && current !== version) return "skipped";
        signal.throwIfAborted();
        if (copyKey) {
            if (!storage.moveFile)
                throw new Error("The storage cannot replace an object");
            if (await backupRunning(tx)) return "postponed";
            await storage.moveFile(copyKey, audio.storagePath);
        }
        // Not `updatedAt`: nothing a reader of the recording sees has changed.
        await tx
            .update(recordings)
            .set({ audioEncryption: ENCRYPTED })
            .where(owned);
        return "settled";
    });
}

/**
 * Encrypt the stored audio of one recording in place. The encrypted copy is written beside it,
 * read back and compared, and only then replaces the original, so a crash at any point leaves
 * playable audio. Rejects on a failure worth another try. Unless the outcome is `converted`, the
 * caller removes what may be left at `copyKey`.
 */
export async function convertRecordingAudio(
    storage: MediaStorage,
    audio: StoredAudio,
    copyKey: string,
    signal: AbortSignal,
): Promise<AudioConversion> {
    if (!storage.writesEncrypted)
        throw new Error("Audio encryption is switched off");
    let stored: Awaited<ReturnType<MediaStorage["inspect"]>>;
    try {
        stored = await storage.inspect(audio.storagePath, signal);
    } catch (error) {
        if (error instanceof StorageObjectMissingError) return "missing";
        if (error instanceof EncryptedObjectError) return "unreadable";
        throw error;
    }
    if (stored.encrypted) {
        const outcome = await settle(
            storage,
            audio,
            stored.version,
            null,
            signal,
        );
        return outcome === "settled" ? "already-encrypted" : outcome;
    }

    try {
        const source = measured(
            await storage.downloadStream(audio.storagePath),
            signal,
        );
        await storage.uploadStream(
            copyKey,
            source.stream,
            TEMPORARY_CONTENT_TYPE,
        );
        signal.throwIfAborted();
        const original = source.digest();
        const copy = await digestOf(storage, copyKey, signal);
        if (copy.size !== original.size || copy.sha256 !== original.sha256)
            throw new Error("The encrypted copy does not match the audio");
        // Not under the lock: it can take seconds, and a backup may start meanwhile.
        await storage.flushFile?.(copyKey);
        const outcome = await settle(
            storage,
            audio,
            stored.version,
            copyKey,
            signal,
        );
        return outcome === "settled" ? "converted" : outcome;
    } catch (error) {
        // An abandoned conversion may get here after its caller has cleaned up.
        await discardConversionCopy(storage, copyKey).catch(() => {});
        throw error;
    }
}
