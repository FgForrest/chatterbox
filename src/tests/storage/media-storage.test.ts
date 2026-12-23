import { once } from "node:events";
import { createWriteStream } from "node:fs";
import {
    mkdtemp,
    open,
    readdir,
    readFile,
    readlink,
    rename,
    rm,
    truncate,
    utimes,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    EncryptedObjectError,
    encryptionKeyId,
    encryptSegmentedBuffer,
    SEGMENT_SIZE,
    SEGMENT_TAG_LENGTH,
    SEGMENTED_HEADER_LENGTH,
    SEGMENTED_MAGIC,
    segmentedPhysicalSize,
} from "@/lib/encryption/segmented";
import { resolveByteRange } from "@/lib/storage/byte-range";
import {
    StorageObjectChangedError,
    StorageObjectMissingError,
    StorageRangeNotSatisfiableError,
} from "@/lib/storage/errors";
import { LocalStorage } from "@/lib/storage/local-storage";
import { MediaStorage } from "@/lib/storage/media-storage";
import { S3Storage } from "@/lib/storage/s3-storage";
import type {
    RequestedByteRange,
    StorageProvider,
    StorageRead,
} from "@/lib/storage/types";
import { fakeS3, S3_TEST_CONFIG } from "./fake-s3";

vi.mock("@/lib/env", () => ({ env: {} }));

const S = SEGMENT_SIZE;
const masterKey = Buffer.alloc(32, 3);
const otherKey = Buffer.alloc(32, 4);
const key = "owner/recording.ogg";

function patterned(length: number, seed = 1): Buffer {
    let state = seed >>> 0;
    const out = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i++) {
        state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
        out[i] = state >>> 24;
    }
    return out;
}

function expectBytes(actual: Buffer, expected: Buffer) {
    expect(actual.length).toBe(expected.length);
    expect(actual.equals(expected)).toBe(true);
}

function failingSource(first: Buffer): Readable {
    let sent = false;
    return new Readable({
        read() {
            if (sent) {
                this.destroy(new Error("client went away"));
                return;
            }
            sent = true;
            this.push(first);
        },
    });
}

async function bodyBytes(read: StorageRead): Promise<Buffer> {
    return Buffer.from(await new Response(read.body).arrayBuffer());
}

async function streamBytes(stream: Readable): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const part of stream) parts.push(part as Buffer);
    return Buffer.concat(parts);
}

async function openFiles(path: string) {
    const fds = await readdir("/proc/self/fd");
    const files = await Promise.all(
        fds.map((fd) => readlink(`/proc/self/fd/${fd}`).catch(() => null)),
    );
    return files.filter((file) => file === path).length;
}

function media(
    backend: StorageProvider,
    options: { encryptWrites?: boolean; key?: () => Buffer } = {},
) {
    return new MediaStorage(backend, {
        encryptWrites: options.encryptWrites ?? false,
        masterKey: options.key ?? (() => masterKey),
    });
}

