import { z } from "zod";
import { meetingRoute } from "@/lib/meetings/route";
import {
    acceptBlockSuggestion,
    decideSuggestion,
    getMeeting,
} from "@/lib/meetings/service";
export const PATCH = meetingRoute(async ({ userId, params, request }) => {
    const change = z
        .discriminatedUnion("state", [
            z.object({
                state: z.literal("added"),
                lineKeys: z
                    .array(z.string().min(1).max(255))
                    .max(100)
                    .optional(),
            }),
            z.object({ state: z.literal("dismissed") }),
        ])
        .parse(await request.json().catch(() => null));
    if (change.state === "added" && change.lineKeys !== undefined) {
        await acceptBlockSuggestion(
            userId,
            params.id,
            params.sid,
            change.lineKeys,
        );
        return { agenda: await getMeeting(userId, params.id, undefined, true) };
    }
    await decideSuggestion(userId, params.id, params.sid, change.state);
});
