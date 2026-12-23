import { readEventOrigin } from "@/lib/events/origin";
import { detachAgenda } from "@/lib/meetings/attachment";
import { meetingRoute } from "@/lib/meetings/route";
export const POST = meetingRoute(async ({ userId, params, request }) =>
    detachAgenda(userId, params.id, readEventOrigin(request.headers)),
);
