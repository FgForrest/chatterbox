import { NextResponse } from "next/server";
import { getSessionScreenshotStatus } from "@/db/queries/recording-screenshots";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { readProcessing } from "@/lib/pipeline/state";
import { parseSessionAgendaBody } from "@/lib/recording-sessions/metadata";
import { gateRecordingSessionRequest } from "@/lib/recording-sessions/route-gate";
import { serializeRecordingSession } from "@/lib/recording-sessions/serialize";
import {
    discardSealedRecordingCapture,
    getRecordingSessionForUser,
    listRecordingSessionChunks,
    markRecordingSessionAborted,
    purgeRecordingSessionChunks,
    retireRecordingCaptureKey,
    setRecordingSessionAgenda,
} from "@/lib/recording-sessions/store";
import { createUserStorageProvider } from "@/lib/storage/factory";

type IdContext = { params: Promise<{ id: string }> };

/** Update the live agenda choice while capture is open. */
export const PATCH = apiHandler<IdContext>(async (request, context) => {
    const gate = await gateRecordingSessionRequest(request);
    if (gate.response) return gate.response;
    const { id } = await (context as IdContext).params;
    const input = parseSessionAgendaBody(
        await request.json().catch(() => null),
    );
    const session = await setRecordingSessionAgenda({
        userId: gate.authn.user.id,
        apiKeyId: gate.authn.apiKeyId,
        sessionId: id,
        agendaId: input.agendaId,
    });
    const chunks = await listRecordingSessionChunks(session.id);
    return NextResponse.json(serializeRecordingSession(session, chunks));
});

/**
 * `GET /api/v1/recording-sessions/{id}` — session status and received chunks.
 *
 * The resume path: a client whose service worker restarted reads
 * `received_chunks` to learn which indices it still needs to send.
 */
const getStatus = apiHandler<IdContext>(async (request, context) => {
    const gate = await gateRecordingSessionRequest(request);
    if (gate.response) return gate.response;
    const { authn } = gate;
    const { id } = await (context as IdContext).params;

    const snapshot = await getSessionScreenshotStatus(
        authn.user.id,
        authn.apiKeyId,
        id,
    );
    if (!snapshot) {
        throw new AppError(
            ErrorCode.NOT_FOUND,
            "Recording session not found",
            404,
        );
    }
    const { session, receivedScreenshots } = snapshot;
    if (session.apiKeyId !== authn.apiKeyId) {
        throw new AppError(ErrorCode.FORBIDDEN, "Recorder key mismatch", 403);
    }
    const chunks = await listRecordingSessionChunks(session.id, authn.user.id);
    const processing = session.recordingId
        ? await readProcessing(session.recordingId, "private", authn.user.id)
        : null;

    return NextResponse.json(
        serializeRecordingSession(
            session,
            chunks,
            processing?.phases,
            receivedScreenshots,
        ),
    );
});

export const GET: typeof getStatus = async (...args) => {
    const response = await getStatus(...args);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
};

/**
 * `DELETE /api/v1/recording-sessions/{id}` — abort and delete chunks.
 *
 * Only an `open` or `failed` session can be aborted; one that is finalizing
 * or already finalized is left alone, since a recording may already exist.
 */
export const DELETE = apiHandler<IdContext>(async (request, context) => {
    const gate = await gateRecordingSessionRequest(request);
    if (gate.response) return gate.response;
    const { authn } = gate;
    const { id } = await (context as IdContext).params;

    if (new URL(request.url).searchParams.get("capture") === "1") {
        const discarded = await discardSealedRecordingCapture({
            sessionId: id,
            userId: authn.user.id,
            apiKeyId: authn.apiKeyId,
        });
        if (discarded.purge) {
            const storage = await createUserStorageProvider(authn.user.id);
            await purgeRecordingSessionChunks(
                storage,
                discarded.sessionId,
                authn.user.id,
            );
        }
        return NextResponse.json({
            success: true,
            capture_discarded: true,
            capture_outcome: discarded.purge ? "discarded" : "completed",
        });
    }

    const session = await getRecordingSessionForUser(id, authn.user.id);
    if (!session) {
        throw new AppError(
            ErrorCode.NOT_FOUND,
            "Recording session not found",
            404,
        );
    }
    if (session.apiKeyId !== authn.apiKeyId) {
        throw new AppError(ErrorCode.FORBIDDEN, "Recorder key mismatch", 403);
    }

    const aborted = await markRecordingSessionAborted(
        session.id,
        authn.user.id,
        "user_discard",
        "Aborted by client",
    );
    if (!aborted) {
        throw new AppError(
            ErrorCode.CONFLICT,
            `Cannot abort a session that is ${session.status}`,
            409,
        );
    }

    const storage = await createUserStorageProvider(authn.user.id);
    await purgeRecordingSessionChunks(storage, session.id);
    await retireRecordingCaptureKey({
        userId: authn.user.id,
        captureKeyId: session.captureKeyId,
        sessionId: session.id,
    });

    return NextResponse.json({ success: true });
});
