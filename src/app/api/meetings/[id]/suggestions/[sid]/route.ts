import { z } from "zod";
import { MAX_BLOCK_POINTS } from "@/lib/meetings/block-draft";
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
                /** Also move the existing points the draft put under the block. */
                arrange: z.boolean().optional(),
                pointIds: z
                    .array(z.string().min(1).max(255))
                    .max(MAX_BLOCK_POINTS)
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
            { lineKeys: change.lineKeys, pointIds: change.pointIds },
            { arrange: change.arrange },
        );
        return { agenda: await getMeeting(userId, params.id, undefined, true) };
    }
    await decideSuggestion(userId, params.id, params.sid, change.state, {
        arrange: change.state === "added" && change.arrange,
    });
});
