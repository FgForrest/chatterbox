import { createHash } from "node:crypto";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { db } from "@/db";
import { recordingItemJoin, touchRecording } from "@/db/items";
import { purgeItemLearnSeenSourcesInTx } from "@/db/queries/learn-seen-sources";
import { purgeMeetSourceInTx } from "@/db/queries/meet-roster-lifecycle";
import { deleteRecordingAgendaInTx } from "@/db/queries/meeting-lifecycle";
import { lockPipelineTargetsInTx } from "@/db/queries/pipeline-jobs";
import {
    lockScreenshotOwner,
    releaseRecordingScreenshotsInTx,
} from "@/db/queries/recording-screenshots";
import { recordingAudioPathsInTx } from "@/db/queries/recording-storage";
import { lockTrimRecording, resolveTrimInTx } from "@/db/queries/trim-state";
import {
    aiEnhancements,
    asyncJobs,
    chatterItems,
    itemProcessing,
    learnDismissals,
    learnRuns,
    mailContents,
    plaudConnections,
    recordings,
    summaryRemarks,
    transcriptions,
} from "@/db/schema";
import { sniffAudio } from "@/lib/audio/sniff";
import { retryOnDeadlock } from "@/lib/deadlock-retry";
import { AppError, ErrorCode } from "@/lib/errors";
import {
    lockOrgTree,
    orgTreeChanged,
    withdrawRecordingInTx,
} from "@/lib/folders/folders";
import { nudge } from "@/lib/jobs/nudge";
import {
    knowledgeOnRecordingInTx,
    pruneUnsupportedFactsInTx,
} from "@/lib/knowledge/fact-evidence";
import { bumpScopeInTx } from "@/lib/knowledge/scope-generation";
import { audioReplacedInTx } from "@/lib/knowledge/transcript-rewrite";
import { cancelRecordingCorrectionsInTx } from "@/lib/learn/correction-pass-queue";
import { updatePhaseInTx } from "@/lib/pipeline/state";
import { requestAdvanceInTx } from "@/lib/pipeline/trigger";
import type { ContentRevisionInput } from "@/lib/pipeline/types";
import type { PlaudClient } from "@/lib/plaud/client";
import { createPlaudClient } from "@/lib/plaud/client-factory";
import { forgetRecordingInProposalsInTx } from "@/lib/recordings/change-proposal-store";
import { sidecarKey } from "@/lib/recordings/storage-files";
import { isRecordingShared } from "@/lib/sharing/shared";
import { recordingJobSubject } from "@/lib/sharing/view";
import {
    contentWriterRefusal,
    contentWriterRefusalNow,
    recordingShared,
    sharingOrgUserId,
    writerRefusalError,
} from "@/lib/sharing/writer";
import { awaitStorageOperation } from "@/lib/storage/abortable";
import { StorageObjectMissingError } from "@/lib/storage/errors";
import { createMediaStorage } from "@/lib/storage/factory";
import type { StorageProvider } from "@/lib/storage/types";
import {
    deleteItemTaskDataInTx,
    deleteItemTaskVectorsInTx,
    lockItemTaskGraphInTx,
} from "@/lib/tasks/mentions";
import { dropTasksWithoutSummaryInTx } from "@/lib/tasks/store";
import type { PlaudRecording } from "@/types/plaud";

export type LocalEraseScope = "audio" | "transcript" | "summary";
export type GeneratedArtifactKind = "transcript" | "summary";

const SIDECAR_SOURCES = [undefined, "plaud", "riffado"] as const;
/** Bounds how long slow storage keeps the locks of the transaction that deletes a recording's files. */
export const DELETE_FILES_UNDER_LOCK_MS = 10_000;
const PLAUD_LIST_PAGE_SIZE = 50;
const PLAUD_LIST_MAX_PAGES = 20;

export function storageKeysForErase(
    audioPath: string,
    scope: LocalEraseScope | "all",
): string[] {
    if (scope === "audio") return [audioPath];
    if (scope === "transcript" || scope === "summary") {
        return SIDECAR_SOURCES.map((source) =>
            sidecarKey(audioPath, scope, source),
        );
    }
    return [
        ...storageKeysForErase(audioPath, "transcript"),
        ...storageKeysForErase(audioPath, "summary"),
        audioPath,
    ];
}

