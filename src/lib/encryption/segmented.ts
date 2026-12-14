import {
    createCipheriv,
    createDecipheriv,
    createHash,
    randomBytes,
} from "node:crypto";
import type { ByteRange } from "@/lib/storage/types";

const ALGORITHM = "aes-256-gcm";

/** First bytes of every object in the segmented encrypted format. */
export const SEGMENTED_MAGIC: Buffer = Buffer.from([
    0x89, 0x43, 0x42, 0x58, 0x53, 0x0d, 0x0a, 0x1a,
]);
/** The only format version this build reads and writes. */
export const SEGMENTED_VERSION = 1;
/** Bytes of the fixed header in front of the first segment. */
export const SEGMENTED_HEADER_LENGTH = 96;
/** Plaintext bytes per segment; only the final segment may be shorter. */
export const SEGMENT_SIZE = 65_536;
/** Authentication tag bytes after every segment. */
export const SEGMENT_TAG_LENGTH = 16;

const SEGMENT_SIZE_LOG2 = 16;
const ENCRYPTED_SEGMENT = SEGMENT_SIZE + SEGMENT_TAG_LENGTH;
const MAX_SEGMENTS = 2 ** 32;
const KEY_LENGTH = 32;
const KEY_ID_OFFSET = 12;
const KEY_ID_LENGTH = 8;
const FILE_ID_OFFSET = 20;
const FILE_ID_LENGTH = 16;
const AUTHENTICATED_HEADER = 36;
const WRAP_IV_OFFSET = 36;
const WRAP_IV_LENGTH = 12;
const WRAPPED_KEY_OFFSET = 48;
const WRAP_TAG_OFFSET = 80;
const KEY_ID_LABEL = Buffer.from("chatterbox key id v1\0");
const WRAP_LABEL = Buffer.from("chatterbox:audio-dek:v1");

/** A stored object claims the segmented format but cannot be read as it. */
export class EncryptedObjectError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "EncryptedObjectError";
    }
}

/** The per-object data key and the header bytes every segment is bound to. */
export interface SegmentKey {
    readonly dataKey: Buffer;
    readonly context: Buffer;
}

function requireMasterKey(masterKey: Buffer): Buffer {
    if (masterKey.length !== KEY_LENGTH) {
        throw new Error("The encryption key must be 32 bytes");
    }
    return masterKey;
}

/** The 8-byte identifier of a master key, as written into every header it wraps. */
export function encryptionKeyId(masterKey: Buffer): Buffer {
    return createHash("sha256")
        .update(KEY_ID_LABEL)
        .update(requireMasterKey(masterKey))
        .digest()
        .subarray(0, KEY_ID_LENGTH);
}

function wrapAad(header: Buffer): Buffer {
    return Buffer.concat([
        WRAP_LABEL,
        header.subarray(0, AUTHENTICATED_HEADER),
    ]);
}

/** A fresh header with a new random data key wrapped under `masterKey`. */
export function createSegmentedHeader(masterKey: Buffer): {
    header: Buffer;
    key: SegmentKey;
} {
    const header = Buffer.alloc(SEGMENTED_HEADER_LENGTH);
    SEGMENTED_MAGIC.copy(header, 0);
    header[8] = SEGMENTED_VERSION;
    header[9] = SEGMENT_SIZE_LOG2;
    encryptionKeyId(masterKey).copy(header, KEY_ID_OFFSET);
    randomBytes(FILE_ID_LENGTH).copy(header, FILE_ID_OFFSET);
    const iv = randomBytes(WRAP_IV_LENGTH);
    iv.copy(header, WRAP_IV_OFFSET);
    const dataKey = randomBytes(KEY_LENGTH);
    const cipher = createCipheriv(ALGORITHM, masterKey, iv, {
        authTagLength: SEGMENT_TAG_LENGTH,
    });
    cipher.setAAD(wrapAad(header));
    Buffer.concat([cipher.update(dataKey), cipher.final()]).copy(
        header,
        WRAPPED_KEY_OFFSET,
    );
    cipher.getAuthTag().copy(header, WRAP_TAG_OFFSET);
    return {
        header,
        key: {
            dataKey,
            context: Buffer.from(header.subarray(0, AUTHENTICATED_HEADER)),
        },
    };
}

