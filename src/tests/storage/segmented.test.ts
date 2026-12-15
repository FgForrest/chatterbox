import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { sniffAudio } from "@/lib/audio/sniff";
import {
    createSegmentedHeader,
    decryptSegmented,
    EncryptedObjectError,
    encryptionKeyId,
    encryptSegment,
    encryptSegmented,
    encryptSegmentedBuffer,
    isDamagedSegmentedHeader,
    isSegmentedObject,
    openSegmentedHeader,
    physicalEndCovering,
    SEGMENT_SIZE,
    SEGMENT_TAG_LENGTH,
    SEGMENTED_HEADER_LENGTH,
    SEGMENTED_MAGIC,
    SegmentedDecryptor,
    SegmentedEncryptor,
    segmentCount,
    segmentedPhysicalSize,
    segmentedPlaintextSize,
    segmentedReadPlan,
} from "@/lib/encryption/segmented";
import { resolveByteRange } from "@/lib/storage/byte-range";
import { StorageRangeNotSatisfiableError } from "@/lib/storage/errors";
import type { RequestedByteRange } from "@/lib/storage/types";
import { SEGMENTED_V1_VECTOR } from "../fixtures/segmented-v1";

const S = SEGMENT_SIZE;
const H = SEGMENTED_HEADER_LENGTH;
const T = SEGMENT_TAG_LENGTH;
const B = S + T;
const masterKey = Buffer.alloc(32, 7);
const otherKey = Buffer.alloc(32, 9);

function seeded(seed: number) {
    let state = seed >>> 0;
    return (max: number) => {
        state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
        return state % max;
    };
}

function patterned(length: number, seed = 1): Buffer {
    const next = seeded(seed);
    const out = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i++) out[i] = next(256);
    return out;
}

async function* chunked(
    data: Buffer,
    sizes: readonly number[],
): AsyncGenerator<Buffer> {
    let offset = 0;
    let turn = 0;
    while (offset < data.length) {
        const size = Math.max(1, sizes[turn++ % sizes.length]);
        yield data.subarray(offset, offset + size);
        offset += size;
    }
}

async function collect(source: AsyncIterable<Uint8Array>): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const part of source) parts.push(Buffer.from(part));
    return Buffer.concat(parts);
}

async function encrypt(
    plaintext: Buffer,
    sizes: readonly number[] = [S],
    key = masterKey,
): Promise<Buffer> {
    return collect(encryptSegmented(chunked(plaintext, sizes), key));
}

async function decrypt(
    object: Buffer,
    options: { knownSize?: boolean; key?: Buffer; sizes?: number[] } = {},
): Promise<Buffer> {
    const key = openSegmentedHeader(
        object.subarray(0, H),
        options.key ?? masterKey,
    );
    return collect(
        decryptSegmented(
            chunked(object.subarray(H), options.sizes ?? [4096]),
            key,
            {
                physicalSize:
                    options.knownSize === false ? null : object.length,
            },
        ),
    );
}

function expectBytes(actual: Buffer, expected: Buffer) {
    expect(actual.length).toBe(expected.length);
    expect(actual.equals(expected)).toBe(true);
}

function segmentAt(object: Buffer, index: number): Buffer {
    return object.subarray(
        H + index * B,
        Math.min(object.length, H + (index + 1) * B),
    );
}

const roundTripSizes = [0, 1, S - 1, S, S + 1, 2 * S, 3 * S + 5];

