import { NextResponse } from "next/server";
import { AppError, ErrorCode } from "@/lib/errors";
import { assertCategorizableFolderInput } from "@/lib/folders/folders";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { readProcessing } from "@/lib/pipeline/state";
import {
    hasScreenshotManifest,
    parseCompleteRecordingSessionBody,
} from "@/lib/recording-sessions/metadata";
import { gateRecordingSessionRequest } from "@/lib/recording-sessions/route-gate";
import { RECORDING_SCREENSHOTS_ENABLED } from "@/lib/recording-sessions/screenshot-config";
import { serializeRecordingSession } from "@/lib/recording-sessions/serialize";
import {
    getRecordingSessionForUser,
    isSealedRecordingSession,
    markRecordingSessionCompleting,
} from "@/lib/recording-sessions/store";
import { recorderStreamingHandler } from "@/lib/recording-sessions/streaming-route";

const MAX_COMPLETE_BODY_BYTES = 32 * 1024;

type IdContext = { params: Promise<{ id: string }> };

/**
 * `POST /api/v1/recording-sessions/{id}/complete` — finish a session.
 *
 * Verifies that chunks 0..chunkCount-1 all arrived, moves the session to
 * `completing`, and enqueues the finalize job that assembles and remuxes
 * the audio into a recording. The response carries the job id so the client
 * can follow `/api/jobs/{jobId}` to know when the recording is ready.
 */
export const POST = recorderStreamingHandler<IdContext>(
    async (request, context) => {
        const gate = await gateRecordingSessionRequest(request);
        if (gate.response) return gate.response;
        const { authn } = gate;
        const { id } = await (context as IdContext).params;

        const read = await readBoundedJson(request, MAX_COMPLETE_BODY_BYTES);
        if (read.tooLarge) {
            throw new AppError(
                ErrorCode.FILE_TOO_LARGE,
                "Recording completion body exceeds the byte limit",
                413,
            );
        }
        const { body } = read;
        if (!RECORDING_SCREENSHOTS_ENABLED && hasScreenshotManifest(body)) {
            throw new AppError(
                ErrorCode.SCREENSHOTS_DISABLED,
                "Screenshot uploads are disabled",
                404,
            );
        }
        const input = parseCompleteRecordingSessionBody(body);

        const session = await getRecordingSessionForUser(id, authn.user.id);
        if (!session) {
            throw new AppError(
                ErrorCode.NOT_FOUND,
                "Recording session not found",
                404,
            );
        }
        if (session.apiKeyId !== authn.apiKeyId) {
            throw new AppError(
                ErrorCode.FORBIDDEN,
                "Recorder key mismatch",
                403,
            );
        }

        let folderError: { error: unknown } | undefined;
        if (session.status === "open" && typeof input.folderId === "string") {
            try {
                const folder = await assertCategorizableFolderInput(
                    authn.user.id,
                    input.folderId,
                );
                if (folder) input.folderId = folder.folderId;
            } catch (error) {
                if (
                    error instanceof AppError &&
                    [400, 403, 404].includes(error.statusCode) &&
                    (await isSealedRecordingSession(session))
                ) {
                    input.folderId = null;
                } else if (
                    error instanceof AppError &&
                    error.statusCode === 400
                ) {
                    folderError = {
                        error: new AppError(error.code, error.message, 400, {
                            ...error.details,
                            field: "folderId",
                        }),
                    };
                } else folderError = { error };
            }
        }

        const result = await markRecordingSessionCompleting({
            agendaId:
                session.status === "open" && !folderError
                    ? input.agendaId
                    : undefined,
            folderId: input.folderId,
            folderError,
            sessionId: session.id,
            userId: authn.user.id,
            apiKeyId: authn.apiKeyId,
            endedAt: input.endedAt,
            stopReason: input.stopReason,
            expectedChunkCount: input.truncatedAtChunk ?? input.chunkCount,
            truncatedAtChunk: input.truncatedAtChunk,
            screenshots: input.screenshots,
        });
        const processing = result.session.recordingId
            ? await readProcessing(
                  result.session.recordingId,
                  "private",
                  authn.user.id,
              )
            : null;
        return NextResponse.json(
            serializeRecordingSession(
                result.session,
                result.chunks,
                processing?.phases,
            ),
            { status: result.kind === "fresh" ? 202 : 200 },
        );
    },
);
