import { createHash } from "node:crypto";
import { AppError, ErrorCode } from "@/lib/errors";
import { CHUNK_ENVELOPE_OVERHEAD } from "./chunk-crypto";
import {
    MAX_SCREENSHOT_BYTES,
    MAX_SCREENSHOT_EDGE,
    MAX_SCREENSHOTS,
} from "./screenshot-config";
import type { ScreenshotMetadata } from "./screenshot-crypto";

const SHOT_ID =
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const MAX_ENVELOPE_BYTES = MAX_SCREENSHOT_BYTES + CHUNK_ENVELOPE_OVERHEAD;

export function parseScreenshotManifest(value: unknown): string[] {
    if (
        !Array.isArray(value) ||
        value.length > MAX_SCREENSHOTS ||
        !value.every(
            (id): id is string => typeof id === "string" && SHOT_ID.test(id),
        ) ||
        new Set(value).size !== value.length
    ) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Invalid screenshot manifest",
            400,
            {
                field: "screenshots",
            },
        );
    }
    return [...value].sort();
}

function invalid(
    field: string,
    message: string,
    code = ErrorCode.INVALID_INPUT,
): never {
    throw new AppError(code, message, 400, { field });
}

function unsupported(): never {
    throw new AppError(
        ErrorCode.INVALID_FILE_FORMAT,
        "Unsupported screenshot format or dimensions",
        415,
    );
}

function tooLarge(): never {
    throw new AppError(
        ErrorCode.FILE_TOO_LARGE,
        "Screenshot exceeds the byte limit",
        413,
    );
}

export function parseScreenshotHeaders(
    headers: Headers,
    clientShotId: string,
): ScreenshotMetadata & { sha256: string } {
    if (!SHOT_ID.test(clientShotId)) invalid("shotId", "Invalid screenshot ID");

    function header(name: string): string {
        const value = headers.get(name);
        if (!value)
            invalid(
                name,
                "Missing screenshot header",
                ErrorCode.MISSING_REQUIRED_FIELD,
            );
        return value;
    }

    const offset = header("X-Screenshot-Offset-Ms");
    const offsetMs = Number(offset);
    if (!/^(0|[1-9][0-9]{0,9})$/.test(offset) || offsetMs > 2147483647) {
        invalid("X-Screenshot-Offset-Ms", "Invalid screenshot offset");
    }
    const captured = header("X-Screenshot-Captured-At");
    const capturedAt = new Date(captured);
    if (
        !Number.isFinite(capturedAt.getTime()) ||
        capturedAt.toISOString() !== captured
    ) {
        invalid("X-Screenshot-Captured-At", "Invalid screenshot capture time");
    }
    const mimeType = header("X-Screenshot-Type");
    if (mimeType !== "image/jpeg" && mimeType !== "image/webp") unsupported();
    const sha256 = header("X-Screenshot-SHA256");
    if (!/^[a-f0-9]{64}$/i.test(sha256)) {
        invalid("X-Screenshot-SHA256", "Invalid screenshot hash");
    }
    return {
        clientShotId,
        offsetMs,
        capturedAt,
        mimeType,
        sha256: sha256.toLowerCase(),
    };
}

export async function readScreenshotEnvelope(
    request: Request,
    sha256: string,
): Promise<Buffer> {
    const length = request.headers.get("content-length");
    if (length !== null && Number(length) > MAX_ENVELOPE_BYTES) tooLarge();
    if (!request.body) invalid("body", "Missing screenshot body");
    const reader = request.body.getReader();
    let buffer = Buffer.alloc(0);
    let size = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const nextSize = size + value.byteLength;
            if (nextSize > MAX_ENVELOPE_BYTES) {
                void reader.cancel().catch(() => {});
                tooLarge();
            }
            if (nextSize > buffer.length) {
                const growth = Math.max(nextSize, 64 * 1024, buffer.length * 2);
                const grown = Buffer.allocUnsafe(
                    Math.min(growth, MAX_ENVELOPE_BYTES),
                );
                buffer.copy(grown, 0, 0, size);
                buffer = grown;
            }
            buffer.set(value, size);
            size = nextSize;
        }
    } finally {
        reader.releaseLock();
    }
    if (!size) invalid("body", "Missing screenshot body");
    const envelope = buffer.subarray(0, size);
    if (createHash("sha256").update(envelope).digest("hex") !== sha256) {
        invalid(
            "X-Screenshot-SHA256",
            "Screenshot transfer hash does not match",
        );
    }
    return envelope;
}