describe("MediaStorage over LocalStorage", () => {
    let directory: string;
    let local: LocalStorage;
    let storage: MediaStorage;

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), "media-storage-"));
        local = new LocalStorage(directory);
        storage = media(local);
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await rm(directory, { recursive: true, force: true });
    });

    async function put(bytes: Buffer, name = key) {
        await local.uploadFile(name, bytes, "audio/ogg");
    }

    async function putEncrypted(
        plaintext: Buffer,
        name = key,
        withKey = masterKey,
    ) {
        await put(encryptSegmentedBuffer(plaintext, withKey), name);
    }

    describe("whole reads", () => {
        it.each([
            0,
            1,
            95,
            96,
            S - 1,
            S,
            S + 1,
            3 * S + 5,
        ])("decrypts %i bytes for downloadFile, downloadStream and a full openRead", async (size) => {
            const plaintext = patterned(size, size + 7);
            await putEncrypted(plaintext);
            expectBytes(await storage.downloadFile(key), plaintext);
            expectBytes(
                await streamBytes(await storage.downloadStream(key)),
                plaintext,
            );
            const read = await storage.openRead(key, null);
            expect(read.totalSize).toBe(size);
            expect(read.range).toBeNull();
            expectBytes(await bodyBytes(read), plaintext);
            expect(await storage.getObjectSize(key)).toBe(size);
        });

        it.each([
            0,
            1,
            7,
            8,
            95,
            96,
            97,
            S + 3,
        ])("passes %i plaintext bytes through without asking for the key", async (size) => {
            const plain = media(local, {
                key: () => {
                    throw new Error("key requested");
                },
            });
            const bytes = patterned(size, 3);
            await put(bytes);
            expectBytes(await plain.downloadFile(key), bytes);
            expectBytes(
                await streamBytes(await plain.downloadStream(key)),
                bytes,
            );
            const read = await plain.openRead(key, null);
            expect(read.totalSize).toBe(size);
            expectBytes(await bodyBytes(read), bytes);
            expect(await plain.getObjectSize(key)).toBe(size);
        });

        it("reads a plaintext object that starts with only part of the magic", async () => {
            const bytes = Buffer.concat([
                SEGMENTED_MAGIC.subarray(0, 7),
                patterned(200),
            ]);
            await put(bytes);
            expectBytes(await storage.downloadFile(key), bytes);
        });

        it("refuses to serve an object with the magic and an unknown version", async () => {
            const object = encryptSegmentedBuffer(patterned(500), masterKey);
            object[8] = 2;
            await put(object);
            await expect(storage.downloadFile(key)).rejects.toBeInstanceOf(
                EncryptedObjectError,
            );
            await expect(
                storage.downloadStream(key).then(streamBytes),
            ).rejects.toBeInstanceOf(EncryptedObjectError);
            await expect(storage.openRead(key, null)).rejects.toBeInstanceOf(
                EncryptedObjectError,
            );
            await expect(
                storage.openRead(key, { start: BigInt(10), end: BigInt(20) }),
            ).rejects.toBeInstanceOf(EncryptedObjectError);
            await expect(storage.getObjectSize(key)).rejects.toBeInstanceOf(
                EncryptedObjectError,
            );
        });

        it("names both keys when the object was written under another key", async () => {
            await putEncrypted(patterned(500), key, otherKey);
            const message = `uses key ${encryptionKeyId(otherKey).toString("hex")}, current key is ${encryptionKeyId(masterKey).toString("hex")}`;
            await expect(storage.downloadFile(key)).rejects.toThrow(message);
            await expect(
                storage.openRead(key, { start: BigInt(3), end: BigInt(9) }),
            ).rejects.toThrow(message);
        });

        it("reports a missing object the same way as the backend", async () => {
            await expect(storage.downloadFile(key)).rejects.toBeInstanceOf(
                StorageObjectMissingError,
            );
            await expect(storage.openRead(key, null)).rejects.toBeInstanceOf(
                StorageObjectMissingError,
            );
            await expect(
                storage.openRead(key, { start: BigInt(4), end: null }),
            ).rejects.toBeInstanceOf(StorageObjectMissingError);
            await expect(storage.getObjectSize(key)).rejects.toBeInstanceOf(
                StorageObjectMissingError,
            );
            await expect(storage.downloadStream(key)).rejects.toThrow();
        });
    });

    describe("streams", () => {
        it("joins encrypted and older plaintext chunks into one file the way finalization does", async () => {
            const parts = [
                patterned(S + 5, 1),
                patterned(10, 2),
                patterned(2 * S, 3),
            ];
            await putEncrypted(parts[0], "owner/chunk-0");
            await put(parts[1], "owner/chunk-1");
            await putEncrypted(parts[2], "owner/chunk-2");
            const target = join(directory, "joined");
            const output = createWriteStream(target);
            for (const name of [
                "owner/chunk-0",
                "owner/chunk-1",
                "owner/chunk-2",
            ]) {
                await pipeline(await storage.downloadStream(name), output, {
                    end: false,
                });
            }
            await new Promise<void>((resolve, reject) =>
                output.end((error?: Error | null) =>
                    error ? reject(error) : resolve(),
                ),
            );
            expectBytes(await readFile(target), Buffer.concat(parts));
        });

        it("emits an error after the authenticated segments when a later segment is corrupt", async () => {
            const plaintext = patterned(3 * S, 9);
            const object = encryptSegmentedBuffer(plaintext, masterKey);
            object[SEGMENTED_HEADER_LENGTH + 2 * (S + 16) + 5] ^= 1;
            await put(object);
            const stream = await storage.downloadStream(key);
            const received: Buffer[] = [];
            stream.on("data", (part: Buffer) => received.push(part));
            const [error] = await once(stream, "error");
            expect(error).toBeInstanceOf(EncryptedObjectError);
            expectBytes(Buffer.concat(received), plaintext.subarray(0, 2 * S));
        });

        it("emits an error for a truncated object instead of ending cleanly", async () => {
            const object = encryptSegmentedBuffer(patterned(3 * S), masterKey);
            await put(
                object.subarray(0, SEGMENTED_HEADER_LENGTH + 2 * (S + 16)),
            );
            const stream = await storage.downloadStream(key);
            await expect(streamBytes(stream)).rejects.toBeInstanceOf(
                EncryptedObjectError,
            );
            await expect(storage.downloadFile(key)).rejects.toBeInstanceOf(
                EncryptedObjectError,
            );
        });

        it("closes the file when the reader destroys the stream early", async () => {
            await putEncrypted(patterned(8 * S));
            const path = join(directory, key);
            const stream = await storage.downloadStream(key);
            await once(stream, "readable");
            expect(await openFiles(path)).toBe(1);
            stream.destroy();
            await once(stream, "close");
            await vi.waitFor(async () => expect(await openFiles(path)).toBe(0));
        });

        it.each([
            ["encrypted", "cancelled"],
            ["encrypted", "aborted"],
            ["encrypted", "drained"],
            ["plaintext", "cancelled"],
            ["plaintext", "aborted"],
            ["plaintext", "drained"],
        ] as const)("closes the file after a %s range body is %s", async (format, ending) => {
            const plaintext = patterned(8 * S);
            if (format === "encrypted") await putEncrypted(plaintext);
            else await put(plaintext);
            const path = join(directory, key);
            const controller = new AbortController();
            const read = await storage.openRead(
                key,
                { start: BigInt(S + 3), end: null },
                controller.signal,
            );
            const reader = read.body.getReader();
            const first = await reader.read();
            expect(first.value?.byteLength).toBeGreaterThan(0);
            expect(await openFiles(path)).toBe(1);
            if (ending === "cancelled") {
                await reader.cancel();
            } else {
                const reason = new Error("client left");
                if (ending === "aborted") controller.abort(reason);
                const parts = [Buffer.from(first.value ?? [])];
                const outcome = await (async () => {
                    for (;;) {
                        const next = await reader.read();
                        if (next.done) return "ended";
                        parts.push(Buffer.from(next.value));
                    }
                })().catch((error: unknown) => error);
                if (ending === "aborted") {
                    expect(outcome).toBe(reason);
                } else {
                    expect(outcome).toBe("ended");
                    expectBytes(
                        Buffer.concat(parts),
                        plaintext.subarray(S + 3),
                    );
                }
            }
            await vi.waitFor(async () => expect(await openFiles(path)).toBe(0));
        });
    });

    describe("ranges", () => {
        async function expectRange(
            plaintext: Buffer,
            requested: RequestedByteRange,
        ) {
            const expected = resolveByteRange(requested, plaintext.length);
            const read = await storage.openRead(key, requested);
            if (expected === null) {
                expect(read.totalSize).toBe(0);
                expect(read.range).toBeNull();
                expect((await bodyBytes(read)).length).toBe(0);
                return;
            }
            expect(read.totalSize).toBe(plaintext.length);
            expect(read.range).toEqual(expected);
            expectBytes(
                await bodyBytes(read),
                plaintext.subarray(expected.start, expected.end + 1),
            );
        }

        it.each([
            "encrypted",
            "plaintext",
        ] as const)("matches a slice of the %s audio for random ranges", async (format) => {
            let state = 99;
            const next = (max: number) => {
                state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
                return state % max;
            };
            for (const size of [1, 97, S - 1, S, S + 1, 3 * S + 17]) {
                const plaintext = patterned(size, size);
                if (format === "encrypted") await putEncrypted(plaintext);
                else await put(plaintext);
                const requests: RequestedByteRange[] = [
                    { start: BigInt(0), end: null },
                    { start: BigInt(0), end: BigInt(0) },
                    { start: BigInt(0), end: BigInt(1) },
                    { start: BigInt(0), end: BigInt(size * 3) },
                    { start: BigInt(size - 1), end: null },
                    { suffixLength: BigInt(1) },
                    { suffixLength: BigInt(size + 9) },
                ];
                for (let i = 0; i < 12; i++) {
                    const start = next(size);
                    requests.push(
                        i % 3 === 0
                            ? { suffixLength: BigInt(1 + next(size)) }
                            : {
                                  start: BigInt(start),
                                  end:
                                      i % 3 === 1
                                          ? null
                                          : BigInt(start + next(size)),
                              },
                    );
                }
                for (const requested of requests)
                    await expectRange(plaintext, requested);
            }
        });

        it("answers an unsatisfiable range with the plaintext size", async () => {
            const plaintext = patterned(S + 10);
            await putEncrypted(plaintext);
            for (const requested of [
                { start: BigInt(S + 10), end: null },
                { start: BigInt(S + 10), end: BigInt(S + 20) },
                { suffixLength: BigInt(0) },
            ] satisfies RequestedByteRange[]) {
                const failure = await storage
                    .openRead(key, requested)
                    .catch((error: unknown) => error);
                expect(failure).toBeInstanceOf(StorageRangeNotSatisfiableError);
                expect(
                    (failure as StorageRangeNotSatisfiableError).totalSize,
                ).toBe(S + 10);
            }
            const physical = segmentedPhysicalSize(S + 10);
            await expect(
                storage.openRead(key, {
                    start: BigInt(S + 20),
                    end: BigInt(physical - 1),
                }),
            ).rejects.toBeInstanceOf(StorageRangeNotSatisfiableError);
        });

        it.each([
            "encrypted",
            "plaintext",
        ] as const)("keeps the empty-object semantics for an empty %s object", async (format) => {
            if (format === "encrypted") await putEncrypted(Buffer.alloc(0));
            else await put(Buffer.alloc(0));
            expect(await storage.getObjectSize(key)).toBe(0);
            const full = await storage.openRead(key, null);
            expect(full.totalSize).toBe(0);
            expect((await bodyBytes(full)).length).toBe(0);
            const suffix = await storage.openRead(key, {
                suffixLength: BigInt(5),
            });
            expect(suffix).toMatchObject({ totalSize: 0, range: null });
            for (const requested of [
                { start: BigInt(0), end: null },
                { start: BigInt(0), end: BigInt(4) },
                { start: BigInt(3), end: null },
                { suffixLength: BigInt(0) },
            ] satisfies RequestedByteRange[]) {
                const failure = await storage
                    .openRead(key, requested)
                    .catch((error: unknown) => error);
                expect(failure).toBeInstanceOf(StorageRangeNotSatisfiableError);
                expect(
                    (failure as StorageRangeNotSatisfiableError).totalSize,
                ).toBe(0);
            }
        });

        it("reads only the segments a range needs", async () => {
            await putEncrypted(patterned(20 * S));
            const reads: (RequestedByteRange | null)[] = [];
            const spy = vi.spyOn(local, "openRead");
            spy.mockImplementation(async (name, requested, signal, ifMatch) => {
                reads.push(requested);
                return LocalStorage.prototype.openRead.call(
                    local,
                    name,
                    requested,
                    signal,
                    ifMatch,
                );
            });
            const read = await storage.openRead(key, {
                start: BigInt(10 * S + 5),
                end: BigInt(11 * S + 2),
            });
            await bodyBytes(read);
            const B = BigInt(S + 16);
            const H = BigInt(SEGMENTED_HEADER_LENGTH);
            expect(reads).toEqual([
                {
                    start: BigInt(0),
                    end: H + BigInt(SEGMENT_TAG_LENGTH) - BigInt(1),
                },
                {
                    start: H + BigInt(10) * B,
                    end: H + BigInt(12) * B - BigInt(1),
                },
            ]);
            const opened = await Promise.all(
                spy.mock.results.map(
                    (result) => result.value as Promise<StorageRead>,
                ),
            );
            expect(opened.map((each) => each.version)).toEqual([
                read.version,
                read.version,
            ]);
        });

        it("reads a range from offset zero in one request", async () => {
            const plaintext = patterned(20 * S);
            await putEncrypted(plaintext);
            const spy = vi.spyOn(local, "openRead");
            const read = await storage.openRead(key, {
                start: BigInt(0),
                end: BigInt(1),
            });
            expectBytes(await bodyBytes(read), plaintext.subarray(0, 2));
            expect(spy).toHaveBeenCalledOnce();
        });
    });

    describe("a replacement between the header and the body", () => {
        function replaceBeforeSecondOpen(replace: () => Promise<void>) {
            let opens = 0;
            const original = LocalStorage.prototype.openRead;
            return vi
                .spyOn(local, "openRead")
                .mockImplementation(async (...args) => {
                    if (++opens === 2) await replace();
                    return original.apply(local, args);
                });
        }

        async function swapTo(bytes: Buffer) {
            const staged = join(directory, "staged");
            await writeFile(staged, bytes);
            await rename(staged, join(directory, key));
        }

        it("never serves ciphertext when plaintext is swapped for an encrypted object", async () => {
            const before = patterned(5 * S, 1);
            const after = patterned(5 * S, 2);
            await put(before);
            const probe = await local.openRead(key, null);
            await probe.body.cancel();
            expect(probe.version).toEqual(expect.any(String));
            replaceBeforeSecondOpen(() =>
                swapTo(encryptSegmentedBuffer(after, masterKey)),
            );
            const pinned = await storage
                .openRead(
                    key,
                    { start: BigInt(100), end: BigInt(200) },
                    undefined,
                    probe.version,
                )
                .catch((error: unknown) => error);
            expect(pinned).toBeInstanceOf(StorageObjectChangedError);
        });

        it("rereads the header once the object changed and serves the new audio", async () => {
            const before = patterned(5 * S, 1);
            const after = patterned(5 * S, 2);
            await put(before);
            const spy = replaceBeforeSecondOpen(() =>
                swapTo(encryptSegmentedBuffer(after, masterKey)),
            );
            const read = await storage.openRead(key, {
                start: BigInt(S + 1),
                end: BigInt(2 * S),
            });
            expectBytes(
                await bodyBytes(read),
                after.subarray(S + 1, 2 * S + 1),
            );
            expect(spy.mock.calls.length).toBe(4);
        });

        it.each([
            "",
            '""',
            'W/"same"',
            'w/"same"',
            '"a"b',
            '"a" ',
        ])("splits no read whose backend reports the version '%s'", async (version) => {
            const plaintext = patterned(4 * S, 2);
            const sealed = encryptSegmentedBuffer(plaintext, masterKey);
            await put(patterned(sealed.length, 1));
            let opens = 0;
            const original = LocalStorage.prototype.openRead;
            vi.spyOn(local, "openRead").mockImplementation(
                async (name, requested, signal) => {
                    if (++opens === 2) await swapTo(sealed);
                    const read = await original.call(
                        local,
                        name,
                        requested,
                        signal,
                    );
                    return { ...read, version };
                },
            );
            const read = await storage.openRead(key, {
                start: BigInt(S + 1),
                end: BigInt(2 * S),
            });
            expect(read.totalSize).toBe(4 * S);
            expectBytes(
                await bodyBytes(read),
                plaintext.subarray(S + 1, 2 * S + 1),
            );
        });

        it("never serves ciphertext after an in-place rewrite that restores the mtime", async () => {
            const plaintext = patterned(4 * S, 2);
            const sealed = encryptSegmentedBuffer(plaintext, masterKey);
            const path = join(directory, key);
            const mtime = 1_700_000_000;
            await put(patterned(sealed.length, 1));
            await utimes(path, mtime, mtime);
            replaceBeforeSecondOpen(async () => {
                await new Promise((resolve) => setTimeout(resolve, 20));
                const file = await open(path, "r+");
                await file.write(sealed, 0, sealed.length, 0);
                await file.close();
                await utimes(path, mtime, mtime);
            });
            const read = await storage.openRead(key, {
                start: BigInt(S + 1),
                end: BigInt(2 * S),
            });
            expect(read.totalSize).toBe(4 * S);
            expectBytes(
                await bodyBytes(read),
                plaintext.subarray(S + 1, 2 * S + 1),
            );
        });

        it("rereads when an encrypted object is replaced by another encrypted object", async () => {
            const before = patterned(5 * S, 1);
            const after = patterned(5 * S, 2);
            await putEncrypted(before);
            replaceBeforeSecondOpen(() =>
                swapTo(encryptSegmentedBuffer(after, masterKey)),
            );
            const read = await storage.openRead(key, {
                suffixLength: BigInt(10),
            });
            expectBytes(
                await bodyBytes(read),
                after.subarray(after.length - 10),
            );
        });

        it("gives up after repeated replacements", async () => {
            await put(patterned(5 * S, 1));
            let round = 0;
            const original = LocalStorage.prototype.openRead;
            vi.spyOn(local, "openRead").mockImplementation(async (...args) => {
                if (
                    args[1] &&
                    "start" in args[1] &&
                    args[1].start !== BigInt(0)
                )
                    await swapTo(patterned(5 * S, ++round + 10));
                return original.apply(local, args);
            });
            await expect(
                storage.openRead(key, { start: BigInt(100), end: BigInt(200) }),
            ).rejects.toBeInstanceOf(StorageObjectChangedError);
            expect(round).toBe(3);
        });
    });

    describe("writes", () => {
        it("writes plaintext byte for byte while encryption is off", async () => {
            const bytes = patterned(S + 9);
            await storage.uploadFile(key, bytes, "audio/ogg");
            expectBytes(await readFile(join(directory, key)), bytes);
            await storage.uploadStream(
                "owner/second.ogg",
                Readable.from([bytes]),
                "audio/ogg",
            );
            expectBytes(
                await readFile(join(directory, "owner/second.ogg")),
                bytes,
            );
            expect(storage.writesEncrypted).toBe(false);
        });

        it.each([
            0,
            1,
            S,
            3 * S + 1,
        ])("writes %i bytes in the encrypted format when the switch is on", async (size) => {
            const writer = media(local, { encryptWrites: true });
            const plaintext = patterned(size, 21);
            await writer.uploadFile("owner/a.ogg", plaintext, "audio/ogg");
            await writer.uploadStream(
                "owner/b.ogg",
                Readable.from(
                    (function* () {
                        for (let i = 0; i < plaintext.length; i += 1000)
                            yield plaintext.subarray(i, i + 1000);
                    })(),
                ),
                "audio/ogg",
            );
            for (const name of ["owner/a.ogg", "owner/b.ogg"]) {
                const stored = await readFile(join(directory, name));
                expect(stored.subarray(0, 8)).toEqual(SEGMENTED_MAGIC);
                expect(stored.length).toBe(segmentedPhysicalSize(size));
                expectBytes(await storage.downloadFile(name), plaintext);
            }
        });

        it("fails an encrypted stream write when the source fails", async () => {
            const writer = media(local, { encryptWrites: true });
            const source = failingSource(patterned(2 * S));
            await expect(
                writer.uploadStream(key, source, "audio/ogg"),
            ).rejects.toThrow();
        });
    });

    describe("other operations", () => {
        it("copies the stored bytes unchanged", async () => {
            const object = encryptSegmentedBuffer(patterned(S + 1), masterKey);
            await put(object);
            expect(storage.copyFile).toBeDefined();
            await storage.copyFile?.(key, "owner/copy.ogg");
            expectBytes(
                await readFile(join(directory, "owner/copy.ogg")),
                object,
            );
        });

        it("has no copy when the backend has none", () => {
            const backend = {
                exists: async () => true,
            } as unknown as StorageProvider;
            expect(media(backend).copyFile).toBeUndefined();
        });

        it("never hands out a direct URL to an object", async () => {
            await put(patterned(10));
            await expect(storage.getSignedUrl(key, 300)).rejects.toThrow(
                "no direct storage URL",
            );
        });

        it("passes existence, deletion and connection checks through", async () => {
            await put(patterned(10));
            expect(await storage.exists(key)).toBe(true);
            await storage.deleteFile(key);
            expect(await storage.exists(key)).toBe(false);
            await expect(storage.deleteFile(key)).rejects.toBeInstanceOf(
                StorageObjectMissingError,
            );
            expect(await storage.testConnection()).toBe(true);
        });
    });
});