export function isStorageNotFoundError(error: unknown): boolean {
    if (error instanceof StorageObjectMissingError) return true;
    if (!error || typeof error !== "object") return false;
    const candidate = error as {
        code?: unknown;
        name?: unknown;
        message?: unknown;
        $metadata?: { httpStatusCode?: unknown };
    };
    if (candidate.code === "ENOENT") return true;
    if (candidate.name === "NoSuchKey" || candidate.name === "NotFound") {
        return true;
    }
    if (candidate.$metadata?.httpStatusCode === 404) return true;
    return (
        typeof candidate.message === "string" &&
        /(ENOENT|NoSuchKey|NotFound|no such file or directory)/i.test(
            candidate.message,
        )
    );
}

/**
 * Delete the storage objects of one erase scope; an object already gone counts as deleted.
 * With `signal`, every delete is bounded by it and the call rejects with its reason once it aborts,
 * even if the adapter does not stop its request.
 */
export async function deleteRecordingStorageArtifacts(
    storage: StorageProvider,
    audioPath: string,
    scope: LocalEraseScope | "all",
    signal?: AbortSignal,
): Promise<void> {
    for (const key of storageKeysForErase(audioPath, scope)) {
        try {
            await (signal
                ? awaitStorageOperation(signal, () =>
                      storage.deleteFile(key, signal),
                  )
                : storage.deleteFile(key));
        } catch (error) {
            if (signal?.aborted) throw signal.reason;
            if (!isStorageNotFoundError(error)) throw error;
        }
    }
}

async function cancelArtifactJobs(
    tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
    userId: string,
    recordingId: string,
    kinds: string[],
    now: Date,
): Promise<void> {
    await tx
        .update(asyncJobs)
        .set({
            status: "failed",
            completedAt: now,
            updatedAt: now,
            heartbeatAt: null,
            claimToken: null,
            errorCode: ErrorCode.RECORDING_DATA_REAPED,
            lastError: "Cancelled because the recording artifact was erased",
        })
        .where(
            and(
                eq(asyncJobs.userId, userId),
                eq(asyncJobs.subjectId, recordingId),
                inArray(asyncJobs.kind, kinds),
                inArray(asyncJobs.status, ["pending", "processing"]),
            ),
        );
}

async function deleteErasedFiles(
    recordingId: string,
    audioPaths: string[],
    scope: LocalEraseScope,
): Promise<void> {
    try {
        const storage = createMediaStorage();
        const signal = AbortSignal.timeout(DELETE_FILES_UNDER_LOCK_MS);
        for (const audioPath of audioPaths)
            await deleteRecordingStorageArtifacts(
                storage,
                audioPath,
                scope,
                signal,
            );
    } catch (error) {
        console.error(
            `Failed to delete ${scope} storage artifacts for recording ${recordingId}:`,
            error,
        );
        throw new AppError(
            ErrorCode.STORAGE_ERROR,
            `The ${scope} was not erased, because its files could not be removed. Please retry.`,
            500,
        );
    }
}

async function hasTranscriptOrPendingRunInTx(
    tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
    userId: string,
    recordingId: string,
    shared: boolean,
): Promise<boolean> {
    await lockPipelineTargetsInTx(tx, [{ itemId: recordingId, userId }]);
    const [transcript] = await tx
        .select({ id: transcriptions.id })
        .from(transcriptions)
        .where(
            and(
                eq(transcriptions.recordingId, recordingId),
                eq(transcriptions.userId, userId),
            ),
        )
        .limit(1);
    if (transcript) return true;
    const [job] = await tx
        .select({ id: asyncJobs.id })
        .from(asyncJobs)
        .where(
            and(
                eq(asyncJobs.kind, "transcription"),
                inArray(asyncJobs.status, ["pending", "processing"]),
                or(
                    and(
                        eq(asyncJobs.userId, userId),
                        eq(asyncJobs.subjectId, recordingId),
                    ),
                    shared
                        ? eq(
                              asyncJobs.subjectId,
                              recordingJobSubject(recordingId, "org"),
                          )
                        : undefined,
                ),
            ),
        )
        .limit(1);
    return job !== undefined;
}

/**
 * Erase one kind of a recording's local artifact. When this removes the last
 * artifact, its derived task data is removed too. Its files go first: when one
 * cannot be removed, nothing is erased. `transcript` also removes the
 * screenshots; `screenshots` removes only them, whatever transcript the
 * recording has or is being given.
 *
 * A shared recording is the organization account's to change, so its
 * owner's erase takes it out of the Organization first: refused (409)
 * unless `withdraw` says the owner agreed to that, and then withdrawn and
 * erased in one transaction, so the Organization never sees it half
 * erased.
 */
