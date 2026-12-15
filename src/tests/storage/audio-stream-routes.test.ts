import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
    media: null as unknown,
    buckets: new Map<string, number>(),
}));
const { envMock, reserveMock, commitMock, releaseMock, upsertBucket } =
    vi.hoisted(() => ({
        envMock: {
            IS_HOSTED: true,
            APP_URL: "https://app.example.test",
            BETTER_AUTH_SECRET: "test-secret-at-least-32-characters-long",
            MYNAH_BASE_URL: "https://mynah.example.test",
            MYNAH_SERVICE_TOKEN: "service-token",
        },
        reserveMock: vi.fn(),
        commitMock: vi.fn(),
        releaseMock: vi.fn(),
        upsertBucket: vi.fn(),
    }));

vi.mock("@/db", () => ({ db: { select: vi.fn() } }));
vi.mock("@/db/queries/rate-limit", () => ({
    upsertRateLimitBucket: upsertBucket,
}));
vi.mock("@/lib/auth-request", () => ({
    authenticateRequest: vi.fn().mockResolvedValue({ user: { id: "owner" } }),
    requireApiScope: vi.fn(),
}));
vi.mock("@/lib/v1/rate-limit", () => ({
    enforceV1IpRateLimit: vi.fn().mockResolvedValue(null),
    enforceV1AuthenticatedRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/env", () => ({ env: envMock }));
vi.mock("@/lib/posthog-server", () => ({ captureServerException: vi.fn() }));
vi.mock("@/lib/hosted/billing/enforcement", () => ({
    reserveMynah: reserveMock,
    commitMynahReservation: commitMock,
    releaseMynahReservation: releaseMock,
}));
vi.mock("@/lib/storage/factory", () => ({
    createMediaStorage: vi.fn(() => state.media),
    createPlainStorage: vi.fn(() => {
        throw new Error("recording audio is never served from the plain store");
    }),
}));

import {
    GET as handoffGet,
    HEAD as handoffHead,
} from "@/app/api/audio/handoff/[token]/route";
import { GET as v1Audio } from "@/app/api/v1/recordings/[id]/audio/route";
import { db } from "@/db";
import { requestErrorReport } from "@/instrumentation";
import {
    encryptSegmentedBuffer,
    SEGMENT_SIZE,
} from "@/lib/encryption/segmented";
import { transcribeViaMynah } from "@/lib/hosted/transcription/mynah";
import {
    type AudioHandoffSubject,
    audioHandoffUrl,
    issueAudioHandoffToken,
} from "@/lib/recordings/audio-handoff";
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
    state.buckets.clear();
    upsertBucket.mockImplementation(
        async ({ key, resetAt }: { key: string; resetAt: Date }) => {
            const count = (state.buckets.get(key) ?? 0) + 1;
            state.buckets.set(key, count);
            return { count, resetAt };
        },
    );
    envMock.BETTER_AUTH_SECRET = "test-secret-at-least-32-characters-long";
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

const subject: AudioHandoffSubject = {
    recordingId: "rec-1",
    ownerUserId: "owner",
    fileMd5: "0123456789abcdef0123456789abcdef",
    cutAt: new Date("2026-12-01T09:30:00.000Z"),
};

function rowFor(audio: AudioHandoffSubject, extra: Row = {}): Row {
    return {
        storageType: "local",
        storagePath,
        fileMd5: audio.fileMd5,
        cutAt: audio.cutAt,
        audioReapedAt: null,
        ...extra,
    };
}

const HANDOFF_PREFIX = "/api/audio/handoff/";
const NO_STORE = "private, no-store";

function b64(text: string): string {
    return Buffer.from(text, "utf8").toString("base64url");
}

function linkFor(audio = subject): string {
    return audioHandoffUrl("mynah", audio, 3600);
}

function linkWith(token: string): string {
    return `${envMock.APP_URL}${HANDOFF_PREFIX}${encodeURIComponent(token)}`;
}

function fetchLink(link: string, init: RequestInit = {}) {
    const url = new URL(link);
    const token = decodeURIComponent(url.pathname.slice(HANDOFF_PREFIX.length));
    const handler = init.method === "HEAD" ? handoffHead : handoffGet;
    return handler(new Request(url, init), {
        params: Promise.resolve({ token }),
    });
}

function tokenOf(link: string): string {
    return decodeURIComponent(
        new URL(link).pathname.slice(HANDOFF_PREFIX.length),
    );
}

describe.each([
    "encrypted",
    "plaintext",
] as const)("audio handoff link, %s object", (format) => {
    beforeEach(async () => {
        await storeAudio("local", format);
    });

    it("streams the audio a link was issued for, uncached", async () => {
        const link = linkFor();
        expect(
            link.startsWith(
                `${envMock.APP_URL}${HANDOFF_PREFIX}ah1.${b64("rec-1")}.${b64("owner")}.`,
            ),
        ).toBe(true);
        const where = selectRows([rowFor(subject)]);
        const response = await fetchLink(link);
        expect(response.status).toBe(200);
        expect(response.headers.get("Cache-Control")).toBe(NO_STORE);
        expect(response.headers.get("Content-Length")).toBe(
            String(plaintext.length),
        );
        same(await bytes(response), plaintext);
        expect(where[0].sql).toContain('"recordings"."user_id" = $');
        expect(where[0].sql).toContain('"recordings"."deleted_at" is null');
        expect(where[0].params).toEqual(["rec-1", "owner"]);
        expect(createPlainStorage).not.toHaveBeenCalled();
    });

    it("streams a recording whose ids hold dots", async () => {
        const dotted = {
            ...subject,
            recordingId: "rec.2026.12.png.css",
            ownerUserId: "owner.example",
        };
        const where = selectRows([rowFor(dotted)]);
        const response = await fetchLink(linkFor(dotted));
        expect(response.status).toBe(200);
        same(await bytes(response), plaintext);
        expect(where[0].params).toEqual([
            "rec.2026.12.png.css",
            "owner.example",
        ]);
    });

    it.each(ranges)("answers %s with 206", async (range, start, end) => {
        selectRows([rowFor(subject)]);
        const response = await fetchLink(linkFor(), {
            headers: { Range: range },
        });
        expect(response.status).toBe(206);
        expect(response.headers.get("Cache-Control")).toBe(NO_STORE);
        expect(response.headers.get("Content-Range")).toBe(
            `bytes ${start}-${end}/${plaintext.length}`,
        );
        same(await bytes(response), plaintext.subarray(start, end + 1));
    });

    it("answers a range past the end with 416", async () => {
        selectRows([rowFor(subject)]);
        const response = await fetchLink(linkFor(), {
            headers: { Range: `bytes=${plaintext.length}-` },
        });
        expect(response.status).toBe(416);
        expect(response.headers.get("Cache-Control")).toBe(NO_STORE);
        expect(response.headers.get("Content-Range")).toBe(
            `bytes */${plaintext.length}`,
        );
    });

    it("reports the plaintext size for HEAD", async () => {
        selectRows([rowFor(subject)]);
        const response = await fetchLink(linkFor(), { method: "HEAD" });
        expect(response.status).toBe(200);
        expect(response.headers.get("Cache-Control")).toBe(NO_STORE);
        expect(response.headers.get("Content-Length")).toBe(
            String(plaintext.length),
        );
    });
});

describe("audio handoff refusals", () => {
    beforeEach(async () => {
        await storeAudio("local", "encrypted");
    });

    async function expectRefusedBeforeTheDatabase(link: string) {
        selectRows([rowFor(subject)]);
        const response = await fetchLink(link);
        expect(response.status).toBe(403);
        expect(response.headers.get("Cache-Control")).toBe(NO_STORE);
        expect(await response.json()).toMatchObject({ code: "FORBIDDEN" });
        expect(db.select).not.toHaveBeenCalled();
        expect(upsertBucket).not.toHaveBeenCalled();
    }

    it("refuses an expired link before the database", async () => {
        const expired = issueAudioHandoffToken(
            "mynah",
            subject,
            Math.floor(Date.now() / 1000) - 1,
        );
        await expectRefusedBeforeTheDatabase(linkWith(expired));
    });

    it("refuses a forged signature before the database", async () => {
        const token = tokenOf(linkFor());
        const at = token.length - 10;
        const flipped = token[at] === "A" ? "B" : "A";
        await expectRefusedBeforeTheDatabase(
            linkWith(`${token.slice(0, at)}${flipped}${token.slice(at + 1)}`),
        );
    });

    it("refuses a link moved to another recording, owner or expiry", async () => {
        const [version, recording, owner, expiry, signature] = tokenOf(
            linkFor(),
        ).split(".");
        for (const parts of [
            [version, b64("rec-2"), owner, expiry, signature],
            [version, recording, b64("someone-else"), expiry, signature],
            [version, recording, owner, String(Number(expiry) + 60), signature],
        ]) {
            await expectRefusedBeforeTheDatabase(linkWith(parts.join(".")));
        }
    });

    it("refuses a link signed under another server secret", async () => {
        const link = linkFor();
        envMock.BETTER_AUTH_SECRET = "another-secret-at-least-32-characters";
        await expectRefusedBeforeTheDatabase(link);
    });

    it.each([
        "",
        "ah1",
        "ah1.cmVjLTE",
        "ah1..b3duZXI.123.abc",
        "ah2.cmVjLTE.b3duZXI.9999999999.abc",
        "ah1.cmVjLTE.b3duZXI.soon.abc",
        "ah1.rec-1.9999999999.abc",
    ])("refuses the malformed token %j", async (token) => {
        await expectRefusedBeforeTheDatabase(linkWith(token));
    });

    it.each([
        [
            "the audio was replaced",
            { fileMd5: "fedcba9876543210fedcba9876543210" },
        ],
        ["the recording was cut", { cutAt: new Date("2026-12-02T09:30:00Z") }],
        ["the cut was undone", { cutAt: null }],
        [
            "the audio was replaced and then reaped",
            {
                fileMd5: "fedcba9876543210fedcba9876543210",
                audioReapedAt: new Date(),
            },
        ],
    ])("answers 410 when %s after the link was issued", async (_change, change) => {
        selectRows([rowFor(subject, change)]);
        const response = await fetchLink(linkFor());
        expect(response.status).toBe(410);
        expect(response.headers.get("Cache-Control")).toBe(NO_STORE);
        expect(await response.json()).toMatchObject({
            code: "RECORDING_AUDIO_CHANGED",
        });
    });

    it("answers 410 when the retention policy reaped the audio", async () => {
        selectRows([rowFor(subject, { audioReapedAt: new Date() })]);
        const response = await fetchLink(linkFor());
        expect(response.status).toBe(410);
        expect(response.headers.get("Cache-Control")).toBe(NO_STORE);
        expect(await response.json()).toMatchObject({
            code: "RECORDING_DATA_REAPED",
        });
    });

    it("answers 404 for a deleted recording or one that changed owner, reaped or not", async () => {
        const where = selectRows([]);
        const response = await fetchLink(linkFor());
        expect(response.status).toBe(404);
        expect(response.headers.get("Cache-Control")).toBe(NO_STORE);
        expect(await response.json()).toMatchObject({
            code: "RECORDING_NOT_FOUND",
        });
        expect(where[0].sql).toContain('"recordings"."user_id" = $');
        expect(where[0].sql).toContain('"recordings"."deleted_at" is null');
        expect(where[0].params).toEqual(["rec-1", "owner"]);
    });

    it("answers 404 when the object is missing from storage", async () => {
        state.media = new MediaStorage(new LocalStorage(directory), {
            encryptWrites: false,
            masterKey: () => masterKey,
        });
        selectRows([rowFor(subject, { storagePath: "owner/missing.ogg" })]);
        const response = await fetchLink(linkFor());
        expect(response.status).toBe(404);
        expect(response.headers.get("Cache-Control")).toBe(NO_STORE);
    });

    it("limits requests per recording without touching other recordings from the same address", async () => {
        const address = { "X-Forwarded-For": "203.0.113.7" };
        const first = linkFor();
        selectRows([rowFor(subject)]);
        const requests: RequestInit[] = [
            { headers: address },
            { method: "HEAD", headers: address },
            { headers: { ...address, Range: "bytes=0-1" } },
        ];
        for (let i = 0; i < 60; i++) {
            const response = await fetchLink(first, requests[i % 3]);
            expect(response.status).toBeLessThan(300);
            await response.arrayBuffer();
        }
        const limited = await fetchLink(first, { headers: address });
        expect(limited.status).toBe(429);
        expect(limited.headers.get("Cache-Control")).toBe(NO_STORE);
        expect(limited.headers.get("Retry-After")).toBeTruthy();
        expect(limited.headers.get("X-RateLimit-Limit")).toBe("60");
        expect(limited.headers.get("X-RateLimit-Remaining")).toBe("0");
        expect(await limited.json()).toMatchObject({ code: "RATE_LIMITED" });

        const other = { ...subject, recordingId: "rec-2" };
        selectRows([rowFor(other)]);
        const response = await fetchLink(linkFor(other), { headers: address });
        expect(response.status).toBe(200);
        same(await bytes(response), plaintext);
        const bucket = (recordingId: string) =>
            createHmac("sha256", envMock.BETTER_AUTH_SECRET)
                .update(`audio-handoff:mynah:${recordingId}`)
                .digest("hex");
        expect(Object.fromEntries(state.buckets)).toEqual({
            [bucket("rec-1")]: 61,
            [bucket("rec-2")]: 1,
        });
    });
});

describe("a handoff stream that fails after the response started", () => {
    it("reaches the request error report without the token", async () => {
        const failure = new Error("storage read failed");
        state.media = {
            openRead: async () => ({
                body: new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(plaintext.subarray(0, S));
                    },
                    pull(controller) {
                        controller.error(failure);
                    },
                }),
                totalSize: plaintext.length,
                range: null,
            }),
        };
        selectRows([rowFor(subject)]);
        const link = linkFor();
        const response = await fetchLink(link);
        expect(response.status).toBe(200);
        await expect(response.arrayBuffer()).rejects.toBe(failure);

        const url = new URL(link);
        const report = requestErrorReport(
            { path: `${url.pathname}?attempt=2`, method: "GET" },
            { routerKind: "App Router", routeType: "route" },
        );
        expect(report).toEqual({
            source: "onRequestError",
            route: "/api/audio/handoff/[token]?attempt=2",
            method: "GET",
            routerKind: "App Router",
            routeType: "route",
        });
        expect(JSON.stringify(report)).not.toContain(tokenOf(link));
        expect(failure.message).not.toContain(tokenOf(link));
    });
});