describe("MediaStorage integrity", () => {
    const H = SEGMENTED_HEADER_LENGTH;
    let directory: string;
    let local: LocalStorage;
    let storage: MediaStorage;

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), "media-integrity-"));
        local = new LocalStorage(directory);
        storage = media(local);
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await rm(directory, { recursive: true, force: true });
    });

    async function put(bytes: Buffer) {
        await local.uploadFile(key, bytes, "audio/ogg");
    }

    async function everyRead(target: MediaStorage = storage) {
        const outcomes: Record<string, unknown> = {};
        const settle = async (name: string, run: () => Promise<unknown>) => {
            outcomes[name] = await run().then(
                () => "served",
                (error: unknown) => error,
            );
        };
        await settle("full", async () =>
            bodyBytes(await target.openRead(key, null)),
        );
        await settle("from zero", async () =>
            bodyBytes(
                await target.openRead(key, { start: BigInt(0), end: null }),
            ),
        );
        await settle("suffix", async () =>
            bodyBytes(await target.openRead(key, { suffixLength: BigInt(5) })),
        );
        await settle("past the start", async () =>
            bodyBytes(
                await target.openRead(key, { start: BigInt(3), end: null }),
            ),
        );
        await settle("size", () => target.getObjectSize(key));
        await settle("file", () => target.downloadFile(key));
        await settle("stream", async () =>
            streamBytes(await target.downloadStream(key)),
        );
        return outcomes;
    }

    function expectAllRejected(
        outcomes: Record<string, unknown>,
        type: new (...args: never[]) => Error = EncryptedObjectError,
    ) {
        for (const [name, outcome] of Object.entries(outcomes))
            expect([name, outcome]).toEqual([name, expect.any(type)]);
    }

    describe("an empty encrypted object", () => {
        it("authenticates its empty final segment before any answer", async () => {
            const object = encryptSegmentedBuffer(Buffer.alloc(0), masterKey);
            expect(object.length).toBe(H + SEGMENT_TAG_LENGTH);
            object[H + 3] ^= 1;
            await put(object);
            expectAllRejected(await everyRead());
        });

        it("rejects an object truncated to the length of an empty one", async () => {
            await put(encryptSegmentedBuffer(patterned(3 * S), masterKey));
            await truncate(join(directory, key), H + SEGMENT_TAG_LENGTH);
            expectAllRejected(await everyRead());
        });
    });

    it.each([
        0, 1, 2, 3, 4, 5, 6, 7,
    ])("refuses an encrypted object whose magic byte %i is damaged", async (offset) => {
        const object = encryptSegmentedBuffer(patterned(3 * S + 5), masterKey);
        object[offset] ^= 0x20;
        await put(object);
        expectAllRejected(await everyRead());
    });

    it("still serves plaintext that carries the version fields at offset 8", async () => {
        const bytes = patterned(500, 6);
        bytes.set([0x01, 0x10, 0x00, 0x00], 8);
        await put(bytes);
        expectBytes(await storage.downloadFile(key), bytes);
        expectBytes(
            await bodyBytes(
                await storage.openRead(key, { start: BigInt(5), end: null }),
            ),
            bytes.subarray(5),
        );
    });

    it.each([
        ["another key", (object: Buffer) => object, otherKey],
        [
            "a damaged wrap tag",
            (object: Buffer) => {
                object[H - 3] ^= 1;
                return object;
            },
            masterKey,
        ],
    ] as const)("reports no size for a header written under %s", async (_name, damage, writtenWith) => {
        await put(
            damage(encryptSegmentedBuffer(patterned(S + 9), writtenWith)),
        );
        await expect(storage.getObjectSize(key)).rejects.toBeInstanceOf(
            EncryptedObjectError,
        );
    });

    it("streams through the checked read and fails once the file is rewritten in place", async () => {
        const before = patterned(16 * S, 1);
        await put(before);
        const path = join(directory, key);
        const stream = await storage.downloadStream(key);
        const received: Buffer[] = [];
        const ended = new Promise<unknown>((resolve) => {
            stream.on("data", (part: Buffer) => {
                received.push(part);
                if (received.length === 1) {
                    stream.pause();
                    void writeFile(
                        path,
                        encryptSegmentedBuffer(patterned(20 * S, 2), masterKey),
                    ).then(() => stream.resume());
                }
            });
            stream.on("error", resolve);
            stream.on("end", () => resolve("ended"));
        });
        expect(await ended).toBeInstanceOf(StorageObjectChangedError);
        const prefix = Buffer.concat(received);
        expectBytes(prefix, before.subarray(0, prefix.length));
    });

    it("observes a source failure while the consumer is still preparing", async () => {
        const failure = new Error("connection reset");
        const backend = {
            downloadStream: async () => {
                const stream = new Readable({ read() {} });
                setImmediate(() => stream.destroy(failure));
                return stream;
            },
            openRead: async () => ({
                body: new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(new Uint8Array(patterned(300)));
                        setImmediate(() => controller.error(failure));
                    },
                }),
                totalSize: 1000,
                range: null,
            }),
        } as unknown as StorageProvider;
        const stream = await media(backend).downloadStream(key);
        await new Promise((resolve) => setTimeout(resolve, 20));
        await expect(streamBytes(stream)).rejects.toThrow();
    });

    function countedBody(bytes: Buffer, onCancel: () => void = () => {}) {
        let sent = false;
        const cancel = vi.fn(async () => onCancel());
        const reader = {
            read: async () => {
                if (sent) return { done: true, value: undefined };
                sent = true;
                return { done: false, value: new Uint8Array(bytes) };
            },
            cancel,
            releaseLock: () => {},
        };
        return {
            body: {
                getReader: () => reader,
                cancel,
            } as unknown as ReadableStream<Uint8Array>,
            cancel,
        };
    }

    it("cancels a probe without a usable version once when the reread fails", async () => {
        const object = patterned(300, 7);
        const probe = countedBody(object.subarray(0, H + SEGMENT_TAG_LENGTH));
        const failure = new Error("store went away");
        const backend = {
            openRead: vi.fn(
                async (_key: string, requested: RequestedByteRange | null) => {
                    if (
                        requested &&
                        "start" in requested &&
                        requested.end === BigInt(H + SEGMENT_TAG_LENGTH - 1)
                    )
                        return {
                            body: probe.body,
                            totalSize: object.length,
                            range: {
                                start: 0,
                                end: H + SEGMENT_TAG_LENGTH - 1,
                            },
                        };
                    throw failure;
                },
            ),
        } as unknown as StorageProvider;
        await expect(
            media(backend).openRead(key, { start: BigInt(5), end: BigInt(9) }),
        ).rejects.toBe(failure);
        expect(probe.cancel).toHaveBeenCalledTimes(1);
    });

    it("retries no single read that sees the object change", async () => {
        const object = patterned(300, 9);
        let opens = 0;
        const openRead = vi.fn(async () => {
            if (++opens % 2 === 0) throw new StorageObjectChangedError();
            return {
                body: countedBody(object.subarray(0, H + SEGMENT_TAG_LENGTH))
                    .body,
                totalSize: object.length,
                range: { start: 0, end: H + SEGMENT_TAG_LENGTH - 1 },
            };
        });
        await expect(
            media({ openRead } as unknown as StorageProvider).openRead(key, {
                start: BigInt(5),
                end: BigInt(9),
            }),
        ).rejects.toBeInstanceOf(StorageObjectChangedError);
        expect(openRead).toHaveBeenCalledTimes(2);
    });

    it.each([
        ["size", null],
        ["range from zero", { start: BigInt(0), end: BigInt(1) }],
        ["range", { start: BigInt(20), end: BigInt(29) }],
    ] as const)("answers no %s read with 416 when the store refuses the whole object as unsatisfiable", async (_kind, requested) => {
        const openRead = vi.fn(
            async (_key: string, _requested: RequestedByteRange | null) => {
                throw new StorageRangeNotSatisfiableError(412);
            },
        );
        const storage = media({ openRead } as unknown as StorageProvider);
        const read =
            requested === null
                ? storage.getObjectSize(key)
                : storage.openRead(key, requested);
        const error = await read.then(
            () => null,
            (failure: unknown) => failure,
        );
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(StorageRangeNotSatisfiableError);
        expect(openRead.mock.calls.map((call) => call[1] ?? null)).toContain(
            null,
        );
    });

    it.each([
        ["a whole object shorter than the probe", () => patterned(50, 3), 40],
        [
            "a sealed object",
            () => encryptSegmentedBuffer(patterned(3 * 1024, 4), masterKey),
            H + SEGMENT_TAG_LENGTH - 12,
        ],
    ])("rejects a size from the store that contradicts the bytes of %s", async (_name, bytes, size) => {
        const object = bytes();
        const getObjectInfo = vi.fn(async () => ({ size, version: '"v1"' }));
        const backend = {
            openRead: vi.fn(async () => ({
                body: countedBody(object).body,
                totalSize: null,
                range: null,
                version: '"v1"',
            })),
            getObjectInfo,
        } as unknown as StorageProvider;
        await expect(media(backend).getObjectSize(key)).rejects.toBeInstanceOf(
            StorageObjectChangedError,
        );
        expect(getObjectInfo).toHaveBeenCalledTimes(1);
    });

    it.each([
        "size",
        "range",
    ] as const)("rejects a %s read with the abort reason when the request ends during cleanup", async (kind) => {
        const object = patterned(300, 8);
        const controller = new AbortController();
        const reason = new Error("client left");
        const probe = countedBody(
            object.subarray(0, H + SEGMENT_TAG_LENGTH),
            () => controller.abort(reason),
        );
        const backend = {
            openRead: vi.fn(
                async (_key: string, requested: RequestedByteRange | null) => {
                    if (
                        requested &&
                        "start" in requested &&
                        requested.start === BigInt(0)
                    )
                        return {
                            body: probe.body,
                            totalSize: object.length,
                            range: {
                                start: 0,
                                end: H + SEGMENT_TAG_LENGTH - 1,
                            },
                            version: '"v1"',
                        };
                    return {
                        body: new Response(
                            new Uint8Array(object.subarray(5, 10)),
                        ).body,
                        totalSize: object.length,
                        range: { start: 5, end: 9 },
                        version: '"v1"',
                    };
                },
            ),
        } as unknown as StorageProvider;
        const storage = media(backend);
        await expect(
            kind === "size"
                ? storage.getObjectSize(key, controller.signal)
                : storage.openRead(
                      key,
                      { start: BigInt(5), end: BigInt(9) },
                      controller.signal,
                  ),
        ).rejects.toBe(reason);
    });

    it.each([
        ["first", 1],
        ["third", 3],
    ] as const)("rejects with the abort reason and retries no more when the request ends while the %s changed body is cancelled", async (_name, abortAt) => {
        const object = patterned(300, 10);
        const controller = new AbortController();
        const reason = new Error("client left");
        const cancels: ReturnType<typeof vi.fn>[] = [];
        const backend = {
            openRead: vi.fn(
                async (_key: string, requested: RequestedByteRange | null) => {
                    if (
                        requested &&
                        "start" in requested &&
                        requested.start === BigInt(0)
                    )
                        return {
                            body: countedBody(
                                object.subarray(0, H + SEGMENT_TAG_LENGTH),
                            ).body,
                            totalSize: object.length,
                            range: {
                                start: 0,
                                end: H + SEGMENT_TAG_LENGTH - 1,
                            },
                            version: '"v1"',
                        };
                    const data = countedBody(object.subarray(5, 10), () => {
                        if (cancels.length === abortAt)
                            controller.abort(reason);
                    });
                    cancels.push(data.cancel);
                    return {
                        body: data.body,
                        totalSize: object.length,
                        range: { start: 5, end: 9 },
                        version: '"v2"',
                    };
                },
            ),
        } as unknown as StorageProvider;
        await expect(
            media(backend).openRead(
                key,
                { start: BigInt(5), end: BigInt(9) },
                controller.signal,
            ),
        ).rejects.toBe(reason);
        expect(cancels).toHaveLength(abortAt);
        expect(backend.openRead).toHaveBeenCalledTimes(2 * abortAt);
        for (const cancel of cancels) expect(cancel).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["a range past the end", { start: BigInt(400), end: null }],
        ["a zero suffix", { suffixLength: BigInt(0) }],
    ] as const)("rejects %s with the abort reason when the request ends during cleanup", async (_name, requested) => {
        const object = patterned(300, 11);
        const controller = new AbortController();
        const reason = new Error("client left");
        const backend = {
            openRead: vi.fn(async () => ({
                body: countedBody(
                    object.subarray(0, H + SEGMENT_TAG_LENGTH),
                    () => controller.abort(reason),
                ).body,
                totalSize: object.length,
                range: { start: 0, end: H + SEGMENT_TAG_LENGTH - 1 },
                version: '"v1"',
            })),
        } as unknown as StorageProvider;
        await expect(
            media(backend).openRead(key, requested, controller.signal),
        ).rejects.toBe(reason);
    });

    it("rejects a size read with the abort reason when it fails during cleanup", async () => {
        const object = patterned(50, 12);
        const controller = new AbortController();
        const reason = new Error("client left");
        const backend = {
            openRead: vi.fn(async () => ({
                body: countedBody(object, () => controller.abort(reason)).body,
                totalSize: null,
                range: null,
                version: '"v1"',
            })),
            getObjectInfo: vi.fn(async () => ({ size: 40, version: '"v1"' })),
        } as unknown as StorageProvider;
        await expect(
            media(backend).getObjectSize(key, controller.signal),
        ).rejects.toBe(reason);
    });

    it.each([
        ["no way to check the version", undefined],
        ["another version", vi.fn(async () => ({ size: 0, version: '"v2"' }))],
        [
            "a nonempty object",
            vi.fn(async () => ({ size: 10, version: '"v1"' })),
        ],
    ] as const)("refuses an empty answer to a pinned read under %s", async (_name, getObjectInfo) => {
        const backend = {
            openRead: vi.fn(async () => {
                throw new StorageRangeNotSatisfiableError(0);
            }),
            getObjectInfo,
        } as unknown as StorageProvider;
        for (const requested of [
            { suffixLength: BigInt(5) },
            { start: BigInt(0), end: null },
            { start: BigInt(3), end: null },
        ] satisfies RequestedByteRange[]) {
            await expect(
                media(backend).openRead(key, requested, undefined, '"v1"'),
            ).rejects.toBeInstanceOf(StorageObjectChangedError);
        }
    });

    it("answers a pinned read of an empty object it verified", async () => {
        const backend = {
            openRead: vi.fn(async () => {
                throw new StorageRangeNotSatisfiableError(0);
            }),
            getObjectInfo: vi.fn(async () => ({ size: 0, version: '"v1"' })),
        } as unknown as StorageProvider;
        const storage = media(backend);
        expect(
            await storage.openRead(
                key,
                { suffixLength: BigInt(5) },
                undefined,
                '"v1"',
            ),
        ).toMatchObject({ totalSize: 0, range: null, version: '"v1"' });
        await expect(
            storage.openRead(
                key,
                { start: BigInt(3), end: null },
                undefined,
                '"v1"',
            ),
        ).rejects.toMatchObject({
            name: "StorageRangeNotSatisfiableError",
            totalSize: 0,
        });
    });

    it("refuses a pinned read that a backend answers under another version", async () => {
        const object = patterned(300, 13);
        const backend = {
            openRead: vi.fn(async () => ({
                body: countedBody(object).body,
                totalSize: object.length,
                range: null,
                version: '"v2"',
            })),
        } as unknown as StorageProvider;
        await expect(
            media(backend).openRead(key, null, undefined, '"v1"'),
        ).rejects.toBeInstanceOf(StorageObjectChangedError);
    });

    describe("encrypted writes", () => {
        const options = () =>
            ({
                singleAttempt: true,
                signal: new AbortController().signal,
            }) as const;

        it("refuses write options when it would encrypt", async () => {
            const writer = media(local, { encryptWrites: true });
            const whole = vi.spyOn(local, "uploadFile");
            const streamed = vi.spyOn(local, "uploadStream");
            await expect(
                writer.uploadFile(key, patterned(S), "audio/ogg", options()),
            ).rejects.toThrow(
                "Write options are not supported for recording media",
            );
            expect(whole).not.toHaveBeenCalled();
            expect(streamed).not.toHaveBeenCalled();
            expect(await local.exists(key)).toBe(false);
        });

        it("hands write options to the backend for a plaintext write", async () => {
            const whole = vi.spyOn(local, "uploadFile");
            const plaintext = patterned(S + 3, 4);
            const writeOptions = options();
            await storage.uploadFile(key, plaintext, "audio/ogg", writeOptions);
            expect(whole).toHaveBeenCalledWith(
                key,
                plaintext,
                "audio/ogg",
                writeOptions,
            );
            expectBytes(await readFile(join(directory, key)), plaintext);
        });

        it.each([
            "uploadFile",
            "uploadStream",
        ] as const)("destroys the source and its wrapper when %s cannot be dispatched", async (method) => {
            let handed: Readable | undefined;
            const backend = {
                uploadStream: vi.fn(async (_key: string, stream: Readable) => {
                    handed = stream;
                    throw new Error("bucket refused the upload");
                }),
                uploadFile: vi.fn(async () => {
                    throw new Error("bucket refused the upload");
                }),
            } as unknown as StorageProvider;
            const writer = media(backend, { encryptWrites: true });
            const source = Readable.from([patterned(2 * S)]);
            const destroy = vi.spyOn(source, "destroy");
            await expect(
                method === "uploadFile"
                    ? writer.uploadFile(key, patterned(2 * S), "audio/ogg")
                    : writer.uploadStream(key, source, "audio/ogg"),
            ).rejects.toThrow("bucket refused the upload");
            expect(handed?.destroyed).toBe(true);
            if (method === "uploadStream") {
                expect(source.destroyed).toBe(true);
                expect(destroy).toHaveBeenCalledTimes(1);
            }
        });

        it("survives a source that fails before the backend reads it", async () => {
            const failure = new Error("client went away");
            const backend = {
                uploadStream: vi.fn(async () => {
                    await new Promise((resolve) => setTimeout(resolve, 20));
                    throw new Error("upload aborted");
                }),
            } as unknown as StorageProvider;
            const source = new Readable({ read() {} });
            setImmediate(() => source.destroy(failure));
            await expect(
                media(backend, { encryptWrites: true }).uploadStream(
                    key,
                    source,
                    "audio/ogg",
                ),
            ).rejects.toThrow("upload aborted");
        });
    });
});