export async function eraseLocalArtifact(
    userId: string,
    recordingId: string,
    scope: LocalEraseScope | "screenshots",
    options: { withdraw?: boolean } = {},
): Promise<void> {
    const [recording] = await db
        .select({ id: recordings.id })
        .from(recordings)
        .where(
            and(
                eq(recordings.id, recordingId),
                eq(recordings.userId, userId),
                isNull(recordings.deletedAt),
            ),
        )
        .limit(1);
    if (!recording) {
        throw new AppError(
            ErrorCode.RECORDING_NOT_FOUND,
            "Recording not found",
            404,
        );
    }

    // Before the transaction, which would otherwise hold a second pooled
    // connection while it looks the account up.
    const orgUserId = await sharingOrgUserId();
    const erasesScreenshots = scope === "transcript" || scope === "screenshots";
    let withdrew = false;
    let removedScreenshots = 0;
    await retryOnDeadlock(() =>
        db.transaction(async (tx) => {
            const now = new Date();
            // The knowledge scopes the withdrawal and the erasure reach, moved
            // once at the end.
            const scopes = new Set<string>();
            // Before the recording lock, as withdrawing takes them.
            if (erasesScreenshots && !(await lockScreenshotOwner(tx, userId))) {
                throw new AppError(
                    ErrorCode.RECORDING_NOT_FOUND,
                    "Recording not found",
                    404,
                );
            }
            if (orgUserId && options.withdraw) await lockOrgTree(tx);
            await lockItemTaskGraphInTx(tx, {
                itemId: recordingId,
                ownerUserId: userId,
                deletesTasks: true,
            });
            const [locked] = await tx
                .select({
                    deletedAt: recordings.deletedAt,
                    storagePath: recordings.storagePath,
                    storageFilename: recordings.storageFilename,
                    audioReapedAt: recordings.audioReapedAt,
                    contentReapedAt: chatterItems.contentReapedAt,
                    summaryReapedAt: chatterItems.summaryReapedAt,
                })
                .from(recordings)
                .innerJoin(chatterItems, eq(chatterItems.id, recordings.id))
                .where(
                    and(
                        eq(recordings.id, recordingId),
                        eq(recordings.userId, userId),
                    ),
                )
                .for("update")
                .limit(1);
            if (!locked || locked.deletedAt) {
                throw new AppError(
                    ErrorCode.RECORDING_NOT_FOUND,
                    "Recording not found",
                    404,
                );
            }
            const shared = orgUserId
                ? await isRecordingShared(recordingId, orgUserId, tx)
                : false;
            if (shared && !options.withdraw) throw recordingShared();
            // Under the lock, so no move or sync of the files brings back what
            // is erased. Screenshot files go through the deletion ledger.
            if (scope !== "screenshots")
                await deleteErasedFiles(
                    recordingId,
                    await recordingAudioPathsInTx(tx, {
                        ...locked,
                        id: recordingId,
                        userId,
                    }),
                    scope,
                );
            const suppressTranscription =
                scope === "transcript" &&
                (await hasTranscriptOrPendingRunInTx(
                    tx,
                    userId,
                    recordingId,
                    shared,
                ));
            const erasedAsWhole =
                (scope === "audio" || locked.audioReapedAt !== null) &&
                (scope === "transcript" || locked.contentReapedAt !== null) &&
                (scope === "summary" || locked.summaryReapedAt !== null);
            // Before the changes proposed to tasks: deleting a person takes them in this order.
            if (
                scope === "transcript" &&
                (suppressTranscription || erasedAsWhole)
            ) {
                await forgetRecordingInProposalsInTx(tx, userId, recordingId, {
                    deleted: false,
                });
            }
            if (orgUserId && shared) {
                for (const scope of await withdrawRecordingInTx(
                    tx,
                    orgUserId,
                    recordingId,
                    userId,
                )) {
                    scopes.add(scope);
                }
                withdrew = true;
            }

            if (erasesScreenshots) {
                removedScreenshots = await releaseRecordingScreenshotsInTx(
                    tx,
                    userId,
                    recordingId,
                    scope === "screenshots"
                        ? "screenshots-erased"
                        : "transcript-erased",
                );
                if (
                    scope === "screenshots" ||
                    (!suppressTranscription && !erasedAsWhole)
                ) {
                    if (removedScreenshots)
                        await touchRecording(tx, recordingId, userId, now);
                    await bumpScopeInTx(tx, scopes);
                    return;
                }
            }

            await resolveTrimInTx(tx, {
                userId,
                recordingId,
                reason: "erased",
                force: true,
            });
            if (erasedAsWhole) {
                await deleteRecordingAgendaInTx(tx, {
                    id: recordingId,
                    userId,
                    at: now,
                });
                await deleteItemTaskDataInTx(tx, {
                    itemId: recordingId,
                    ownerUserId: userId,
                    actorUserId: userId,
                    orgUserId,
                    reason: "erased",
                });
            }

            if (scope === "audio") {
                await cancelArtifactJobs(
                    tx,
                    userId,
                    recordingId,
                    ["transcription"],
                    now,
                );
                // Without audio the Organization view cannot be transcribed
                // either; its queued run would only fail after being claimed.
                await tx
                    .update(asyncJobs)
                    .set({
                        status: "failed",
                        completedAt: now,
                        updatedAt: now,
                        heartbeatAt: null,
                        claimToken: null,
                        errorCode: ErrorCode.RECORDING_DATA_REAPED,
                        lastError:
                            "Cancelled because the recording audio was erased",
                    })
                    .where(
                        and(
                            eq(
                                asyncJobs.subjectId,
                                recordingJobSubject(recordingId, "org"),
                            ),
                            eq(asyncJobs.kind, "transcription"),
                            inArray(asyncJobs.status, [
                                "pending",
                                "processing",
                            ]),
                        ),
                    );
                await purgeMeetSourceInTx(tx, userId, recordingId);
                await tx
                    .update(recordings)
                    .set({
                        audioReapedAt: now,
                        waveformPeaks: null,
                        updatedAt: now,
                    })
                    .where(
                        and(
                            eq(recordings.id, recordingId),
                            eq(recordings.userId, userId),
                        ),
                    );
            } else if (scope === "transcript") {
                await cancelRecordingCorrectionsInTx(
                    tx,
                    recordingId,
                    userId,
                    ErrorCode.RECORDING_DATA_REAPED,
                    "Cancelled because the transcript was erased",
                );
                if (!erasedAsWhole) {
                    await deleteItemTaskVectorsInTx(tx, {
                        itemId: recordingId,
                        ownerUserId: userId,
                    });
                }
                await cancelArtifactJobs(
                    tx,
                    userId,
                    recordingId,
                    [
                        "transcription",
                        "summary",
                        "topics",
                        "learn.run",
                        "title.generate",
                        "learn.release",
                    ],
                    now,
                );
                // A Learn run or correction pass on the Organization view
                // reads the same transcript, whoever started it.
                await tx
                    .update(asyncJobs)
                    .set({
                        status: "failed",
                        completedAt: now,
                        updatedAt: now,
                        heartbeatAt: null,
                        claimToken: null,
                        errorCode: ErrorCode.RECORDING_DATA_REAPED,
                        lastError:
                            "Cancelled because the recording artifact was erased",
                    })
                    .where(
                        and(
                            eq(
                                asyncJobs.subjectId,
                                recordingJobSubject(recordingId, "org"),
                            ),
                            eq(asyncJobs.kind, "learn.run"),
                            inArray(asyncJobs.status, [
                                "pending",
                                "processing",
                            ]),
                        ),
                    );
                // Facts said only here go with the transcript.
                const knowledge = await knowledgeOnRecordingInTx(
                    tx,
                    recordingId,
                );
                await tx
                    .delete(transcriptions)
                    .where(
                        and(
                            eq(transcriptions.recordingId, recordingId),
                            eq(transcriptions.userId, userId),
                        ),
                    );
                await pruneUnsupportedFactsInTx(tx, knowledge.factIds);
                await purgeItemLearnSeenSourcesInTx(tx, userId, recordingId);
                await touchRecording(tx, recordingId, userId, now);
                await tx
                    .update(chatterItems)
                    // No transcript left for what waited for Learn.
                    .set({
                        ...(suppressTranscription
                            ? { contentReapedAt: locked.contentReapedAt ?? now }
                            : {}),
                        updatedAt: now,
                        summaryDueAt: null,
                    })
                    .where(
                        and(
                            eq(chatterItems.id, recordingId),
                            eq(chatterItems.userId, userId),
                        ),
                    );
                for (const scope of knowledge.scopes) scopes.add(scope);
            } else {
                await cancelArtifactJobs(
                    tx,
                    userId,
                    recordingId,
                    ["summary"],
                    now,
                );
                await tx
                    .delete(aiEnhancements)
                    .where(
                        and(
                            eq(aiEnhancements.itemId, recordingId),
                            eq(aiEnhancements.userId, userId),
                        ),
                    );
                await tx
                    .delete(summaryRemarks)
                    .where(
                        and(
                            eq(summaryRemarks.itemId, recordingId),
                            eq(summaryRemarks.userId, userId),
                        ),
                    );
                await dropTasksWithoutSummaryInTx(tx, {
                    recordingId,
                    ownerUserId: userId,
                });
                await touchRecording(tx, recordingId, userId, now);
                await tx
                    .update(chatterItems)
                    .set({ summaryReapedAt: now, updatedAt: now })
                    .where(
                        and(
                            eq(chatterItems.id, recordingId),
                            eq(chatterItems.userId, userId),
                        ),
                    );
            }
            await bumpScopeInTx(tx, scopes);
        }),
    );

    if (withdrew) await orgTreeChanged();
}