describe("segmented format: round trip", () => {
    it.each(roundTripSizes)("encrypts and decrypts %i bytes", async (size) => {
        const plaintext = patterned(size, size + 1);
        for (const sizes of [[1], [7, 3, 4096], [S], [S + 3], [3 * S + 11]]) {
            if (sizes[0] === 1 && size > S + 1) continue;
            const object = await encrypt(plaintext, sizes);
            expect(object.length).toBe(segmentedPhysicalSize(size));
            expect(segmentedPlaintextSize(object.length)).toBe(size);
            expectBytes(await decrypt(object), plaintext);
            expectBytes(await decrypt(object, { knownSize: false }), plaintext);
            expectBytes(
                await decrypt(object, { sizes: [1, 5, B + 1] }),
                plaintext,
            );
        }
    });

    it("feeds one byte at a time across a segment boundary", async () => {
        const plaintext = patterned(S + 2, 3);
        const object = await encrypt(plaintext, [1]);
        expectBytes(await decrypt(object, { sizes: [1] }), plaintext);
        expectBytes(
            await decrypt(object, { sizes: [1], knownSize: false }),
            plaintext,
        );
    });

    it("writes the same layout from a buffer as from a stream", async () => {
        for (const size of roundTripSizes) {
            const plaintext = patterned(size, 5);
            const object = encryptSegmentedBuffer(plaintext, masterKey);
            expect(object.length).toBe(segmentedPhysicalSize(size));
            expectBytes(await decrypt(object), plaintext);
        }
    });

    it("uses a fresh data key and file id for every object", async () => {
        const plaintext = patterned(100);
        const first = await encrypt(plaintext);
        const second = await encrypt(plaintext);
        expect(first.subarray(20, 36)).not.toEqual(second.subarray(20, 36));
        expect(first.subarray(H)).not.toEqual(second.subarray(H));
    });

    it("writes the documented header", async () => {
        const object = await encrypt(Buffer.from("x"));
        expect(object.subarray(0, 8)).toEqual(SEGMENTED_MAGIC);
        expect(object[8]).toBe(1);
        expect(object[9]).toBe(16);
        expect(object.readUInt16BE(10)).toBe(0);
        const expectedId = createHash("sha256")
            .update(Buffer.from("chatterbox key id v1\0"))
            .update(masterKey)
            .digest()
            .subarray(0, 8);
        expect(object.subarray(12, 20)).toEqual(expectedId);
        expect(encryptionKeyId(masterKey)).toEqual(expectedId);
        expect(object.length).toBe(H + 1 + T);
    });
});