/**
 * Whether the first bytes of an object (up to the header length) start the segmented format.
 * @throws {EncryptedObjectError} If the magic matches but the header is short or of an unknown version.
 */
export function isSegmentedObject(prefix: Uint8Array): boolean {
    if (prefix.byteLength < SEGMENTED_MAGIC.length) return false;
    if (!SEGMENTED_MAGIC.equals(prefix.subarray(0, SEGMENTED_MAGIC.length)))
        return false;
    if (prefix.byteLength < SEGMENTED_HEADER_LENGTH) {
        throw new EncryptedObjectError(
            "Encrypted object is shorter than its header",
        );
    }
    if (prefix[8] !== SEGMENTED_VERSION) {
        throw new EncryptedObjectError(
            `Encrypted object has unsupported format version ${prefix[8]}`,
        );
    }
    if (
        prefix[9] !== SEGMENT_SIZE_LOG2 ||
        prefix[10] !== 0 ||
        prefix[11] !== 0
    ) {
        throw new EncryptedObjectError(
            "Encrypted object has an unsupported segment size or flags",
        );
    }
    return true;
}

function unwrapDataKey(header: Buffer, masterKey: Buffer): Buffer | null {
    const decipher = createDecipheriv(
        ALGORITHM,
        masterKey,
        header.subarray(WRAP_IV_OFFSET, WRAP_IV_OFFSET + WRAP_IV_LENGTH),
        { authTagLength: SEGMENT_TAG_LENGTH },
    );
    decipher.setAAD(wrapAad(header));
    decipher.setAuthTag(
        header.subarray(WRAP_TAG_OFFSET, WRAP_TAG_OFFSET + SEGMENT_TAG_LENGTH),
    );
    try {
        return Buffer.concat([
            decipher.update(
                header.subarray(WRAPPED_KEY_OFFSET, WRAP_TAG_OFFSET),
            ),
            decipher.final(),
        ]);
    } catch {
        return null;
    }
}

function hasKeyId(header: Uint8Array, masterKey: Buffer): boolean {
    return encryptionKeyId(masterKey).equals(
        header.subarray(KEY_ID_OFFSET, KEY_ID_OFFSET + KEY_ID_LENGTH),
    );
}

/**
 * Unwraps the data key of a segmented header with `masterKey`.
 * @throws {EncryptedObjectError} If the header is not segmented, names another key, or fails authentication.
 */
export function openSegmentedHeader(
    prefix: Uint8Array,
    masterKey: Buffer,
): SegmentKey {
    if (!isSegmentedObject(prefix)) {
        throw new EncryptedObjectError("Object is not in the encrypted format");
    }
    const header = Buffer.from(
        prefix.buffer,
        prefix.byteOffset,
        SEGMENTED_HEADER_LENGTH,
    );
    if (!hasKeyId(header, masterKey)) {
        const stored = header.subarray(
            KEY_ID_OFFSET,
            KEY_ID_OFFSET + KEY_ID_LENGTH,
        );
        throw new EncryptedObjectError(
            `Encrypted object uses key ${stored.toString("hex")}, current key is ${encryptionKeyId(masterKey).toString("hex")}`,
        );
    }
    const dataKey = unwrapDataKey(header, masterKey);
    if (dataKey === null) {
        throw new EncryptedObjectError(
            "Encrypted object header failed authentication",
        );
    }
    return {
        dataKey,
        context: Buffer.from(header.subarray(0, AUTHENTICATED_HEADER)),
    };
}

/**
 * Whether a prefix without the magic is a header of this key whose magic was damaged: the
 * version fields and the key ID are in place and the data key unwraps under the real magic.
 * `masterKey` is called only for a prefix with the version fields at offset 8.
 */
