import { createCipheriv, createHash, randomBytes } from "node:crypto";
import {
    type ScreenshotMetadata,
    screenshotCaptureAad,
} from "@/lib/recording-sessions/screenshot-crypto";

export const FIRST_SHOT = "A1111111-1111-4111-8111-111111111111";
export const SECOND_SHOT = "B2222222-2222-4222-8222-222222222222";
export const THIRD_SHOT = "c3333333-3333-4333-8333-333333333333";

export function jpegHeader(width = 4, height = 3, size?: number) {
    const header = Buffer.from(
        "ffd8ffc0000b080000000001011100ffda0008010100003f0001ffd9",
        "hex",
    );
    header.writeUInt16BE(height, 7);
    header.writeUInt16BE(width, 9);
    if (size === undefined) return header;
    const image = Buffer.alloc(size);
    header.copy(image, 0, 0, header.length - 2);
    image.writeUInt16BE(0xffd9, size - 2);
    return image;
}

export function shotMetadata(
    shotId = FIRST_SHOT,
    offsetMs = 7,
): ScreenshotMetadata {
    return {
        clientShotId: shotId,
        offsetMs,
        capturedAt: new Date("2026-12-14T08:20:30.040Z"),
        mimeType: "image/jpeg",
    };
}

export function screenshotEnvelope(
    key: Buffer,
    captureId: string,
    metadata: ScreenshotMetadata,
    image: Buffer,
) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(screenshotCaptureAad(captureId, metadata));
    const data = Buffer.concat([cipher.update(image), cipher.final()]);
    return Buffer.concat([Buffer.from([1]), nonce, data, cipher.getAuthTag()]);
}

export function screenshotRequest(
    key: Buffer,
    captureId: string,
    metadata: ScreenshotMetadata,
    image = jpegHeader(),
) {
    const envelope = screenshotEnvelope(key, captureId, metadata, image);
    return new Request(
        "https://example.test/api/v1/recording-sessions/session/screenshots/shot",
        {
            method: "PUT",
            headers: {
                "X-Screenshot-Offset-Ms": String(metadata.offsetMs),
                "X-Screenshot-Captured-At": metadata.capturedAt.toISOString(),
                "X-Screenshot-Type": metadata.mimeType,
                "X-Screenshot-SHA256": createHash("sha256")
                    .update(envelope)
                    .digest("hex"),
            },
            body: new Uint8Array(envelope),
        },
    );
}