/** Erase a mail's generated summary and tasks derived only from it. */
export async function eraseMailSummary(
    userId: string,
    itemId: string,
    options: { withdraw?: boolean } = {},
): Promise<void> {
    const [item] = await db
        .select({ id: chatterItems.id })
        .from(chatterItems)
        .where(
            and(
                eq(chatterItems.id, itemId),
                eq(chatterItems.userId, userId),
                eq(chatterItems.kind, "mail"),
                isNull(chatterItems.deletedAt),
            ),
        )
        .limit(1);
    if (!item) {
        throw new AppError(ErrorCode.NOT_FOUND, "Mail not found", 404);
    }

    const orgUserId = await sharingOrgUserId();
    let withdrew = false;
    await retryOnDeadlock(() =>
        db.transaction(async (tx) => {
            const now = new Date();
            const scopes = new Set<string>();
            if (orgUserId && options.withdraw) await lockOrgTree(tx);
            await lockItemTaskGraphInTx(tx, {
                itemId,
                ownerUserId: userId,
                deletesTasks: true,
            });
            const [locked] = await tx
                .select({ deletedAt: chatterItems.deletedAt })
                .from(chatterItems)
                .where(
                    and(
                        eq(chatterItems.id, itemId),
                        eq(chatterItems.userId, userId),
                        eq(chatterItems.kind, "mail"),
                    ),
                )
                .for("update")
                .limit(1);
            if (!locked || locked.deletedAt) {
                throw new AppError(ErrorCode.NOT_FOUND, "Mail not found", 404);
            }
            if (orgUserId && (await isRecordingShared(itemId, orgUserId, tx))) {
                if (!options.withdraw) throw recordingShared();
                for (const scope of await withdrawRecordingInTx(
                    tx,
                    orgUserId,
                    itemId,
                    userId,
                )) {
                    scopes.add(scope);
                }
                withdrew = true;
            }
            await cancelArtifactJobs(tx, userId, itemId, ["summary"], now);
            await tx
                .delete(aiEnhancements)
                .where(
                    and(
                        eq(aiEnhancements.itemId, itemId),
                        eq(aiEnhancements.userId, userId),
                    ),
                );
            await tx
                .delete(summaryRemarks)
                .where(
                    and(
                        eq(summaryRemarks.itemId, itemId),
                        eq(summaryRemarks.userId, userId),
                    ),
                );
            await dropTasksWithoutSummaryInTx(tx, {
                recordingId: itemId,
                ownerUserId: userId,
            });
            await tx
                .update(chatterItems)
                .set({ summaryReapedAt: now, updatedAt: now })
                .where(
                    and(
                        eq(chatterItems.id, itemId),
                        eq(chatterItems.userId, userId),
                    ),
                );
            await bumpScopeInTx(tx, scopes);
        }),
    );
    if (withdrew) await orgTreeChanged();
}

