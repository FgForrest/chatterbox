import { eq } from "drizzle-orm";
import { cache } from "react";
import { db } from "@/db";
import { plaudConnections } from "@/db/schema";
import {
    type PlaudPreviousSignIn,
    parsePlaudConnectMethod,
} from "@/lib/plaud/connect-method";
import { serverKeyFromApiBase } from "@/lib/plaud/servers";
import { getPlaudTokenExpiries } from "@/lib/plaud/stored-expiries";

/** Plaud connection status shared by layout onboarding and the dashboard per request. */
export const getPlaudConnection = cache(async (userId: string) => {
    const [row] = await db
        .select({
            invalidatedAt: plaudConnections.invalidatedAt,
            bearerToken: plaudConnections.bearerToken,
            refreshToken: plaudConnections.refreshToken,
            accessExpiresAt: plaudConnections.accessExpiresAt,
            sessionExpiresAt: plaudConnections.sessionExpiresAt,
            updatedAt: plaudConnections.updatedAt,
            plaudEmail: plaudConnections.plaudEmail,
            connectMethod: plaudConnections.connectMethod,
            apiBase: plaudConnections.apiBase,
        })
        .from(plaudConnections)
        .where(eq(plaudConnections.userId, userId))
        .limit(1);
    if (!row) return null;
    const server = serverKeyFromApiBase(row.apiBase);
    const previousSignIn: PlaudPreviousSignIn = {
        method: parsePlaudConnectMethod(row.connectMethod),
        email: row.plaudEmail,
        server,
        ...(server === "custom" && { apiBase: row.apiBase }),
    };
    return {
        invalidatedAt: row.invalidatedAt,
        sessionExpiresAt: getPlaudTokenExpiries(row).sessionExpiresAt,
        updatedAt: row.updatedAt,
        previousSignIn,
    };
});
