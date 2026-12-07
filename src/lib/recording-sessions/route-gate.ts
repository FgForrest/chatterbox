import type { NextResponse } from "next/server";
import {
    type AuthenticatedRequest,
    authenticateRequest,
    requireApiScope,
} from "@/lib/auth-request";
import { isHostedLockedOut } from "@/lib/entitlements";
import { AppError, ErrorCode } from "@/lib/errors";
import { assertNotOrgAccount } from "@/lib/org/config";
import {
    enforceV1AuthenticatedRateLimit,
    enforceV1IpRateLimit,
} from "@/lib/v1/rate-limit";

export type RecordingSessionGate =
    | { response: NextResponse; authn?: undefined }
    | {
          response?: undefined;
          authn: AuthenticatedRequest & { via: "api-key"; apiKeyId: string };
      };

/**
 * The checks every recording-session route runs before touching data:
 * rate limits, authentication, the write scope, and the hosted lockout.
 *
 * Rate-limit helpers hand back a ready response rather than throwing, so
 * this returns either a response to send or the authenticated principal.
 */
export async function gateRecordingSessionRequest(
    request: Request,
    { rateLimit = true } = {},
): Promise<RecordingSessionGate> {
    const ipLimitResponse = rateLimit
        ? await enforceV1IpRateLimit(request)
        : null;
    if (ipLimitResponse) return { response: ipLimitResponse };

    const authn = await authenticateRequest(request, {
        includeUserEmail: true,
    });
    if (!authn) {
        throw new AppError(ErrorCode.UNAUTHORIZED, "Unauthorized", 401);
    }

    const authLimitResponse = rateLimit
        ? await enforceV1AuthenticatedRateLimit(authn)
        : null;
    if (authLimitResponse) return { response: authLimitResponse };

    requireApiScope(authn, "recordings:write");
    const pathname = new URL(request.url).pathname;
    const sessionId = pathname.match(
        /^\/api\/v1\/recording-sessions\/([^/]+)(?:\/|$)/,
    )?.[1];
    await assertNotOrgAccount(authn.user.id, {
        surface: `${request.method} ${pathname}`,
        ...(sessionId ? { sessionId } : {}),
    });
    if (authn.via !== "api-key" || !authn.apiKeyId) {
        throw new AppError(
            ErrorCode.FORBIDDEN,
            "A recorder API key is required",
            403,
        );
    }

    if (await isHostedLockedOut(authn.user.id)) {
        throw new AppError(
            ErrorCode.ACCOUNT_LOCKED,
            "Your hosted plan has lapsed. Subscribe to resume uploads, or export your data.",
            403,
        );
    }

    return {
        authn: { ...authn, via: "api-key", apiKeyId: authn.apiKeyId },
    };
}
