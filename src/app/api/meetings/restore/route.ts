import { AppError, ErrorCode } from "@/lib/errors";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { restoreMeetings } from "@/lib/meetings/restore";
import { meetingRoute } from "@/lib/meetings/route";

const MAX_BODY_BYTES = 32 * 1024 * 1024;

export const POST = meetingRoute(async ({ userId, request }) => {
    const read = await readBoundedJson(request, MAX_BODY_BYTES);
    if (read.tooLarge) {
        throw new AppError(ErrorCode.INVALID_INPUT, "Request too large", 413);
    }
    return restoreMeetings(userId, read.body);
});
