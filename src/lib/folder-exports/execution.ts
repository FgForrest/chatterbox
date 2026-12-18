import { createHash } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { listScreenshotFiles } from "@/db/queries/recording-screenshot-reads";
import {
    aiEnhancements,
    chatterItems,
    folderExportConfigurations,
    folderExportMaterializations,
    mailMessages,
    recordingScreenshots,
    recordings,
    transcriptions,
} from "@/db/schema";
import { AppError, ErrorCode } from "@/lib/errors";
import {
    folderExportDocumentOptions,
    getRecordingMarkdownDocument,
} from "@/lib/export/document-sidecars";
import { listExportFolderOrganization } from "@/lib/folders/folders";
import {
    ancestorFolderIds,
    descendantFolderIds,
    exportPlacementFolderIds,
} from "@/lib/folders/hierarchy";
import { mailMarkdownDocument } from "@/lib/mail/export-document";
import { readRawMail } from "@/lib/mail/raw-storage";
import { readStoredScreenshot } from "@/lib/recording-sessions/screenshot-storage";
import { sharedItemCondition } from "@/lib/sharing/shared";
import { createMediaStorage } from "@/lib/storage/factory";
import { enqueueExportMaterialization, enqueueExportPlan } from "./jobs";
import { withExportLock } from "./lock";
import { planFolderExport } from "./planner";
import { createExportProvider } from "./provider-factory";
import { resolveFolderExportScope } from "./scope";
import { screenshotVersion } from "./screenshots";
import { recordExportFailure } from "./status";
import {
    type ExportTarget,
    listExportTargets,
    loadExportTarget,
} from "./target";

function digest(value: string | Buffer): string {
    return createHash("sha256").update(value).digest("hex");
}

export async function materializeFolderExport(
    userId: string,
    materializationId: string,
    signal?: AbortSignal,
): Promise<boolean> {
    const [owner] = await db
        .select({
            exportId: folderExportMaterializations.exportConfigurationId,
        })
        .from(folderExportMaterializations)
        .where(
            and(
                eq(folderExportMaterializations.id, materializationId),
                eq(folderExportMaterializations.userId, userId),
            ),
        )
        .limit(1);
    if (!owner) return false;
    // The path is read under the lock, so a rename cannot move it between
    // the read and the write.
    try {
        return await withExportLock(owner.exportId, "shared", () =>
            materializeLocked(
                userId,
                materializationId,
                owner.exportId,
                signal,
            ),
        );
    } catch (error) {
        await recordExportFailure(userId, owner.exportId, error).catch(
            () => {},
        );
        throw error;
    }
}

