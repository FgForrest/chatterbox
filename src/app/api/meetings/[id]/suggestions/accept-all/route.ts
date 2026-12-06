import { z } from "zod";
import { meetingRoute } from "@/lib/meetings/route";
import { acceptAllBlockSuggestions, getMeeting } from "@/lib/meetings/service";

const id = z.string().min(1).max(255);
const bodySchema = z.strictObject({
    blocks: z
        .array(z.strictObject({ id, lineKeys: z.array(id).max(100) }))
        .max(100)
        .refine(
            (blocks) =>
                new Set(blocks.map((block) => block.id)).size === blocks.length,
        ),
});

export const POST = meetingRoute(async ({ userId, params, request }) => {
    const text = await request.text();
    let input: unknown;
    if (text) {
        try {
            input = JSON.parse(text);
        } catch {
            input = null;
        }
    }
    const body = bodySchema.optional().parse(input);
    await acceptAllBlockSuggestions(userId, params.id, body?.blocks);
    return { agenda: await getMeeting(userId, params.id, undefined, true) };
});
