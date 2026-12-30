import { Readable } from "node:stream";
import {
    EncryptedObjectError,
    isDamagedSegmentedHeader,
    isSegmentedObject,
    openSegmentedHeader,
    physicalEndCovering,
    SEGMENT_TAG_LENGTH,
    SEGMENTED_HEADER_LENGTH,
    SegmentedDecryptor,
    SegmentedEncryptor,
    type SegmentKey,
    segmentedPlaintextSize,
    segmentedReadPlan,
} from "@/lib/encryption/segmented";
import { resolveByteRange } from "./byte-range";
import {
    StorageObjectChangedError,
    StorageObjectMissingError,
    StorageRangeNotSatisfiableError,
} from "./errors";
import { createReadBody, emptyRead, StorageBodyLengthError } from "./read-body";
import type {
    ByteRange,
    RequestedByteRange,
    StorageProvider,
    StorageRead,
    StorageWriteOptions,
} from "./types";
import { usableVersion } from "./version";

const PROBE_LENGTH = SEGMENTED_HEADER_LENGTH + SEGMENT_TAG_LENGTH;
const PROBE_RANGE: RequestedByteRange = {
    start: BigInt(0),
    end: BigInt(PROBE_LENGTH - 1),
};
const ENCRYPTED_CONTENT_TYPE = "application/octet-stream";
const OPEN_ATTEMPTS = 3;
const CHANGED = Symbol("changed");
const WRITE_CHUNK_SIZE = 64 * 1024;

type ChunkSource = {
    read(): Promise<Uint8Array | null>;
    close(): Promise<void>;
};

type StartRange = { start: bigint; end: bigint | null };

function fromWebBody(body: ReadableStream<Uint8Array>): ChunkSource {
    const reader = body.getReader();
    let closed: Promise<void> | undefined;
    return {
        async read() {
            const { done, value } = await reader.read();
            return done ? null : value;
        },
        close() {
            closed ??= reader.cancel().catch(() => {});
            return closed;
        },
    };
}

function fromNodeReadable(stream: Readable): ChunkSource {
    let failure: { error: unknown } | null = null;
    stream.on("error", (error: unknown) => {
        failure ??= { error };
    });
    const iterator = stream[Symbol.asyncIterator]();
    let closed = false;
    return {
        async read() {
            if (failure) throw failure.error;
            const next = await iterator.next();
            return next.done ? null : (next.value as Uint8Array);
        },
        async close() {
            if (closed) return;
            closed = true;
            stream.destroy();
        },
    };
}

function fromBuffer(buffer: Buffer): ChunkSource {
    let offset = 0;
    return {
        async read() {
            if (offset >= buffer.length) return null;
            const chunk = buffer.subarray(offset, offset + WRITE_CHUNK_SIZE);
            offset += chunk.length;
            return chunk;
        },
        async close() {},
    };
}

function prefixed(head: Uint8Array, source: ChunkSource): ChunkSource {
    let pending: Uint8Array | null = head.byteLength > 0 ? head : null;
    return {
        async read() {
            if (pending === null) return source.read();
            const chunk = pending;
            pending = null;
            return chunk;
        },
        close: () => source.close(),
    };
}

function overrun(): StorageBodyLengthError {
    return new StorageBodyLengthError(
        "Storage body exceeds the promised length",
    );
}

async function expectEnd(source: ChunkSource): Promise<void> {
    for (let chunk = await source.read(); chunk; chunk = await source.read())
        if (chunk.byteLength > 0) throw overrun();
}

function sliced(
    source: ChunkSource,
    skip: number,
    length: number,
    verifyEnd: boolean,
): ChunkSource {
    let toSkip = skip;
    let left = length;
    let verify = verifyEnd;
    return {
        async read() {
            while (left > 0) {
                const chunk = await source.read();
                if (chunk === null) return null;
                if (toSkip >= chunk.byteLength) {
                    toSkip -= chunk.byteLength;
                    continue;
                }
                const start = toSkip;
                toSkip = 0;
                const end = Math.min(chunk.byteLength, start + left);
                if (verify && end < chunk.byteLength) throw overrun();
                left -= end - start;
                return chunk.subarray(start, end);
            }
            if (verify) {
                verify = false;
                await expectEnd(source);
            }
            return null;
        },
        close: () => source.close(),
    };
}