describe("segmented format: tampering", () => {
    const plaintext = patterned(3 * S + 100, 11);
    let object: Buffer;

    async function rejects(bytes: Buffer, knownSize = true) {
        await expect(
            decrypt(bytes, { knownSize }).then(() => "decrypted"),
        ).rejects.toBeInstanceOf(EncryptedObjectError);
    }

    it("rejects a changed byte in every segment", async () => {
        object = await encrypt(plaintext);
        for (let index = 0; index < segmentCount(object.length); index++) {
            for (const offset of [
                0,
                100,
                segmentAt(object, index).length - 1,
            ]) {
                const changed = Buffer.from(object);
                changed[H + index * B + offset] ^= 0x01;
                await rejects(changed);
                await rejects(changed, false);
            }
        }
    });

    it("rejects a changed header, wrapped key or wrap tag", async () => {
        object = await encrypt(plaintext);
        for (const offset of [20, 35, 36, 47, 48, 79, 80, 95]) {
            const changed = Buffer.from(object);
            changed[offset] ^= 0x01;
            expect(() =>
                openSegmentedHeader(changed.subarray(0, H), masterKey),
            ).toThrow(EncryptedObjectError);
        }
    });

    it("names both keys when the object was written under another key", async () => {
        object = await encrypt(plaintext, [S], otherKey);
        expect(() =>
            openSegmentedHeader(object.subarray(0, H), masterKey),
        ).toThrow(
            `uses key ${encryptionKeyId(otherKey).toString("hex")}, current key is ${encryptionKeyId(masterKey).toString("hex")}`,
        );
    });

    it("rejects an unknown version, segment size or flags instead of passing it through", async () => {
        object = await encrypt(plaintext);
        for (const [offset, value] of [
            [8, 2],
            [9, 20],
            [11, 1],
        ] as const) {
            const changed = Buffer.from(object);
            changed[offset] = value;
            expect(() => isSegmentedObject(changed.subarray(0, H))).toThrow(
                EncryptedObjectError,
            );
        }
        expect(() => isSegmentedObject(object.subarray(0, 50))).toThrow(
            EncryptedObjectError,
        );
    });

    it("rejects truncation at a segment boundary and inside a segment", async () => {
        object = await encrypt(plaintext);
        await rejects(object.subarray(0, H + 2 * B));
        await rejects(object.subarray(0, H + 2 * B), false);
        await rejects(object.subarray(0, H + 2 * B + 40));
        await rejects(object.subarray(0, H + 2 * B + 40), false);
        await rejects(object.subarray(0, object.length - 1), false);
        await rejects(object.subarray(0, H), false);
    });

    it("rejects reordered, duplicated and appended segments", async () => {
        object = await encrypt(plaintext);
        const [first, second, third, last] = [0, 1, 2, 3].map((index) =>
            segmentAt(object, index),
        );
        const header = object.subarray(0, H);
        const assembled = (...parts: Buffer[]) =>
            Buffer.concat([header, ...parts]);
        await rejects(assembled(second, first, third, last));
        await rejects(assembled(second, first, third, last), false);
        await rejects(assembled(first, first, second, third, last));
        await rejects(assembled(first, first, second, third, last), false);
        await rejects(assembled(first, second, third, last, last), false);
        await rejects(assembled(first, second, third, last, first), false);
    });

    it("rejects a segment moved in from another object", async () => {
        object = await encrypt(plaintext);
        const other = await encrypt(plaintext);
        const mixed = Buffer.concat([
            object.subarray(0, H + B),
            segmentAt(other, 1),
            object.subarray(H + 2 * B),
        ]);
        await rejects(mixed);
    });

    it("rejects an empty final segment after a full one, also when the size is unknown", async () => {
        const { header, key } = createSegmentedHeader(masterKey);
        const forged = Buffer.concat([
            header,
            encryptSegment(key, 0, false, patterned(S, 1)),
            encryptSegment(key, 1, true, Buffer.alloc(0)),
        ]);
        await rejects(forged);
        await rejects(forged, false);
    });

    it("rejects a final segment that lost its final flag", async () => {
        const { header, key } = createSegmentedHeader(masterKey);
        const forged = Buffer.concat([
            header,
            encryptSegment(key, 0, false, patterned(S, 1)),
            encryptSegment(key, 1, false, patterned(10, 2)),
        ]);
        await rejects(forged);
        await rejects(forged, false);
        const early = Buffer.concat([
            header,
            encryptSegment(key, 0, true, patterned(S, 1)),
            encryptSegment(key, 1, true, patterned(10, 2)),
        ]);
        await rejects(early);
        await rejects(early, false);
    });
});

