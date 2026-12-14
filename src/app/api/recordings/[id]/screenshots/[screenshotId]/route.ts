import { getReadableScreenshot } from "@/db/queries/recording-screenshots";
import { requireApiSession } from "@/lib/auth-server";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { readStoredScreenshot } from "@/lib/recording-sessions/screenshot-storage";
import { requireRecordingAccess } from "@/lib/sharing/access";

type Context = { params: Promise<{ id: string; screenshotId: string }> };

const readScreenshot = apiHandler<Context>(async (request, context) => {
    const viewer = await requireApiSession(request);
    const { id, screenshotId } = await (context as Context).params;
    const access = await requireRecordingAccess(viewer.user.id, id);
    const shot = await getReadableScreenshot(
        viewer.user.id,
        access,
        screenshotId,
    );
    if (!shot)
        throw new AppError(
            ErrorCode.RECORDING_NOT_FOUND,
            "Recording not found",
            404,
        );
    const image = await readStoredScreenshot(shot, request.signal);
    return new Response(new Uint8Array(image), {
        headers: {
            "Content-Type": shot.mimeType,
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'",
            ...(new URL(request.url).searchParams.get("download") === "1" && {
                "Content-Disposition": "attachment",
            }),
        },
    });
});

export const GET: typeof readScreenshot = async (...args) => {
    const response = await readScreenshot(...args);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
};
