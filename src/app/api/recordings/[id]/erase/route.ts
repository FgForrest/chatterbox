import { NextResponse } from "next/server";
import { z } from "zod";
import { requireApiSession } from "@/lib/auth-server";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { readEventOrigin } from "@/lib/events/origin";
import { refreshExistingRecordingSidecars } from "@/lib/export/document-sidecars";
import {
    eraseLearnResults,
    eraseLocalArtifact,
    eraseMailSummary,
    movePlaudRecordingToTrash,
    restoreAudioFromPlaud,
} from "@/lib/recordings/erase";
import { requireRecordingView } from "@/lib/sharing/access";
import { notifyItemChanged } from "@/lib/sharing/notify";

type IdContext = { params: Promise<{ id: string }> };

const requestSchema = z.object({
    scope: z.enum([
        "audio",
        "transcript",
        "screenshots",
        "summary",
        "learn",
        "plaud",
        "restore-audio",
    ]),
    /**
     * The owner agreed that erasing a shared recording takes it out of the
     * Organization first; without it that erase is refused (409).
     */
    withdraw: z.boolean().optional(),
});

export const POST = apiHandler<IdContext>(async (request, context) => {
    const session = await requireApiSession(request);
    const { id } = await (context as IdContext).params;
    const parsed = requestSchema.safeParse(
        await request.json().catch(() => null),
    );
    if (!parsed.success) {
        throw new AppError(ErrorCode.INVALID_INPUT, "Invalid erase scope", 400);
    }

    const access = await requireRecordingView(session.user.id, id, "private", {
        kinds: ["audio", "mail"],
    });
    const options = { withdraw: parsed.data.withdraw === true };

    if (parsed.data.scope === "plaud") {
        await movePlaudRecordingToTrash(session.user.id, id);
    } else if (parsed.data.scope === "restore-audio") {
        await restoreAudioFromPlaud(session.user.id, id);
    } else if (parsed.data.scope === "learn") {
        await eraseLearnResults(session.user.id, id, options);
    } else if (parsed.data.scope === "summary" && access.kind === "mail") {
        await eraseMailSummary(session.user.id, id, options);
    } else {
        await eraseLocalArtifact(session.user.id, id, parsed.data.scope, {
            ...options,
        });
    }

    await refreshExistingRecordingSidecars(session.user.id, id);
    await notifyItemChanged(id, readEventOrigin(request.headers));
    return NextResponse.json({ success: true, scope: parsed.data.scope });
});
