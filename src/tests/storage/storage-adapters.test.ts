import {
    mkdtemp,
    open,
    rename,
    rm,
    stat,
    utimes,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    encryptSegmentedBuffer,
    SEGMENT_SIZE,
    SEGMENTED_HEADER_LENGTH,
} from "@/lib/encryption/segmented";
import { resolveByteRange } from "@/lib/storage/byte-range";
import {
    StorageObjectChangedError,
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
import { type FakeS3Options, fakeS3, S3_TEST_CONFIG } from "./fake-s3";

vi.mock("@/lib/env", () => ({ env: {} }));

const S = SEGMENT_SIZE;
const B = S + 16;
const H = SEGMENTED_HEADER_LENGTH;
const masterKey = Buffer.alloc(32, 5);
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

async function versionsOf(open: {
    mock: { results: { value: unknown }[] };
}): Promise<(string | undefined)[]> {
    const reads = await Promise.allSettled(
        open.mock.results.map((result) => result.value),
    );
    return reads.map((read) =>
        read.status === "fulfilled"
            ? (read.value as StorageRead).version
            : undefined,
    );
}

async function bodyBytes(read: StorageRead): Promise<Buffer> {
    return Buffer.from(await new Response(read.body).arrayBuffer());
}

describe("LocalStorage versions", () => {
    let directory: string;
    let storage: LocalStorage;

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), "storage-adapters-"));
        storage = new LocalStorage(directory);
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await rm(directory, { recursive: true, force: true });
    });

    it("reports the version of the file it opened and honours ifMatch", async () => {
        await storage.uploadFile(key, Buffer.from("first"), "audio/ogg");
        const info = await stat(join(directory, key), { bigint: true });
        const read = await storage.openRead(key, null);
        expect(read.version).toBe(
            `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
        );
        expect((await bodyBytes(read)).toString()).toBe("first");

        const pinned = await storage.openRead(
            key,
            { start: BigInt(1), end: BigInt(2) },
            undefined,
            read.version,
        );
        expect((await bodyBytes(pinned)).toString()).toBe("ir");

        await storage.uploadFile(key, Buffer.from("second"), "audio/ogg");
        await expect(
            storage.openRead(
                key,
                { start: BigInt(1), end: BigInt(2) },
                undefined,
                read.version,
            ),
        ).rejects.toBeInstanceOf(StorageObjectChangedError);
    });

    it("rejects ifMatch after an in-place rewrite that restores the mtime", async () => {
        const path = join(directory, key);
        const mtime = 1_700_000_000;
        await storage.uploadFile(key, Buffer.from("first"), "audio/ogg");
        await utimes(path, mtime, mtime);
        const read = await storage.openRead(key, null);
        await read.body.cancel();
        await new Promise((resolve) => setTimeout(resolve, 20));
        const file = await open(path, "r+");
        await file.write(Buffer.from("other"), 0, 5, 0);
        await file.close();
        await utimes(path, mtime, mtime);
        const after = await stat(path, { bigint: true });
        expect(after.mtimeNs).toBe(BigInt(mtime) * BigInt(1_000_000_000));
        await expect(
            storage.openRead(key, null, undefined, read.version),
        ).rejects.toBeInstanceOf(StorageObjectChangedError);
    });

    it("reports the size with the version openRead reports", async () => {
        await storage.uploadFile(key, Buffer.from("first"), "audio/ogg");
        const read = await storage.openRead(key, null);
        await read.body.cancel();
        expect(await storage.getObjectInfo(key)).toEqual({
            size: 5,
            version: read.version,
        });
    });

    it("rejects a pinned encrypted range once the object was replaced", async () => {
        const media = new MediaStorage(storage, {
            encryptWrites: false,
            masterKey: () => masterKey,
        });
        await storage.uploadFile(
            key,
            encryptSegmentedBuffer(patterned(4 * S), masterKey),
            "audio/ogg",
        );
        const header = await storage.openRead(key, {
            start: BigInt(0),
            end: BigInt(95),
        });
        await bodyBytes(header);
        const staged = join(directory, "staged");
        await writeFile(
            staged,
            encryptSegmentedBuffer(patterned(4 * S, 2), masterKey),
        );
        await rename(staged, join(directory, key));
        await expect(
            media.openRead(
                key,
                { start: BigInt(10), end: BigInt(20) },
                undefined,
                header.version,
            ),
        ).rejects.toBeInstanceOf(StorageObjectChangedError);
    });
});

const s3Config = S3_TEST_CONFIG;

describe("S3Storage versions", () => {
    afterEach(() => vi.restoreAllMocks());

    it("returns the ETag as the version and accepts a read of the same version", async () => {
        const s3 = fakeS3();
        s3.put(key, Buffer.from("0123456789"));
        const storage = new S3Storage(s3Config);
        const read = await storage.openRead(key, {
            start: BigInt(2),
            end: BigInt(4),
        });
        expect(read.version).toBe('"etag-1"');
        expect((await bodyBytes(read)).toString()).toBe("234");
        const pinned = await storage.openRead(
            key,
            { start: BigInt(5), end: null },
            undefined,
            read.version,
        );
        expect((await bodyBytes(pinned)).toString()).toBe("56789");
        expect(pinned.version).toBe('"etag-1"');
        expect(s3.calls.at(-1)?.input).toMatchObject({ Range: "bytes=5-" });
        for (const call of s3.calls)
            expect(call.input).not.toHaveProperty("IfMatch");
    });

    it("rejects a read whose ETag differs from ifMatch and releases its body", async () => {
        const s3 = fakeS3();
        s3.put(key, Buffer.from("0123456789"));
        const storage = new S3Storage(s3Config);
        const first = await storage.openRead(key, null);
        await first.body.cancel();
        s3.put(key, Buffer.from("replaced!!"));
        await expect(
            storage.openRead(
                key,
                { start: BigInt(5), end: null },
                undefined,
                first.version,
            ),
        ).rejects.toBeInstanceOf(StorageObjectChangedError);
        await expect(
            storage.openRead(key, null, undefined, first.version),
        ).rejects.toBeInstanceOf(StorageObjectChangedError);
        for (const call of s3.calls)
            expect(call.input).not.toHaveProperty("IfMatch");
        await vi.waitFor(() => {
            for (const stream of s3.bodies) expect(stream.destroyed).toBe(true);
        });
    });

    it.each([
        ["an empty ETag", '""'],
        ["a weak ETag", 'W/"etag-1"'],
        ["a lowercase weak ETag", 'w/"etag-1"'],
        ["an empty weak ETag", 'W/""'],
        ["an unquoted ETag", "etag-1"],
        ["an ETag with an embedded quote", '"a"b'],
        ["an ETag with trailing junk", '"a" '],
        ["an ETag with a leading space", ' "a"'],
        ["an ETag with a control character", '"a\tb"'],
        ["no ETag", false],
    ] as const)("reports no version under %s and rejects an ifMatch it cannot verify", async (_name, etag) => {
        const s3 = fakeS3({ etag: () => etag, headEtag: () => etag });
        s3.put(key, Buffer.from("0123456789"));
        const storage = new S3Storage(s3Config);
        const read = await storage.openRead(key, null);
        await read.body.cancel();
        expect(read.version).toBeUndefined();
        expect(await storage.getObjectInfo(key)).toEqual({
            size: 10,
            version: undefined,
        });
        await expect(
            storage.openRead(
                key,
                { start: BigInt(5), end: null },
                undefined,
                typeof etag === "string" ? etag : '"etag-1"',
            ),
        ).rejects.toBeInstanceOf(StorageObjectChangedError);
    });

    it.each([
        '"x"',
        '"!#$%&\'()*+,-./09:;<=>?@AZ[\\]^_`az{|}~"',
        '"\u0080\u00ff"',
    ])("takes the strong ETag %s as the version", async (etag) => {
        const s3 = fakeS3({ etag: () => etag, headEtag: () => etag });
        s3.put(key, Buffer.from("0123456789"));
        const storage = new S3Storage(s3Config);
        const read = await storage.openRead(key, null);
        await read.body.cancel();
        expect(read.version).toBe(etag);
        expect((await storage.getObjectInfo(key)).version).toBe(etag);
        const pinned = await storage.openRead(
            key,
            { start: BigInt(5), end: null },
            undefined,
            etag,
        );
        expect((await bodyBytes(pinned)).toString()).toBe("56789");
    });

    it.each<[string, FakeS3Options]>([
        ["a new ETag", {}],
        ["a weak HeadObject ETag", { headEtag: () => 'W/"etag-2"' }],
        ["no HeadObject ETag", { headEtag: () => false }],
    ])("rejects a pinned read of an object replaced by an empty one under %s", async (_name, options) => {
        const s3 = fakeS3(options);
        s3.put(key, Buffer.from("0123456789"));
        const storage = new S3Storage(s3Config);
        const first = await storage.openRead(key, null);
        await first.body.cancel();
        s3.put(key, Buffer.alloc(0));
        for (const requested of [
            { suffixLength: BigInt(5) },
            { suffixLength: BigInt(0) },
            { start: BigInt(3), end: null },
        ] satisfies RequestedByteRange[]) {
            await expect(
                storage.openRead(key, requested, undefined, first.version),
            ).rejects.toBeInstanceOf(StorageObjectChangedError);
        }
    });

    it("answers a pinned read of an empty object under its own version", async () => {
        const s3 = fakeS3();
        s3.put(key, Buffer.alloc(0));
        const storage = new S3Storage(s3Config);
        const { version } = await storage.getObjectInfo(key);
        const suffix = await storage.openRead(
            key,
            { suffixLength: BigInt(5) },
            undefined,
            version,
        );
        expect(suffix).toMatchObject({ totalSize: 0, range: null, version });
        await expect(
            storage.openRead(
                key,
                { start: BigInt(3), end: null },
                undefined,
                version,
            ),
        ).rejects.toMatchObject({
            name: "StorageRangeNotSatisfiableError",
            totalSize: 0,
        });
    });

    it("rejects a size with the abort reason when the request ends during HeadObject", async () => {
        const controller = new AbortController();
        const reason = new Error("client left");
        const s3 = fakeS3({ beforeHead: () => controller.abort(reason) });
        s3.put(key, Buffer.from("0123456789"));
        const storage = new S3Storage(s3Config);
        await expect(
            storage.getObjectSize(key, controller.signal),
        ).rejects.toBe(reason);
        const second = new AbortController();
        const late = fakeS3({ beforeHead: () => second.abort(reason) });
        late.put(key, Buffer.from("0123456789"));
        await expect(storage.getObjectInfo(key, second.signal)).rejects.toBe(
            reason,
        );
    });

    it("reports the HeadObject size with its ETag", async () => {
        const s3 = fakeS3();
        s3.put(key, Buffer.from("0123456789"));
        expect(await new S3Storage(s3Config).getObjectInfo(key)).toEqual({
            size: 10,
            version: '"etag-1"',
        });
    });

    it("maps a 412 from the service to a changed object", async () => {
        const s3 = fakeS3();
        s3.put(key, Buffer.from("0123456789"));
        vi.mocked(S3Client.prototype.send).mockRejectedValueOnce(
            Object.assign(new Error("At least one precondition failed"), {
                name: "PreconditionFailed",
                $metadata: { httpStatusCode: 412 },
            }),
        );
        await expect(
            new S3Storage(s3Config).openRead(key, {
                start: BigInt(5),
                end: null,
            }),
        ).rejects.toBeInstanceOf(StorageObjectChangedError);
    });
});

