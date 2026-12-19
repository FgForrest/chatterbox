import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ media: null as unknown }));

vi.mock("@/db", () => ({ db: { select: vi.fn() } }));
vi.mock("@/lib/auth-request", () => ({
    authenticateRequest: vi.fn().mockResolvedValue({ user: { id: "owner" } }),
    requireApiScope: vi.fn(),
}));
vi.mock("@/lib/v1/rate-limit", () => ({
    enforceV1IpRateLimit: vi.fn().mockResolvedValue(null),
    enforceV1AuthenticatedRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/env", () => ({ env: { IS_HOSTED: false } }));
vi.mock("@/lib/storage/factory", () => ({
    createMediaStorage: vi.fn(() => state.media),
    createPlainStorage: vi.fn(() => {
        throw new Error("recording audio is never served from the plain store");
    }),
}));

import { GET as v1Audio } from "@/app/api/v1/recordings/[id]/audio/route";
import { db } from "@/db";
import {
    encryptSegmentedBuffer,
    SEGMENT_SIZE,
} from "@/lib/encryption/segmented";
import { createPlainStorage } from "@/lib/storage/factory";
import { LocalStorage } from "@/lib/storage/local-storage";
import { MediaStorage } from "@/lib/storage/media-storage";
import { S3Storage } from "@/lib/storage/s3-storage";
import { fakeS3, S3_TEST_CONFIG } from "./fake-s3";

const masterKey = Buffer.alloc(32, 9);
const storagePath = "owner/Weekly sync.ogg";
const S = SEGMENT_SIZE;
const dialect = new PgDialect();

function patterned(length: number): Buffer {
    let state = 23;
    const out = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i++) {
        state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
        out[i] = state >>> 24;
    }
    return out;
}

const plaintext = patterned(3 * S + 123);

type Row = Record<string, unknown>;
type Condition = Parameters<PgDialect["sqlToQuery"]>[0];

/** Answers the next selects with `rows` and keeps each WHERE as SQL. */
function selectRows(rows: Row[]) {
    const where: { sql: string; params: unknown[] }[] = [];
    vi.mocked(db.select).mockImplementation((() => ({
        from: () => ({
            where: (condition: Condition) => {
                where.push(dialect.sqlToQuery(condition));
                return { limit: async () => rows };
            },
        }),
    })) as unknown as typeof db.select);
    return where;
}

async function bytes(response: Response): Promise<Buffer> {
    return Buffer.from(await response.arrayBuffer());
}

function same(actual: Buffer, expected: Buffer) {
    expect(actual.length).toBe(expected.length);
    expect(actual.equals(expected)).toBe(true);
}

type Backend = "local" | "s3";
type Format = "encrypted" | "plaintext";

let directory: string;

async function storeAudio(backend: Backend, format: Format) {
    const stored =
        format === "encrypted"
            ? encryptSegmentedBuffer(plaintext, masterKey)
            : plaintext;
    let raw: LocalStorage | S3Storage;
    if (backend === "local") {
        raw = new LocalStorage(directory);
        await raw.uploadFile(storagePath, stored, "audio/ogg");
    } else {
        fakeS3().put(storagePath, stored);
        raw = new S3Storage(S3_TEST_CONFIG);
    }
    state.media = new MediaStorage(raw, {
        encryptWrites: false,
        masterKey: () => masterKey,
    });
}

beforeEach(async () => {
    vi.clearAllMocks();
    directory = await mkdtemp(join(tmpdir(), "audio-stream-routes-"));
});

afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
});

const ranges: [string, number, number][] = [
    ["bytes=0-1", 0, 1],
    [`bytes=${S - 2}-${S + 2}`, S - 2, S + 2],
    [`bytes=${S + 5}-`, S + 5, 3 * S + 122],
    ["bytes=-100", 3 * S + 23, 3 * S + 122],
    [`bytes=10-${10 * S}`, 10, 3 * S + 122],
];

