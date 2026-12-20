import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    encryptChunk,
    importCaptureKey,
} from "../../../extensions/recorder/lib/chunk-crypto.js";
import {
    createLocalSession,
    discardLocalAudio,
    readChunk,
    readLocalMeta,
    screenshotBytes,
    writeCaptureStop,
    writeChunk,
} from "../../../extensions/recorder/lib/chunk-store.js";
import { screenshotCapability } from "../../../extensions/recorder/lib/screenshot-capability.js";
import { encryptScreenshot } from "../../../extensions/recorder/lib/screenshot-crypto.js";
import {
    admitScreenshot,
    editScreenshot,
    freezeScreenshots,
    listScreenshots,
    purgeScreenshots,
    saveScreenshotUpload,
    screenshotBody,
    storeScreenshot,
} from "../../../extensions/recorder/lib/screenshot-store.js";
import {
    decodeSealedBytes,
    deriveSealedKey,
} from "../../../extensions/recorder/lib/sealed-recording.js";
import vectors from "../fixtures/recorder-sealed-vectors.json";

const captureId = "10000000-0000-4000-8000-000000000001";
const firstId = "A1111111-1111-4111-8111-111111111111";
const secondId = "A2222222-2222-4222-8222-222222222222";
const limits = screenshotCapability(1);
const startedAt = "2026-12-14T08:20:30.000Z";
const image = new Blob(["screenshot example"], { type: "image/jpeg" });
const metadata = {
    id: firstId,
    offsetMs: 7,
    capturedAt: "2026-12-14T08:20:30.040Z",
    mime: "image/jpeg",
    width: 120,
    height: 85,
};
const missing = () => new DOMException("Missing entry", "NotFoundError");
let files;
let failure;
let beforeClose;
let afterClose;
let quota;
let log;
let key;

class Directory {
    kind = "directory";
    entriesByName = new Map();

    async getDirectoryHandle(name, { create } = {}) {
        if (!this.entriesByName.has(name) && create)
            this.entriesByName.set(name, new Directory());
        if (!this.entriesByName.has(name)) throw missing();
        return this.entriesByName.get(name);
    }

    async getFileHandle(name, { create } = {}) {
        if (!this.entriesByName.has(name) && create) {
            let committed = new File([], name);
            this.entriesByName.set(name, {
                kind: "file",
                getFile: async () => committed,
                createWritable: async () => {
                    let pending;
                    return {
                        write: async (value) => {
                            if (failure === name)
                                throw new DOMException(
                                    "No space",
                                    "QuotaExceededError",
                                );
                            pending = value;
                        },
                        close: async () => {
                            await beforeClose?.(name);
                            committed = new File([pending], name, {
                                lastModified: Date.now(),
                            });
                            log.push(`close:${name}`);
                            await afterClose?.(name);
                        },
                        abort: async () => {},
                    };
                },
            });
        }
        if (!this.entriesByName.has(name)) throw missing();
        return this.entriesByName.get(name);
    }

    async *entries() {
        yield* this.entriesByName.entries();
    }

    async removeEntry(name) {
        log.push(`remove:${name}`);
        if (!this.entriesByName.delete(name)) throw missing();
    }
}