describe("MediaStorage over S3Storage", () => {
    afterEach(() => vi.restoreAllMocks());

    function mediaOverS3(backend: StorageProvider = new S3Storage(s3Config)) {
        return new MediaStorage(backend, {
            encryptWrites: false,
            masterKey: () => masterKey,
        });
    }

    it("reads an encrypted range with a header GET and a pinned segment GET", async () => {
        const s3 = fakeS3();
        const plaintext = patterned(10 * S, 4);
        s3.put(key, encryptSegmentedBuffer(plaintext, masterKey));
        const backend = new S3Storage(s3Config);
        const open = vi.spyOn(backend, "openRead");
        const storage = mediaOverS3(backend);
        const read = await storage.openRead(key, {
            start: BigInt(3 * S + 7),
            end: BigInt(3 * S + 9),
        });
        expect(read.totalSize).toBe(10 * S);
        expect(read.range).toEqual({ start: 3 * S + 7, end: 3 * S + 9 });
        expect(
            (await bodyBytes(read)).equals(
                plaintext.subarray(3 * S + 7, 3 * S + 10),
            ),
        ).toBe(true);
        expect(s3.calls.map((call) => call.input.Range)).toEqual([
            `bytes=0-${H + 15}`,
            `bytes=${H + 3 * B}-${H + 4 * B - 1}`,
        ]);
        expect(await versionsOf(open)).toEqual(['"etag-1"', '"etag-1"']);
        expect(await storage.getObjectSize(key)).toBe(10 * S);
    });

    it("serves the first bytes of an encrypted object from one GET", async () => {
        const s3 = fakeS3();
        const plaintext = patterned(3 * S, 5);
        s3.put(key, encryptSegmentedBuffer(plaintext, masterKey));
        const read = await mediaOverS3().openRead(key, {
            start: BigInt(0),
            end: BigInt(1),
        });
        expect((await bodyBytes(read)).equals(plaintext.subarray(0, 2))).toBe(
            true,
        );
        expect(read).toMatchObject({
            totalSize: 3 * S,
            range: { start: 0, end: 1 },
        });
        expect(s3.calls).toHaveLength(1);
        expect(s3.calls[0].input).toMatchObject({
            Range: `bytes=0-${H + B - 1}`,
        });
    });

    it("releases every S3 body after a whole encrypted read", async () => {
        const s3 = fakeS3();
        const plaintext = patterned(3 * S, 9);
        s3.put(key, encryptSegmentedBuffer(plaintext, masterKey));
        const storage = mediaOverS3();
        expect((await storage.downloadFile(key)).equals(plaintext)).toBe(true);
        expect(s3.bodies.length).toBeGreaterThan(0);
        await vi.waitFor(() => {
            for (const stream of s3.bodies) expect(stream.destroyed).toBe(true);
        });
    });

    it("decrypts a whole object for downloadFile and downloadStream", async () => {
        const s3 = fakeS3();
        const plaintext = patterned(2 * S + 3, 6);
        s3.put(key, encryptSegmentedBuffer(plaintext, masterKey));
        const storage = mediaOverS3();
        expect((await storage.downloadFile(key)).equals(plaintext)).toBe(true);
        const parts: Buffer[] = [];
        for await (const part of await storage.downloadStream(key))
            parts.push(part as Buffer);
        expect(Buffer.concat(parts).equals(plaintext)).toBe(true);
    });

    it("treats an empty object and one shorter than the header as plaintext", async () => {
        const s3 = fakeS3();
        s3.put(key, Buffer.alloc(0));
        s3.put("owner/short.ogg", Buffer.from("tiny"));
        const storage = mediaOverS3();
        expect(await storage.getObjectSize(key)).toBe(0);
        expect((await storage.downloadFile(key)).length).toBe(0);
        expect(
            await storage.openRead(key, { suffixLength: BigInt(3) }),
        ).toMatchObject({
            totalSize: 0,
            range: null,
        });
        await expect(
            storage.openRead(key, { start: BigInt(2), end: null }),
        ).rejects.toBeInstanceOf(StorageRangeNotSatisfiableError);
        expect(await storage.getObjectSize("owner/short.ogg")).toBe(4);
        const tail = await storage.openRead("owner/short.ogg", {
            start: BigInt(1),
            end: null,
        });
        expect((await bodyBytes(tail)).toString()).toBe("iny");
        expect((await storage.downloadFile("owner/short.ogg")).toString()).toBe(
            "tiny",
        );
    });

    it("rereads the header when the object is replaced between the two GETs", async () => {
        const s3 = fakeS3();
        const before = patterned(4 * S, 7);
        const after = patterned(4 * S, 8);
        s3.put(key, before);
        const backend = new S3Storage(s3Config);
        const open = vi.spyOn(backend, "openRead");
        const storage = mediaOverS3(backend);
        let gets = 0;
        const send = vi.mocked(S3Client.prototype.send);
        const fake = send.getMockImplementation();
        send.mockImplementation(function (this: S3Client, command, ...rest) {
            if (command instanceof GetObjectCommand && ++gets === 2)
                s3.put(key, encryptSegmentedBuffer(after, masterKey));
            return (fake as (...args: unknown[]) => unknown).call(
                this,
                command,
                ...rest,
            ) as never;
        });
        const read = await storage.openRead(key, {
            start: BigInt(S),
            end: BigInt(S + 99),
        });
        expect((await bodyBytes(read)).equals(after.subarray(S, S + 100))).toBe(
            true,
        );
        expect(s3.calls.map((call) => call.input.Range)).toEqual([
            `bytes=0-${H + 15}`,
            `bytes=${S}-${S + 99}`,
            `bytes=0-${H + 15}`,
            `bytes=${H + B}-${H + 2 * B - 1}`,
        ]);
        expect(await versionsOf(open)).toEqual([
            '"etag-1"',
            '"etag-2"',
            '"etag-2"',
            '"etag-2"',
        ]);
    });
});

