import { and, eq } from "drizzle-orm";
import type { db } from "@/db";
import { apiKeys, users } from "@/db/schema";
import {
    isApiKeyActive,
    normalizeApiKeyScopes,
    requireApiScope,
} from "@/lib/auth-request";
import { AppError, ErrorCode } from "@/lib/errors";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type RecorderCredential = { userId: string; apiKeyId: string };

/** Lock the owner and original credential before locking capture or agenda rows. */
export async function lockRecorderCredential(
    tx: Tx,
    { userId, apiKeyId }: RecorderCredential,
    purpose: "upload" | "complete" | "finalize",
) {
    const [user] = await tx
        .select({ suspendedAt: users.suspendedAt, role: users.role })
        .from(users)
        .where(eq(users.id, userId))
        .for(purpose === "upload" ? "share" : "key share");
    const [key] = user
        ? await tx
              .select({
                  expiresAt: apiKeys.expiresAt,
                  revokedAt: apiKeys.revokedAt,
                  scopes: apiKeys.scopes,
              })
              .from(apiKeys)
              .where(and(eq(apiKeys.id, apiKeyId), eq(apiKeys.userId, userId)))
              .for(purpose === "finalize" ? "key share" : "share")
        : [];
    if (!user || !key || (purpose !== "finalize" && !isApiKeyActive(key))) {
        throw new AppError(ErrorCode.UNAUTHORIZED, "Unauthorized", 401);
    }
    if (purpose === "finalize") return;
    if (user.suspendedAt)
        throw new AppError(
            ErrorCode.ACCOUNT_SUSPENDED,
            "Account suspended",
            403,
        );
    if (user.role === "org")
        throw new AppError(
            ErrorCode.FORBIDDEN,
            "A recorder user account is required",
            403,
        );
    requireApiScope(
        {
            user: { id: userId },
            via: "api-key",
            apiKeyId,
            scopes: normalizeApiKeyScopes(key.scopes),
        },
        "recordings:write",
    );
}