function transformed(
    source: ChunkSource,
    initial: Buffer[],
    step: { push(chunk: Uint8Array): Buffer[]; end(): Buffer[] },
    done: () => boolean,
    verifyEnd: boolean,
): ChunkSource {
    const pending = initial;
    let ended = false;
    return {
        async read() {
            while (pending.length === 0) {
                if (ended) return null;
                if (done()) {
                    ended = true;
                    if (verifyEnd) await expectEnd(source);
                    return null;
                }
                const chunk = await source.read();
                if (chunk === null) {
                    ended = true;
                    pending.push(...step.end());
                } else {
                    pending.push(...step.push(chunk));
                }
            }
            return pending.shift() ?? null;
        },
        close: () => source.close(),
    };
}

function decrypting(
    source: ChunkSource,
    decryptor: SegmentedDecryptor,
    verifyEnd: boolean,
): ChunkSource {
    return transformed(source, [], decryptor, () => decryptor.done, verifyEnd);
}

function encrypting(
    source: ChunkSource,
    encryptor: SegmentedEncryptor,
): ChunkSource {
    return transformed(
        source,
        [encryptor.header],
        encryptor,
        () => false,
        false,
    );
}

async function authenticateEmpty(
    segments: ChunkSource,
    key: SegmentKey,
    physicalSize: number,
): Promise<void> {
    const plaintext = decrypting(
        segments,
        new SegmentedDecryptor(key, { physicalSize }),
        true,
    );
    if ((await plaintext.read()) !== null)
        throw new EncryptedObjectError("Empty encrypted object has content");
}

async function readHead(source: ChunkSource): Promise<Buffer> {
    const parts: Uint8Array[] = [];
    let length = 0;
    while (length < PROBE_LENGTH) {
        const chunk = await source.read();
        if (chunk === null) break;
        parts.push(chunk);
        length += chunk.byteLength;
    }
    return Buffer.concat(parts, length);
}

async function collect(
    source: ChunkSource,
    size: number | null,
): Promise<Buffer> {
    if (size === null) {
        const parts: Uint8Array[] = [];
        for (
            let chunk = await source.read();
            chunk;
            chunk = await source.read()
        )
            parts.push(chunk);
        return Buffer.concat(parts);
    }
    const out = Buffer.allocUnsafe(size);
    let offset = 0;
    for (let chunk = await source.read(); chunk; chunk = await source.read()) {
        if (offset + chunk.byteLength > size) break;
        out.set(chunk, offset);
        offset += chunk.byteLength;
    }
    if (offset !== size)
        throw new Error("Storage body does not match the object size");
    return out;
}

function toReadable(source: ChunkSource): Readable {
    let reading = false;
    return new Readable({
        read() {
            if (reading) return;
            reading = true;
            source.read().then(
                (chunk) => {
                    reading = false;
                    if (this.destroyed) return;
                    this.push(
                        chunk === null
                            ? null
                            : Buffer.from(
                                  chunk.buffer,
                                  chunk.byteOffset,
                                  chunk.byteLength,
                              ),
                    );
                },
                (error: unknown) => {
                    reading = false;
                    this.destroy(
                        error instanceof Error
                            ? error
                            : new Error(String(error)),
                    );
                },
            );
        },
        destroy(error, callback) {
            source.close().then(
                () => callback(error),
                () => callback(error),
            );
        },
    });
}

function mediaBody(
    source: ChunkSource,
    length: number | null,
    signal: AbortSignal | undefined,
): ReadableStream<Uint8Array> {
    return createReadBody(
        {
            read: () => source.read(),
            close: () => source.close(),
            verifyEnd: true,
        },
        length,
        signal,
    );
}

function isFromStart(
    range: RequestedByteRange | null,
): range is StartRange | null {
    return range === null || ("start" in range && range.start === BigInt(0));
}

function fromStart(
    requested: RequestedByteRange | null,
): RequestedByteRange | null {
    if (requested === null) return null;
    if ("start" in requested && requested.end !== null)
        return { start: BigInt(0), end: physicalEndCovering(requested.end) };
    return { start: BigInt(0), end: null };
}

function lastByte(read: StorageRead): number | null {
    if (read.range) return read.range.end;
    return read.totalSize === null ? null : read.totalSize - 1;
}