describe("segmented format: detection", () => {
    const sample = readFileSync(
        join(process.cwd(), "src/tests/fixtures/sample.mp3"),
    );
    const fixtures: Record<string, Buffer> = {
        "mp3 with ID3": sample,
        "mp3 frame sync": Buffer.from([
            0xff,
            0xfb,
            0x90,
            0x64,
            ...Array(120).fill(0),
        ]),
        "adts aac": Buffer.from([
            0xff,
            0xf1,
            0x50,
            0x80,
            ...Array(120).fill(0),
        ]),
        ogg: Buffer.from(`OggS${"\0".repeat(120)}`),
        webm: Buffer.from([0x1a, 0x45, 0xdf, 0xa3, ...Array(120).fill(0)]),
        mp4: Buffer.concat([
            Buffer.from([0, 0, 0, 0x20]),
            Buffer.from(`ftypM4A ${"\0".repeat(120)}`),
        ]),
        wav: Buffer.from(`RIFF\0\0\0\0WAVEfmt ${"\0".repeat(120)}`),
        flac: Buffer.from(`fLaC${"\0".repeat(120)}`),
        empty: Buffer.alloc(0),
        "shorter than the magic": SEGMENTED_MAGIC.subarray(0, 7),
    };

    it.each(
        Object.entries(fixtures),
    )("reads %s as plaintext", (_name, bytes) => {
        expect(isSegmentedObject(bytes.subarray(0, H))).toBe(false);
    });

    it.each([
        0, 1, 2, 3, 4, 5, 6, 7,
    ])("recognises an object of this key whose magic byte %i is damaged", async (offset) => {
        const object = await encrypt(patterned(500));
        object[offset] ^= 0x01;
        expect(isSegmentedObject(object.subarray(0, H))).toBe(false);
        expect(
            isDamagedSegmentedHeader(object.subarray(0, H), () => masterKey),
        ).toBe(true);
    });

    it("leaves plaintext with the version fields at offset 8 and objects it cannot authenticate alone", async () => {
        const lookalike = patterned(H, 3);
        lookalike.set([0x01, 0x10, 0x00, 0x00], 8);
        const keyRead = { count: 0 };
        const key = () => {
            keyRead.count++;
            return masterKey;
        };
        expect(isDamagedSegmentedHeader(lookalike, key)).toBe(false);
        encryptionKeyId(masterKey).copy(lookalike, 12);
        expect(isDamagedSegmentedHeader(lookalike, key)).toBe(false);
        const foreign = await encrypt(patterned(500), [S], otherKey);
        foreign[0] ^= 0x01;
        expect(isDamagedSegmentedHeader(foreign.subarray(0, H), key)).toBe(
            false,
        );
        const intact = await encrypt(patterned(500));
        expect(isDamagedSegmentedHeader(intact.subarray(0, H), key)).toBe(
            false,
        );
        expect(isDamagedSegmentedHeader(patterned(H, 4), key)).toBe(false);
        expect(keyRead.count).toBe(3);
        for (const bytes of Object.values(fixtures))
            expect(isDamagedSegmentedHeader(bytes.subarray(0, H), key)).toBe(
                false,
            );
    });

    it("never looks like an accepted audio container", async () => {
        const object = await encrypt(patterned(500));
        expect(isSegmentedObject(object.subarray(0, H))).toBe(true);
        expect(sniffAudio(object).container).toBe("unknown");
    });
});

describe("segmented format: sizes and ranges", () => {
    it("inverts the physical size for every shape", () => {
        for (const size of [
            0,
            1,
            15,
            16,
            17,
            S - 1,
            S,
            S + 1,
            5 * S,
            5 * S + 1,
        ]) {
            const physical = segmentedPhysicalSize(size);
            expect(segmentedPlaintextSize(physical)).toBe(size);
            expect(segmentCount(physical)).toBe(
                Math.max(1, Math.ceil(size / S)),
            );
        }
    });

    it("rejects physical sizes no object can have", () => {
        for (const size of [
            0,
            50,
            H,
            H + T - 1,
            H + B + 1,
            H + B + T,
            H + 2 * B + 5,
        ])
            expect(() => segmentedPlaintextSize(size)).toThrow(
                EncryptedObjectError,
            );
    });

    it("covers either format from offset zero", () => {
        for (const end of [0, 1, S - 1, S, 3 * S + 9]) {
            const covering = Number(physicalEndCovering(BigInt(end)));
            expect(covering).toBeGreaterThanOrEqual(end);
            expect(covering).toBe(H + (Math.floor(end / S) + 1) * B - 1);
        }
    });

    it("maps random ranges onto segments exactly like a slice of the plaintext", async () => {
        const next = seeded(42);
        for (const size of [1, 2, S - 1, S, S + 1, 2 * S + 7, 4 * S]) {
            const plaintext = patterned(size, size);
            const object = encryptSegmentedBuffer(plaintext, masterKey);
            const key = openSegmentedHeader(object.subarray(0, H), masterKey);
            const requests: RequestedByteRange[] = [
                { start: BigInt(0), end: null },
                { start: BigInt(size - 1), end: null },
                { suffixLength: BigInt(1) },
                { suffixLength: BigInt(size + 10) },
                { start: BigInt(Math.min(S, size - 1)), end: BigInt(size * 2) },
            ];
            for (let i = 0; i < 30; i++) {
                const start = next(size);
                requests.push(
                    next(4) === 0
                        ? { suffixLength: BigInt(1 + next(size)) }
                        : {
                              start: BigInt(start),
                              end: BigInt(start + next(size)),
                          },
                );
            }
            for (const requested of requests) {
                const range = resolveByteRange(requested, size);
                if (!range) throw new Error("Expected a range");
                const plan = segmentedReadPlan(range, object.length);
                const read = await collect(
                    decryptSegmented(
                        chunked(
                            object.subarray(
                                plan.physical.start,
                                plan.physical.end + 1,
                            ),
                            [1000],
                        ),
                        key,
                        {
                            firstSegment: plan.firstSegment,
                            physicalSize: object.length,
                            skip: plan.skip,
                            length: plan.length,
                        },
                    ),
                );
                expectBytes(
                    read,
                    plaintext.subarray(range.start, range.end + 1),
                );
                expect(
                    plan.physical.end - plan.physical.start + 1,
                ).toBeLessThanOrEqual(
                    (Math.floor(range.end / S) -
                        Math.floor(range.start / S) +
                        1) *
                        B,
                );
            }
        }
    });

    it("leaves a range past the plaintext to the 416 path", () => {
        const object = encryptSegmentedBuffer(patterned(10), masterKey);
        const size = segmentedPlaintextSize(object.length);
        expect(() =>
            resolveByteRange({ start: BigInt(10), end: null }, size),
        ).toThrow(StorageRangeNotSatisfiableError);
        expect(() =>
            segmentedReadPlan({ start: 5, end: 10 }, object.length),
        ).toThrow(RangeError);
    });
});

