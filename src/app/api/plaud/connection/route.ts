import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { plaudConnections, plaudDevices } from "@/db/schema";
import { requireApiSession } from "@/lib/auth-server";
import { apiHandler } from "@/lib/errors";
import { parsePlaudConnectMethod } from "@/lib/plaud/connect-method";
import { serverKeyFromApiBase } from "@/lib/plaud/servers";
import { getPlaudTokenExpiries } from "@/lib/plaud/stored-expiries";
import { syncFailureKind } from "@/lib/plaud/sync-status";

export const GET = apiHandler(async (request: Request) => {
    const session = await requireApiSession(request);

    const [connection] = await db
        .select()
        .from(plaudConnections)
        .where(eq(plaudConnections.userId, session.user.id))
        .limit(1);

    if (!connection) {
        return NextResponse.json({ connected: false });
    }

    const server = serverKeyFromApiBase(connection.apiBase);
    const expiries = getPlaudTokenExpiries(connection);
    const needsReconnect = connection.invalidatedAt != null;
    const autoRenews =
        connection.refreshToken != null &&
        !needsReconnect &&
        (expiries.sessionExpiresAt == null ||
            expiries.sessionExpiresAt.getTime() > Date.now());

    return NextResponse.json({
        connected: true,
        server,
        plaudEmail: connection.plaudEmail ?? null,
        connectMethod: parsePlaudConnectMethod(connection.connectMethod),
        needsReconnect,
        ...expiries,
        autoRenews,
        lastSync: connection.lastSync,
        lastSyncFailedRecordings: connection.lastSyncFailedRecordings,
        lastSyncError: connection.lastSyncErrorCode
            ? {
                  kind: syncFailureKind(connection.lastSyncErrorCode),
                  at: connection.lastSyncErrorAt,
              }
            : null,
        createdAt: connection.createdAt,
        updatedAt: connection.updatedAt,
        // Include the raw URL so the UI can populate the custom field
        ...(server === "custom" && { apiBase: connection.apiBase }),
    });
});

/**
 * DELETE /api/plaud/connection
 *
 * Disconnects the current Plaud account for this user by deleting the
 * stored connection and its associated device rows. Synced recordings are
 * preserved — they remain in the user's Riffado library.
 */
export const DELETE = apiHandler(async (request: Request) => {
    const session = await requireApiSession(request);

    await db
        .delete(plaudDevices)
        .where(eq(plaudDevices.userId, session.user.id));

    await db
        .delete(plaudConnections)
        .where(eq(plaudConnections.userId, session.user.id));

    return NextResponse.json({ success: true });
});
