import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { encryptBuffer } from "@/lib/encryption";
import { CHUNK_ENVELOPE_OVERHEAD } from "@/lib/recording-sessions/chunk-crypto";
import { parseCompleteRecordingSessionBody } from "@/lib/recording-sessions/metadata";
import { MAX_SCREENSHOT_BYTES } from "@/lib/recording-sessions/screenshot-config";
import {
    decryptRecorderScreenshot,
    screenshotCaptureAad,
    screenshotContentDigest,
    screenshotManifestDigest,
} from "@/lib/recording-sessions/screenshot-crypto";
import {
    parseScreenshotHeaders,
    readScreenshotDimensions,
    readScreenshotEnvelope,
} from "@/lib/recording-sessions/screenshot-input";
import {
    FIRST_SHOT,
    jpegHeader,
    SECOND_SHOT,
    screenshotEnvelope,
    screenshotRequest,
    shotMetadata,
} from "@/tests/fixtures/recorder-screenshot";
import sealedVector from "@/tests/fixtures/recorder-sealed-vectors.json";

const { env } = vi.hoisted(() => ({
    env: {
        ENCRYPTION_KEY: "01".repeat(32),
        API_TOKEN_HASH_SECRET: "example-lookup-secret",
    },
}));
vi.mock("@/lib/env", () => ({ env }));

function chunk(type: string, data: Buffer) {
    const header = Buffer.alloc(8);
    header.write(type, 0, "latin1");
    header.writeUInt32LE(data.length, 4);
    return Buffer.concat([header, data, Buffer.alloc(data.length % 2)]);
}

function riff(...chunks: Buffer[]) {
    const data = Buffer.concat([Buffer.from("WEBP"), ...chunks]);
    const header = Buffer.from("RIFF\0\0\0\0");
    header.writeUInt32LE(data.length, 4);
    return Buffer.concat([header, data]);
}

function vp8(width: number, height: number) {
    const data = Buffer.from("1000009d012a00000000", "hex");
    data.writeUInt16LE(width, 6);
    data.writeUInt16LE(height, 8);
    return chunk("VP8 ", data);
}

function vp8l(width: number, height: number) {
    const data = Buffer.alloc(5);
    data[0] = 0x2f;
    data.writeUInt32LE((width - 1) | ((height - 1) << 14), 1);
    return chunk("VP8L", data);
}

function vp8x(width: number, height: number, flags = 0) {
    const data = Buffer.alloc(10);
    data[0] = flags;
    data.writeUIntLE(width - 1, 4, 3);
    data.writeUIntLE(height - 1, 7, 3);
    return chunk("VP8X", data);
}