describe("segmented format: stream lifecycle", () => {
    it("closes the source when the reader stops early", async () => {
        const object = encryptSegmentedBuffer(patterned(4 * S), masterKey);
        let closed = false;
        async function* source() {
            try {
                yield* chunked(object.subarray(H), [1000]);
            } finally {
                closed = true;
            }
        }
        const key = openSegmentedHeader(object.subarray(0, H), masterKey);
        for await (const part of decryptSegmented(source(), key, {
            physicalSize: null,
        })) {
            expect(part.length).toBeGreaterThan(0);
            break;
        }
        expect(closed).toBe(true);
    });

    it("stops reading after the requested length", async () => {
        const object = encryptSegmentedBuffer(patterned(4 * S), masterKey);
        let pulled = 0;
        async function* source() {
            for await (const part of chunked(object.subarray(H), [1000])) {
                pulled += part.length;
                yield part;
            }
        }
        const key = openSegmentedHeader(object.subarray(0, H), masterKey);
        const read = await collect(
            decryptSegmented(source(), key, {
                physicalSize: object.length,
                length: 10,
            }),
        );
        expect(read.length).toBe(10);
        expect(pulled).toBeLessThan(B + 1000);
    });

    it("propagates a source failure in the middle of encryption", async () => {
        async function* failing() {
            yield randomBytes(S + 10);
            throw new Error("source failed");
        }
        await expect(
            collect(encryptSegmented(failing(), masterKey)),
        ).rejects.toThrow("source failed");
    });

    it("holds back a full segment until the end decides it is final", async () => {
        const parts: Buffer[] = [];
        let fed = 0;
        async function* source() {
            fed = S;
            yield patterned(S);
        }
        for await (const part of encryptSegmented(source(), masterKey))
            parts.push(part);
        expect(fed).toBe(S);
        expect(parts[0].length).toBe(H);
        expect(Buffer.concat(parts.slice(1)).length).toBe(B);
    });
});

