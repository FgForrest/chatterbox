import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    type Mock,
    vi,
} from "vitest";

const stores = vi.hoisted(() => ({
    media: null as unknown,
    plain: null as unknown,
}));

vi.mock("@/db", () => ({ db: { select: vi.fn(), update: vi.fn() } }));
vi.mock("@/lib/pipeline/trigger", () => ({ requestAdvanceInTx: vi.fn() }));
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: vi.fn().mockResolvedValue({ user: { id: "owner" } }),
}));
vi.mock("@/lib/auth-request", () => ({
    authenticateRequest: vi.fn().mockResolvedValue({ user: { id: "owner" } }),
    requireApiScope: vi.fn(),
}));
vi.mock("@/lib/v1/rate-limit", () => ({
    enforceV1IpRateLimit: vi.fn().mockResolvedValue(null),
    enforceV1AuthenticatedRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/encryption/fields", () => ({
    decryptText: vi.fn((value: string) => value),
}));
vi.mock("@/lib/env", () => ({ env: {} }));
vi.mock("@/lib/posthog-server", () => ({ captureServerException: vi.fn() }));
vi.mock("@/lib/sharing/access", () => ({
    requireRecordingAccess: vi
        .fn()
        .mockResolvedValue({ ownerUserId: "owner", role: "owner" }),
    recordingReadCondition: () => undefined,
}));
vi.mock("@/lib/audio/server-waveform", () => ({
    generateServerWaveform: vi.fn(),
}));
vi.mock("@/lib/storage/factory", () => ({
    createMediaStorage: () => stores.media,
    createPlainStorage: () => stores.plain,
}));

import {
    GET as webAudio,
    HEAD as webAudioHead,
} from "@/app/api/recordings/[id]/audio/route";
import { PUT as generatePeaks } from "@/app/api/recordings/[id]/peaks/route";
import { GET as v1Audio } from "@/app/api/v1/recordings/[id]/audio/route";
import { db } from "@/db";
import { generateServerWaveform } from "@/lib/audio/server-waveform";
import {
    encryptSegmentedBuffer,
    SEGMENT_SIZE,
    SEGMENTED_MAGIC,
} from "@/lib/encryption/segmented";
import { LocalStorage } from "@/lib/storage/local-storage";
import { MediaStorage } from "@/lib/storage/media-storage";

const masterKey = Buffer.alloc(32, 11);
const storagePath = "owner/Meeting.ogg";
const S = SEGMENT_SIZE;

function patterned(length: number): Buffer {
    let state = 17;
    const out = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i++) {
        state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
        out[i] = state >>> 24;
    }
    return out;
}

const plaintext = patterned(3 * S + 123);
const md5 = createHash("md5").update(plaintext).digest("hex");

function selectRow(row: Record<string, unknown>) {
    const query = {
        from: vi.fn().mockReturnThis(),
        innerJoin: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue([row]),
    };
    vi.mocked(db.select).mockReturnValue(
        query as unknown as ReturnType<typeof db.select>,
    );
}

const params = { params: Promise.resolve({ id: "rec-1" }) };

async function bytes(response: Response): Promise<Buffer> {
    return Buffer.from(await response.arrayBuffer());
}

function same(actual: Buffer, expected: Buffer) {
    expect(actual.length).toBe(expected.length);
    expect(actual.equals(expected)).toBe(true);
}

