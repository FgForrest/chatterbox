import { and, eq, gt, isNull, or } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/db";
import {
    lockCaptureSessionsInTx,
    moveCapturesToKeyInTx,
} from "@/db/queries/recorder-credentials";
import { apiKeys, recordingCaptureKeys, users } from "@/db/schema";
import { requireApiSession } from "@/lib/auth-server";
import { retryOnDeadlock } from "@/lib/deadlock-retry";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { assertNotOrgAccount } from "@/lib/org/config";
import {
    isRecoverableCapture,
    recoverableCaptureCondition,
} from "@/lib/recording-sessions/store";

/** Let the signed-in capture owner bind unfinished ciphertext to a new recorder key. */
export const POST = apiHandler(async (request: Request) => {
    const session = await requireApiSession(request);
    await assertNotOrgAccount(session.user.id, {
        surface: "settings/recorder/rebind",
    });
    const body = (await request.json().catch(() => null)) as Record<
        string,
        unknown
    > | null;
    const clientRecordingId = body?.clientRecordingId;
    const apiKeyId = body?.apiKeyId;
    if (typeof clientRecordingId !== "string" || typeof apiKeyId !== "string") {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Capture and recorder key are required",
            400,
        );
    }
    await retryOnDeadlock(() =>
        db.transaction(async (tx) => {
            await tx
                .select({ id: users.id })
                .from(users)
                .where(eq(users.id, session.user.id))
                .for("key share");
            const [key] = await tx
                .select({
                    id: apiKeys.id,
                    scopes: apiKeys.scopes,
                    expiresAt: apiKeys.expiresAt,
                })
                .from(apiKeys)
                .where(
                    and(
                        eq(apiKeys.id, apiKeyId),
                        eq(apiKeys.userId, session.user.id),
                        eq(apiKeys.source, "recorder"),
                        isNull(apiKeys.revokedAt),
                        or(
                            isNull(apiKeys.expiresAt),
                            gt(apiKeys.expiresAt, new Date()),
                        ),
                    ),
                )
                .for("share")
                .limit(1);
            if (!key?.scopes.includes("recordings:write")) {
                throw new AppError(
                    ErrorCode.NOT_FOUND,
                    "Recorder key not found",
                    404,
                );
            }
            const [snapshot] = await tx
                .select({
                    id: recordingCaptureKeys.id,
                    activeSessionId: recordingCaptureKeys.activeSessionId,
                })
                .from(recordingCaptureKeys)
                .where(
                    and(
                        eq(recordingCaptureKeys.userId, session.user.id),
                        eq(
                            recordingCaptureKeys.clientRecordingId,
                            clientRecordingId,
                        ),
                        recoverableCaptureCondition(),
                    ),
                )
                .limit(1);
            if (!snapshot?.activeSessionId) {
                throw new AppError(
                    ErrorCode.NOT_FOUND,
                    "Recoverable capture not found",
                    404,
                );
            }
            const sessions = await lockCaptureSessionsInTx(
                tx,
                session.user.id,
                {
                    captureKeyId: snapshot.id,
                },
            );
            const active = sessions.find(
                ({ id }) => id === snapshot.activeSessionId,
            );
            if (
                !active ||
                active.status === "completing" ||
                active.status === "completed"
            ) {
                throw new AppError(
                    ErrorCode.CONFLICT,
                    "Capture is already finalizing or complete",
                    409,
                );
            }
            const [capture] = await tx
                .select()
                .from(recordingCaptureKeys)
                .where(
                    and(
                        eq(recordingCaptureKeys.id, snapshot.id),
                        eq(recordingCaptureKeys.userId, session.user.id),
                    ),
                )
                .for("update");
            if (
                !capture ||
                !isRecoverableCapture(capture) ||
                capture.activeSessionId !== snapshot.activeSessionId ||
                capture.apiKeyId !== active.apiKeyId
            ) {
                throw new AppError(
                    ErrorCode.CONFLICT,
                    "Capture changed during rebinding",
                    409,
                );
            }
            if (key.expiresAt && key.expiresAt <= new Date()) {
                throw new AppError(
                    ErrorCode.NOT_FOUND,
                    "Recorder key not found",
                    404,
                );
            }
            await moveCapturesToKeyInTx(
                tx,
                { userId: session.user.id, apiKeyId },
                { captureKeyId: capture.id },
            );
        }),
    );
    return NextResponse.json({ success: true });
});
