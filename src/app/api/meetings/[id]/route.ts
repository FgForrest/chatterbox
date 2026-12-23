import { readEventOrigin } from "@/lib/events/origin";
import { agendaSinceInput } from "@/lib/meetings/model";
import { meetingRoute } from "@/lib/meetings/route";
import {
    deleteMeeting,
    getMeeting,
    patchMeeting,
} from "@/lib/meetings/service";
export const GET = meetingRoute(async ({ userId, params, url }) =>
    getMeeting(
        userId,
        params.id,
        url.searchParams.has("since")
            ? agendaSinceInput.parse(url.searchParams.get("since"))
            : undefined,
        true,
    ),
);
export const PATCH = meetingRoute(async ({ userId, params, request }) =>
    patchMeeting(
        userId,
        params.id,
        await request.json(),
        readEventOrigin(request.headers),
    ),
);
export const DELETE = meetingRoute(async ({ userId, params, request }) =>
    deleteMeeting(userId, params.id, readEventOrigin(request.headers)),
);
