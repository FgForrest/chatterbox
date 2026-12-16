import { and, eq, isNull } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { audioItemColumns, recordingItemJoin } from "@/db/items";
import { chatterItems, recordings } from "@/db/schema";
import { requireApiSession } from "@/lib/auth-server";
import { decryptText } from "@/lib/encryption/fields";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { streamRecordingAudio } from "@/lib/recordings/audio-stream";
import {
    buildDownloadFilename,
    contentDispositionAttachment,
    isAudioDownloadRequest,
} from "@/lib/recordings/filename";
import { requireRecordingAccess } from "@/lib/sharing/access";
import { isRequestAbort } from "@/lib/storage/errors";

type IdContext = { params: Promise<{ id: string }> };

export const GET = apiHandler<IdContext>(async (request, context) => {
    try {
        const session = await requireApiSession(request);

        const { id } = await (context as IdContext).params;
        const { ownerUserId } = await requireRecordingAccess(
            session.user.id,
            id,
        );

        const [recording] = await db
            .select(audioItemColumns)
            .from(recordings)
            .innerJoin(chatterItems, recordingItemJoin)
            .where(
                and(
                    eq(recordings.id, id),
                    eq(recordings.userId, ownerUserId),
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

        if (recording.audioReapedAt) {
            throw new AppError(
                ErrorCode.RECORDING_DATA_REAPED,
                "Audio was removed by your retention policy",
                410,
            );
        }

        const { storagePath } = recording;
        const wantsDownload = isAudioDownloadRequest(request);
        const headers: Record<string, string> = {
            "X-Audio-Md5": recording.fileMd5,
            "X-Recording-Cut-At": recording.cutAt?.toISOString() ?? "",
            "Cache-Control": wantsDownload
                ? "private, no-store"
                : "private, max-age=31536000, immutable",
        };
        if (wantsDownload) {
            const filename =
                recording.storageFilename ??
                buildDownloadFilename(
                    decryptText(recording.title),
                    storagePath,
                );
            headers["Content-Disposition"] =
                contentDispositionAttachment(filename);
        }
        return await streamRecordingAudio(request, storagePath, {
            headers,
            ignoreRange: wantsDownload,
        });
    } catch (error) {
        if (isRequestAbort(error, request.signal)) {
            return new NextResponse(null, { status: 499 });
        }
        throw error;
    }
});

export const HEAD = GET;
