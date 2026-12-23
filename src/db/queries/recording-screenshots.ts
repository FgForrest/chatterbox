import { and, asc, eq, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/db";
import {
    chatterItems,
    recordingCaptureKeys,
    recordingScreenshots,
    recordingSessions,
    recordings,
    storageDeletions,
    users,
} from "@/db/schema";
import { decrypt } from "@/lib/encryption";
import { AppError, ErrorCode } from "@/lib/errors";
import { CAPTURE_KEY_RETENTION_MS } from "@/lib/recording-sessions/constants";
import {
    MAX_OWNER_SCREENSHOT_BYTES,
    MAX_SCREENSHOTS,
    MAX_SESSION_SCREENSHOT_BYTES,
    SCREENSHOT_RESERVATION_MS,
    SCREENSHOT_UPLOAD_TIMEOUT_MS,
} from "@/lib/recording-sessions/screenshot-config";
import {
    type ScreenshotMetadata,
    screenshotManifestDigest,
} from "@/lib/recording-sessions/screenshot-crypto";
import {
    type RecordingAccess,
    recordingReadCondition,
} from "@/lib/sharing/access";
import {
    lockRecorderCredential,
    type RecorderCredential,
} from "./recorder-credentials";
import {
    findRecordingScreenshot,
    liveScreenshotRecordingItem,
} from "./recording-screenshot-reads";
import { publishScreenshotChangeInTx } from "./screenshot-events";
import { queueStorageDeletionInTx } from "./storage-deletions";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Screenshot = typeof recordingScreenshots.$inferSelect;
type Session = typeof recordingSessions.$inferSelect;

type Upload = RecorderCredential & {
    sessionId: string;
    captureKeyId: string;
    clientRecordingId: string;
    captureKey: Buffer;
};
type Reservation = ScreenshotMetadata &
    Pick<Screenshot, "byteSize" | "contentDigest" | "height" | "width">;

function forSession(userId: string, sessionId: string) {
    return and(
        eq(recordingScreenshots.userId, userId),
        eq(recordingScreenshots.sessionId, sessionId),
    );
}

function forShot(shot: Pick<Screenshot, "userId" | "id">) {
    return and(
        eq(recordingScreenshots.userId, shot.userId),
        eq(recordingScreenshots.id, shot.id),
    );
}

function guard(shot: Pick<Screenshot, "userId" | "storageKey">) {
    return and(
        eq(storageDeletions.ownerId, shot.userId),
        eq(storageDeletions.storageKey, shot.storageKey),
    );
}

export function screenshotWindowClosed() {
    return new AppError(
        ErrorCode.CONFLICT,
        "The recording session is no longer open for screenshots",
        409,
    );
}

export function screenshotCaptureExpired() {
    return new AppError(
        ErrorCode.CONFLICT,
        "Capture key has expired or been retired",
        410,
    );
}

async function lockUpload(
    tx: Tx,
    input: Upload,
    mode: "reserve" | "dispatch" | "promote",
) {
    await lockRecorderCredential(tx, input, "upload");
    if (mode === "reserve") {
        await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${`screenshot-quota:${input.userId}`}, 0))`,
        );
    }
    const [session] = await tx
        .select()
        .from(recordingSessions)
        .where(
            and(
                eq(recordingSessions.id, input.sessionId),
                eq(recordingSessions.userId, input.userId),
            ),
        )
        .for("update");
    if (!session)
        throw new AppError(
            ErrorCode.NOT_FOUND,
            "Recording session not found",
            404,
        );
    if (session.apiKeyId !== input.apiKeyId)
        throw new AppError(ErrorCode.FORBIDDEN, "Recorder key mismatch", 403);
    if (session.status !== "open") throw screenshotWindowClosed();
    if (
        session.captureKeyId !== input.captureKeyId ||
        session.clientRecordingId !== input.clientRecordingId
    ) {
        throw screenshotCaptureExpired();
    }
    const [capture] = await tx
        .select({
            encryptedKey: recordingCaptureKeys.encryptedKey,
            expiresAt: recordingCaptureKeys.expiresAt,
        })
        .from(recordingCaptureKeys)
        .where(
            and(
                eq(recordingCaptureKeys.id, input.captureKeyId),
                eq(recordingCaptureKeys.userId, input.userId),
                eq(recordingCaptureKeys.apiKeyId, input.apiKeyId),
                eq(recordingCaptureKeys.activeSessionId, input.sessionId),
                eq(recordingCaptureKeys.status, "active"),
            ),
        )
        .for(mode === "promote" ? "update" : "share");
    if (
        !capture?.encryptedKey ||
        capture.expiresAt <= new Date() ||
        !Buffer.from(decrypt(capture.encryptedKey), "base64").equals(
            input.captureKey,
        )
    ) {
        throw screenshotCaptureExpired();
    }
}

async function removeShots(tx: Tx, shots: Screenshot[], reason: string) {
    for (const shot of shots) {
        await queueStorageDeletionInTx(tx, {
            ownerId: shot.userId,
            storageKey: shot.storageKey,
            reason,
            ...(shot.state === "uploading" ? {} : { outcome: "settled" }),
        });
    }
    if (!shots.length) return;
    await tx.delete(recordingScreenshots).where(
        and(
            eq(recordingScreenshots.userId, shots[0].userId),
            inArray(
                recordingScreenshots.id,
                shots.map(({ id }) => id),
            ),
        ),
    );
}

async function sessionShots(tx: Tx, userId: string, sessionId: string) {
    return tx
        .select()
        .from(recordingScreenshots)
        .where(forSession(userId, sessionId))
        .orderBy(asc(recordingScreenshots.id))
        .for("update");
}

/** Release all screenshot reservations from an owned, locked session. */
export async function releaseSessionScreenshotsInTx(
    tx: Tx,
    userId: string,
    sessionId: string,
    reason: string,
) {
    const shots = await sessionShots(tx, userId, sessionId);
    await removeShots(tx, shots, reason);
    return shots.length;
}

/** Fence a screenshot mutation against account deletion before taking parent locks. */
export async function lockScreenshotOwner(
    tx: Tx,
    userId: string,
    skipLocked = false,
) {
    const [owner] = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, userId))
        .for("key share", skipLocked ? { skipLocked: true } : undefined);
    return owner !== undefined;
}

function attachedTo(userId: string, recordingId: string) {
    return and(
        eq(recordingScreenshots.userId, userId),
        eq(recordingScreenshots.recordingId, recordingId),
        eq(recordingScreenshots.state, "attached"),
    );
}

function lockAttachedShots(tx: Tx, userId: string, recordingId: string) {
    return tx
        .select()
        .from(recordingScreenshots)
        .where(attachedTo(userId, recordingId))
        .orderBy(asc(recordingScreenshots.id))
        .for("update");
}

/** Release all screenshots from an owned, locked recording. */
export async function releaseRecordingScreenshotsInTx(
    tx: Tx,
    userId: string,
    recordingId: string,
    reason: string,
    recordingDeleted = false,
): Promise<number> {
    const rows = await lockAttachedShots(tx, userId, recordingId);
    await removeShots(tx, rows, reason);
    if (rows.length)
        await publishScreenshotChangeInTx(
            tx,
            userId,
            recordingId,
            recordingDeleted,
        );
    return rows.length;
}

/** Apply a cut to the screenshots of an owned, locked recording. */
export async function cutRecordingScreenshotsInTx(
    tx: Tx,
    input: {
        userId: string;
        recordingId: string;
        startMs: number;
        endMs: number;
        durationMs: number;
    },
): Promise<void> {
    const { userId, recordingId, startMs, endMs, durationMs } = input;
    const rows = await lockAttachedShots(tx, userId, recordingId);
    if (!rows.length) return;
    await removeShots(
        tx,
        rows.filter(
            ({ offsetMs }) =>
                offsetMs < startMs ||
                offsetMs >= endMs ||
                offsetMs - startMs >= durationMs,
        ),
        "recording-cut",
    );
    if (startMs > 0) {
        await tx
            .update(recordingScreenshots)
            .set({
                offsetMs: sql`${recordingScreenshots.offsetMs} - ${startMs}`,
            })
            .where(attachedTo(userId, recordingId));
    }
    await publishScreenshotChangeInTx(tx, userId, recordingId);
}

export async function reserveScreenshot(input: Upload, image: Reservation) {
    return db.transaction(async (tx) => {
        await lockUpload(tx, input, "reserve");
        const [existing] = await tx
            .select()
            .from(recordingScreenshots)
            .where(
                and(
                    forSession(input.userId, input.sessionId),
                    eq(recordingScreenshots.clientShotId, image.clientShotId),
                ),
            )
            .for("update");
        const now = new Date();
        if (existing) {
            if (
                existing.offsetMs !== image.offsetMs ||
                existing.capturedAt.getTime() !== image.capturedAt.getTime() ||
                existing.mimeType !== image.mimeType ||
                existing.contentDigest !== image.contentDigest
            ) {
                throw new AppError(
                    ErrorCode.CONFLICT,
                    "Screenshot ID is already bound to different content",
                    409,
                );
            }
            if (existing.state === "staged")
                return { duplicate: true as const };
            if (existing.state !== "uploading") throw screenshotWindowClosed();
            if (
                now.getTime() - existing.createdAt.getTime() <
                SCREENSHOT_RESERVATION_MS
            ) {
                throw new AppError(
                    ErrorCode.SERVICE_UNAVAILABLE,
                    "Screenshot upload is in progress",
                    503,
                    undefined,
                    { "Retry-After": "2" },
                );
            }
            await removeShots(tx, [existing], "upload-expired");
        }
        const sameSession = sql`filter (where ${recordingScreenshots.sessionId} = ${input.sessionId})`;
        const [usage] = await tx
            .select({
                sessionCount: sql<number>`count(*) ${sameSession}`.mapWith(
                    Number,
                ),
                sessionBytes:
                    sql<number>`coalesce(sum(${recordingScreenshots.byteSize}) ${sameSession}, 0)`.mapWith(
                        Number,
                    ),
                ownerBytes:
                    sql<number>`coalesce(sum(${recordingScreenshots.byteSize}), 0)`.mapWith(
                        Number,
                    ),
            })
            .from(recordingScreenshots)
            .where(
                and(
                    eq(recordingScreenshots.userId, input.userId),
                    ne(recordingScreenshots.state, "attached"),
                ),
            );
        if (
            usage.sessionCount >= MAX_SCREENSHOTS ||
            usage.sessionBytes + image.byteSize >
                MAX_SESSION_SCREENSHOT_BYTES ||
            usage.ownerBytes + image.byteSize > MAX_OWNER_SCREENSHOT_BYTES
        ) {
            throw new AppError(
                ErrorCode.FILE_TOO_LARGE,
                "Screenshot reservation limit reached",
                413,
            );
        }
        const id = nanoid();
        const storageKey = `${input.userId}/.screenshots/${id}.enc`;
        const [shot] = await tx
            .insert(recordingScreenshots)
            .values({
                ...image,
                id,
                userId: input.userId,
                sessionId: input.sessionId,
                state: "uploading",
                storageKey,
                createdAt: now,
            })
            .returning();
        await tx.insert(storageDeletions).values({
            ownerId: shot.userId,
            storageKey,
            reason: "upload-guard",
            state: "reserved",
        });
        return { duplicate: false as const, shot };
    });
}

async function lockUploadAttempt(tx: Tx, input: Upload, shot: Screenshot) {
    const [attempt] = await tx
        .select({ createdAt: recordingScreenshots.createdAt })
        .from(recordingScreenshots)
        .where(
            and(
                forShot(shot),
                forSession(input.userId, input.sessionId),
                eq(recordingScreenshots.storageKey, shot.storageKey),
                eq(recordingScreenshots.state, "uploading"),
            ),
        )
        .for("update");
    if (
        !attempt ||
        Date.now() - attempt.createdAt.getTime() >= SCREENSHOT_RESERVATION_MS
    ) {
        throw screenshotWindowClosed();
    }
}

export async function authorizeScreenshotDispatch(
    input: Upload,
    shot: Screenshot,
) {
    return db.transaction(async (tx) => {
        await lockUpload(tx, input, "dispatch");
        await lockUploadAttempt(tx, input, shot);
        const dispatchDeadline = new Date(
            Date.now() + SCREENSHOT_UPLOAD_TIMEOUT_MS,
        );
        const [updated] = await tx
            .update(storageDeletions)
            .set({ state: "writing", dispatchDeadline })
            .where(and(guard(shot), eq(storageDeletions.state, "reserved")))
            .returning({ id: storageDeletions.id });
        if (!updated) throw screenshotWindowClosed();
        return dispatchDeadline;
    });
}

export async function promoteScreenshot(input: Upload, shot: Screenshot) {
    await db.transaction(async (tx) => {
        await lockUpload(tx, input, "promote");
        await lockUploadAttempt(tx, input, shot);
        const [removed] = await tx
            .delete(storageDeletions)
            .where(and(guard(shot), eq(storageDeletions.state, "writing")))
            .returning({ id: storageDeletions.id });
        if (!removed) throw screenshotWindowClosed();
        await tx
            .update(recordingScreenshots)
            .set({ state: "staged" })
            .where(forShot(shot));
        const now = new Date();
        await tx
            .update(recordingSessions)
            .set({ updatedAt: now })
            .where(
                and(
                    eq(recordingSessions.id, input.sessionId),
                    eq(recordingSessions.userId, input.userId),
                ),
            );
        await tx
            .update(recordingCaptureKeys)
            .set({
                updatedAt: now,
                expiresAt: new Date(now.getTime() + CAPTURE_KEY_RETENTION_MS),
            })
            .where(
                and(
                    eq(recordingCaptureKeys.id, input.captureKeyId),
                    eq(recordingCaptureKeys.userId, input.userId),
                    eq(recordingCaptureKeys.apiKeyId, input.apiKeyId),
                ),
            );
    });
}

/** Release a refused attempt, first checking for an already committed promotion. */
export async function settleScreenshotUpload(
    input: Upload,
    shot: Screenshot,
    outcome: "settled" | "uncertain",
    dispatchDeadline?: Date,
): Promise<boolean> {
    const ownedShot = forShot({ id: shot.id, userId: input.userId });
    return db.transaction(async (tx) => {
        await tx
            .select({ id: users.id })
            .from(users)
            .where(eq(users.id, input.userId))
            .for("key share");
        await tx
            .select({ id: recordingSessions.id })
            .from(recordingSessions)
            .where(
                and(
                    eq(recordingSessions.id, input.sessionId),
                    eq(recordingSessions.userId, input.userId),
                ),
            )
            .for("update");
        const [current] = await tx
            .select({ state: recordingScreenshots.state })
            .from(recordingScreenshots)
            .where(ownedShot);
        if (current && current.state !== "uploading") return true;
        await queueStorageDeletionInTx(tx, {
            ownerId: input.userId,
            storageKey: shot.storageKey,
            reason: "upload-refused",
            outcome,
            dispatchDeadline,
        });
        await tx
            .delete(recordingScreenshots)
            .where(and(ownedShot, forSession(input.userId, input.sessionId)));
        return false;
    });
}

export async function reapExpiredScreenshotUploads(
    now: Date,
    limit: number,
    excludedOwners: string[] = [],
) {
    const cutoff = new Date(now.getTime() - SCREENSHOT_RESERVATION_MS);
    const picked = await db.execute<{
        id: string;
        user_id: string;
        session_id: string;
    }>(sql`
            with oldest as (
                select distinct on (${recordingScreenshots.userId})
                    ${recordingScreenshots.id}, ${recordingScreenshots.userId},
                    ${recordingScreenshots.sessionId}, ${recordingScreenshots.createdAt}
                from ${recordingScreenshots}
                where ${recordingScreenshots.state} = 'uploading'
                  and not (${JSON.stringify(excludedOwners)}::jsonb ? ${recordingScreenshots.userId})
                  and ${recordingScreenshots.createdAt} <= ${cutoff.toISOString()}::timestamptz
                order by ${recordingScreenshots.userId}, ${recordingScreenshots.createdAt}, ${recordingScreenshots.id}
            )
            select oldest.id, oldest.user_id, oldest.session_id
            from oldest join ${recordingSessions}
                on ${recordingSessions.id} = oldest.session_id and ${recordingSessions.userId} = oldest.user_id
            order by oldest.created_at, oldest.id
            limit ${limit * 4}
        `);
    const reaped: string[] = [];
    for (const { id, user_id, session_id } of picked) {
        const removed = await db.transaction(async (tx) => {
            if (!(await lockScreenshotOwner(tx, user_id, true))) return false;
            const [session] = await tx
                .select({ id: recordingSessions.id })
                .from(recordingSessions)
                .where(
                    and(
                        eq(recordingSessions.id, session_id),
                        eq(recordingSessions.userId, user_id),
                    ),
                )
                .for("update", { skipLocked: true });
            if (!session) return false;
            const rows = await tx
                .select()
                .from(recordingScreenshots)
                .where(
                    and(
                        forShot({ id, userId: user_id }),
                        forSession(user_id, session_id),
                        eq(recordingScreenshots.state, "uploading"),
                        lt(recordingScreenshots.createdAt, cutoff),
                    ),
                )
                .for("update");
            await removeShots(tx, rows, "upload-expired");
            return rows.length > 0;
        });
        if (removed) reaped.push(user_id);
        if (reaped.length >= limit) break;
    }
    return reaped;
}

/** Freeze the requested staged IDs under the owning session lock. */
export async function freezeSessionScreenshotsInTx(
    tx: Tx,
    session: Session,
    ids?: string[],
) {
    const rows = await sessionShots(tx, session.userId, session.id);
    const requested = new Set(ids ?? []);
    const accepted = rows.filter(
        (row) => row.state === "staged" && requested.has(row.clientShotId),
    );
    if (accepted.length !== requested.size) {
        const present = new Set(
            accepted.map(({ clientShotId }) => clientShotId),
        );
        throw new AppError(
            ErrorCode.SCREENSHOTS_MISSING,
            "Some screenshots have not been uploaded",
            422,
            {
                missing: [...requested].filter((id) => !present.has(id)).sort(),
            },
        );
    }
    if (accepted.length) {
        await tx
            .update(recordingScreenshots)
            .set({ state: "accepted" })
            .where(
                and(
                    forSession(session.userId, session.id),
                    inArray(
                        recordingScreenshots.id,
                        accepted.map(({ id }) => id),
                    ),
                ),
            );
    }
    const keep = new Set(accepted.map(({ id }) => id));
    await removeShots(
        tx,
        rows.filter(({ id }) => !keep.has(id)),
        "omitted-from-manifest",
    );
    return ids === undefined
        ? {}
        : {
              screenshotManifestDigest: screenshotManifestDigest(ids),
              screenshotsAccepted: accepted.length,
          };
}

/** Attach accepted screenshots to the newly inserted audio recording in its transaction. */
export async function attachSessionScreenshotsInTx(
    tx: Tx,
    session: Session,
    recording: { recordingId: string; userId: string; durationMs: number },
) {
    if (session.userId !== recording.userId)
        throw new Error("Recording owner does not match");
    if (session.screenshotManifestDigest == null) return;
    const [parent] = await tx
        .select({ duration: recordings.duration })
        .from(recordings)
        .where(
            and(
                eq(recordings.id, recording.recordingId),
                eq(recordings.userId, session.userId),
                eq(
                    recordings.plaudFileId,
                    `meeting-${session.clientRecordingId}`,
                ),
            ),
        );
    if (parent?.duration !== recording.durationMs) {
        throw new AppError(
            ErrorCode.CONFLICT,
            "Screenshot recording does not match the capture",
            409,
        );
    }
    const accepted = (
        await sessionShots(tx, session.userId, session.id)
    ).filter((row) => row.state === "accepted");
    if (
        accepted.length !== session.screenshotsAccepted ||
        screenshotManifestDigest(
            accepted.map(({ clientShotId }) => clientShotId),
        ) !== session.screenshotManifestDigest
    ) {
        throw new AppError(
            ErrorCode.CONFLICT,
            "Screenshot manifest no longer matches the session receipt",
            409,
        );
    }
    const retained = accepted
        .filter((row) => row.offsetMs < recording.durationMs)
        .sort(
            (a, b) =>
                a.offsetMs - b.offsetMs ||
                (a.clientShotId < b.clientShotId ? -1 : 1),
        );
    for (const [index, shot] of retained.entries()) {
        await tx
            .update(recordingScreenshots)
            .set({
                recordingId: recording.recordingId,
                sessionId: null,
                state: "attached",
                ordinal: index + 1,
            })
            .where(forShot(shot));
    }
    const dropped = accepted.filter(
        (row) => row.offsetMs >= recording.durationMs,
    );
    await removeShots(tx, dropped, "outside-recording-duration");
    await tx
        .update(recordingSessions)
        .set({
            recordingId: recording.recordingId,
            screenshotsAttached: retained.length,
            screenshotsDropped: dropped.length,
            updatedAt: new Date(),
        })
        .where(
            and(
                eq(recordingSessions.id, session.id),
                eq(recordingSessions.userId, session.userId),
            ),
        );
}

/** Read the receipt and the currently staged manifest in one statement. */
export async function getSessionScreenshotStatus(
    userId: string,
    apiKeyId: string,
    sessionId: string,
) {
    const rows = await db
        .select({
            session: recordingSessions,
            shotId: recordingScreenshots.clientShotId,
        })
        .from(recordingSessions)
        .leftJoin(
            recordingScreenshots,
            and(
                eq(recordingScreenshots.userId, recordingSessions.userId),
                eq(recordingScreenshots.sessionId, recordingSessions.id),
                eq(recordingSessions.apiKeyId, apiKeyId),
                inArray(recordingScreenshots.state, ["staged", "accepted"]),
            ),
        )
        .where(
            and(
                eq(recordingSessions.userId, userId),
                eq(recordingSessions.id, sessionId),
            ),
        );
    if (!rows.length) return null;
    return {
        session: rows[0].session,
        receivedScreenshots: rows
            .flatMap(({ shotId }) => (shotId === null ? [] : [shotId]))
            .sort(),
    };
}

export function getReadableScreenshot(
    viewerId: string,
    access: RecordingAccess,
    screenshotId: string,
) {
    return findRecordingScreenshot(recordingReadCondition(viewerId, access), {
        id: screenshotId,
    });
}

/** Release one attached original from a live recording owned by the caller. */
export function deleteRecordingScreenshot(
    userId: string,
    recordingId: string,
    screenshotId: string,
) {
    return db.transaction(async (tx) => {
        if (!(await lockScreenshotOwner(tx, userId))) return false;
        const [recording] = await tx
            .select({ id: recordings.id })
            .from(recordings)
            .innerJoin(chatterItems, liveScreenshotRecordingItem)
            .where(
                and(
                    eq(recordings.userId, userId),
                    eq(recordings.id, recordingId),
                    isNull(recordings.deletedAt),
                ),
            )
            .for("update", { of: recordings });
        if (!recording) return false;
        const shots = await tx
            .select()
            .from(recordingScreenshots)
            .where(
                and(
                    attachedTo(userId, recordingId),
                    eq(recordingScreenshots.id, screenshotId),
                ),
            )
            .for("update");
        if (shots.length) {
            await removeShots(tx, shots, "screenshot-deleted");
            await publishScreenshotChangeInTx(tx, userId, recordingId);
        }
        return true;
    });
}
