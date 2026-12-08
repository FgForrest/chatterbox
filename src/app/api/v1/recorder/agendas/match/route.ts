import { after, NextResponse } from "next/server";
import { z } from "zod";
import { lookupHash } from "@/lib/knowledge/lookup-hash";
import { enforceAgendaRoomRateLimit } from "@/lib/meetings/room-rate-limit";
import { matchRecorderRoom } from "@/lib/meetings/rooms";
import { meetingDate, meetingRoute } from "@/lib/meetings/route";

const match = meetingRoute(async ({ userId, email, url, request }) => {
    const room = url.searchParams.get("room") ?? undefined;
    if (room !== undefined)
        await enforceAgendaRoomRateLimit("match", userId, request);
    const meetCode = z
        .string()
        .max(64)
        .optional()
        .parse(url.searchParams.get("meetCode") ?? undefined);
    const result = await matchRecorderRoom(
        userId,
        meetingDate(url.searchParams.get("at"), new Date()),
        { room, meetCode, emailHash: email ? lookupHash(email) : undefined },
        (refresh) => after(refresh),
    );
    return NextResponse.json(
        room === undefined ? result : { ...result, matchedBy: "room", room },
    );
}, true);

export const GET: typeof match = async (...args) => {
    const response = await match(...args);
    response.headers.set("Cache-Control", "no-store");
    return response;
};
