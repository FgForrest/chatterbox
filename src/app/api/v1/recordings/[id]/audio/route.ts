import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { recordings } from "@/db/schema";
import { authenticateRequest, requireApiScope } from "@/lib/auth-request";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { streamRecordingAudio } from "@/lib/recordings/audio-stream";
import {
    enforceV1AuthenticatedRateLimit,
    enforceV1IpRateLimit,
} from "@/lib/v1/rate-limit";

type IdContext = { params: Promise<{ id: string }> };

export const GET = apiHandler<IdContext>(async (request, context) => {
    const ipLimitResponse = await enforceV1IpRateLimit(request);
    if (ipLimitResponse) return ipLimitResponse;

    const authn = await authenticateRequest(request);
    if (!authn) {
        throw new AppError(ErrorCode.UNAUTHORIZED, "Unauthorized", 401);
    }

    requireApiScope(authn, "read");

    const authLimitResponse = await enforceV1AuthenticatedRateLimit(authn);
    if (authLimitResponse) return authLimitResponse;

    const { id } = await (context as IdContext).params;
    const [recording] = await db
        .select({
            storagePath: recordings.storagePath,
            audioReapedAt: recordings.audioReapedAt,
        })
        .from(recordings)
        .where(
            and(
                eq(recordings.id, id),
                eq(recordings.userId, authn.user.id),
                isNull(recordings.deletedAt),
            ),
        )
        .limit(1);

    if (!recording) {
        throw new AppError(
            ErrorCode.RECORDING_NOT_FOUND,
            "Recording not found",
            404,
            { id },
        );
    }

    // The row outlives the blob when a retention sweep reaps the audio.
    if (recording.audioReapedAt) {
        throw new AppError(
            ErrorCode.RECORDING_DATA_REAPED,
            "Audio was removed by the retention policy",
            410,
            { id },
        );
    }

    return streamRecordingAudio(request, recording.storagePath, {
        headers: { "Cache-Control": "private, max-age=300" },
        rangeErrorBody: (range, totalSize) => ({
            error: "Invalid range",
            code: ErrorCode.INVALID_INPUT,
            details: { range, fileSize: totalSize },
        }),
    });
});
