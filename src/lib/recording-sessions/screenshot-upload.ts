import {
    authorizeScreenshotDispatch,
    promoteScreenshot,
    reserveScreenshot,
    screenshotCaptureExpired,
    screenshotWindowClosed,
    settleScreenshotUpload,
} from "@/db/queries/recording-screenshots";
import { encryptBuffer } from "@/lib/encryption";
import { AppError, ErrorCode } from "@/lib/errors";
import { awaitStorageOperation } from "@/lib/storage/abortable";
import { createPlainStorage } from "@/lib/storage/factory";
import type { StorageProvider } from "@/lib/storage/types";
import { gateRecordingSessionRequest } from "./route-gate";
import {
    decryptRecorderScreenshot,
    screenshotContentDigest,
    screenshotStorageAad,
} from "./screenshot-crypto";
import {
    parseScreenshotHeaders,
    readScreenshotDimensions,
    readScreenshotEnvelope,
} from "./screenshot-input";
import { getRecordingCaptureKey, getRecordingSessionForUser } from "./store";

function unavailable() {
    return new AppError(
        ErrorCode.SERVICE_UNAVAILABLE,
        "Screenshot storage is temporarily unavailable",
        503,
        undefined,
        { "Retry-After": "2" },
    );
}

/**
 * Store one encrypted screenshot in an open recording session.
 * Returns the HTTP status: 201 for a stored shot, 200 for an identical replay.
 */
export async function uploadRecordingScreenshot(
    request: Request,
    input: {
        userId: string;
        apiKeyId: string;
        sessionId: string;
        shotId: string;
    },
): Promise<number> {
    const { userId, apiKeyId, sessionId, shotId } = input;
    const session = await getRecordingSessionForUser(sessionId, userId);
    if (!session)
        throw new AppError(
            ErrorCode.NOT_FOUND,
            "Recording session not found",
            404,
        );
    if (session.apiKeyId !== apiKeyId)
        throw new AppError(ErrorCode.FORBIDDEN, "Recorder key mismatch", 403);
    if (session.status !== "open") throw screenshotWindowClosed();
    const metadata = parseScreenshotHeaders(request.headers, shotId);
    const key = await getRecordingCaptureKey({ userId, apiKeyId, session });
    if (!key) throw screenshotCaptureExpired();

    const envelope = await readScreenshotEnvelope(request, metadata.sha256);
    let image: Buffer;
    try {
        image = decryptRecorderScreenshot(
            envelope,
            key,
            session.clientRecordingId,
            metadata,
        );
    } catch {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Screenshot authentication failed",
            422,
        );
    }
    const dimensions = readScreenshotDimensions(image, metadata.mimeType);
    const binding = {
        userId,
        apiKeyId,
        sessionId,
        captureKeyId: session.captureKeyId,
        clientRecordingId: session.clientRecordingId,
        captureKey: key,
    };
    request.signal.throwIfAborted();
    const { sha256: _sha256, ...shotMetadata } = metadata;
    const reservation = await reserveScreenshot(binding, {
        ...shotMetadata,
        ...dimensions,
        byteSize: image.length,
        contentDigest: screenshotContentDigest(userId, shotId, image),
    });
    if (reservation.duplicate) return 200;
    const { shot } = reservation;
    let dispatchDeadline: Date | undefined;
    let outcome: "settled" | "uncertain" = "settled";
    try {
        const ciphertext = encryptBuffer(
            image,
            screenshotStorageAad(userId, shot.id),
        );
        let storage: StorageProvider;
        try {
            storage = createPlainStorage();
        } catch {
            throw unavailable();
        }
        dispatchDeadline = await authorizeScreenshotDispatch(binding, shot);
        const remaining = dispatchDeadline.getTime() - Date.now();
        if (remaining <= 0 || request.signal.aborted) throw unavailable();
        const signal = AbortSignal.any([
            request.signal,
            AbortSignal.timeout(remaining),
        ]);
        outcome = "uncertain";
        try {
            await awaitStorageOperation(signal, () =>
                storage.uploadFile(
                    shot.storageKey,
                    ciphertext,
                    "application/octet-stream",
                    {
                        singleAttempt: true,
                        signal,
                    },
                ),
            );
        } catch {
            throw unavailable();
        }
        outcome = "settled";
        const gate = await gateRecordingSessionRequest(request, {
            rateLimit: false,
        });
        if (
            gate.authn?.user.id !== userId ||
            gate.authn.apiKeyId !== apiKeyId
        ) {
            throw new AppError(ErrorCode.UNAUTHORIZED, "Unauthorized", 401);
        }
        await promoteScreenshot(binding, shot);
        return 201;
    } catch (error) {
        if (
            await settleScreenshotUpload(
                binding,
                shot,
                outcome,
                dispatchDeadline,
            )
        )
            return 201;
        throw error;
    }
}