/** How a `MediaStorage` writes and where it finds the key. */
export interface MediaStorageOptions {
    /** Write new objects in the segmented encrypted format. Reads accept both formats either way. */
    encryptWrites: boolean;
    /** The 32-byte master key. Called only for an object that is, or is about to be, encrypted. */
    masterKey: () => Buffer;
}

/**
 * Storage for recording media (audio, recorder chunks, video sources, prepared cuts) over a
 * byte-exact backend. Reads detect the segmented encrypted format by its magic and serve
 * plaintext either way, Range and sizes included; writes encrypt only with `encryptWrites`.
 * There is no direct object URL: `getSignedUrl` always throws.
 */
export class MediaStorage implements StorageProvider {
    readonly writesEncrypted: boolean;
    readonly copyFile?: (
        sourceKey: string,
        destinationKey: string,
    ) => Promise<string>;
    readonly moveFile?: (
        sourceKey: string,
        destinationKey: string,
    ) => Promise<void>;
    readonly flushFile?: (key: string) => Promise<void>;

    constructor(
        private readonly backend: StorageProvider,
        private readonly options: MediaStorageOptions,
    ) {
        this.writesEncrypted = options.encryptWrites;
        const copy = backend.copyFile?.bind(backend);
        if (copy) this.copyFile = copy;
        const move = backend.moveFile?.bind(backend);
        if (move) this.moveFile = move;
        const flush = backend.flushFile?.bind(backend);
        if (flush) this.flushFile = flush;
    }

    private masterKey(): Buffer {
        return this.options.masterKey();
    }

    private classify(head: Buffer): SegmentKey | null {
        if (isSegmentedObject(head))
            return openSegmentedHeader(head, this.masterKey());
        if (isDamagedSegmentedHeader(head, () => this.masterKey()))
            throw new EncryptedObjectError(
                "Encrypted object has a damaged format marker",
            );
        return null;
    }

    async uploadFile(
        key: string,
        buffer: Buffer,
        contentType: string,
        options?: StorageWriteOptions,
    ): Promise<string> {
        if (!this.writesEncrypted)
            return this.backend.uploadFile(key, buffer, contentType, options);
        if (options)
            throw new Error(
                "Write options are not supported for recording media",
            );
        return this.uploadEncrypted(key, fromBuffer(buffer));
    }

    async uploadStream(
        key: string,
        stream: Readable,
        contentType: string,
    ): Promise<string> {
        if (!this.writesEncrypted)
            return this.backend.uploadStream(key, stream, contentType);
        return this.uploadEncrypted(key, fromNodeReadable(stream));
    }

    private async uploadEncrypted(
        key: string,
        source: ChunkSource,
    ): Promise<string> {
        let wrapper: Readable | undefined;
        try {
            wrapper = toReadable(
                encrypting(source, new SegmentedEncryptor(this.masterKey())),
            );
            return await this.backend.uploadStream(
                key,
                wrapper,
                ENCRYPTED_CONTENT_TYPE,
            );
        } catch (error) {
            wrapper?.destroy();
            await source.close();
            throw error;
        }
    }

    async downloadFile(key: string): Promise<Buffer> {
        const read = await this.openRead(key, null);
        const source = fromWebBody(read.body);
        try {
            return await collect(source, read.totalSize);
        } finally {
            await source.close();
        }
    }

    async downloadStream(key: string): Promise<Readable> {
        const read = await this.backend.openRead(key, null);
        const source = fromWebBody(read.body);
        let body: ChunkSource | null = null;
        return toReadable({
            read: async () => {
                body ??= fromWebBody(
                    (
                        await this.serveFromStart(
                            read,
                            await readHead(source),
                            source,
                            null,
                            undefined,
                        )
                    ).body,
                );
                return body.read();
            },
            close: () => (body ?? source).close(),
        });
    }

    async openRead(
        key: string,
        requested: RequestedByteRange | null,
        signal?: AbortSignal,
        ifMatch?: string,
    ): Promise<StorageRead> {
        let read: StorageRead;
        try {
            read = isFromStart(requested)
                ? await this.openFromStart(key, requested, signal, ifMatch)
                : await this.openSplit(key, requested, signal, ifMatch);
        } catch (error) {
            signal?.throwIfAborted();
            throw error;
        }
        const unverified =
            ifMatch !== undefined && usableVersion(read.version) !== ifMatch;
        if (signal?.aborted || unverified) {
            await read.body.cancel().catch(() => {});
            signal?.throwIfAborted();
            throw new StorageObjectChangedError();
        }
        return read;
    }

