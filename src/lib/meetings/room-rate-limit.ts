import {
    assertRateLimitAllowed,
    consumeRateLimitBucket,
    getClientIp,
} from "@/lib/rate-limit";

/** Limit agenda room traffic across recorder keys and known client IPs. */
export async function enforceAgendaRoomRateLimit(
    scope: "match" | "presence",
    userId: string,
    request: Request,
) {
    const prefix = `recorder-agendas:${scope}`;
    const ip = getClientIp(request);
    const windowMs = 60_000;
    const limits = await Promise.all([
        consumeRateLimitBucket(`${prefix}:user:${userId}`, {
            limit: 48,
            windowMs,
        }),
        ...(ip === "unknown"
            ? []
            : [
                  consumeRateLimitBucket(`${prefix}:ip:${ip}`, {
                      limit: 480,
                      windowMs,
                  }),
              ]),
    ]);
    for (const limit of limits) assertRateLimitAllowed(limit);
}