describe("MediaStorage over S3 objects that change between reads", () => {
    afterEach(() => vi.restoreAllMocks());

    function media(backend: StorageProvider = new S3Storage(s3Config)) {
        return new MediaStorage(backend, {
            encryptWrites: false,
            masterKey: () => masterKey,
        });
    }

    it.each([
        ["neither GET", () => false],
        ["the second GET", (index: number) => index === 0],
        ["the first GET", (index: number) => index !== 0],
    ] as const)("never serves bytes classified on another read when %s has an ETag", async (_name, etag) => {
        const before = patterned(4 * S, 21);
        const after = patterned(4 * S, 22);
        const s3 = fakeS3({
            etag,
            beforeGet: (index) => {
                if (index === 1)
                    s3.put(key, encryptSegmentedBuffer(after, masterKey));
            },
        });
        s3.put(key, before);
        const read = await media().openRead(key, {
            start: BigInt(S + 5),
            end: BigInt(S + 104),
        });
        expect(read).toMatchObject({
            totalSize: 4 * S,
            range: { start: S + 5, end: S + 104 },
        });
        expect(
            (await bodyBytes(read)).equals(after.subarray(S + 5, S + 105)),
        ).toBe(true);
    });

    it.each([
        ["an empty ETag", '""'],
        ["a weak ETag", 'W/"same"'],
        ["a lowercase weak ETag", 'w/"same"'],
        ["an empty weak ETag", 'W/""'],
        ["an unquoted ETag", "same"],
        ["an ETag with an embedded quote", '"a"b'],
        ["an ETag with trailing junk", '"a" '],
    ] as const)("never serves ciphertext for a same-size replacement under %s", async (_name, etag) => {
        const plaintext = patterned(4 * S, 23);
        const sealed = encryptSegmentedBuffer(plaintext, masterKey);
        const s3 = fakeS3({
            etag: () => etag,
            beforeGet: (index) => {
                if (index === 1) s3.put(key, sealed);
            },
        });
        s3.put(key, patterned(sealed.length, 24));
        const read = await media().openRead(key, {
            start: BigInt(S + 5),
            end: BigInt(S + 104),
        });
        expect(read).toMatchObject({
            totalSize: 4 * S,
            range: { start: S + 5, end: S + 104 },
        });
        expect(
            (await bodyBytes(read)).equals(plaintext.subarray(S + 5, S + 105)),
        ).toBe(true);
    });

    it("reads from the start once when only the probe carries a usable ETag", async () => {
        const plaintext = patterned(4 * S, 25);
        const s3 = fakeS3({ etag: (index) => index % 2 === 0 || '""' });
        s3.put(key, encryptSegmentedBuffer(plaintext, masterKey));
        const read = await media().openRead(key, {
            start: BigInt(S + 5),
            end: BigInt(S + 104),
        });
        expect(
            (await bodyBytes(read)).equals(plaintext.subarray(S + 5, S + 105)),
        ).toBe(true);
        expect(s3.calls.map((call) => call.input.Range)).toEqual([
            `bytes=0-${H + 15}`,
            `bytes=${H + B}-${H + 2 * B - 1}`,
            `bytes=0-${H + 2 * B - 1}`,
        ]);
    });

    it.each([
        ["an encrypted", true],
        ["a plaintext", false],
    ] as const)("serves a range at offset zero of %s object from one unranged read after a 416", async (_name, sealed) => {
        const plaintext = patterned(3 * S, 40);
        const s3 = fakeS3({ range: "reject416" });
        s3.put(
            key,
            sealed ? encryptSegmentedBuffer(plaintext, masterKey) : plaintext,
        );
        const read = await media().openRead(key, {
            start: BigInt(0),
            end: BigInt(1),
        });
        expect(read).toMatchObject({
            totalSize: 3 * S,
            range: { start: 0, end: 1 },
        });
        expect((await bodyBytes(read)).equals(plaintext.subarray(0, 2))).toBe(
            true,
        );
        expect(s3.calls.map((call) => call.input.Range)).toEqual([
            `bytes=0-${H + B - 1}`,
            undefined,
        ]);
    });

    it("reports the failure of the unranged read, not the probe's 416", async () => {
        const archived = Object.assign(new Error("Object is archived"), {
            name: "InvalidObjectState",
            $metadata: { httpStatusCode: 403 },
        });
        const s3 = fakeS3({
            range: "reject416",
            beforeGet: (_index, input) => {
                if (input.Range === undefined) throw archived;
            },
        });
        s3.put(key, patterned(412, 42));
        const storage = media();
        const failures = await Promise.all([
            storage
                .openRead(key, { start: BigInt(20), end: null })
                .catch((error: unknown) => error),
            storage
                .openRead(key, { start: BigInt(0), end: BigInt(1) })
                .catch((error: unknown) => error),
            storage.getObjectSize(key).catch((error: unknown) => error),
        ]);
        for (const failure of failures) {
            expect(failure).not.toBeInstanceOf(StorageRangeNotSatisfiableError);
            expect(failure).toHaveProperty(
                "message",
                "Failed to download file from S3 (InvalidObjectState, HTTP 403)",
            );
        }
    });

    it("rejects a pinned range once the object was replaced by an empty one", async () => {
        const s3 = fakeS3();
        s3.put(key, patterned(4 * S, 43));
        const storage = media();
        const first = await storage.openRead(key, null);
        await first.body.cancel();
        s3.put(key, Buffer.alloc(0));
        for (const requested of [
            { suffixLength: BigInt(5) },
            { start: BigInt(3), end: null },
            { start: BigInt(0), end: BigInt(4) },
        ] satisfies RequestedByteRange[]) {
            await expect(
                storage.openRead(key, requested, undefined, first.version),
            ).rejects.toBeInstanceOf(StorageObjectChangedError);
        }
    });

    it("rereads after the pinned segment read finds a shorter replacement", async () => {
        const replacement = patterned(123, 31);
        const s3 = fakeS3({
            beforeGet: (index) => {
                if (index === 1) s3.put(key, replacement);
            },
        });
        s3.put(
            key,
            encryptSegmentedBuffer(patterned(2 * S + 50, 30), masterKey),
        );
        const read = await media().openRead(key, { suffixLength: BigInt(10) });
        expect(read).toMatchObject({
            totalSize: 123,
            range: { start: 113, end: 122 },
        });
        expect((await bodyBytes(read)).equals(replacement.subarray(113))).toBe(
            true,
        );
    });

    it("derives no 416 from a size it could not classify", async () => {
        const archived = new Error("Object is archived");
        const backend = {
            openRead: vi.fn(async () => {
                throw archived;
            }),
            getObjectSize: vi.fn(async () => 10),
        } as unknown as StorageProvider;
        await expect(
            media(backend).openRead(key, { start: BigInt(20), end: null }),
        ).rejects.toBe(archived);
        await expect(media(backend).getObjectSize(key)).rejects.toBe(archived);
        expect(backend.getObjectSize).not.toHaveBeenCalled();
    });

    it("rejects with the abort reason when the request ends during the fallback read", async () => {
        const controller = new AbortController();
        const reason = new Error("client left");
        const backend = {
            openRead: vi.fn(
                async (_key: string, requested: RequestedByteRange | null) => {
                    if (requested !== null) throw new Error("socket hang up");
                    controller.abort(reason);
                    throw new Error("request was cancelled");
                },
            ),
            getObjectSize: vi.fn(async () => 10),
        } as unknown as StorageProvider;
        await expect(
            media(backend).openRead(
                key,
                { start: BigInt(3), end: null },
                controller.signal,
            ),
        ).rejects.toBe(reason);
    });

    it.each([
        [
            "an encrypted range",
            "sealed",
            { start: BigInt(S + 1), end: BigInt(S + 10) },
            1,
        ],
        ["a whole encrypted object", "sealed", null, 0],
        ["a whole plaintext object", "plain", null, 0],
    ] as const)("fails %s whose S3 body runs past its promised bytes", async (_name, format, requested, dataGet) => {
        const s3 = fakeS3({
            body: (bytes, index) =>
                Readable.from(
                    index === dataGet ? [bytes, Buffer.from("x")] : [bytes],
                ),
        });
        const plaintext = patterned(3 * S, 32);
        s3.put(
            key,
            format === "sealed"
                ? encryptSegmentedBuffer(plaintext, masterKey)
                : plaintext,
        );
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        const read = await media().openRead(key, requested);
        await expect(bodyBytes(read)).rejects.toThrow(
            "exceeds the promised length",
        );
        expect(log).toHaveBeenCalledTimes(1);
    });
});