/** Remove one item's Learn run history without changing accepted Almanac data. */
export async function eraseLearnResults(
    userId: string,
    itemId: string,
    options: { withdraw?: boolean } = {},
): Promise<void> {
    const [item] = await db
        .select({ id: chatterItems.id, kind: chatterItems.kind })
        .from(chatterItems)
        .where(
            and(
                eq(chatterItems.id, itemId),
                eq(chatterItems.userId, userId),
                inArray(chatterItems.kind, ["audio", "mail"]),
                isNull(chatterItems.deletedAt),
            ),
        )
        .limit(1);
    if (!item) {
        throw new AppError(
            ErrorCode.RECORDING_NOT_FOUND,
            "Recording not found",
            404,
        );
    }

    const orgUserId = await sharingOrgUserId();
    let withdrew = false;
    let requestedAdvance = false;
    await retryOnDeadlock(() =>
        db.transaction(async (tx) => {
            const now = new Date();
            const scopes = new Set<string>();
            if (orgUserId && options.withdraw) await lockOrgTree(tx);
            if (item.kind === "audio")
                await lockTrimRecording(tx, userId, itemId);
            const [locked] = await tx
                .select({ deletedAt: chatterItems.deletedAt })
                .from(chatterItems)
                .where(
                    and(
                        eq(chatterItems.id, itemId),
                        eq(chatterItems.userId, userId),
                    ),
                )
                .for("update")
                .limit(1);
            if (!locked || locked.deletedAt) {
                throw new AppError(
                    ErrorCode.RECORDING_NOT_FOUND,
                    "Recording not found",
                    404,
                );
            }
            if (orgUserId && (await isRecordingShared(itemId, orgUserId, tx))) {
                if (!options.withdraw) throw recordingShared();
                for (const scope of await withdrawRecordingInTx(
                    tx,
                    orgUserId,
                    itemId,
                    userId,
                )) {
                    scopes.add(scope);
                }
                withdrew = true;
            }
            const [processing] = await tx
                .select({ phases: itemProcessing.phases })
                .from(itemProcessing)
                .where(
                    and(
                        eq(itemProcessing.itemId, itemId),
                        eq(itemProcessing.userId, userId),
                        eq(itemProcessing.view, "private"),
                    ),
                )
                .for("update")
                .limit(1);
            let learnInput: ContentRevisionInput | undefined =
                processing?.phases.learn?.inputs;
            if (processing && !learnInput && item.kind === "mail") {
                const [content] = await tx
                    .select({
                        id: mailContents.id,
                        revision: mailContents.revision,
                    })
                    .from(mailContents)
                    .where(
                        and(
                            eq(mailContents.itemId, itemId),
                            eq(mailContents.userId, userId),
                        ),
                    )
                    .limit(1);
                if (content) {
                    learnInput = {
                        contentId: content.id,
                        contentSourceId: "mail",
                        contentRevision: content.revision,
                    };
                }
            }
            if (processing && !learnInput && item.kind === "audio") {
                const transcripts = await tx
                    .select({
                        id: transcriptions.id,
                        revision: transcriptions.revision,
                        source: transcriptions.source,
                    })
                    .from(transcriptions)
                    .where(
                        and(
                            eq(transcriptions.recordingId, itemId),
                            eq(transcriptions.userId, userId),
                            inArray(transcriptions.source, [
                                "riffado",
                                "plaud",
                            ]),
                        ),
                    );
                const transcript =
                    transcripts.find((row) => row.source === "riffado") ??
                    transcripts.find((row) => row.source === "plaud");
                if (transcript) {
                    learnInput = {
                        contentId: transcript.id,
                        contentSourceId: transcript.source,
                        contentRevision: transcript.revision,
                    };
                }
            }
            await cancelArtifactJobs(
                tx,
                userId,
                itemId,
                ["learn.run", "learn.release"],
                now,
            );
            if (item.kind === "audio")
                await cancelRecordingCorrectionsInTx(
                    tx,
                    itemId,
                    userId,
                    ErrorCode.RECORDING_DATA_REAPED,
                    "Cancelled because Learn results were erased",
                );
            await tx
                .delete(learnRuns)
                .where(
                    and(
                        eq(learnRuns.itemId, itemId),
                        eq(learnRuns.userId, userId),
                    ),
                );
            await tx
                .delete(learnDismissals)
                .where(
                    and(
                        eq(learnDismissals.itemId, itemId),
                        eq(learnDismissals.userId, userId),
                    ),
                );
            await tx
                .update(chatterItems)
                .set({ summaryDueAt: null, updatedAt: now })
                .where(
                    and(
                        eq(chatterItems.id, itemId),
                        eq(chatterItems.userId, userId),
                    ),
                );
            await purgeItemLearnSeenSourcesInTx(tx, userId, itemId);
            if (learnInput) {
                const advance = await requestAdvanceInTx(tx, {
                    itemId,
                    userId,
                    view: "private",
                    reason: "learn-settled",
                });
                if (advance) {
                    await updatePhaseInTx(
                        tx,
                        itemId,
                        "private",
                        userId,
                        "learn",
                        {
                            state: "skipped",
                            reason: "erased",
                            generation: advance.requestedGeneration,
                            inputs: learnInput,
                            at: now.toISOString(),
                            profileRevisionId:
                                processing?.phases.learn?.profileRevisionId,
                        },
                    );
                    requestedAdvance = true;
                }
            }
            await bumpScopeInTx(tx, scopes);
        }),
    );
    if (requestedAdvance) nudge();
    if (withdrew) await orgTreeChanged();
}