describe("MediaStorage over S3", () => {
    const H = SEGMENTED_HEADER_LENGTH;
    const B = S + SEGMENT_TAG_LENGTH;

    afterEach(() => vi.restoreAllMocks());

    it.each([
        ["encrypted", `bytes=${H + B}-${H + 3 * B - 1}`],
        ["plaintext", `bytes=${S + 1}-${2 * S}`],
    ] as const)("gives up on a %s range after three attempts when every GET carries a new strong ETag", async (format, dataRange) => {
        const s3 = fakeS3({ etag: (index) => `"etag-${index}"` });
        const plaintext = patterned(5 * S, 31);
        s3.put(
            key,
            format === "encrypted"
                ? encryptSegmentedBuffer(plaintext, masterKey)
                : plaintext,
        );
        await expect(
            media(new S3Storage(S3_TEST_CONFIG)).openRead(key, {
                start: BigInt(S + 1),
                end: BigInt(2 * S),
            }),
        ).rejects.toBeInstanceOf(StorageObjectChangedError);
        const probe = `bytes=0-${H + SEGMENT_TAG_LENGTH - 1}`;
        expect(
            s3.calls.map(({ command, input }) => [command, input.Range]),
        ).toEqual(
            Array.from({ length: 3 }, () => [
                ["GetObject", probe],
                ["GetObject", dataRange],
            ]).flat(),
        );
        await vi.waitFor(() => {
            expect(s3.bodies).toHaveLength(6);
            for (const body of s3.bodies) expect(body.destroyed).toBe(true);
        });
    });
});