export function isDamagedSegmentedHeader(
    prefix: Uint8Array,
    masterKey: () => Buffer,
): boolean {
    if (prefix.byteLength < SEGMENTED_HEADER_LENGTH) return false;
    if (SEGMENTED_MAGIC.equals(prefix.subarray(0, SEGMENTED_MAGIC.length)))
        return false;
    if (
        prefix[8] !== SEGMENTED_VERSION ||
        prefix[9] !== SEGMENT_SIZE_LOG2 ||
        prefix[10] !== 0 ||
        prefix[11] !== 0
    )
        return false;
    const key = masterKey();
    if (!hasKeyId(prefix, key)) return false;
    const header = Buffer.from(prefix.subarray(0, SEGMENTED_HEADER_LENGTH));
    SEGMENTED_MAGIC.copy(header, 0);
    return unwrapDataKey(header, key) !== null;
}

function segmentParameters(
    key: SegmentKey,
    index: number,
    final: boolean,
): { nonce: Buffer; aad: Buffer } {
    if (!Number.isInteger(index) || index < 0 || index >= MAX_SEGMENTS) {
        throw new EncryptedObjectError("Segment index is out of range");
    }
    const nonce = Buffer.alloc(12);
    nonce.writeUInt32BE(index, 7);
    nonce[11] = final ? 1 : 0;
    const aad = Buffer.alloc(AUTHENTICATED_HEADER + 5);
    key.context.copy(aad, 0);
    aad.writeUInt32BE(index, AUTHENTICATED_HEADER);
    aad[AUTHENTICATED_HEADER + 4] = final ? 1 : 0;
    return { nonce, aad };
}

function sealParts(
    key: SegmentKey,
    index: number,
    final: boolean,
    parts: readonly Uint8Array[],
): Buffer[] {
    let length = 0;
    for (const part of parts) length += part.byteLength;
    if (length > SEGMENT_SIZE) {
        throw new Error("Segment exceeds the segment size");
    }
    const { nonce, aad } = segmentParameters(key, index, final);
    const cipher = createCipheriv(ALGORITHM, key.dataKey, nonce, {
        authTagLength: SEGMENT_TAG_LENGTH,
    });
    cipher.setAAD(aad);
    const out: Buffer[] = [];
    for (const part of parts) {
        const sealed = cipher.update(part);
        if (sealed.length > 0) out.push(sealed);
    }
    cipher.final();
    out.push(cipher.getAuthTag());
    return out;
}

function openParts(
    key: SegmentKey,
    index: number,
    final: boolean,
    parts: readonly Uint8Array[],
): Buffer[] {
    let length = 0;
    for (const part of parts) length += part.byteLength;
    if (length < SEGMENT_TAG_LENGTH || length > ENCRYPTED_SEGMENT) {
        throw new EncryptedObjectError(
            `Encrypted segment ${index} is malformed`,
        );
    }
    const bodyLength = length - SEGMENT_TAG_LENGTH;
    const body: Uint8Array[] = [];
    const tag: Uint8Array[] = [];
    let offset = 0;
    for (const part of parts) {
        const split = Math.max(
            0,
            Math.min(part.byteLength, bodyLength - offset),
        );
        if (split > 0) body.push(part.subarray(0, split));
        if (split < part.byteLength) tag.push(part.subarray(split));
        offset += part.byteLength;
    }
    const { nonce, aad } = segmentParameters(key, index, final);
    const decipher = createDecipheriv(ALGORITHM, key.dataKey, nonce, {
        authTagLength: SEGMENT_TAG_LENGTH,
    });
    decipher.setAAD(aad);
    decipher.setAuthTag(
        tag.length === 1 ? Buffer.from(tag[0]) : Buffer.concat(tag),
    );
    const out: Buffer[] = [];
    try {
        for (const part of body) {
            const opened = decipher.update(part);
            if (opened.length > 0) out.push(opened);
        }
        decipher.final();
    } catch {
        throw new EncryptedObjectError(
            `Encrypted segment ${index} failed authentication`,
        );
    }
    return out;
}