export async function allowManualArtifactGeneration(
    userId: string,
    recordingId: string,
    kind: GeneratedArtifactKind,
    manual: boolean,
): Promise<boolean> {
    const marker =
        kind === "transcript"
            ? chatterItems.contentReapedAt
            : chatterItems.summaryReapedAt;
    const [recording] = await db
        .select({ marker, deletedAt: recordings.deletedAt })
        .from(recordings)
        .innerJoin(chatterItems, recordingItemJoin)
        .where(
            and(eq(recordings.id, recordingId), eq(recordings.userId, userId)),
        )
        .limit(1);
    // A mail has no recording row: its item carries the markers.
    const [item] = recording
        ? [recording]
        : await db
              .select({ marker, deletedAt: chatterItems.deletedAt })
              .from(chatterItems)
              .where(
                  and(
                      eq(chatterItems.id, recordingId),
                      eq(chatterItems.userId, userId),
                      eq(chatterItems.kind, "mail"),
                  ),
              )
              .limit(1);
    if (!item || item.deletedAt) return false;
    if (!item.marker) return true;
    return manual;
}

async function loadRemoteRecording(userId: string, recordingId: string) {
    const [[recording], [connection]] = await Promise.all([
        db
            .select({
                id: recordings.id,
                plaudFileId: recordings.plaudFileId,
                deviceSn: recordings.deviceSn,
                fileMd5: recordings.fileMd5,
                plaudVersion: recordings.plaudVersion,
                cutAt: recordings.cutAt,
            })
            .from(recordings)
            .where(
                and(
                    eq(recordings.id, recordingId),
                    eq(recordings.userId, userId),
                    isNull(recordings.deletedAt),
                ),
            )
            .limit(1),
        db
            .select({
                id: plaudConnections.id,
                userId: plaudConnections.userId,
                bearerToken: plaudConnections.bearerToken,
                refreshToken: plaudConnections.refreshToken,
                accessExpiresAt: plaudConnections.accessExpiresAt,
                sessionExpiresAt: plaudConnections.sessionExpiresAt,
                apiBase: plaudConnections.apiBase,
                workspaceId: plaudConnections.workspaceId,
            })
            .from(plaudConnections)
            .where(eq(plaudConnections.userId, userId))
            .limit(1),
    ]);
    if (!recording) {
        throw new AppError(
            ErrorCode.RECORDING_NOT_FOUND,
            "Recording not found",
            404,
        );
    }
    if (recording.deviceSn === "local") {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "This recording has no Plaud copy",
            400,
        );
    }
    if (!connection) {
        throw new AppError(
            ErrorCode.PLAUD_NOT_CONNECTED,
            "Connect Plaud before changing its remote copy",
            409,
        );
    }
    return { recording, connection };
}

