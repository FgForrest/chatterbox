import { decryptBuffer, ENCRYPTED_BUFFER_OVERHEAD } from "@/lib/encryption";
import { AppError, ErrorCode } from "@/lib/errors";
import { StorageObjectMissingError } from "@/lib/storage/errors";
import { createUserStorageProvider } from "@/lib/storage/factory";
import type { StorageProvider } from "@/lib/storage/types";
import { MAX_SCREENSHOT_BYTES } from "./screenshot-config";
import { screenshotStorageAad } from "./screenshot-crypto";

/** Read and authenticate one bounded original after the caller authorizes its row. */
export async function readStoredScreenshot(
    shot: { id: string; userId: string; storageKey: string; byteSize: number },
    signal: AbortSignal,
    sourceStorage?: StorageProvider,
): Promise<Buffer> {
    try {
        if (shot.byteSize < 1 || shot.byteSize > MAX_SCREENSHOT_BYTES)
            throw new Error();
        const expected = shot.byteSize + ENCRYPTED_BUFFER_OVERHEAD;
        const storage =
            sourceStorage ?? (await createUserStorageProvider(shot.userId));
        const { body, totalSize } = await storage.openRead(
            shot.storageKey,
            null,
            signal,
        );
        const reader = body.getReader();
        const ciphertext = Buffer.alloc(expected);
        let offset = 0;
        try {
            if (totalSize !== null && totalSize !== expected) throw new Error();
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (offset + value.byteLength > expected) throw new Error();
                ciphertext.set(value, offset);
                offset += value.byteLength;
            }
        } finally {
            void reader.cancel().catch(() => {});
            reader.releaseLock();
        }
        if (offset !== expected) throw new Error();
        return decryptBuffer(
            ciphertext,
            screenshotStorageAad(shot.userId, shot.id),
        );
    } catch (error) {
        if (error instanceof StorageObjectMissingError) {
            throw new AppError(
                ErrorCode.RECORDING_NOT_FOUND,
                "Recording not found",
                404,
            );
        }
        throw new AppError(
            ErrorCode.STORAGE_ERROR,
            "Could not read the recording screenshot",
            500,
        );
    }
}