describe("MediaStorage over an S3 service that ignores Range", () => {
    afterEach(() => vi.restoreAllMocks());

    function media() {
        return new MediaStorage(new S3Storage(s3Config), {
            encryptWrites: false,
            masterKey: () => masterKey,
        });
    }

    it("reports the size of a plaintext and an encrypted object", async () => {
        const s3 = fakeS3({ range: "ignore" });
        s3.put(key, patterned(3 * S + 5, 11));
        s3.put(
            "owner/sealed.ogg",
            encryptSegmentedBuffer(patterned(3 * S, 12), masterKey),
        );
        const storage = media();
        expect(await storage.getObjectSize(key)).toBe(3 * S + 5);
        expect(await storage.getObjectSize("owner/sealed.ogg")).toBe(3 * S);
        await vi.waitFor(() => {
            for (const stream of s3.bodies) expect(stream.destroyed).toBe(true);
        });
    });

    it("takes the size of a chunked object from HeadObject under the same strong ETag", async () => {
        const s3 = fakeS3({ range: "ignore", contentLength: false });
        s3.put(key, patterned(3 * S + 5, 15));
        s3.put(
            "owner/sealed.ogg",
            encryptSegmentedBuffer(patterned(3 * S, 16), masterKey),
        );
        s3.put(
            "owner/empty.ogg",
            encryptSegmentedBuffer(Buffer.alloc(0), masterKey),
        );
        const storage = media();
        expect(await storage.getObjectSize(key)).toBe(3 * S + 5);
        expect(await storage.getObjectSize("owner/sealed.ogg")).toBe(3 * S);
        expect(await storage.getObjectSize("owner/empty.ogg")).toBe(0);
    });

    it.each<[string, FakeS3Options]>([
        ["a different ETag", { headEtag: () => '"other"' }],
        ["weak ETags", { etag: () => 'W/"x"', headEtag: () => 'W/"x"' }],
        ["empty ETags", { etag: () => '""', headEtag: () => '""' }],
        ["no ETags", { etag: () => false, headEtag: () => false }],
    ])("reports no size of a chunked object under %s", async (_name, etags) => {
        const s3 = fakeS3({ range: "ignore", contentLength: false, ...etags });
        s3.put(key, patterned(3 * S + 5, 17));
        await expect(media().getObjectSize(key)).rejects.toThrow(
            "Storage returned no object size",
        );
    });

    it("answers an unsatisfiable range with 416 and the plaintext size", async () => {
        const s3 = fakeS3({ range: "ignore" });
        s3.put(key, Buffer.from("0123456789"));
        s3.put(
            "owner/sealed.ogg",
            encryptSegmentedBuffer(patterned(3 * S, 13), masterKey),
        );
        const storage = media();
        for (const requested of [
            { start: BigInt(20), end: null },
            { start: BigInt(10), end: BigInt(12) },
            { suffixLength: BigInt(0) },
        ]) {
            await expect(
                storage.openRead(key, requested),
            ).rejects.toMatchObject({
                name: "StorageRangeNotSatisfiableError",
                totalSize: 10,
            });
        }
        await expect(
            storage.openRead("owner/sealed.ogg", {
                start: BigInt(3 * S),
                end: null,
            }),
        ).rejects.toMatchObject({
            name: "StorageRangeNotSatisfiableError",
            totalSize: 3 * S,
        });
    });

    it("serves a satisfiable range of an encrypted object from one whole read", async () => {
        const s3 = fakeS3({ range: "ignore" });
        const plaintext = patterned(3 * S, 14);
        s3.put(key, encryptSegmentedBuffer(plaintext, masterKey));
        const read = await media().openRead(key, {
            start: BigInt(S),
            end: BigInt(S + 1),
        });
        expect(read).toMatchObject({
            totalSize: 3 * S,
            range: { start: S, end: S + 1 },
        });
        expect(
            (await bodyBytes(read)).equals(plaintext.subarray(S, S + 2)),
        ).toBe(true);
        expect(
            s3.calls.map((call) => [call.command, call.input.Range]),
        ).toEqual([
            ["GetObject", `bytes=0-${H + 15}`],
            ["HeadObject", undefined],
            ["GetObject", undefined],
        ]);
        await vi.waitFor(() => {
            for (const stream of s3.bodies) expect(stream.destroyed).toBe(true);
        });
    });
});

