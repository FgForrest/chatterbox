import { createHash, createHmac } from "node:crypto";
import { domainLookupHash } from "@/lib/knowledge/lookup-hash";
import { decryptRecorderEnvelope } from "./chunk-crypto";

export type ScreenshotMetadata = {
    clientShotId: string;
    offsetMs: number;
    capturedAt: Date;
    mimeType: "image/jpeg" | "image/webp";
};

/** Canonical capture AAD, shared by live and sealed uploads. */
export function screenshotCaptureAad(
    clientRecordingId: string,
    shot: ScreenshotMetadata,
): Buffer {
    return Buffer.from(
        JSON.stringify({
            d: "chatterbox-recorder-screenshot-v1",
            r: clientRecordingId,
            s: shot.clientShotId,
            o: shot.offsetMs,
            c: shot.capturedAt.toISOString(),
            m: shot.mimeType,
        }),
    );
}

export function decryptRecorderScreenshot(
    envelope: Buffer,
    key: Buffer,
    clientRecordingId: string,
    shot: ScreenshotMetadata,
): Buffer {
    return decryptRecorderEnvelope(
        envelope,
        key,
        screenshotCaptureAad(clientRecordingId, shot),
    );
}

export function screenshotStorageAad(ownerId: string, id: string): Buffer {
    return Buffer.from(`screenshot:${ownerId}:${id}`);
}

/** Keyed digest for matching retries; each field is prefixed by its four-byte big-endian length. */
export function screenshotContentDigest(
    ownerId: string,
    clientShotId: string,
    image: Buffer,
): string {
    const key = Buffer.from(
        domainLookupHash("recorder-screenshot-content", "v1"),
        "hex",
    );
    const digest = createHmac("sha256", key);
    for (const field of [
        Buffer.from(ownerId),
        Buffer.from(clientShotId),
        image,
    ]) {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(field.length);
        digest.update(length).update(field);
    }
    return digest.digest("hex");
}

export function screenshotManifestDigest(ids: readonly string[]): string {
    return createHash("sha256")
        .update(JSON.stringify([...new Set(ids)].sort()))
        .digest("hex");
}
