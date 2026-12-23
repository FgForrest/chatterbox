import { recordingScreenshots } from "@/db/schema";
import { encryptBuffer } from "@/lib/encryption";
import { screenshotStorageAad } from "@/lib/recording-sessions/screenshot-crypto";
import type { TestDatabase } from "@/tests/integration/postgres";

export async function insertAttachedScreenshot(
    db: TestDatabase,
    recordingId: string,
    userId: string,
    ordinal = 3,
    offsetMs = 4100,
) {
    const id = `${recordingId}-image-${ordinal}`;
    const image = Buffer.from([255, 216, 255, 217]);
    const storageKey = `${userId}/screenshots/${id}.jpg`;
    await db.insert(recordingScreenshots).values({
        id,
        recordingId,
        userId,
        clientShotId: id,
        ordinal,
        offsetMs,
        state: "attached",
        width: 128,
        height: 72,
        mimeType: "image/jpeg",
        capturedAt: new Date("2026-09-01T10:00:00Z"),
        byteSize: image.byteLength,
        storageKey,
        contentDigest: "a".repeat(64),
    });
    const ciphertext = encryptBuffer(image, screenshotStorageAad(userId, id));
    return { id, image, ciphertext, storageKey };
}