export async function movePlaudRecordingToTrash(
    userId: string,
    recordingId: string,
): Promise<void> {
    const { recording, connection } = await loadRemoteRecording(
        userId,
        recordingId,
    );
    const client = await createPlaudClient(connection);
    const result = await client.moveFileToTrash(recording.plaudFileId);
    if (result.status !== 0) {
        throw new AppError(
            ErrorCode.PLAUD_API_ERROR,
            result.msg || "Plaud did not move the recording to Trash",
            400,
            { plaudStatus: result.status },
        );
    }
    await db
        .update(recordings)
        .set({ isTrash: true, updatedAt: new Date() })
        .where(
            and(
                eq(recordings.id, recordingId),
                eq(recordings.userId, userId),
                isNull(recordings.deletedAt),
            ),
        );
}

async function findListedRecording(
    client: PlaudClient,
    plaudFileId: string,
): Promise<PlaudRecording | undefined> {
    for (let page = 0; page < PLAUD_LIST_MAX_PAGES; page++) {
        const { data_file_list: files } = await client.getRecordings(
            page * PLAUD_LIST_PAGE_SIZE,
            PLAUD_LIST_PAGE_SIZE,
            0,
            "edit_time",
            true,
        );
        const listed = files.find(({ id }) => id === plaudFileId);
        if (listed || files.length < PLAUD_LIST_PAGE_SIZE) return listed;
    }
    return undefined;
}

