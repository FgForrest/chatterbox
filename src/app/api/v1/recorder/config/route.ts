import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { claimInstallation } from "@/db/queries/recorder-credentials";
import { apiHandler, describeErrorForLog } from "@/lib/errors";
import { isOrgScopeVisible } from "@/lib/org/config";
import {
    getRecorderServerConfig,
    serializeRecorderServerConfig,
} from "@/lib/recorder/config";
import { getOrCreateRecorderOfflineKey } from "@/lib/recording-sessions/offline-key";
import { gateRecordingSessionRequest } from "@/lib/recording-sessions/route-gate";
import {
    RECORDING_SCREENSHOTS_ENABLED,
    SCREENSHOT_LIMITS,
} from "@/lib/recording-sessions/screenshot-config";

/**
 * `GET /api/v1/recorder/config` — server defaults for the Meeting Recorder.
 *
 * Fetched by a paired extension at pairing time and then daily. Carries the
 * platforms that default to automatic recording, the auto-stop quiet period,
 * the notice text, and whether users may override those defaults. Requires
 * the recorder key (`recordings:write`).
 *
 * Also carries the opaque `account.id` the extension binds offline buffers
 * to, the user's `offlineKey` public descriptor, and the `features` flags the
 * extension gates newer calls on (`roomRecorders` only in self-host
 * Organization mode).
 *
 * A key that replaced an older one of the same installation takes over its
 * recordings here, because the extension resumes them right after this call,
 * before it confirms the pairing.
 */
const config = apiHandler(async (request: Request) => {
    const gate = await gateRecordingSessionRequest(request);
    if (gate.response) return gate.response;
    const userId = gate.authn.user.id;
    await claimInstallation(db, {
        userId,
        apiKeyId: gate.authn.apiKeyId,
    }).catch((error) => {
        console.warn(
            "[recorder] Could not take over the recordings of an older key:",
            describeErrorForLog(error),
        );
    });
    const offlineKey = await getOrCreateRecorderOfflineKey(userId).catch(() => {
        console.warn(
            "[recorder] Could not provision the offline recording key",
        );
        return null;
    });

    return NextResponse.json({
        ...serializeRecorderServerConfig(getRecorderServerConfig()),
        account: {
            id: createHash("sha256")
                .update(`chatterbox-recorder-account-v1\0${userId}`)
                .digest("base64url"),
        },
        ...(offlineKey ? { offlineKey } : {}),
        ...(RECORDING_SCREENSHOTS_ENABLED ? { limits: SCREENSHOT_LIMITS } : {}),
        features: {
            ...(RECORDING_SCREENSHOTS_ENABLED ? { screenshots: 1 } : {}),
            agendas: true,
            nextMeeting: true,
            agendaLive: true,
            agendaText: 1,
            sessionAgenda: true,
            agendaRooms: 1,
            agendaRoomIds: 1,
            ...(offlineKey ? { offlineRecording: 1 } : {}),
            ...(isOrgScopeVisible() ? { roomRecorders: 1 } : {}),
        },
    });
});

export const GET: typeof config = async (...args) => {
    const response = await config(...args);
    response.headers.set("Cache-Control", "no-store");
    return response;
};