describe.each([
    ["local", "encrypted"],
    ["local", "plaintext"],
    ["s3", "encrypted"],
    ["s3", "plaintext"],
] as const)("v1 audio from %s storage, %s object", (backend, format) => {
    beforeEach(async () => {
        await storeAudio(backend, format);
        selectRows([
            { storageType: backend, storagePath, audioReapedAt: null },
        ]);
    });

    function get(range?: string, method = "GET") {
        const headers = new Headers();
        if (range) headers.set("Range", range);
        return v1Audio(
            new Request("http://localhost/api/v1/recordings/rec-1/audio", {
                headers,
                method,
            }),
            { params: Promise.resolve({ id: "rec-1" }) },
        );
    }

    it("streams the whole audio with 200 instead of redirecting", async () => {
        const download = vi.spyOn(MediaStorage.prototype, "downloadFile");
        const presign = vi.spyOn(S3Storage.prototype, "getSignedUrl");
        const response = await get();
        expect(response.status).toBe(200);
        expect(response.headers.get("Location")).toBeNull();
        expect(response.headers.get("Content-Type")).toBe("audio/ogg");
        expect(response.headers.get("Accept-Ranges")).toBe("bytes");
        expect(response.headers.get("Cache-Control")).toBe(
            "private, max-age=300",
        );
        expect(response.headers.get("Content-Length")).toBe(
            String(plaintext.length),
        );
        same(await bytes(response), plaintext);
        expect(download).not.toHaveBeenCalled();
        expect(presign).not.toHaveBeenCalled();
        expect(createPlainStorage).not.toHaveBeenCalled();
    });

    it.each(
        ranges,
    )("answers %s with 206 and the plaintext interval", async (range, start, end) => {
        const response = await get(range);
        expect(response.status).toBe(206);
        expect(response.headers.get("Content-Range")).toBe(
            `bytes ${start}-${end}/${plaintext.length}`,
        );
        expect(response.headers.get("Content-Length")).toBe(
            String(end - start + 1),
        );
        same(await bytes(response), plaintext.subarray(start, end + 1));
    });

    it("answers a range past the end with 416 in the API envelope", async () => {
        const range = `bytes=${plaintext.length}-`;
        const response = await get(range);
        expect(response.status).toBe(416);
        expect(response.headers.get("Content-Range")).toBe(
            `bytes */${plaintext.length}`,
        );
        expect(await response.json()).toEqual({
            error: "Invalid range",
            code: "INVALID_INPUT",
            details: { range, fileSize: plaintext.length },
        });
    });

    it("answers BYTES=1-2, a unit in upper case, with 206", async () => {
        const response = await get("BYTES=1-2");
        expect(response.status).toBe(206);
        expect(response.headers.get("Content-Range")).toBe(
            `bytes 1-2/${plaintext.length}`,
        );
        same(await bytes(response), plaintext.subarray(1, 3));
    });

    it("answers the empty suffix bytes=-0 with 416", async () => {
        const response = await get("bytes=-0");
        expect(response.status).toBe(416);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        expect(response.headers.get("Content-Range")).toBe(
            `bytes */${plaintext.length}`,
        );
    });

    it.each([
        ["trailing junk", "bytes=1-2junk"],
        ["several ranges", "bytes=0-1,5-9"],
        ["a reversed range", "bytes=500-100"],
    ])("ignores %s and sends the whole audio with 200", async (_case, range) => {
        const response = await get(range);
        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Range")).toBeNull();
        same(await bytes(response), plaintext);
    });

    it("ignores a range sent with If-Range", async () => {
        const response = await v1Audio(
            new Request("http://localhost/api/v1/recordings/rec-1/audio", {
                headers: { Range: "bytes=0-1", "If-Range": '"etag"' },
            }),
            { params: Promise.resolve({ id: "rec-1" }) },
        );
        expect(response.status).toBe(200);
        same(await bytes(response), plaintext);
    });

    it("answers HEAD with a range with 200 and the full length", async () => {
        const response = await get("bytes=0-1", "HEAD");
        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Length")).toBe(
            String(plaintext.length),
        );
        expect(response.headers.get("Content-Range")).toBeNull();
    });

    it("reports the plaintext size for HEAD without a body", async () => {
        const response = await get(undefined, "HEAD");
        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Length")).toBe(
            String(plaintext.length),
        );
        expect(response.body).toBeNull();
    });
});

describe("v1 audio refusals", () => {
    function get() {
        return v1Audio(
            new Request("http://localhost/api/v1/recordings/rec-1/audio"),
            { params: Promise.resolve({ id: "rec-1" }) },
        );
    }

    it("keeps 404 for a recording the caller does not own or that was deleted", async () => {
        const where = selectRows([]);
        const response = await get();
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({
            code: "RECORDING_NOT_FOUND",
            details: { id: "rec-1" },
        });
        expect(where[0].sql).toContain('"recordings"."user_id" = $');
        expect(where[0].sql).toContain('"recordings"."deleted_at" is null');
        expect(where[0].params).toEqual(["rec-1", "owner"]);
    });

    it("keeps 410 for reaped audio", async () => {
        selectRows([{ storagePath, audioReapedAt: new Date() }]);
        const response = await get();
        expect(response.status).toBe(410);
        expect(await response.json()).toMatchObject({
            code: "RECORDING_DATA_REAPED",
            details: { id: "rec-1" },
        });
    });

    it("answers 404 when the object is missing from storage", async () => {
        state.media = new MediaStorage(new LocalStorage(directory), {
            encryptWrites: false,
            masterKey: () => masterKey,
        });
        selectRows([{ storagePath, audioReapedAt: null }]);
        const response = await get();
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({
            code: "RECORDING_NOT_FOUND",
        });
    });
});
