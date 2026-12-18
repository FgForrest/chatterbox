import { sameRecordingScreenshot } from "@/db/queries/recording-screenshot-reads";
import {
    deleteRecordingScreenshot,
    getReadableScreenshot,
} from "@/db/queries/recording-screenshots";
import { requireApiSession } from "@/lib/auth-server";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { readStoredScreenshot } from "@/lib/recording-sessions/screenshot-storage";
import {
    requestedRecordingView,
    requireRecordingAccess,
    requireRecordingView,
} from "@/lib/sharing/access";
import { replanItemExports } from "@/lib/sharing/notify";

type Context = { params: Promise<{ id: string; screenshotId: string }> };

const readScreenshot = apiHandler<Context>(async (request, context) => {
    const viewer = await requireApiSession(request);
    const { id, screenshotId } = await (context as Context).params;
    const url = new URL(request.url);
    const userId = viewer.user.id;
    const load = async () => {
        const access = url.searchParams.has("view")
            ? await requireRecordingView(
                  userId,
                  id,
                  requestedRecordingView(request),
              )
            : await requireRecordingAccess(userId, id);
        return getReadableScreenshot(userId, access, screenshotId);
    };
    const current = await load();
    if (!current) throw recordingNotFound();
    const { shot } = current;
    const image = await readStoredScreenshot(shot, request.signal);
    if (!sameRecordingScreenshot(current, await load()))
        throw recordingNotFound();
    return new Response(new Uint8Array(image), {
        headers: {
            "Content-Type": shot.mimeType,
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'",
            ...(url.searchParams.get("download") === "1" && {
                "Content-Disposition": "attachment",
            }),
        },
    });
});

const deleteScreenshot = apiHandler<Context>(async (request, context) => {
    const viewer = await requireApiSession(request);
    const { id, screenshotId } = await (context as Context).params;
    if (!(await deleteRecordingScreenshot(viewer.user.id, id, screenshotId)))
        throw recordingNotFound();
    await replanItemExports(viewer.user.id, id);
    return new Response(null, { status: 204 });
});

function recordingNotFound() {
    return new AppError(
        ErrorCode.RECORDING_NOT_FOUND,
        "Recording not found",
        404,
    );
}

function privateResponse(
    handler: typeof readScreenshot,
): typeof readScreenshot {
    return async (...args) => {
        const response = await handler(...args);
        response.headers.set("Cache-Control", "private, no-store");
        return response;
    };
}

export const GET = privateResponse(readScreenshot);
export const DELETE = privateResponse(deleteScreenshot);