describe("segmented format: the fixed v1 vector", () => {
    const vector = SEGMENTED_V1_VECTOR;
    const object = readFileSync(
        join(process.cwd(), "src/tests/fixtures", vector.file),
    );
    const key = Buffer.from(vector.masterKey, "hex");

    function vectorPlaintext(start: number, end: number): Buffer {
        return Buffer.from(
            Array.from(
                { length: end - start + 1 },
                (_, i) => ((start + i) * 7 + 3) & 0xff,
            ),
        );
    }

    async function range(requested: RequestedByteRange): Promise<Buffer> {
        const resolved = resolveByteRange(requested, vector.plaintextSize);
        if (!resolved) throw new Error("Expected a range");
        const plan = segmentedReadPlan(resolved, object.length);
        return collect(
            decryptSegmented(
                chunked(
                    object.subarray(plan.physical.start, plan.physical.end + 1),
                    [1000],
                ),
                openSegmentedHeader(object.subarray(0, H), key),
                {
                    firstSegment: plan.firstSegment,
                    physicalSize: object.length,
                    skip: plan.skip,
                    length: plan.length,
                },
            ),
        );
    }

    it("is the committed object", () => {
        expect(object.length).toBe(131_253);
        expect(createHash("sha256").update(object).digest("hex")).toBe(
            vector.objectSha256,
        );
        expect(object.subarray(0, H).toString("hex")).toBe(vector.header);
    });

    it("decodes in full with a known and an unknown size", async () => {
        for (const knownSize of [true, false]) {
            const plaintext = await decrypt(object, { key, knownSize });
            expect(plaintext.length).toBe(vector.plaintextSize);
            expect(createHash("sha256").update(plaintext).digest("hex")).toBe(
                vector.plaintextSha256,
            );
            expectBytes(
                plaintext,
                vectorPlaintext(0, vector.plaintextSize - 1),
            );
        }
        expect(segmentedPlaintextSize(object.length)).toBe(
            vector.plaintextSize,
        );
    });

    it("decodes ranges inside, across and at the end of its segments", async () => {
        for (const expected of vector.ranges) {
            const bytes = await range({
                start: BigInt(expected.start),
                end: BigInt(expected.end),
            });
            expect(bytes.toString("hex")).toBe(expected.hex);
            expectBytes(bytes, vectorPlaintext(expected.start, expected.end));
        }
        const tail = await range({
            suffixLength: BigInt(vector.suffix.length),
        });
        expect(tail.toString("hex")).toBe(vector.suffix.hex);
    });
});

describe("segmented format: memory", () => {
    function collectGarbage(): void {
        const bun = (globalThis as { Bun?: { gc(force: boolean): void } }).Bun;
        if (bun) {
            bun.gc(true);
            return;
        }
        setFlagsFromString("--expose-gc");
        (runInNewContext("gc") as () => void)();
    }

    async function released(refs: WeakRef<object>[]): Promise<number> {
        await new Promise((resolve) => setTimeout(resolve, 0));
        collectGarbage();
        await new Promise((resolve) => setTimeout(resolve, 0));
        collectGarbage();
        return refs.filter((ref) => ref.deref() === undefined).length;
    }

    function feed(
        step: (chunk: Buffer) => void,
        count: number,
        make: (index: number) => Buffer,
    ): WeakRef<object>[] {
        const refs: WeakRef<object>[] = [];
        for (let index = 0; index < count; index++) {
            const chunk = make(index);
            refs.push(new WeakRef(chunk.buffer));
            step(chunk);
        }
        return refs;
    }

    it("lets go of every input chunk the encryptor has sealed", async () => {
        const encryptor = new SegmentedEncryptor(masterKey);
        const refs = feed(
            (chunk) => {
                encryptor.push(chunk);
            },
            12,
            (index) => patterned(S, index + 1),
        );
        expect(await released(refs.slice(0, 10))).toBe(10);
        encryptor.end();
    });

    it("lets go of every input chunk the decryptor has opened", async () => {
        const plaintext = patterned(12 * S, 5);
        const object = await encrypt(plaintext);
        const decryptor = new SegmentedDecryptor(
            openSegmentedHeader(object.subarray(0, H), masterKey),
            { physicalSize: object.length },
        );
        const body = object.subarray(H);
        const size = 50_000;
        const refs = feed(
            (chunk) => {
                decryptor.push(chunk);
            },
            12,
            (index) =>
                Buffer.from(body.subarray(index * size, (index + 1) * size)),
        );
        expect(await released(refs.slice(0, 11))).toBe(11);
    });
});