    /**
     * How an object is stored, with the version that was looked at. Rejects for an encrypted
     * object this instance's key does not open.
     */
    async inspect(
        key: string,
        signal?: AbortSignal,
    ): Promise<{ encrypted: boolean; version?: string }> {
        let read: StorageRead;
        try {
            read = await this.backend.openRead(key, PROBE_RANGE, signal);
        } catch (error) {
            signal?.throwIfAborted();
            if (
                error instanceof StorageRangeNotSatisfiableError &&
                error.totalSize === 0
            )
                return {
                    encrypted: false,
                    version: await this.currentVersion(key, signal),
                };
            throw error;
        }
        const source = fromWebBody(read.body);
        try {
            return {
                encrypted: this.classify(await readHead(source)) !== null,
                version: usableVersion(read.version),
            };
        } finally {
            await source.close();
        }
    }

    /** The current version of an object, when the backend can tell versions apart. */
    async currentVersion(
        key: string,
        signal?: AbortSignal,
    ): Promise<string | undefined> {
        const info = await this.backend.getObjectInfo?.(key, signal);
        return usableVersion(info?.version);
    }

    private async openSplit(
        key: string,
        requested: RequestedByteRange,
        signal: AbortSignal | undefined,
        ifMatch: string | undefined,
    ): Promise<StorageRead> {
        for (let attempt = 1; ; attempt++) {
            const read = await this.openAfterHead(
                key,
                requested,
                signal,
                ifMatch,
            );
            if (read !== CHANGED) return read;
            signal?.throwIfAborted();
            if (ifMatch !== undefined || attempt >= OPEN_ATTEMPTS)
                throw new StorageObjectChangedError();
        }
    }

    private async openFromStart(
        key: string,
        requested: RequestedByteRange | null,
        signal: AbortSignal | undefined,
        ifMatch: string | undefined,
    ): Promise<StorageRead> {
        const physical = fromStart(requested);
        let read: StorageRead;
        try {
            read = await this.backend.openRead(key, physical, signal, ifMatch);
        } catch (error) {
            signal?.throwIfAborted();
            if (
                error instanceof StorageRangeNotSatisfiableError &&
                error.totalSize === 0
            )
                return this.emptyObject(key, requested, signal, ifMatch);
            if (
                physical === null ||
                error instanceof StorageObjectMissingError ||
                error instanceof StorageObjectChangedError
            )
                throw error;
            read = await this.openUnranged(key, signal, ifMatch);
        }
        return this.serveRead(read, requested, signal);
    }

    private async serveRead(
        read: StorageRead,
        requested: RequestedByteRange | null,
        signal: AbortSignal | undefined,
    ): Promise<StorageRead> {
        const source = fromWebBody(read.body);
        try {
            return await this.serveFromStart(
                read,
                await readHead(source),
                source,
                requested,
                signal,
            );
        } catch (error) {
            await source.close();
            throw error;
        }
    }

    private async serveFromStart(
        read: StorageRead,
        head: Buffer,
        rest: ChunkSource,
        requested: RequestedByteRange | null,
        signal: AbortSignal | undefined,
    ): Promise<StorageRead> {
        const { totalSize, version } = read;
        const segmentKey = this.classify(head);
        if (segmentKey === null) {
            const whole = prefixed(head, rest);
            if (requested === null)
                return {
                    body: mediaBody(whole, totalSize, signal),
                    totalSize,
                    range: null,
                    version,
                };
            if (totalSize === null)
                throw new Error("Storage returned no object size for a range");
            const range = resolveByteRange(requested, totalSize);
            if (range === null) {
                await rest.close();
                return emptyRead(version);
            }
            const length = range.end - range.start + 1;
            return {
                body: mediaBody(
                    sliced(
                        whole,
                        range.start,
                        length,
                        range.end === lastByte(read),
                    ),
                    length,
                    signal,
                ),
                totalSize,
                range,
                version,
            };
        }

        const segments = prefixed(head.subarray(SEGMENTED_HEADER_LENGTH), rest);
        if (totalSize === null) {
            if (requested !== null)
                throw new Error("Storage returned no object size for a range");
            return {
                body: mediaBody(
                    decrypting(
                        segments,
                        new SegmentedDecryptor(segmentKey, {
                            physicalSize: null,
                        }),
                        true,
                    ),
                    null,
                    signal,
                ),
                totalSize: null,
                range: null,
                version,
            };
        }
        const plaintextSize = segmentedPlaintextSize(totalSize);
        if (plaintextSize === 0) {
            await authenticateEmpty(segments, segmentKey, totalSize);
            await rest.close();
            resolveByteRange(requested, 0);
            return emptyRead(version);
        }
        const range = resolveByteRange(requested, plaintextSize);
        if (range === null)
            return {
                body: mediaBody(
                    decrypting(
                        segments,
                        new SegmentedDecryptor(segmentKey, {
                            physicalSize: totalSize,
                        }),
                        true,
                    ),
                    plaintextSize,
                    signal,
                ),
                totalSize: plaintextSize,
                range: null,
                version,
            };
        const plan = segmentedReadPlan(range, totalSize);
        return {
            body: mediaBody(
                decrypting(
                    segments,
                    new SegmentedDecryptor(segmentKey, {
                        physicalSize: totalSize,
                        skip: range.start,
                        length: plan.length,
                    }),
                    plan.physical.end === lastByte(read),
                ),
                plan.length,
                signal,
            ),
            totalSize: plaintextSize,
            range,
            version,
        };
    }

