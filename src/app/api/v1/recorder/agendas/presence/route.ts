import { z } from "zod";
import { removeRecorderPresence } from "@/db/queries/recorder-rooms";
import { AppError, ErrorCode } from "@/lib/errors";
import { parseRecorderRoom } from "@/lib/meetings/room-code";
import { recorderRoomKeyFor } from "@/lib/meetings/room-key";
import { enforceAgendaRoomRateLimit } from "@/lib/meetings/room-rate-limit";
import { recorderPanelPresence } from "@/lib/meetings/rooms";
import { meetingRoute } from "@/lib/meetings/route";

const input = z.object({
    meetCode: z.string().max(64).optional(),
    room: z.string().optional(),
    agendaId: z.string().min(1).max(255).nullable().default(null),
});

function presenceRoomKey(body: z.infer<typeof input>) {
    const key = recorderRoomKeyFor(parseRecorderRoom(body.room, body.meetCode));
    if (!key)
        throw new AppError(ErrorCode.INVALID_INPUT, "Invalid room code", 400);
    return key;
}

async function presenceBody(userId: string, request: Request) {
    const body = input.parse(await request.json());
    if (body.room !== undefined)
        await enforceAgendaRoomRateLimit("presence", userId, request);
    return body;
}

export const POST = meetingRoute(async ({ userId, request }) => {
    const body = await presenceBody(userId, request);
    return recorderPanelPresence(userId, presenceRoomKey(body), body.agendaId);
}, true);

export const DELETE = meetingRoute(async ({ userId, request }) => {
    const body = await presenceBody(userId, request);
    await removeRecorderPresence(userId, presenceRoomKey(body));
}, true);
