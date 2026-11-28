import {
    assertRateLimitAllowed,
    consumeRateLimitBucket,
    getClientIp,
} from "@/lib/rate-limit";

export const AGENDA_ROOM_ACCOUNT_LIMITS = { match: 120, presence: 64 };

/**
 * Limit canonical agenda room traffic across recorder keys and known client IPs.
 * Requests without `room` (released `meetCode` and time-only clients) keep the general API limits.
 */
export async function enforceAgendaRoomRateLimit(
    scope: "match" | "presence",
    userId: string,
    request: Request,
) {
    const prefix = `recorder-agendas:${scope}`;
    const ip = getClientIp(request);
    const windowMs = 60_000;
    const limit = AGENDA_ROOM_ACCOUNT_LIMITS[scope];
    const limits = await Promise.all([
        consumeRateLimitBucket(`${prefix}:user:${userId}`, {
            limit,
            windowMs,
        }),
        ...(ip === "unknown"
            ? []
            : [
                  consumeRateLimitBucket(`${prefix}:ip:${ip}`, {
                      limit: limit * 10,
                      windowMs,
                  }),
              ]),
    ]);
    for (const limit of limits) assertRateLimitAllowed(limit);
}