describe("read paths serve plaintext for an encrypted object", () => {
    let directory: string;
    let local: LocalStorage;

    beforeEach(async () => {
        vi.clearAllMocks();
        directory = await mkdtemp(join(tmpdir(), "encrypted-routes-"));
        local = new LocalStorage(directory);
        stores.media = new MediaStorage(local, {
            encryptWrites: false,
            masterKey: () => masterKey,
        });
        stores.plain = local;
        await local.uploadFile(
            storagePath,
            encryptSegmentedBuffer(plaintext, masterKey),
            "audio/ogg",
        );
        const stored = await local.downloadFile(storagePath);
        expect(stored.subarray(0, 8)).toEqual(SEGMENTED_MAGIC);
    });

    afterEach(async () => {
        await rm(directory, { recursive: true, force: true });
    });

    describe("web player route", () => {
        beforeEach(() => {
            selectRow({
                audioReapedAt: null,
                cutAt: null,
                fileMd5: md5,
                storageFilename: "Meeting.ogg",
                storagePath,
                title: "Meeting",
            });
        });

        function get(range?: string, method = "GET") {
            const headers = new Headers();
            if (range) headers.set("Range", range);
            const handler = method === "HEAD" ? webAudioHead : webAudio;
            return handler(
                new Request("http://localhost/api/recordings/rec-1/audio", {
                    headers,
                    method,
                }),
                params,
            );
        }

        it("streams the whole plaintext with its length", async () => {
            const response = await get();
            expect(response.status).toBe(200);
            expect(response.headers.get("Content-Length")).toBe(
                String(plaintext.length),
            );
            expect(response.headers.get("X-Audio-Md5")).toBe(md5);
            same(await bytes(response), plaintext);
        });

        it.each([
            ["bytes=0-1", 0, 1],
            ["bytes=0-", 0, 3 * S + 122],
            [`bytes=${S + 5}-${2 * S + 10}`, S + 5, 2 * S + 10],
            [`bytes=${3 * S}-`, 3 * S, 3 * S + 122],
            ["bytes=-100", 3 * S + 23, 3 * S + 122],
        ])("answers %s with the plaintext interval", async (range, start, end) => {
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

        it("answers a range past the plaintext with 416 and the plaintext size", async () => {
            const response = await get(`bytes=${plaintext.length}-`);
            expect(response.status).toBe(416);
            expect(response.headers.get("Content-Range")).toBe(
                `bytes */${plaintext.length}`,
            );
        });

        it("reports the plaintext size for HEAD", async () => {
            const response = await get(undefined, "HEAD");
            expect(response.status).toBe(200);
            expect(response.headers.get("Content-Length")).toBe(
                String(plaintext.length),
            );
        });
    });

    describe("v1 audio route", () => {
        function get(range?: string) {
            const headers = new Headers();
            if (range) headers.set("Range", range);
            return v1Audio(
                new Request("http://localhost/api/v1/recordings/rec-1/audio", {
                    headers,
                }),
                params,
            );
        }

        it("serves plaintext from local storage, whole and by range", async () => {
            selectRow({
                storagePath,
                storageType: "local",
                audioReapedAt: null,
            });
            const whole = await get();
            expect(whole.status).toBe(200);
            same(await bytes(whole), plaintext);
            const range = await get(`bytes=${S - 2}-${S + 2}`);
            expect(range.status).toBe(206);
            same(await bytes(range), plaintext.subarray(S - 2, S + 3));
        });

        it("still redirects to a presigned S3 URL from the byte-exact store", async () => {
            selectRow({ storagePath, storageType: "s3", audioReapedAt: null });
            const presign = vi
                .fn()
                .mockResolvedValue("https://s3.example.test/signed");
            stores.plain = { getSignedUrl: presign };
            const response = await get();
            expect(response.status).toBe(302);
            expect(response.headers.get("Location")).toBe(
                "https://s3.example.test/signed",
            );
            expect(presign).toHaveBeenCalledWith(storagePath, 300);
        });
    });

    describe("server peaks route", () => {
        it("computes peaks over the decrypted audio", async () => {
            selectRow({
                id: "rec-1",
                storagePath,
                cutAt: null,
                fileMd5: md5,
                waveformPeaks: null,
                audioReapedAt: null,
            });
            const peaks = Array.from({ length: 500 }, () => 0.5);
            (generateServerWaveform as Mock).mockResolvedValue(peaks);
            vi.mocked(db.update).mockReturnValue({
                set: vi.fn().mockReturnValue({
                    where: vi.fn().mockReturnValue({
                        returning: vi.fn().mockResolvedValue([{ id: "rec-1" }]),
                    }),
                }),
            } as unknown as ReturnType<typeof db.update>);
            const response = await generatePeaks(
                new Request("http://localhost/api/recordings/rec-1/peaks", {
                    method: "PUT",
                }),
                params,
            );
            expect(response.status).toBe(200);
            const [audio] = (generateServerWaveform as Mock).mock.calls[0];
            same(audio as Buffer, plaintext);
        });
    });
});