/** Encrypts one segment of at most `SEGMENT_SIZE` bytes; returns ciphertext then tag. */
export function encryptSegment(
    key: SegmentKey,
    index: number,
    final: boolean,
    plaintext: Uint8Array,
): Buffer {
    return Buffer.concat(sealParts(key, index, final, [plaintext]));
}

function corruptSize(): EncryptedObjectError {
    return new EncryptedObjectError(
        "Encrypted object size does not match its format",
    );
}

/**
 * Number of segments in a segmented object of `physicalSize` bytes.
 * @throws {EncryptedObjectError} If no valid object has that size.
 */
export function segmentCount(physicalSize: number): number {
    const body = physicalSize - SEGMENTED_HEADER_LENGTH;
    if (!Number.isSafeInteger(physicalSize) || body < SEGMENT_TAG_LENGTH)
        throw corruptSize();
    const count = Math.ceil(body / ENCRYPTED_SEGMENT);
    const last = body - (count - 1) * ENCRYPTED_SEGMENT - SEGMENT_TAG_LENGTH;
    if (last < 0 || (last === 0 && count > 1) || count > MAX_SEGMENTS)
        throw corruptSize();
    return count;
}

/**
 * Plaintext size of a segmented object of `physicalSize` bytes.
 * @throws {EncryptedObjectError} If no valid object has that size.
 */
export function segmentedPlaintextSize(physicalSize: number): number {
    return (
        physicalSize -
        SEGMENTED_HEADER_LENGTH -
        segmentCount(physicalSize) * SEGMENT_TAG_LENGTH
    );
}

/** Physical size of the segmented encoding of `plaintextSize` bytes. */
export function segmentedPhysicalSize(plaintextSize: number): number {
    const count = Math.max(1, Math.ceil(plaintextSize / SEGMENT_SIZE));
    return SEGMENTED_HEADER_LENGTH + plaintextSize + count * SEGMENT_TAG_LENGTH;
}

/** What to read and decrypt for one resolved plaintext interval. */
export interface SegmentedReadPlan {
    /** Inclusive physical byte range covering every needed segment. */
    physical: ByteRange;
    /** Index of the segment at `physical.start`. */
    firstSegment: number;
    /** Plaintext bytes to drop from the first segment. */
    skip: number;
    /** Plaintext bytes in the interval. */
    length: number;
}

/**
 * Maps a plaintext interval, already resolved against the plaintext size, onto whole segments.
 * @throws {EncryptedObjectError} If no valid object has `physicalSize` bytes.
 */
export function segmentedReadPlan(
    range: ByteRange,
    physicalSize: number,
): SegmentedReadPlan {
    const plaintextSize = segmentedPlaintextSize(physicalSize);
    if (
        range.start < 0 ||
        range.end < range.start ||
        range.end >= plaintextSize
    )
        throw new RangeError("Range is outside the plaintext");
    const first = Math.floor(range.start / SEGMENT_SIZE);
    const last = Math.floor(range.end / SEGMENT_SIZE);
    return {
        physical: {
            start: SEGMENTED_HEADER_LENGTH + first * ENCRYPTED_SEGMENT,
            end: Math.min(
                physicalSize - 1,
                SEGMENTED_HEADER_LENGTH + (last + 1) * ENCRYPTED_SEGMENT - 1,
            ),
        },
        firstSegment: first,
        skip: range.start - first * SEGMENT_SIZE,
        length: range.end - range.start + 1,
    };
}

/**
 * Physical end (inclusive) that covers plaintext bytes `0..end` whether the object is
 * segmented or not, so one read from offset 0 serves either format.
 */
export function physicalEndCovering(end: bigint): bigint {
    return (
        BigInt(SEGMENTED_HEADER_LENGTH) +
        (end / BigInt(SEGMENT_SIZE) + BigInt(1)) * BigInt(ENCRYPTED_SEGMENT) -
        BigInt(1)
    );
}

const EMPTY = Buffer.alloc(0);

