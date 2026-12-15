import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { recordings } from "@/db/schema";
import { AppError, ErrorCode, errorResponse } from "@/lib/errors";
import {
    assertRateLimitAllowed,
    consumeRateLimitBucket,
} from "@/lib/rate-limit";
import {
    audioHandoffMatches,
    verifyAudioHandoffToken,
} from "@/lib/recordings/audio-handoff";
import { streamRecordingAudio } from "@/lib/recordings/audio-stream";

type TokenContext = { params: Promise<{ token: string }> };

const RATE_LIMIT = { limit: 60, windowMs: 60_000 };

// Not wrapped in apiHandler: it logs the pathname of a 5xx, and the
// pathname here is the bearer token.
async function answer(
    request: Request,
    context: TokenContext,
): Promise<Response> {
    try {
        const { token } = await context.params;
        const handoff = verifyAudioHandoffToken(token, "mynah");
        if (!handoff) {
            throw new AppError(
                ErrorCode.FORBIDDEN,
                "The audio link is invalid or has expired",
                403,
            );
        }
        assertRateLimitAllowed(
            await consumeRateLimitBucket(
                `audio-handoff:${handoff.purpose}:${handoff.recordingId}`,
                RATE_LIMIT,
            ),
        );

        const [recording] = await db
            .select({
                storagePath: recordings.storagePath,
                fileMd5: recordings.fileMd5,
                cutAt: recordings.cutAt,
                audioReapedAt: recordings.audioReapedAt,
            })
            .from(recordings)
            .where(
                and(
                    eq(recordings.id, handoff.recordingId),
                    eq(recordings.userId, handoff.ownerUserId),
                    isNull(recordings.deletedAt),
                ),
            )
            .limit(1);
        if (!recording) {
            throw new AppError(
                ErrorCode.RECORDING_NOT_FOUND,
                "Recording not found",
                404,
            );
        }
        // Before the reaped check: a link for audio that changed must not
        // tell whether that audio was also reaped.
        if (!audioHandoffMatches(handoff, recording)) {
            throw new AppError(
                ErrorCode.RECORDING_AUDIO_CHANGED,
                "The recording's audio changed after this link was issued",
                410,
            );
        }
        if (recording.audioReapedAt) {
            throw new AppError(
                ErrorCode.RECORDING_DATA_REAPED,
                "Audio was removed by the retention policy",
                410,
            );
        }

        return await streamRecordingAudio(request, recording.storagePath);
    } catch (error) {
        return errorResponse(error);
    }
}

export async function GET(
    request: Request,
    context: TokenContext,
): Promise<Response> {
    const response = await answer(request, context);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
}

export const HEAD = GET;
