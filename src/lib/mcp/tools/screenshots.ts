import { z } from "zod";
import { sameRecordingScreenshot } from "@/db/queries/recording-screenshot-reads";
import { userCuratesOrganizationNow } from "@/lib/authz/curator";
import { AppError } from "@/lib/errors";
import type { McpCaller } from "@/lib/mcp/caller";
import {
    findMcpScreenshot,
    formatMcpScreenshot,
    mcpScreenshotSchema,
} from "@/lib/mcp/data/screenshots";
import { readMcpSummaryScreenshot } from "@/lib/mcp/data/summaries";
import { McpToolError, notFound } from "@/lib/mcp/errors";
import { defineTool } from "@/lib/mcp/registry";
import { resolveRecording } from "@/lib/mcp/resolve";
import { MAX_SCREENSHOTS } from "@/lib/recording-sessions/screenshot-config";
import { readStoredScreenshot } from "@/lib/recording-sessions/screenshot-storage";
import { screenshotReferenceOrdinal } from "@/lib/recordings/screenshot-references";

export const getScreenshot = defineTool({
    name: "get_screenshot",
    anyOf: ["transcripts:read", "summaries:read"],
    title: "Get a meeting screenshot",
    description:
        "Fetch one attached screenshot of a visible recording, by screenshot id or the #screenshot-N token. With summaries:read alone, the current summary must reference the screenshot.",
    annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
    },
    image: true,
    input: {
        recording: z.string().min(1).max(200),
        screenshot: z.string().min(1).max(200),
    },
    output: {
        ...mcpScreenshotSchema.shape,
        recording_id: z.string(),
        mime_type: z.enum(["image/jpeg", "image/webp"]),
    },
    async run(context, args) {
        const { caller } = context;
        const recording = await resolveRecording(caller, args.recording).catch(
            (error: unknown) => {
                if (
                    error instanceof McpToolError &&
                    error.outcome === "not_found"
                )
                    throw notFound();
                throw error;
            },
        );
        const ordinal = screenshotReferenceOrdinal(args.screenshot);
        if (
            args.screenshot.startsWith("#") &&
            (ordinal === null || ordinal > MAX_SCREENSHOTS)
        )
            throw notFound();
        const identity =
            ordinal === null ? { id: args.screenshot } : { ordinal };
        const read = async (viewer: McpCaller) => {
            if (!viewer.roles.has("transcripts:read"))
                return readMcpSummaryScreenshot(viewer, recording, identity);
            const image = await findMcpScreenshot(viewer, recording, identity);
            return image
                ? { image, summaryId: null, summaryRevision: null }
                : null;
        };
        const current = await read(caller);
        if (!current || current.image.shot.ordinal === null) throw notFound();
        const { shot } = current.image;
        const timeout = AbortSignal.timeout(30_000);
        const signal = context.signal
            ? AbortSignal.any([context.signal, timeout])
            : timeout;
        signal.throwIfAborted();
        const image = await readStoredScreenshot(shot, signal).catch(
            (error: unknown) => {
                if (error instanceof AppError && error.statusCode === 404)
                    throw notFound();
                throw error;
            },
        );
        const live = await read(
            caller.kind === "user" && caller.isCurator
                ? {
                      ...caller,
                      isCurator: await userCuratesOrganizationNow(
                          caller.userId,
                      ),
                  }
                : caller,
        );
        if (
            !live ||
            !sameRecordingScreenshot(current.image, live.image) ||
            live.summaryId !== current.summaryId ||
            live.summaryRevision !== current.summaryRevision
        )
            throw notFound();
        signal.throwIfAborted();
        context.touched.push(recording.id, shot.id);
        context.image = {
            type: "image",
            data: image.toString("base64"),
            mimeType: shot.mimeType,
        };
        return {
            ...formatMcpScreenshot({
                ...shot,
                ordinal: current.image.shot.ordinal,
            }),
            recording_id: recording.id,
            mime_type: shot.mimeType,
        };
    },
});