async function changedAudioMd5(
    client: PlaudClient,
    recording: {
        plaudFileId: string;
        fileMd5: string;
        plaudVersion: string;
    },
    audio: Buffer,
): Promise<string | null> {
    const downloadedMd5 = createHash("md5").update(audio).digest("hex");
    if (downloadedMd5 === recording.fileMd5) return null;
    // The stored one may be Plaud's own checksum: only a newer version proves a change.
    try {
        const listed = await findListedRecording(client, recording.plaudFileId);
        if (!listed || listed.version_ms <= Number(recording.plaudVersion))
            return null;
        return listed.source === "v4" ? downloadedMd5 : listed.file_md5 || null;
    } catch (error) {
        console.warn(
            "[restore-audio] Plaud's list could not be read, the stored fingerprint stays:",
            error instanceof AppError ? error.code : ErrorCode.INTERNAL_ERROR,
        );
        return null;
    }
}

/**
 * Download a recording's audio from Plaud again after it was erased here.
 * Audio that changed in Plaud meanwhile replaces the old one as in a sync: it
 * gets a new fingerprint, and names on kept transcripts become suggestions.
 */
export async function restoreAudioFromPlaud(
    userId: string,
    recordingId: string,
): Promise<void> {
    const { recording, connection } = await loadRemoteRecording(
        userId,
        recordingId,
    );
    if (recording.cutAt)
        throw new AppError(
            ErrorCode.CONFLICT,
            "Audio from Plaud cannot be restored after a cut",
            409,
        );
    // Shared, the recording is the organization account's to change.
    const refusal = await contentWriterRefusalNow({
        recordingId,
        ownerUserId: userId,
        actorUserId: userId,
    });
    if (refusal) throw writerRefusalError(refusal);
    const client = await createPlaudClient(connection);
    const audio = await client.downloadRecording(recording.plaudFileId, false);
    const sniffed = sniffAudio(audio);
    const changedMd5 = await changedAudioMd5(client, recording, audio);
    const storage = createMediaStorage();
    const orgUserId = await sharingOrgUserId();
    // Written under the recording lock, once it is known to be still the
    // owner's to change: a share landing during the download must not have
    // its audio replaced, nor its retention marker cleared.
    await db.transaction(async (tx) => {
        const [locked] = await tx
            .select({
                deletedAt: recordings.deletedAt,
                cutAt: recordings.cutAt,
                audioReapedAt: recordings.audioReapedAt,
                storagePath: recordings.storagePath,
                fileMd5: recordings.fileMd5,
                plaudVersion: recordings.plaudVersion,
            })
            .from(recordings)
            .where(
                and(
                    eq(recordings.id, recordingId),
                    eq(recordings.userId, userId),
                ),
            )
            .for("update")
            .limit(1);
        if (!locked || locked.deletedAt) {
            throw new AppError(
                ErrorCode.RECORDING_NOT_FOUND,
                "Recording not found",
                404,
            );
        }
        if (locked.cutAt)
            throw new AppError(
                ErrorCode.CONFLICT,
                "Audio from Plaud cannot be restored after a cut",
                409,
            );
        const shared = await contentWriterRefusal(tx, {
            recordingId,
            ownerUserId: userId,
            actorUserId: userId,
            orgUserId,
        });
        if (shared) throw writerRefusalError(shared);
        // A sync brought a newer version during the download.
        if (
            !locked.audioReapedAt &&
            locked.plaudVersion !== recording.plaudVersion
        )
            return;
        await storage.uploadFile(
            locked.storagePath,
            audio,
            sniffed.contentType,
        );
        const fileMd5 = changedMd5 ?? locked.fileMd5;
        if (fileMd5 !== locked.fileMd5)
            await purgeMeetSourceInTx(tx, userId, recordingId);
        await tx
            .update(recordings)
            .set({
                audioReapedAt: null,
                audioEncryption: null,
                downloadedAt: new Date(),
                filesize: audio.length,
                fileMd5,
                waveformPeaks: null,
                updatedAt: new Date(),
            })
            .where(
                and(
                    eq(recordings.id, recordingId),
                    eq(recordings.userId, userId),
                ),
            );
        await audioReplacedInTx(tx, recordingId, {
            from: locked.fileMd5,
            to: fileMd5,
        });
    });
}