type Dimensions = { width: number; height: number };

const jpegSof = new Set([
    0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce,
    0xcf,
]);

function jpegDimensions(image: Buffer): Dimensions {
    if (image[0] !== 0xff || image[1] !== 0xd8) unsupported();
    let dimensions: Dimensions | undefined;
    let offset = 2;
    while (offset + 3 < image.length) {
        if (image[offset++] !== 0xff) unsupported();
        while (image[offset] === 0xff) offset++;
        const marker = image[offset++];
        if (
            offset + 2 > image.length ||
            marker === 0 ||
            marker === 1 ||
            (marker >= 0xd0 && marker <= 0xd9)
        )
            unsupported();
        const length = image.readUInt16BE(offset);
        if (length < 2 || offset + length > image.length) unsupported();
        if (jpegSof.has(marker)) {
            if (
                dimensions ||
                length < 11 ||
                length !== 8 + 3 * image[offset + 7]
            )
                unsupported();
            dimensions = {
                width: image.readUInt16BE(offset + 5),
                height: image.readUInt16BE(offset + 3),
            };
        }
        if (marker === 0xda) {
            if (
                !dimensions ||
                length < 8 ||
                length !== 6 + 2 * image[offset + 2] ||
                offset + length >= image.length
            )
                unsupported();
            return dimensions;
        }
        offset += length;
    }
    return unsupported();
}

function webpFrame(kind: string, frame: Buffer): Dimensions {
    if (kind === "VP8 ") {
        if (
            frame.length < 10 ||
            (frame[0] & 1) !== 0 ||
            frame.readUIntBE(3, 3) !== 0x9d012a ||
            frame.readUIntLE(0, 3) >>> 5 > frame.length - 10
        )
            unsupported();
        return {
            width: frame.readUInt16LE(6) & 0x3fff,
            height: frame.readUInt16LE(8) & 0x3fff,
        };
    }
    if (frame.length < 5 || frame[0] !== 0x2f) unsupported();
    const header = frame.readUInt32LE(1);
    if (header >>> 29) unsupported();
    return {
        width: (header & 0x3fff) + 1,
        height: ((header >>> 14) & 0x3fff) + 1,
    };
}

function webpDimensions(image: Buffer): Dimensions {
    if (
        image.length < 20 ||
        image.toString("latin1", 0, 4) !== "RIFF" ||
        image.toString("latin1", 8, 12) !== "WEBP" ||
        image.readUInt32LE(4) !== image.length - 8
    )
        unsupported();
    let canvas: Dimensions | undefined;
    let frame: Dimensions | undefined;
    let offset = 12;
    while (offset < image.length) {
        if (offset + 8 > image.length) unsupported();
        const kind = image.toString("latin1", offset, offset + 4);
        const length = image.readUInt32LE(offset + 4);
        const start = offset + 8;
        const end = start + length;
        if (
            end + (length % 2) > image.length ||
            (length % 2 && image[end] !== 0)
        )
            unsupported();
        if (kind === "ANIM" || kind === "ANMF") unsupported();
        if (kind === "VP8X") {
            if (
                offset !== 12 ||
                length !== 10 ||
                (image[start] & 0xc3) !== 0 ||
                image.readUIntBE(start + 1, 3) !== 0
            )
                unsupported();
            canvas = {
                width: image.readUIntLE(start + 4, 3) + 1,
                height: image.readUIntLE(start + 7, 3) + 1,
            };
        }
        if (kind === "VP8 " || kind === "VP8L") {
            if (frame) unsupported();
            frame = webpFrame(kind, image.subarray(start, end));
        }
        offset = end + (length % 2);
    }
    if (
        !frame ||
        (canvas &&
            (canvas.width !== frame.width || canvas.height !== frame.height))
    ) {
        unsupported();
    }
    return frame;
}

/** Inspect still-image headers without decoding the image payload. */
export function readScreenshotDimensions(
    image: Buffer,
    mimeType: ScreenshotMetadata["mimeType"],
): Dimensions {
    if (image.length > MAX_SCREENSHOT_BYTES) tooLarge();
    const dimensions =
        mimeType === "image/jpeg"
            ? jpegDimensions(image)
            : webpDimensions(image);
    const { width, height } = dimensions;
    if (
        width < 1 ||
        height < 1 ||
        width > MAX_SCREENSHOT_EDGE ||
        height > MAX_SCREENSHOT_EDGE
    )
        unsupported();
    return dimensions;
}