async function materializeLocked(
    userId: string,
    materializationId: string,
    exportId: string,
    signal: AbortSignal | undefined,
): Promise<boolean> {
    const target = await loadExportTarget(userId, exportId);
    if (!target) return false;
    const {
        contentUserId,
        isOrganization: isOrg,
        restricted,
    } = await resolveFolderExportScope(userId, target.folderId, {
        cleanupRestricted: true,
    });
    if (restricted) {
        await enqueueExportPlan(userId, exportId);
        return false;
    }
    const [state] = await db
        .select({
            id: folderExportMaterializations.id,
            placementFolderId: folderExportMaterializations.placementFolderId,
            recordingId: folderExportMaterializations.itemId,
            artifactId: folderExportMaterializations.artifactId,
            artifactType: folderExportMaterializations.artifactType,
            format: folderExportMaterializations.format,
            artifactVersion: folderExportMaterializations.artifactVersion,
            logicalPath: folderExportMaterializations.logicalPath,
            expected: folderExportMaterializations.expected,
            status: folderExportMaterializations.status,
            exportId: folderExportMaterializations.exportConfigurationId,
            storagePath: recordings.storagePath,
            fileMd5: recordings.fileMd5,
            plaudVersion: recordings.plaudVersion,
            filesize: recordings.filesize,
            audioReapedAt: recordings.audioReapedAt,
            rawHash: mailMessages.rawHash,
            rawStoragePath: mailMessages.rawStoragePath,
            ownerUserId: chatterItems.userId,
        })
        .from(folderExportMaterializations)
        .innerJoin(
            folderExportConfigurations,
            eq(
                folderExportConfigurations.id,
                folderExportMaterializations.exportConfigurationId,
            ),
        )
        .innerJoin(
            chatterItems,
            eq(chatterItems.id, folderExportMaterializations.itemId),
        )
        .leftJoin(
            recordings,
            and(
                eq(recordings.id, chatterItems.id),
                eq(recordings.userId, chatterItems.userId),
            ),
        )
        .leftJoin(
            mailMessages,
            and(
                eq(mailMessages.id, chatterItems.id),
                eq(mailMessages.userId, chatterItems.userId),
            ),
        )
        .where(
            and(
                eq(folderExportMaterializations.id, materializationId),
                eq(folderExportMaterializations.userId, userId),
                eq(folderExportConfigurations.userId, userId),
                eq(folderExportMaterializations.revocationPending, false),
                isNull(chatterItems.deletedAt),
                isOrg
                    ? sharedItemCondition(contentUserId, chatterItems.id)
                    : eq(chatterItems.userId, userId),
            ),
        )
        .limit(1);
    if (!state || !state.expected || state.status === "exported") return false;
    const exportFolderId = target.folderId;
    async function exportable() {
        if (!isOrg) return true;
        const [current] = await db
            .select({ revoked: folderExportMaterializations.revocationPending })
            .from(folderExportMaterializations)
            .where(
                and(
                    eq(folderExportMaterializations.id, state.id),
                    eq(folderExportMaterializations.userId, userId),
                ),
            );
        if (!current || current.revoked) {
            await enqueueExportPlan(userId, state.exportId);
            return false;
        }
        const organization = await listExportFolderOrganization(contentUserId);
        if (
            exportPlacementFolderIds(
                organization.folders,
                organization.assignments,
                state.recordingId,
                exportFolderId,
            ).includes(state.placementFolderId)
        )
            return true;
        await markProjectionStale(userId, state.id);
        await enqueueExportPlan(userId, state.exportId);
        return false;
    }
    if (!(await exportable())) return false;

    await db
        .update(folderExportMaterializations)
        .set({
            status: "in_progress",
            attempts: sqlIncrement(folderExportMaterializations.attempts),
            lastError: null,
            updatedAt: new Date(),
        })
        .where(
            and(
                eq(folderExportMaterializations.id, state.id),
                eq(folderExportMaterializations.userId, userId),
            ),
        );

    try {
        const provider = await createExportProvider(target);
        const options = {
            version: state.artifactVersion,
            format: state.format,
        };
        if (state.artifactType === "audio") {
            if (state.storagePath === null || state.audioReapedAt) {
                // Retention removed the audio: nothing to write it from.
                await markProjectionStale(userId, state.id);
                return false;
            }
            const currentVersion = digest(
                [
                    state.fileMd5,
                    state.plaudVersion,
                    state.storagePath,
                    state.filesize,
                ].join(":"),
            );
            if (currentVersion !== state.artifactVersion) {
                await markProjectionStale(userId, state.id);
                await enqueueExportPlan(userId, state.exportId);
                return false;
            }
            const storage = createMediaStorage();
            const content = await storage.downloadStream(state.storagePath);
            try {
                if (!(await exportable())) return false;
                await provider.materialize(state.logicalPath, content, options);
            } finally {
                content.destroy();
            }
        } else if (state.artifactType === "mail") {
            // The owner's alone; gone once retention removed it.
            if (isOrg || !state.rawStoragePath) {
                await markProjectionStale(userId, state.id);
                return false;
            }
            if (state.rawHash !== state.artifactVersion) {
                await markProjectionStale(userId, state.id);
                await enqueueExportPlan(userId, state.exportId);
                return false;
            }
            await provider.materialize(
                state.logicalPath,
                await readRawMail(state.ownerUserId, state.rawStoragePath),
                options,
            );
        } else if (state.artifactType === "mail_document") {
            const document = await mailMarkdownDocument({
                viewerUserId: contentUserId,
                ownerUserId: state.ownerUserId,
                itemId: state.recordingId,
            });
            const content = document === null ? null : Buffer.from(document);
            if (!content || digest(content) !== state.artifactVersion) {
                await markProjectionStale(userId, state.id);
                await enqueueExportPlan(userId, state.exportId);
                return false;
            }
            if (!(await exportable())) return false;
            await provider.materialize(state.logicalPath, content, options);
        } else if (state.artifactType === "screenshot") {
            const loadPlanned = async () => {
                const [shot] = await listScreenshotFiles(
                    db,
                    and(
                        eq(recordings.id, state.recordingId),
                        eq(recordings.userId, state.ownerUserId),
                        eq(recordingScreenshots.id, state.artifactId),
                    ),
                );
                return shot && screenshotVersion(shot) === state.artifactVersion
                    ? shot
                    : null;
            };
            const shot = await loadPlanned();
            let image: Buffer | null = null;
            try {
                image =
                    shot &&
                    (await readStoredScreenshot(
                        { ...shot, userId: state.ownerUserId },
                        signal,
                    ));
            } catch (error) {
                if (
                    !(error instanceof AppError) ||
                    error.code !== ErrorCode.RECORDING_NOT_FOUND
                )
                    throw error;
                // Not thrown: one lost original is no failure of the export.
                await markMaterializationFailed(
                    userId,
                    state.id,
                    "The screenshot's original is missing from storage",
                );
                return false;
            }
            // Checked again: it may be deleted or cut while it is read.
            if (!image || !(await loadPlanned())) {
                await markProjectionStale(userId, state.id);
                await enqueueExportPlan(userId, state.exportId);
                return false;
            }
            if (!(await exportable())) return false;
            await provider.materialize(state.logicalPath, image, options);
        } else {
            // The owner's rows, for the Organization's export too: a shared
            // recording is one recording.
            const source =
                state.artifactType === "transcript"
                    ? await db
                          .select({
                              source: transcriptions.source,
                              userId: transcriptions.userId,
                          })
                          .from(transcriptions)
                          .where(
                              and(
                                  eq(transcriptions.id, state.artifactId),
                                  eq(
                                      transcriptions.recordingId,
                                      state.recordingId,
                                  ),
                                  eq(transcriptions.userId, state.ownerUserId),
                              ),
                          )
                          .limit(1)
                    : await db
                          .select({
                              source: aiEnhancements.source,
                              userId: aiEnhancements.userId,
                          })
                          .from(aiEnhancements)
                          .where(
                              and(
                                  eq(aiEnhancements.id, state.artifactId),
                                  eq(aiEnhancements.itemId, state.recordingId),
                                  eq(aiEnhancements.userId, state.ownerUserId),
                              ),
                          )
                          .limit(1);
            const document = source[0]
                ? await getRecordingMarkdownDocument(
                      source[0].userId,
                      state.recordingId,
                      state.artifactType,
                      folderExportDocumentOptions(
                          source[0].source,
                          isOrg,
                          state.format,
                      ),
                  )
                : null;
            if (!document) {
                await markProjectionStale(userId, state.id);
                await enqueueExportPlan(userId, state.exportId);
                return false;
            }
            const content = Buffer.from(document.content);
            if (digest(content) !== state.artifactVersion) {
                await markProjectionStale(userId, state.id);
                await enqueueExportPlan(userId, state.exportId);
                return false;
            }
            if (!(await exportable())) return false;
            await provider.materialize(state.logicalPath, content, options);
        }
        await db
            .update(folderExportMaterializations)
            .set({
                status: "exported",
                lastError: null,
                exportedAt: new Date(),
                updatedAt: new Date(),
            })
            .where(
                and(
                    eq(folderExportMaterializations.id, state.id),
                    eq(folderExportMaterializations.userId, userId),
                    eq(
                        folderExportMaterializations.artifactVersion,
                        state.artifactVersion,
                    ),
                    eq(folderExportMaterializations.expected, true),
                ),
            );
        return true;
    } catch (error) {
        await markMaterializationFailed(
            userId,
            state.id,
            error instanceof Error ? error.message : String(error),
        );
        await recordExportFailure(userId, state.exportId, error).catch(
            () => {},
        );
        throw error;
    }
}

