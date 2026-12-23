import { readEventOrigin } from "@/lib/events/origin";
import { lookupHash } from "@/lib/knowledge/lookup-hash";
import { meetingRoute } from "@/lib/meetings/route";
import { listMeetings, prepareMeeting } from "@/lib/meetings/service";
export const GET = meetingRoute(async ({ userId, email, url }) => ({
    meetings: await listMeetings(userId, {
        emailHash: email ? lookupHash(email) : undefined,
        folderId: url.searchParams.get("folderId") ?? undefined,
        includePast: true,
    }),
}));
export const POST = meetingRoute(async ({ userId, request }) =>
    prepareMeeting(
        userId,
        await request.json(),
        readEventOrigin(request.headers),
    ),
);