describe("MediaStorage answers plaintext like a byte-exact store", () => {
    let directory: string;

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), "storage-equivalence-"));
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await rm(directory, { recursive: true, force: true });
    });

    const requests: (RequestedByteRange | null)[] = [
        null,
        { start: BigInt(0), end: null },
        { start: BigInt(0), end: BigInt(0) },
        { start: BigInt(0), end: BigInt(200_000) },
        { start: BigInt(2), end: BigInt(5) },
        { start: BigInt(2), end: null },
        { start: BigInt(95), end: BigInt(96) },
        { start: BigInt(111), end: BigInt(112) },
        { suffixLength: BigInt(3) },
        { suffixLength: BigInt(500_000) },
        { suffixLength: BigInt(0) },
        { start: BigInt(20), end: null },
        { start: BigInt(300_000), end: null },
    ];

    async function outcome(
        storage: StorageProvider,
        requested: RequestedByteRange | null,
    ) {
        try {
            const read = await storage.openRead(key, requested);
            return {
                totalSize: read.totalSize,
                range: read.range,
                body: (await bodyBytes(read)).toString("hex"),
            };
        } catch (error) {
            return {
                error: (error as Error).name,
                totalSize: (error as StorageRangeNotSatisfiableError).totalSize,
            };
        }
    }

    function exact(bytes: Buffer, requested: RequestedByteRange | null) {
        try {
            const range = resolveByteRange(requested, bytes.length);
            return {
                totalSize:
                    requested !== null && range === null ? 0 : bytes.length,
                range,
                body: (range
                    ? bytes.subarray(range.start, range.end + 1)
                    : bytes
                ).toString("hex"),
            };
        } catch (error) {
            return {
                error: (error as Error).name,
                totalSize: (error as StorageRangeNotSatisfiableError).totalSize,
            };
        }
    }

    it.each([
        ["local", null],
        ["s3", "honour"],
        ["s3 ignoring Range", "ignore"],
        ["s3 rejecting Range", "reject"],
    ] as const)("for every range on %s", async (_name, range) => {
        for (const size of [0, 1, 10, 95, 96, 97, 111, 112, 113, 3 * S + 5]) {
            const bytes = patterned(size, size + 3);
            let backend: StorageProvider;
            if (range === null) {
                backend = new LocalStorage(directory);
                await backend.uploadFile(key, bytes, "audio/ogg");
            } else {
                vi.restoreAllMocks();
                fakeS3({ range }).put(key, bytes);
                backend = new S3Storage(s3Config);
            }
            const media = new MediaStorage(backend, {
                encryptWrites: false,
                masterKey: () => {
                    throw new Error("key requested");
                },
            });
            for (const requested of requests) {
                const expected = exact(bytes, requested);
                if (range === null || range === "honour")
                    expect(await outcome(backend, requested)).toEqual(expected);
                expect(await outcome(media, requested)).toEqual(expected);
            }
            expect(await media.getObjectSize(key)).toBe(size);
            expect((await media.downloadFile(key)).equals(bytes)).toBe(true);
        }
    });
});