beforeEach(async () => {
    const disk = new Directory();
    const locks = new Map();
    quota = 1024 ** 3;
    log = [];
    vi.stubGlobal("navigator", {
        storage: {
            getDirectory: async () => disk,
            estimate: async () => (quota == null ? {} : { quota, usage: 0 }),
        },
        locks: {
            request: (name, options, take) => {
                if (typeof options === "function") {
                    take = options;
                    options = {};
                }
                const pending = locks.get(name);
                if (options.ifAvailable && pending)
                    return Promise.resolve(take(null));
                const work = (pending ?? Promise.resolve())
                    .catch(() => {})
                    .then(() => {
                        options.signal?.throwIfAborted();
                        return take({ name });
                    })
                    .finally(() => {
                        if (locks.get(name) === work) locks.delete(name);
                    });
                locks.set(name, work);
                return work;
            },
        },
    });
    failure = null;
    beforeClose = null;
    afterClose = null;
    await createLocalSession(captureId, {
        captureId,
        highestCommittedIndex: -1,
        screenshotLimits: limits,
        startedAt,
    });
    files = (
        await (
            await disk.getDirectoryHandle("recording-sessions")
        ).getDirectoryHandle(captureId)
    ).entriesByName;
    key = await importCaptureKey(
        btoa(String.fromCharCode(...new Uint8Array(32).fill(3))),
    );
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

function save(patch = {}) {
    return storeScreenshot({
        captureId,
        clientRecordingId: "example-capture",
        key,
        limits,
        shot: metadata,
        blob: image,
        signal: new AbortController().signal,
        isLive: () => true,
        ...patch,
    });
}

describe("encrypted screenshot storage", () => {
    it("matches the existing fixed server envelope vector", async () => {
        const nonce = Uint8Array.from({ length: 12 }, (_, i) => i + 16);
        const envelope = await encryptScreenshot(
            key,
            "example-capture",
            metadata,
            image,
            nonce,
        );
        expect(Buffer.from(await envelope.arrayBuffer()).toString("hex")).toBe(
            "01101112131415161718191a1be204dd0cc67382c768ba95d8280df92862d5a86bc968097f6d40b5f2d60d3656a59c",
        );
        expect(key.usages).toEqual(["encrypt"]);
    });

    it("uses the protocol-2 encrypt-only capture key and authenticates metadata", async () => {
        const privateKey = await crypto.subtle.importKey(
            "pkcs8",
            decodeSealedBytes(vectors.ephemeral.privateKey),
            { name: "ECDH", namedCurve: "P-256" },
            false,
            ["deriveBits"],
        );
        const derived = await deriveSealedKey(
            vectors.recipient,
            privateKey,
            decodeSealedBytes(vectors.salt),
            vectors.kid,
            vectors.clientRecordingId,
        );
        const expected = await importCaptureKey(
            Buffer.from(vectors.derivedKey, "base64url").toString("base64"),
        );
        const nonce = new Uint8Array(12);
        const encrypted = Buffer.from(
            await (
                await encryptScreenshot(
                    derived,
                    vectors.clientRecordingId,
                    metadata,
                    image,
                    nonce,
                )
            ).arrayBuffer(),
        );
        const reference = Buffer.from(
            await (
                await encryptScreenshot(
                    expected,
                    vectors.clientRecordingId,
                    metadata,
                    image,
                    nonce,
                )
            ).arrayBuffer(),
        );
        expect(derived.usages).toEqual(["encrypt"]);
        expect(encrypted).toEqual(reference);
    });

    it("closes ciphertext first and replays the original immutable bytes", async () => {
        const shot = await save();
        expect(log.slice(-2)).toEqual([
            `close:shot-${firstId}.bin`,
            `close:shot-${firstId}.json`,
        ]);
        const original = Buffer.from(
            await (await screenshotBody(captureId, shot)).arrayBuffer(),
        );
        const retry = Buffer.from(
            await (await screenshotBody(captureId, shot)).arrayBuffer(),
        );
        expect(retry).toEqual(original);
        expect(original.includes(Buffer.from("screenshot example"))).toBe(
            false,
        );
        expect(await screenshotBytes(captureId)).toBeGreaterThan(
            original.length,
        );
        expect(await listScreenshots(captureId, limits)).toEqual([
            expect.objectContaining({ id: firstId, offsetMs: 7 }),
        ]);
    });

    it.each([
        "bin",
        "json",
        "deleted",
    ])("keeps the audio writer and Stop working when the %s write hits quota", async (suffix) => {
        if (suffix === "deleted") await save();
        failure = `shot-${firstId}.${suffix}`;
        const change =
            suffix === "deleted"
                ? editScreenshot(
                      captureId,
                      limits,
                      firstId,
                      null,
                      false,
                      async () => true,
                  )
                : save();
        await expect(change).rejects.toMatchObject({
            name: "QuotaExceededError",
        });
        await writeChunk(
            captureId,
            0,
            await encryptChunk(key, "example-capture", 0, new Blob(["audio"])),
        );
        await writeCaptureStop(captureId, {
            stoppedAt: new Date().toISOString(),
            chunkCount: 1,
        });
        expect((await readChunk(captureId, 0)).size).toBe(34);
        const shots = await listScreenshots(captureId, limits);
        if (suffix === "deleted") expect(shots[0].deleted).toBeUndefined();
        else {
            expect(shots).toEqual([]);
            expect(files.has(`shot-${firstId}.bin`)).toBe(false);
        }
    });

    it.each([
        undefined,
        4096,
    ])("refuses optional capture without measured audio headroom (%s)", async (space) => {
        quota = space;
        await expect(admitScreenshot(captureId, limits)).rejects.toThrow(
            "screenshotStorageLow",
        );
        expect(await screenshotBytes(captureId)).toBe(0);
    });

    it("purges an orphan and refuses a corrupted committed body without recovering it as audio", async () => {
        const shot = await save();
        files.set(`shot-${secondId}.bin`, files.get(`shot-${firstId}.bin`));
        expect(
            (await admitScreenshot(captureId, limits)).map((row) => row.id),
        ).toEqual([firstId]);
        expect(files.has(`shot-${secondId}.bin`)).toBe(false);
        const writable = await files
            .get(`shot-${firstId}.bin`)
            .createWritable();
        await writable.write(new Blob([new Uint8Array(shot.bytes)]));
        await writable.close();
        await expect(screenshotBody(captureId, shot)).rejects.toThrow(
            "screenshotUnreadable",
        );
        expect(await listScreenshots(captureId, limits)).toHaveLength(1);
    });

    it.each([
        "bin",
        "json",
    ])("cancels a request caught at the %s write by Stop", async (suffix) => {
        const controller = new AbortController();
        const now = vi.spyOn(Date, "now").mockReturnValue(2000);
        beforeClose = (name) => {
            if (name === `shot-${firstId}.${suffix}`) {
                now.mockReturnValue(2005);
                controller.abort();
            }
        };
        await expect(save({ signal: controller.signal })).rejects.toMatchObject(
            { name: "AbortError" },
        );
        expect(await listScreenshots(captureId, limits)).toEqual([]);
        expect(files.has(`shot-${firstId}.bin`)).toBe(false);
    });

    it("keeps a descriptor already closed at Stop, even if acknowledgement is lost", async () => {
        const controller = new AbortController();
        const now = vi.spyOn(Date, "now").mockReturnValue(2000);
        afterClose = (name) => {
            if (name === `shot-${firstId}.json`) {
                now.mockReturnValue(2005);
                controller.abort();
            }
        };
        await save({ signal: controller.signal });
        await writeCaptureStop(captureId, {
            stoppedAt: new Date(2005).toISOString(),
        });
        expect(
            await freezeScreenshots(captureId, await readLocalMeta(captureId)),
        ).toEqual([firstId]);
        expect(await listScreenshots(captureId, limits)).toHaveLength(1);
    });

    it("keeps a picture closed at Stop when it cannot be read back at once", async () => {
        const controller = new AbortController();
        const name = `shot-${firstId}.json`;
        const now = vi.spyOn(Date, "now").mockReturnValue(2000);
        let stored;
        afterClose = (closed) => {
            if (closed !== name) return;
            stored = files.get(name);
            files.set(name, {
                kind: "file",
                getFile: async () => {
                    throw new DOMException("Read failed", "NotReadableError");
                },
            });
            now.mockReturnValue(2005);
            controller.abort();
        };
        await save({ signal: controller.signal });
        expect(files.has(`shot-${firstId}.bin`)).toBe(true);
        files.set(name, stored);
        expect(await listScreenshots(captureId, limits)).toHaveLength(1);
    });

    it("undoes independent deletions with a generation and keeps late staging evidence", async () => {
        const now = vi.spyOn(Date, "now").mockReturnValue(0);
        await save();
        await save({ shot: { ...metadata, id: secondId } });
        const firstRows = await editScreenshot(
            captureId,
            limits,
            firstId,
            null,
            false,
            async () => true,
        );
        const first = firstRows.find((row) => row.id === firstId);
        now.mockReturnValue(6000);
        const nextRows = await editScreenshot(
            captureId,
            limits,
            secondId,
            null,
            false,
            async () => true,
        );
        const second = nextRows.find((row) => row.id === secondId);
        await saveScreenshotUpload(
            captureId,
            limits,
            firstId,
            { status: "staged", sessionId: "example-session" },
            async () => true,
        );
        now.mockReturnValue(7000);
        await expect(
            editScreenshot(
                captureId,
                limits,
                firstId,
                "stale",
                true,
                async () => true,
            ),
        ).rejects.toThrow("screenshotUndoExpired");
        const restored = await editScreenshot(
            captureId,
            limits,
            firstId,
            first.deleted.generation,
            true,
            async () => true,
        );
        expect(restored.find((row) => row.id === firstId)).toMatchObject({
            upload: { status: "staged" },
        });
        expect(
            restored.find((row) => row.id === firstId).deleted,
        ).toBeUndefined();
        now.mockReturnValue(14000);
        await expect(
            editScreenshot(
                captureId,
                limits,
                secondId,
                second.deleted.generation,
                true,
                async () => true,
            ),
        ).rejects.toThrow("screenshotUndoExpired");
        await purgeScreenshots(captureId, limits, [secondId], {
            expired: true,
        });
        expect(await listScreenshots(captureId, limits)).toEqual([
            expect.objectContaining({ id: firstId }),
        ]);
    });

    it("freezes kept IDs before removing pictures and preserves the snapshot across Stop replay", async () => {
        await save();
        await save({ shot: { ...metadata, id: secondId } });
        await editScreenshot(
            captureId,
            limits,
            secondId,
            null,
            false,
            async () => true,
        );
        const stoppedAt = new Date(Date.now() + 10).toISOString();
        await writeCaptureStop(captureId, { stoppedAt, chunkCount: 1 });
        beforeClose = (name) => {
            if (
                name === "stop.json" &&
                !log.includes(`remove:shot-${secondId}.deleted`)
            )
                expect(files.has(`shot-${secondId}.deleted`)).toBe(true);
        };
        expect(
            await freezeScreenshots(captureId, await readLocalMeta(captureId)),
        ).toEqual([firstId]);
        expect(
            log.indexOf("close:stop.json", log.indexOf("close:stop.json") + 1),
        ).toBeLessThan(log.indexOf(`remove:shot-${secondId}.bin`));
        expect(log.indexOf(`remove:shot-${secondId}.bin`)).toBeLessThan(
            log.indexOf(`remove:shot-${secondId}.deleted`),
        );
        beforeClose = null;
        await writeCaptureStop(captureId, {
            stoppedAt: new Date().toISOString(),
            chunkCount: 2,
            retainedScreenshotIds: [],
        });
        expect(await readLocalMeta(captureId)).toMatchObject({
            stoppedAt,
            retainedScreenshotIds: [firstId],
            chunkCount: 2,
        });
    });

    it.each([
        "json",
        "deleted",
    ])("keeps a picture whose .%s file cannot be read for a moment", async (suffix) => {
        await save();
        await save({ shot: { ...metadata, id: secondId } });
        const name = `shot-${secondId}.${suffix}`;
        const stored = files.get(name);
        files.set(name, {
            kind: "file",
            getFile: async () => {
                throw new DOMException("Read failed", "NotReadableError");
            },
        });
        await admitScreenshot(captureId, limits).catch(() => {});
        expect(files.has(`shot-${secondId}.bin`)).toBe(true);
        await writeCaptureStop(captureId, {
            stoppedAt: new Date(Date.now() + 10).toISOString(),
            chunkCount: 1,
        });
        const kept = await freezeScreenshots(
            captureId,
            await readLocalMeta(captureId),
        );
        expect(kept.toSorted()).toEqual([firstId, secondId]);
        const listed = async () =>
            (await listScreenshots(captureId, limits)).map(({ id }) => id);
        expect(await listed()).toEqual([firstId]);
        if (stored) files.set(name, stored);
        else files.delete(name);
        expect(await listed()).toEqual([firstId, secondId]);
        expect(files.has(`shot-${secondId}.bin`)).toBe(true);
    });

    it("does not queue a freeze or completion listing on a held picture lock", async () => {
        await save();
        await writeCaptureStop(captureId, {
            stoppedAt: new Date().toISOString(),
        });
        const release = Promise.withResolvers();
        const entered = Promise.withResolvers();
        const holding = navigator.locks.request(
            `recorder-shots:${captureId}`,
            async () => {
                entered.resolve();
                await release.promise;
            },
        );
        await entered.promise;
        const meta = await readLocalMeta(captureId);
        try {
            expect(await freezeScreenshots(captureId, meta)).toBeNull();
            expect(
                await listScreenshots(captureId, limits, { ifAvailable: true }),
            ).toBeNull();
            expect(
                await purgeScreenshots(captureId, limits, [], {
                    ifAvailable: true,
                }),
            ).toBeNull();
        } finally {
            release.resolve();
            await holding;
        }
        expect(
            (await readLocalMeta(captureId)).retainedScreenshotIds,
        ).toBeUndefined();
        expect(await freezeScreenshots(captureId, meta)).toEqual([firstId]);
    });

    it("discards every audio chunk despite a vanished picture and an active picture writer", async () => {
        const vanished = `shot-${secondId}.bin`;
        const busy = `shot-${firstId}.bin`;
        const firstChunk = "chunk-000000";
        const secondChunk = "chunk-000001";
        files.set(vanished, files.get("meta.json"));
        const release = Promise.withResolvers();
        const entered = Promise.withResolvers();
        const controller = new AbortController();
        beforeClose = async (name) => {
            if (name === busy) {
                entered.resolve();
                await release.promise;
            }
        };
        const writing = save({ signal: controller.signal });
        await entered.promise;
        const cancelled = expect(writing).rejects.toMatchObject({
            name: "AbortError",
        });
        controller.abort();
        for (const index of [0, 1]) {
            await writeChunk(
                captureId,
                index,
                await encryptChunk(
                    key,
                    "example-capture",
                    index,
                    new Blob(["audio"]),
                ),
            );
        }
        const remove = Directory.prototype.removeEntry;
        let chunkBusy = true;
        const attempts = [];
        vi.spyOn(Directory.prototype, "removeEntry").mockImplementation(
            async function (name) {
                attempts.push(name);
                if (name === vanished) {
                    files.delete(name);
                    throw missing();
                }
                if (name === busy || (name === firstChunk && chunkBusy)) {
                    if (name === firstChunk) chunkBusy = false;
                    throw new DOMException(
                        "Entry in use",
                        "NoModificationAllowedError",
                    );
                }
                return remove.call(this, name);
            },
        );
        try {
            await discardLocalAudio(captureId, {
                captureId,
                protocol: 2,
                cleanupPending: true,
            });
            expect(attempts).toEqual([
                vanished,
                busy,
                firstChunk,
                secondChunk,
                busy,
                firstChunk,
            ]);
            expect([...files.keys()]).toEqual(["meta.json", busy]);
            expect(await readLocalMeta(captureId)).toMatchObject({
                cleanupPending: true,
            });
        } finally {
            release.resolve();
            await cancelled;
        }
    });
});
