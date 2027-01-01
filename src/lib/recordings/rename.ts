import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { setItemTitle } from "@/db/items";
import { recordings } from "@/db/schema";
import { encryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import { refreshExistingRecordingSidecars } from "@/lib/export/document-sidecars";
import {
    MAX_RECORDING_TITLE_LENGTH,
    normalizeRecordingTitle,
} from "@/lib/recordings/filename";
import { reconcileRecordingStorage } from "@/lib/recordings/reconcile-storage";
import { enqueueStorageReconciliationJob } from "@/lib/recordings/storage-reconciliation-job";
import { notifyItemChanged } from "@/lib/sharing/notify";
import {
    contentWriterRefusal,
    recordingGone,
    sharingOrgUserId,
    writerRefusalError,
} from "@/lib/sharing/writer";
import { emitEvent } from "@/lib/webhooks/emit";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function filesNotRenamed(): AppError {
    return new AppError(
        ErrorCode.STORAGE_ERROR,
        "Failed to rename recording files. Please retry.",
        500,
    );
}

function errorKind(error: unknown): string {
    if (!(error instanceof Error)) return "unknown";
    const { code } = error as NodeJS.ErrnoException;
    return typeof code === "string" ? code : error.name;
}

/** A title a person gives an item, cleaned; 400 when nothing is left or it is too long. */
export function requireItemTitle(value: string): string {
    const title = normalizeRecordingTitle(value);
    if (!title) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Name cannot be empty",
            400,
            { field: "filename" },
        );
    }
    if (title.length > MAX_RECORDING_TITLE_LENGTH) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            `Name must be ${MAX_RECORDING_TITLE_LENGTH} characters or fewer`,
            400,
            { field: "filename", maxLength: MAX_RECORDING_TITLE_LENGTH },
        );
    }
    return title;
}

/**
 * Give a recording a title a person chose; nothing generated replaces it.
 * Its files are the owner's and follow the title in the owner's storage;
 * nothing is pushed to the owner's Plaud account. The caller checked that the
 * actor may see it; whether they may change it is checked here, again under
 * the recording lock.
 *
 * `guard` runs last under that lock, in the transaction that writes the
 * title: what it throws leaves the title as it was.
 */
export async function renameRecording(input: {
    recordingId: string;
    ownerUserId: string;
    actorUserId: string;
    actsForOrganization?: boolean;
    /** From {@link requireItemTitle}. */
    title: string;
    /** The tab that asked for it. */
    origin?: string;
    guard?: (tx: Tx) => Promise<void>;
}): Promise<void> {
    const { recordingId: id, ownerUserId: userId, title } = input;
    const writer = {
        recordingId: id,
        ownerUserId: userId,
        actorUserId: input.actorUserId,
        orgUserId: await sharingOrgUserId(),
        actsForOrganization: input.actsForOrganization,
    };
    const [recording] = await db
        .select({
            id: recordings.id,
            storagePath: recordings.storagePath,
            storageFilename: recordings.storageFilename,
        })
        .from(recordings)
        .where(
            and(
                eq(recordings.id, id),
                eq(recordings.userId, userId),
                isNull(recordings.deletedAt),
            ),
        )
        .limit(1);
    if (!recording) throw recordingGone();
    // Refused before any file is renamed, and again under the lock where
    // the title is written.
    const refusal = await contentWriterRefusal(undefined, writer);
    if (refusal) throw writerRefusalError(refusal);

    let reconciled: Awaited<ReturnType<typeof reconcileRecordingStorage>>;
    try {
        reconciled = await reconcileRecordingStorage({
            id,
            userId,
            title,
            storagePath: recording.storagePath,
            storageFilename: recording.storageFilename,
        });
    } catch (error) {
        console.error(
            // The error itself may name files, which carry the title.
            `Failed to rename storage files for recording ${id}: ${errorKind(error)}`,
        );
        // Some files may have the new name already.
        await enqueueStorageReconciliationJob({ userId, recordingId: id });
        throw filesNotRenamed();
    }

    try {
        await db.transaction(async (tx) => {
            // The lock sharing takes, so a share that committed meanwhile is
            // seen below.
            await tx
                .select({ id: recordings.id })
                .from(recordings)
                .where(
                    and(eq(recordings.id, id), eq(recordings.userId, userId)),
                )
                .for("update");
            const shared = await contentWriterRefusal(tx, writer);
            if (shared) throw writerRefusalError(shared);
            const now = new Date();
            const [row] = await tx
                .update(recordings)
                .set({ updatedAt: now })
                .where(
                    and(
                        eq(recordings.id, id),
                        eq(recordings.userId, userId),
                        eq(recordings.storagePath, reconciled.storagePath),
                        eq(
                            recordings.storageFilename,
                            reconciled.storageFilename,
                        ),
                        isNull(recordings.deletedAt),
                    ),
                )
                .returning({ id: recordings.id });
            if (!row) {
                const [kept] = await tx
                    .select({ id: recordings.id })
                    .from(recordings)
                    .where(
                        and(
                            eq(recordings.id, id),
                            eq(recordings.userId, userId),
                            isNull(recordings.deletedAt),
                        ),
                    );
                // Its files got another name meanwhile: trying again works.
                throw kept ? filesNotRenamed() : recordingGone();
            }
            await input.guard?.(tx);
            await setItemTitle(tx, {
                id,
                userId,
                title: encryptText(title),
                editedAt: now,
                at: now,
                touch: false,
            });
        });
    } catch (error) {
        // The files were renamed for a title the recording did not get:
        // they follow the one it kept instead.
        if (reconciled.changed) {
            await enqueueStorageReconciliationJob({ userId, recordingId: id });
        }
        throw error;
    }

    // The files were changing: they get their name once that is over.
    if (reconciled.deferred)
        await enqueueStorageReconciliationJob({ userId, recordingId: id });
    await refreshExistingRecordingSidecars(userId, id);
    await emitEvent("recording.updated", userId, id);
    await notifyItemChanged(id, input.origin);
}
