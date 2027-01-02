import { NextResponse } from "next/server";
import { db } from "@/db";
import { replaceInstallationKeys } from "@/db/queries/recorder-credentials";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { isInstallationId } from "@/lib/recorder/config";
import { gateRecordingSessionRequest } from "@/lib/recording-sessions/route-gate";

/**
 * Revoke the older keys of this user's confirmed installation and hand their
 * recordings, finished or not, to the new key.
 */
export const POST = apiHandler(async (request: Request) => {
    const gate = await gateRecordingSessionRequest(request);
    if (gate.response) return gate.response;
    const body = (await request.json().catch(() => null)) as Record<
        string,
        unknown
    > | null;
    const installationId = body?.installationId;
    if (!isInstallationId(installationId)) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Installation ID is required",
            400,
        );
    }
    const confirmed = await replaceInstallationKeys(
        db,
        { userId: gate.authn.user.id, apiKeyId: gate.authn.apiKeyId },
        installationId,
    );
    if (!confirmed) {
        throw new AppError(
            ErrorCode.FORBIDDEN,
            "Installation does not match this recorder key",
            403,
        );
    }
    return NextResponse.json({ success: true });
});
