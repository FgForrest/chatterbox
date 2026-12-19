import { NextResponse } from "next/server";
import { z } from "zod";
import { setDefaultTranscriptionProvider } from "@/lib/ai/set-default-transcription";
import { requireApiSession } from "@/lib/auth-server";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { validateDefaultProviderSelection } from "@/lib/profiles/providers";

const bodySchema = z.object({
    providerId: z.string().min(1),
});

export const PUT = apiHandler(async (request: Request) => {
    const session = await requireApiSession(request);

    const raw = await request.json().catch(() => null);
    const parsed = bodySchema.safeParse(raw);
    if (!parsed.success) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Invalid request body",
            400,
            { issues: parsed.error.flatten() },
        );
    }

    const { providerId } = parsed.data;

    await validateDefaultProviderSelection({
        actorUserId: session.user.id,
        role: "transcription",
        providerId,
    });
    await setDefaultTranscriptionProvider(session.user.id, providerId);

    return NextResponse.json({ success: true });
});

export const DELETE = apiHandler(async (request: Request) => {
    const session = await requireApiSession(request);
    await setDefaultTranscriptionProvider(session.user.id, null);
    return NextResponse.json({ success: true });
});