describe("recorder screenshot wire format", () => {
    it("opens a fixed v1 wire vector and preserves identical AAD across replacements", () => {
        const metadata = shotMetadata();
        const aad =
            '{"d":"chatterbox-recorder-screenshot-v1","r":"example-capture","s":"A1111111-1111-4111-8111-111111111111","o":7,"c":"2026-12-14T08:20:30.040Z","m":"image/jpeg"}';
        const bytes = Buffer.from(
            "01101112131415161718191a1be204dd0cc67382c768ba95d8280df92862d5a86bc968097f6d40b5f2d60d3656a59c",
            "hex",
        );
        expect(
            screenshotCaptureAad("example-capture", metadata).toString(),
        ).toBe(aad);
        expect(
            decryptRecorderScreenshot(
                bytes,
                Buffer.alloc(32, 3),
                "example-capture",
                { ...metadata },
            ),
        ).toEqual(Buffer.from("screenshot example"));
    });

    it.each([
        Buffer.alloc(32, 3),
        Buffer.from(sealedVector.derivedKey, "base64url"),
    ])("authenticates every metadata field using both capture key protocols", (key) => {
        const shot = shotMetadata();
        const image = jpegHeader();
        const envelope = screenshotEnvelope(key, "capture", shot, image);
        expect(
            decryptRecorderScreenshot(envelope, key, "capture", shot),
        ).toEqual(image);
        for (const changed of [
            { ...shot, offsetMs: 8 },
            { ...shot, capturedAt: new Date(0) },
            { ...shot, clientShotId: FIRST_SHOT.toLowerCase() },
            { ...shot, mimeType: "image/webp" as const },
        ]) {
            expect(() =>
                decryptRecorderScreenshot(envelope, key, "capture", changed),
            ).toThrow();
        }
        expect(() =>
            decryptRecorderScreenshot(envelope, key, "other-capture", shot),
        ).toThrow();
        expect(() =>
            decryptRecorderScreenshot(
                envelope,
                Buffer.alloc(32, 1),
                "capture",
                shot,
            ),
        ).toThrow();
    });

    it("scopes the content HMAC with exact-case IDs and an independent lookup key", () => {
        const image = jpegHeader();
        const digest = screenshotContentDigest("owner", FIRST_SHOT, image);
        expect(screenshotContentDigest("Owner", FIRST_SHOT, image)).not.toBe(
            digest,
        );
        expect(
            screenshotContentDigest("owner", FIRST_SHOT.toLowerCase(), image),
        ).not.toBe(digest);
        const original = { ...env };
        try {
            env.ENCRYPTION_KEY = "02".repeat(32);
            expect(encryptBuffer(image)).not.toEqual(image);
            expect(screenshotContentDigest("owner", FIRST_SHOT, image)).toBe(
                digest,
            );
            env.API_TOKEN_HASH_SECRET = "other-lookup-secret";
            expect(
                screenshotContentDigest("owner", FIRST_SHOT, image),
            ).not.toBe(digest);
        } finally {
            Object.assign(env, original);
        }
    });

    it("distinguishes explicit empty from omission and canonicalizes manifest order", () => {
        const body = { chunkCount: 1 };
        expect(parseCompleteRecordingSessionBody(body)).not.toHaveProperty(
            "screenshots",
        );
        expect(
            parseCompleteRecordingSessionBody({ ...body, screenshots: [] })
                .screenshots,
        ).toEqual([]);
        expect(
            parseCompleteRecordingSessionBody({
                ...body,
                screenshots: [SECOND_SHOT, FIRST_SHOT],
            }).screenshots,
        ).toEqual([FIRST_SHOT, SECOND_SHOT]);
        expect(screenshotManifestDigest([FIRST_SHOT, SECOND_SHOT])).toBe(
            screenshotManifestDigest([SECOND_SHOT, FIRST_SHOT]),
        );
        expect(screenshotManifestDigest([])).toBe(
            createHash("sha256").update("[]").digest("hex"),
        );
        for (const screenshots of [
            null,
            FIRST_SHOT,
            [FIRST_SHOT, FIRST_SHOT],
            ["bad"],
            Array(101).fill(FIRST_SHOT),
        ]) {
            expect(() =>
                parseCompleteRecordingSessionBody({ ...body, screenshots }),
            ).toThrow(
                expect.objectContaining({ details: { field: "screenshots" } }),
            );
        }
    });

    it("requires canonical immutable metadata headers", () => {
        const shot = shotMetadata(FIRST_SHOT, 2147483647);
        const request = screenshotRequest(Buffer.alloc(32), "capture", shot);
        expect(
            parseScreenshotHeaders(request.headers, FIRST_SHOT),
        ).toMatchObject(shot);
        for (const [field, values] of Object.entries({
            "X-Screenshot-Offset-Ms": ["01", "2147483648", "-1", "1.0", "1e2"],
            "X-Screenshot-Captured-At": [
                "2026-12-14T08:20:30Z",
                "2026-12-14T08:20:30.000+00:00",
                "2026-02-31T08:20:30.000Z",
            ],
            "X-Screenshot-SHA256": ["123"],
        })) {
            for (const value of values) {
                const headers = new Headers(request.headers);
                headers.set(field, value);
                expect(() =>
                    parseScreenshotHeaders(headers, FIRST_SHOT),
                ).toThrow(expect.objectContaining({ details: { field } }));
            }
        }
        request.headers.delete("X-Screenshot-SHA256");
        expect(() =>
            parseScreenshotHeaders(request.headers, FIRST_SHOT),
        ).toThrow(expect.objectContaining({ code: "MISSING_REQUIRED_FIELD" }));
    });

    it("accepts bounded JPEG, VP8, VP8L and extended still WebP headers", () => {
        expect(
            readScreenshotDimensions(jpegHeader(2560, 2560), "image/jpeg"),
        ).toEqual({ width: 2560, height: 2560 });
        for (const image of [
            riff(vp8(4, 3)),
            riff(vp8l(4, 3)),
            riff(vp8x(4, 3), vp8(4, 3)),
        ]) {
            expect(readScreenshotDimensions(image, "image/webp")).toEqual({
                width: 4,
                height: 3,
            });
            expect(() => readScreenshotDimensions(image, "image/jpeg")).toThrow(
                expect.objectContaining({ statusCode: 415 }),
            );
        }
        for (const image of [
            riff(vp8(0, 3)),
            riff(vp8l(2561, 1)),
            riff(vp8x(3, 3), vp8(4, 3)),
            riff(vp8x(4, 3, 2), vp8(4, 3)),
            riff(vp8(4, 3), vp8l(4, 3)),
            riff(vp8x(4, 3)),
            riff(vp8(4, 3)).subarray(0, -1),
            jpegHeader(),
        ]) {
            expect(() => readScreenshotDimensions(image, "image/webp")).toThrow(
                expect.objectContaining({ statusCode: 415 }),
            );
        }
        for (const image of [
            jpegHeader(2561),
            jpegHeader(0),
            jpegHeader().subarray(0, 12),
        ]) {
            expect(() => readScreenshotDimensions(image, "image/jpeg")).toThrow(
                expect.objectContaining({ statusCode: 415 }),
            );
        }
    });

    it("cancels a streamed overrun and accepts exactly 3 MiB plus envelope overhead", async () => {
        const cap = MAX_SCREENSHOT_BYTES + CHUNK_ENVELOPE_OVERHEAD;
        const maxImage = jpegHeader(2560, 2560, MAX_SCREENSHOT_BYTES);
        const key = Buffer.alloc(32, 7);
        const request = screenshotRequest(
            key,
            "capture",
            shotMetadata(),
            maxImage,
        );
        const hash = parseScreenshotHeaders(request.headers, FIRST_SHOT).sha256;
        const bytes = await readScreenshotEnvelope(request, hash);
        expect(bytes.length).toBe(cap);
        expect(
            readScreenshotDimensions(
                decryptRecorderScreenshot(
                    bytes,
                    key,
                    "capture",
                    shotMetadata(),
                ),
                "image/jpeg",
            ),
        ).toEqual({ width: 2560, height: 2560 });
        const cancel = vi.fn();
        const overflow = new Request("https://example.test", {
            method: "PUT",
            duplex: "half",
            body: new ReadableStream({
                start(controller) {
                    controller.enqueue(new Uint8Array(cap + 1));
                },
                cancel,
            }),
        } as RequestInit & { duplex: "half" });
        await expect(
            readScreenshotEnvelope(overflow, hash),
        ).rejects.toMatchObject({ statusCode: 413 });
        expect(cancel).toHaveBeenCalledOnce();
        await expect(
            readScreenshotEnvelope(
                screenshotRequest(key, "capture", shotMetadata()),
                "0".repeat(64),
            ),
        ).rejects.toMatchObject({ details: { field: "X-Screenshot-SHA256" } });
    });
});