export async function reconcileFolderExport(
    userId: string,
    selectedFolderId: string,
): Promise<{ checked: number; pending: number }> {
    const { contentUserId, restricted, parentId } =
        await resolveFolderExportScope(userId, selectedFolderId, {
            cleanupRestricted: true,
        });
    const organization = await listExportFolderOrganization(contentUserId);
    if (
        !restricted &&
        !organization.folders.some((folder) => folder.id === selectedFolderId)
    ) {
        return { checked: 0, pending: 0 };
    }
    const ancestors = ancestorFolderIds(
        organization.folders,
        restricted ? (parentId ?? selectedFolderId) : selectedFolderId,
    );
    ancestors.add(selectedFolderId);
    const subtree = descendantFolderIds(organization.folders, selectedFolderId);
    const configurations = (await listExportTargets(userId)).filter((target) =>
        ancestors.has(target.folderId),
    );
    if (configurations.length === 0) return { checked: 0, pending: 0 };
    for (const configuration of configurations) {
        await planFolderExport(userId, configuration.id, { verify: true });
    }
    if (restricted) return { checked: 0, pending: 0 };
    let checked = 0;
    let pending = 0;
    for (const configuration of configurations) {
        const result = await withExportLock(configuration.id, "shared", () =>
            checkMaterializations(userId, configuration, subtree),
        );
        checked += result.checked;
        pending += result.pending;
    }
    return { checked, pending };
}