    private async openAfterHead(
        key: string,
        requested: RequestedByteRange,
        signal: AbortSignal | undefined,
        ifMatch: string | undefined,
    ): Promise<StorageRead | typeof CHANGED> {
        let probe: StorageRead;
        try {
            probe = await this.backend.openRead(
                key,
                PROBE_RANGE,
                signal,
                ifMatch,
            );
        } catch (error) {
            signal?.throwIfAborted();
            if (
                error instanceof StorageRangeNotSatisfiableError &&
                error.totalSize === 0
            )
                return this.emptyObject(key, requested, signal, ifMatch);
            if (
                error instanceof StorageObjectMissingError ||
                error instanceof StorageObjectChangedError
            )
                throw error;
            return this.serveRead(
                await this.openUnranged(key, signal, ifMatch),
                requested,
                signal,
            );
        }

        const source = fromWebBody(probe.body);
        const version = usableVersion(probe.version);
        let segmentKey: SegmentKey | null;
        try {
            const head = await readHead(source);
            if (probe.range === null || head.length === probe.totalSize)
                return await this.serveFromStart(
                    probe,
                    head,
                    source,
                    requested,
                    signal,
                );
            if (version === undefined) {
                await source.close();
                return await this.openFromStart(
                    key,
                    requested,
                    signal,
                    ifMatch,
                );
            }
            segmentKey = this.classify(head);
        } catch (error) {
            await source.close();
            throw error;
        }
        await source.close();

        const physicalSize = probe.totalSize;
        if (segmentKey === null) {
            const range = resolveByteRange(requested, physicalSize);
            if (range === null) return emptyRead(version);
            const data = await this.openPinned(
                key,
                range,
                signal,
                version,
                physicalSize,
            );
            if (data === CHANGED) return CHANGED;
            if (data === null)
                return this.openFromStart(key, requested, signal, ifMatch);
            return { body: data.body, totalSize: physicalSize, range, version };
        }

        const range = resolveByteRange(
            requested,
            segmentedPlaintextSize(physicalSize),
        );
        if (range === null) return emptyRead(version);
        const plan = segmentedReadPlan(range, physicalSize);
        const data = await this.openPinned(
            key,
            plan.physical,
            signal,
            version,
            physicalSize,
        );
        if (data === CHANGED) return CHANGED;
        if (data === null)
            return this.openFromStart(key, requested, signal, ifMatch);
        return {
            body: mediaBody(
                decrypting(
                    fromWebBody(data.body),
                    new SegmentedDecryptor(segmentKey, {
                        firstSegment: plan.firstSegment,
                        physicalSize,
                        skip: plan.skip,
                        length: plan.length,
                    }),
                    true,
                ),
                plan.length,
                signal,
            ),
            totalSize: segmentedPlaintextSize(physicalSize),
            range,
            version,
        };
    }