class ByteQueue {
    private chunks: Buffer[] = [];
    private head = 0;
    private offset = 0;
    length = 0;

    push(chunk: Uint8Array): void {
        if (chunk.byteLength === 0) return;
        this.chunks.push(
            Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength),
        );
        this.length += chunk.byteLength;
    }

    takeParts(count: number): Buffer[] {
        const parts: Buffer[] = [];
        let left = count;
        while (left > 0) {
            const chunk = this.chunks[this.head];
            const part = chunk.subarray(
                this.offset,
                Math.min(chunk.length, this.offset + left),
            );
            parts.push(part);
            left -= part.length;
            this.advance(chunk, part.length);
        }
        return parts;
    }

    private advance(chunk: Buffer, count: number): void {
        this.offset += count;
        this.length -= count;
        if (this.offset < chunk.length) return;
        this.offset = 0;
        this.chunks[this.head++] = EMPTY;
        if (this.head === this.chunks.length) {
            this.chunks = [];
            this.head = 0;
        } else if (this.head >= 1024) {
            this.chunks = this.chunks.slice(this.head);
            this.head = 0;
        }
    }
}

/**
 * Push-based encryption into the segmented format under a fresh data key. `header` goes first;
 * a full segment is held back until the next byte or `end()` decides whether it is final.
 */
export class SegmentedEncryptor {
    readonly header: Buffer;
    private readonly key: SegmentKey;
    private readonly queue = new ByteQueue();
    private index = 0;
    private ended = false;

    constructor(masterKey: Buffer) {
        const { header, key } = createSegmentedHeader(masterKey);
        this.header = header;
        this.key = key;
    }

    /** Encrypts every segment that `chunk` completes and is known not to be final. */
    push(chunk: Uint8Array): Buffer[] {
        if (this.ended) throw new Error("Encryptor already ended");
        this.queue.push(chunk);
        const out: Buffer[] = [];
        while (this.queue.length > SEGMENT_SIZE) {
            out.push(
                ...sealParts(
                    this.key,
                    this.index++,
                    false,
                    this.queue.takeParts(SEGMENT_SIZE),
                ),
            );
        }
        return out;
    }

    /** Encrypts the final segment. */
    end(): Buffer[] {
        if (this.ended) return [];
        this.ended = true;
        return sealParts(
            this.key,
            this.index,
            true,
            this.queue.takeParts(this.queue.length),
        );
    }
}

/** Encrypts a byte stream into the segmented format: header first, then segments. */
export async function* encryptSegmented(
    source: AsyncIterable<Uint8Array>,
    masterKey: Buffer,
): AsyncGenerator<Buffer> {
    const encryptor = new SegmentedEncryptor(masterKey);
    yield encryptor.header;
    for await (const chunk of source) yield* encryptor.push(chunk);
    yield* encryptor.end();
}

/** Encrypts a whole buffer into the segmented format. */
export function encryptSegmentedBuffer(
    plaintext: Uint8Array,
    masterKey: Buffer,
): Buffer {
    const { header, key } = createSegmentedHeader(masterKey);
    const parts: Buffer[] = [header];
    const count = Math.max(1, Math.ceil(plaintext.byteLength / SEGMENT_SIZE));
    for (let index = 0; index < count; index++) {
        parts.push(
            encryptSegment(
                key,
                index,
                index === count - 1,
                plaintext.subarray(
                    index * SEGMENT_SIZE,
                    (index + 1) * SEGMENT_SIZE,
                ),
            ),
        );
    }
    return Buffer.concat(parts);
}

/** Where a segment stream starts and how much plaintext to yield from it. */
export interface SegmentedDecryptOptions {
    /** Index of the segment the source starts at. */
    firstSegment?: number;
    /** Physical size of the whole object, or null to find the final segment at the end of the source. */
    physicalSize: number | null;
    /** Plaintext bytes to drop from the first segment. */
    skip?: number;
    /** Plaintext bytes to yield, or null for everything through the final segment. */
    length?: number | null;
}

