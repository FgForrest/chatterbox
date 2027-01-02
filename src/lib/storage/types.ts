import type { Readable } from "node:stream";

/** Inclusive byte offsets for a partial object read. */
export interface ByteRange {
    start: number;
    end: number;
}

/** A single HTTP byte range before it is resolved against the object size. */
export type RequestedByteRange =
    | { start: bigint; end: bigint | null }
    | { suffixLength: bigint };

/** Body and metadata from one storage read. Only a full read may have an unknown size. */
export type StorageRead = {
    body: ReadableStream<Uint8Array>;
    /**
     * The object version that was opened (a strong S3 ETag; local inode, size, mtime and ctime); pass it as
     * `ifMatch` to verify a later read opened the same version. Absent when the backend has no version that
     * tells two objects apart.
     */
    version?: string;
} & (
    | { totalSize: number; range: ByteRange }
    | { totalSize: number | null; range: null }
);

/** Request one write attempt with cancellation. The outcome can still be ambiguous on abort. */
export type StorageWriteOptions = { singleAttempt: true; signal: AbortSignal };

/** Storage provider interface — implemented by local FS and S3-compatible. */
export interface StorageProvider {
    uploadFile(
        key: string,
        buffer: Buffer,
        contentType: string,
        options?: StorageWriteOptions,
    ): Promise<string>;
    downloadFile(key: string): Promise<Buffer>;
    /**
     * Streaming read. Used by the export archive builder so a single
     * recording's audio is never fully buffered in server memory --
     * bytes flow straight from storage into the zip stream. Rejects
     * (or the returned stream emits `error`) if the key doesn't exist.
     */
    downloadStream(key: string): Promise<Readable>;
    /**
     * Opens the current object and streams the resolved interval or the full body.
     * Rejects with `StorageObjectMissingError`, `StorageRangeNotSatisfiableError`, or `signal.reason` on abort.
     * `ifMatch` is a `version` from an earlier read: the adapter compares it with the version it opened and
     * rejects with `StorageObjectChangedError` when they differ or the opened object has no version. It is a
     * check on the opened object, not a precondition sent with the request; with `ifMatch`, an empty read or
     * a `StorageRangeNotSatisfiableError` comes only after that check. The body may error with
     * `StorageObjectChangedError` if the object changes during the read.
     */
    openRead(
        key: string,
        range: RequestedByteRange | null,
        signal?: AbortSignal,
        ifMatch?: string,
    ): Promise<StorageRead>;
    /** Returns the object's size in bytes. Rejects with StorageObjectMissingError for an absent key. */
    getObjectSize(key: string, signal?: AbortSignal): Promise<number>;
    /** The object's size with its current `version`, to tie the size to a read of the same version. */
    getObjectInfo?(
        key: string,
        signal?: AbortSignal,
    ): Promise<{ size: number; version?: string }>;
    /**
     * Streaming write. `contentLength` is a hint some backends (S3
     * multipart) can use but must not require -- callers may not know
     * the final size up front (e.g. a zip archive being built live).
     */
    uploadStream(
        key: string,
        stream: Readable,
        contentType: string,
    ): Promise<string>;
    /** Efficient server-side copy when the backend supports it. */
    copyFile?(sourceKey: string, destinationKey: string): Promise<string>;
    /**
     * Replace the destination with the source in one step and remove the source. Until then the
     * destination keeps its previous content, also after a crash. Never falls back to copying in place.
     */
    moveFile?(sourceKey: string, destinationKey: string): Promise<void>;
    /** Make sure a written object survives a power failure, where a write alone does not. */
    flushFile?(key: string): Promise<void>;
    /**
     * Remove what writes killed before they finished left behind and no other call can name.
     * Returns how many objects went.
     */
    sweepUnfinishedWrites?(olderThan: Date): Promise<number>;
    /** Cheap existence check, used to fail fast with a placeholder instead of starting a stream that will error partway through. */
    exists(key: string): Promise<boolean>;
    getSignedUrl(key: string, expiresIn: number): Promise<string>;
    deleteFile(key: string, signal?: AbortSignal): Promise<void>;
    testConnection(): Promise<boolean>;
}

export interface S3Config {
    /** Optional for non-AWS S3-compatible services. */
    endpoint?: string;
    bucket: string;
    region: string;
    accessKeyId: string;
    secretAccessKey: string;
}

export type StorageType = "local" | "s3";