/** Compares one export's expected files with the target, under its lock. */
async function checkMaterializations(
    userId: string,
    configuration: ExportTarget,
    subtree: ReadonlySet<string>,
): Promise<{ checked: number; pending: number }> {
    await resolveFolderExportScope(userId, configuration.folderId);
    const provider = await createExportProvider(configuration);
    const states = await db
        .select({
            id: folderExportMaterializations.id,
            logicalPath: folderExportMaterializations.logicalPath,
            expectedSize: folderExportMaterializations.expectedSize,
            version: folderExportMaterializations.artifactVersion,
            format: folderExportMaterializations.format,
        })
        .from(folderExportMaterializations)
        .where(
            and(
                eq(folderExportMaterializations.userId, userId),
                eq(folderExportMaterializations.expected, true),
                eq(
                    folderExportMaterializations.exportConfigurationId,
                    configuration.id,
                ),
                inArray(folderExportMaterializations.placementFolderId, [
                    ...subtree,
                ]),
            ),
        );
    let pending = 0;
    for (const state of states) {
        const exists = await provider.exists(state.logicalPath, {
            size: state.expectedSize,
            version: state.version,
            format: state.format,
        });
        if (exists) {
            await db
                .update(folderExportMaterializations)
                .set({
                    status: "exported",
                    exportedAt: new Date(),
                    updatedAt: new Date(),
                })
                .where(
                    and(
                        eq(folderExportMaterializations.id, state.id),
                        eq(folderExportMaterializations.userId, userId),
                    ),
                );
        } else {
            await db
                .update(folderExportMaterializations)
                .set({ status: "pending", updatedAt: new Date() })
                .where(
                    and(
                        eq(folderExportMaterializations.id, state.id),
                        eq(folderExportMaterializations.userId, userId),
                    ),
                );
            await enqueueExportMaterialization(userId, state.id);
            pending += 1;
        }
    }
    return { checked: states.length, pending };
}

function sqlIncrement(column: typeof folderExportMaterializations.attempts) {
    return sql`${column} + 1`;
}

async function markMaterializationFailed(
    userId: string,
    id: string,
    message: string,
): Promise<void> {
    await db
        .update(folderExportMaterializations)
        .set({
            status: "failed",
            lastError: message.slice(0, 2000),
            updatedAt: new Date(),
        })
        .where(
            and(
                eq(folderExportMaterializations.id, id),
                eq(folderExportMaterializations.userId, userId),
            ),
        );
}

async function markProjectionStale(userId: string, id: string): Promise<void> {
    await db
        .update(folderExportMaterializations)
        .set({ expected: false, status: "pending", updatedAt: new Date() })
        .where(
            and(
                eq(folderExportMaterializations.id, id),
                eq(folderExportMaterializations.userId, userId),
            ),
        );
}