    private async emptyObject(
        key: string,
        requested: RequestedByteRange | null,
        signal: AbortSignal | undefined,
        ifMatch: string | undefined,
    ): Promise<StorageRead> {
        if (ifMatch !== undefined) {
            const info = await this.backend.getObjectInfo?.(key, signal);
            if (usableVersion(info?.version) !== ifMatch || info?.size !== 0)
                throw new StorageObjectChangedError();
        }
        resolveByteRange(requested, 0);
        return emptyRead(ifMatch);
    }

    private async openUnranged(
        key: string,
        signal: AbortSignal | undefined,
        ifMatch: string | undefined,
    ): Promise<StorageRead> {
        try {
            return await this.backend.openRead(key, null, signal, ifMatch);
        } catch (error) {
            signal?.throwIfAborted();
            if (error instanceof StorageRangeNotSatisfiableError)
                throw new Error("Storage refused to read the whole object", {
                    cause: error,
                });
            throw error;
        }
    }

    private async openPinned(
        key: string,
        interval: ByteRange,
        signal: AbortSignal | undefined,
        version: string,
        physicalSize: number,
    ): Promise<StorageRead | typeof CHANGED | null> {
        let data: StorageRead;
        try {
            data = await this.backend.openRead(
                key,
                {
                    start: BigInt(interval.start),
                    end: BigInt(interval.end),
                },
                signal,
            );
        } catch (error) {
            signal?.throwIfAborted();
            if (
                error instanceof StorageRangeNotSatisfiableError ||
                error instanceof StorageObjectChangedError
            )
                return CHANGED;
            throw error;
        }
        const dataVersion = usableVersion(data.version);
        const matches =
            dataVersion === version &&
            data.totalSize === physicalSize &&
            data.range?.start === interval.start &&
            data.range.end === interval.end;
        if (matches) return data;
        await data.body.cancel().catch(() => {});
        if (dataVersion === undefined) return null;
        return CHANGED;
    }

    async getObjectSize(key: string, signal?: AbortSignal): Promise<number> {
        try {
            const size = await this.measure(key, signal);
            signal?.throwIfAborted();
            return size;
        } catch (error) {
            signal?.throwIfAborted();
            throw error;
        }
    }

    private async measure(
        key: string,
        signal: AbortSignal | undefined,
    ): Promise<number> {
        let read: StorageRead;
        try {
            read = await this.backend.openRead(key, PROBE_RANGE, signal);
        } catch (error) {
            signal?.throwIfAborted();
            if (
                error instanceof StorageRangeNotSatisfiableError &&
                error.totalSize === 0
            )
                return 0;
            if (
                error instanceof StorageObjectMissingError ||
                error instanceof StorageObjectChangedError
            )
                throw error;
            read = await this.openUnranged(key, signal, undefined);
        }
        const source = fromWebBody(read.body);
        let size: number;
        try {
            const head = await readHead(source);
            const segmentKey = this.classify(head);
            const physicalSize =
                read.totalSize ??
                (await this.sizeOfVersion(key, read.version, head, signal));
            size =
                segmentKey === null
                    ? physicalSize
                    : segmentedPlaintextSize(physicalSize);
            if (segmentKey !== null && size === 0)
                await authenticateEmpty(
                    prefixed(head.subarray(SEGMENTED_HEADER_LENGTH), source),
                    segmentKey,
                    physicalSize,
                );
        } finally {
            await source.close();
        }
        return size;
    }

    private async sizeOfVersion(
        key: string,
        version: string | undefined,
        head: Buffer,
        signal: AbortSignal | undefined,
    ): Promise<number> {
        const expected = usableVersion(version);
        if (expected === undefined || !this.backend.getObjectInfo)
            throw new Error("Storage returned no object size");
        const info = await this.backend.getObjectInfo(key, signal);
        if (usableVersion(info.version) !== expected)
            throw new Error("Storage returned no object size");
        const whole = head.length < PROBE_LENGTH;
        if (whole ? info.size !== head.length : info.size < head.length)
            throw new StorageObjectChangedError();
        return info.size;
    }

    async exists(key: string): Promise<boolean> {
        return this.backend.exists(key);
    }

    async getSignedUrl(key: string, expiresIn: number): Promise<string> {
        void key;
        void expiresIn;
        throw new Error(
            "Recording media has no direct storage URL; stream it through the application",
        );
    }

    async deleteFile(key: string, signal?: AbortSignal): Promise<void> {
        return this.backend.deleteFile(key, signal);
    }

    async testConnection(): Promise<boolean> {
        return this.backend.testConnection();
    }
}
