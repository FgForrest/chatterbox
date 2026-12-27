import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/env", () => ({ env: {} }));

import { LocalStorage } from "@/lib/storage/local-storage";
import { MediaStorage } from "@/lib/storage/media-storage";

const KEY = "owner/chunk-0";

describe("writes to local storage", () => {
    let directory: string;
    let local: LocalStorage;
    let media: MediaStorage;

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), "atomic-writes-"));
        local = new LocalStorage(directory);
        media = new MediaStorage(local, {
            encryptWrites: true,
            masterKey: () => Buffer.alloc(32, 4),
        });
    });

    afterEach(() => rm(directory, { recursive: true, force: true }));

    it("keeps an object readable when the same encrypted content is written twice at once", async () => {
        const half = Buffer.alloc(200_000, 1);
        const content = Buffer.concat([half, half]);
        const slow = new PassThrough();
        slow.write(half);
        const first = media.uploadStream(KEY, slow, "audio/webm");
        await vi.waitFor(async () =>
            expect(await readdir(join(directory, "owner"))).not.toEqual([]),
        );
        await media.uploadFile(KEY, content, "audio/webm");
        expect((await media.downloadFile(KEY)).equals(content)).toBe(true);
        slow.end(half);
        await first;
        expect((await media.downloadFile(KEY)).equals(content)).toBe(true);
        expect(await readdir(join(directory, "owner"))).toEqual(["chunk-0"]);
    });

    it("keeps the previous object and leaves no file behind when a write fails", async () => {
        const previous = Buffer.alloc(200_000, 2);
        await media.uploadFile(KEY, previous, "audio/webm");
        const failing = Readable.from(
            (async function* () {
                yield Buffer.alloc(100_000, 3);
                throw new Error("source failed");
            })(),
        );
        await expect(
            media.uploadStream(KEY, failing, "audio/webm"),
        ).rejects.toThrow("source failed");
        expect((await media.downloadFile(KEY)).equals(previous)).toBe(true);
        expect(await readdir(join(directory, "owner"))).toEqual(["chunk-0"]);
    });
});
