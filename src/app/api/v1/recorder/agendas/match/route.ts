import { after } from "next/server";
import { z } from "zod";
import { matchRecorderRoom } from "@/lib/meetings/rooms";
import { meetingDate, meetingRoute } from "@/lib/meetings/route";
export const GET = meetingRoute(async ({ userId, url }) => {
    const room = url.searchParams.get("room") ?? undefined;
    const meetCode = z
        .string()
        .max(64)
        .optional()
        .parse(url.searchParams.get("meetCode") ?? undefined);
    return matchRecorderRoom(
        userId,
        meetingDate(url.searchParams.get("at"), new Date()),
        { room, meetCode },
        (refresh) => after(refresh),
    );
}, true);
