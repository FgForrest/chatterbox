import { NextResponse } from "next/server";
import { AppError, ErrorCode } from "@/lib/errors";
import { gateRecordingSessionRequest } from "@/lib/recording-sessions/route-gate";
import { RECORDING_SCREENSHOTS_ENABLED } from "@/lib/recording-sessions/screenshot-config";
import { uploadRecordingScreenshot } from "@/lib/recording-sessions/screenshot-upload";
import { recorderStreamingHandler } from "@/lib/recording-sessions/streaming-route";

type Context = { params: Promise<{ id: string; shotId: string }> };

export const PUT = recorderStreamingHandler<Context>(
    async (request, context) => {
        const gate = await gateRecordingSessionRequest(request);
        if (gate.response) return gate.response;
        if (!RECORDING_SCREENSHOTS_ENABLED) {
            throw new AppError(
                ErrorCode.SCREENSHOTS_DISABLED,
                "Screenshot uploads are disabled",
                404,
            );
        }
        const { id, shotId } = await (context as Context).params;
        const status = await uploadRecordingScreenshot(request, {
            userId: gate.authn.user.id,
            apiKeyId: gate.authn.apiKeyId,
            sessionId: id,
            shotId,
        });
        return NextResponse.json({ id: shotId }, { status });
    },
);