function truncated(index: number): EncryptedObjectError {
    return new EncryptedObjectError(
        `Encrypted object ends inside segment ${index}`,
    );
}

/**
 * Push-based decryption of segment bytes (everything after the header, or a run of whole
 * segments). Returns only authenticated plaintext and is `done` after `length` bytes or the
 * final segment. Methods throw `EncryptedObjectError` on a failed tag, truncation, reordering
 * or a missing final segment.
 */
export class SegmentedDecryptor {
    private readonly queue = new ByteQueue();
    private readonly count: number | null;
    private readonly lastLength: number;
    private index: number;
    private skip: number;
    private remaining: number;
    private finished = false;

    constructor(
        private readonly key: SegmentKey,
        options: SegmentedDecryptOptions,
    ) {
        this.index = options.firstSegment ?? 0;
        this.skip = options.skip ?? 0;
        this.remaining = options.length ?? Number.POSITIVE_INFINITY;
        if (options.physicalSize === null) {
            this.count = null;
            this.lastLength = 0;
        } else {
            this.count = segmentCount(options.physicalSize);
            this.lastLength =
                options.physicalSize -
                SEGMENTED_HEADER_LENGTH -
                (this.count - 1) * ENCRYPTED_SEGMENT;
            if (this.index >= this.count) throw truncated(this.index);
        }
    }

    /** Whether the requested plaintext has been returned in full. */
    get done(): boolean {
        return this.finished || this.remaining === 0;
    }

    /** Decrypts every segment that `chunk` completes. */
    push(chunk: Uint8Array): Buffer[] {
        if (this.done) return [];
        this.queue.push(chunk);
        const out: Buffer[] = [];
        for (;;) {
            if (this.done) return out;
            let segment: number;
            let final: boolean;
            if (this.count === null) {
                if (this.queue.length <= ENCRYPTED_SEGMENT) return out;
                segment = ENCRYPTED_SEGMENT;
                final = false;
            } else {
                final = this.index === this.count - 1;
                segment = final ? this.lastLength : ENCRYPTED_SEGMENT;
                if (this.queue.length < segment) return out;
            }
            this.decrypt(segment, final, out);
        }
    }

    /** Decrypts what is left once the source has ended. */
    end(): Buffer[] {
        const out: Buffer[] = [];
        if (this.done) return out;
        if (
            this.count !== null ||
            this.queue.length < SEGMENT_TAG_LENGTH ||
            this.queue.length > ENCRYPTED_SEGMENT
        ) {
            throw truncated(this.index);
        }
        if (this.queue.length === SEGMENT_TAG_LENGTH && this.index > 0)
            throw corruptSize();
        this.decrypt(this.queue.length, true, out);
        return out;
    }

    private decrypt(segment: number, final: boolean, out: Buffer[]): void {
        const opened = openParts(
            this.key,
            this.index,
            final,
            this.queue.takeParts(segment),
        );
        for (const plaintext of opened) {
            const start = Math.min(this.skip, plaintext.length);
            this.skip -= start;
            const end = Math.min(plaintext.length, start + this.remaining);
            this.remaining -= end - start;
            if (end > start) out.push(plaintext.subarray(start, end));
        }
        if (final) this.finished = true;
        else this.index++;
    }
}

/**
 * Decrypts a stream of segment bytes; see `SegmentedDecryptor`.
 * @throws {EncryptedObjectError} On a failed tag, truncation, reordering or a missing final segment.
 */
export async function* decryptSegmented(
    source: AsyncIterable<Uint8Array>,
    key: SegmentKey,
    options: SegmentedDecryptOptions,
): AsyncGenerator<Buffer> {
    const decryptor = new SegmentedDecryptor(key, options);
    const iterator = source[Symbol.asyncIterator]();
    let ended = false;
    try {
        while (!decryptor.done) {
            const next = await iterator.next();
            if (next.done) {
                ended = true;
                yield* decryptor.end();
                return;
            }
            yield* decryptor.push(next.value);
        }
    } finally {
        if (!ended) await iterator.return?.();
    }
}