describe.each([
    "local",
    "s3",
] as const)("Mynah through the audio handoff link, %s storage", (backend) => {
    it("fetches the decrypted audio from the link it is handed", async () => {
        await storeAudio(backend, "encrypted");
        selectRows([rowFor(subject, { storageType: backend })]);
        reserveMock.mockResolvedValue({
            userId: "actor",
            seconds: 60,
            reserved: true,
        });
        const fetched: Buffer[] = [];
        const mynah = vi.fn(async (_url: string, init: RequestInit) => {
            const { url } = JSON.parse(String(init.body)) as { url: string };
            expect(new URL(url).origin).toBe(envMock.APP_URL);
            const audio = await fetchLink(url);
            expect(audio.status).toBe(200);
            fetched.push(await bytes(audio));
            return Response.json({ text: "Hello", language: "en" });
        });

        const result = await transcribeViaMynah({
            userId: "actor",
            audio: subject,
            durationMs: 60_000,
            fetch: mynah as unknown as typeof fetch,
        });

        expect(result).toEqual({ text: "Hello", detectedLanguage: "en" });
        expect(fetched).toHaveLength(1);
        same(fetched[0], plaintext);
        expect(commitMock).toHaveBeenCalledOnce();
        expect(releaseMock).not.toHaveBeenCalled();
        expect(createPlainStorage).not.toHaveBeenCalled();
    });
});
