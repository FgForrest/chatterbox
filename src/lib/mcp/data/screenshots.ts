import { and, eq, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { db } from "@/db";
import {
    findRecordingScreenshot,
    listRecordingScreenshots,
} from "@/db/queries/recording-screenshot-reads";
import { recordings } from "@/db/schema";
import type { RecordingScreenshot } from "@/lib/recordings/screenshot-metadata";
import type { McpCaller } from "../caller";
import { mcpRecordingCondition } from "../scope";

type Recording = { id: string; ownerUserId: string };

export function mcpScreenshotScope(
    caller: McpCaller,
    recording: Recording,
): SQL {
    return and(
        mcpRecordingCondition(caller),
        eq(recordings.id, recording.id),
        eq(recordings.userId, recording.ownerUserId),
    ) as SQL;
}

export function listMcpScreenshots(
    executor: Pick<typeof db, "select">,
    caller: McpCaller,
    recording: Recording,
) {
    return listRecordingScreenshots(
        executor,
        mcpScreenshotScope(caller, recording),
    );
}

export function findMcpScreenshot(
    caller: McpCaller,
    recording: Recording,
    identity: { id: string } | { ordinal: number },
    executor?: Pick<typeof db, "select">,
) {
    return findRecordingScreenshot(
        mcpScreenshotScope(caller, recording),
        identity,
        executor,
    );
}

export const mcpScreenshotSchema = z.object({
    id: z.string(),
    number: z.number().int().positive(),
    at_ms: z.number().int().nonnegative(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
});

export function formatMcpScreenshot(shot: RecordingScreenshot) {
    return {
        id: shot.id,
        number: shot.ordinal,
        at_ms: shot.offsetMs,
        width: shot.width,
        height: shot.height,
    };
}
