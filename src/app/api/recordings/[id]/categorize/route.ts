import {
    and,
    eq,
    inArray,
    isNotNull,
    isNull,
    ne,
    notInArray,
} from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/db";
import { notifyFolderReceiversInTx } from "@/db/queries/item-shares";
import { lockProfileMutation } from "@/db/queries/profile-mutations";
import {
    dropReleasedAudienceInTx,
    notifyRestrictedAudienceInTx,
} from "@/db/queries/restricted-folders";
import {
    chatterItems,
    itemProcessing,
    mailPendingShares,
    processingProfiles,
    recordingFolderAssignments,
    recordingFolders,
    recordings,
    transcriptions,
} from "@/db/schema";
import { requireApiSession } from "@/lib/auth-server";
import { userCuratesOrganizationNow } from "@/lib/authz/curator";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { readEventOrigin } from "@/lib/events/origin";
import { notifyLibraryChanged } from "@/lib/events/personal";
import {
    lockCategorizableFolderInTx,
    lockItemForFolderMutation,
    lockOrgTree,
    pruneRedundantAssignmentsInTx,
    scheduleFolderExportProjection,
} from "@/lib/folders/folders";
import { localeFromAcceptLanguage } from "@/lib/i18n/config";
import { nudge } from "@/lib/jobs/nudge";
import { getOrgUserId } from "@/lib/org/config";
import {
    MAX_CATEGORIZATION_FOLDERS,
    resolveCategorizationSelection,
} from "@/lib/pipeline/categorization";
import { loadPrivateCategorizationPanel } from "@/lib/pipeline/categorization-presentation";
import { markPhasesOutdatedForProfileChange } from "@/lib/pipeline/outdated";
import { loadFolderWriteProcessing } from "@/lib/pipeline/presentation";
import { recordIntendedPlacementInTx } from "@/lib/pipeline/share-intent";
import { updatePhaseInTx } from "@/lib/pipeline/state";
import { requestAdvanceInTx } from "@/lib/pipeline/trigger";
import type { PhaseRecord } from "@/lib/pipeline/types";
import { bindPlacementProfileInTx } from "@/lib/profiles/placement-binding";
import { resolveSelectedProfile } from "@/lib/profiles/resolve";
import { resolveChannelDefaultProfile } from "@/lib/profiles/resolve-for-placement";
import type { ProfileRecord } from "@/lib/profiles/store";

type IdContext = { params: Promise<{ id: string }> };

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function matchesEarlyTranscript(
    tx: Tx,
    ownerUserId: string,
    itemId: string,
    transcript: PhaseRecord | undefined,
    profile: ProfileRecord,
    revisionId: string | null,
): Promise<boolean> {
    if (
        transcript?.state !== "done" ||
        (transcript.inputs &&
            transcript.inputs.contentSourceId !== "riffado") ||
        !revisionId ||
        profile.currentRevisionId !== revisionId ||
        !("transcribe" in profile.settings.steps)
    )
        return false;
    const step = profile.settings.steps.transcribe;
    if (!step.provider) return false;
    const [stored] = await tx
        .select({
            inputs: transcriptions.inputs,
            audioMd5: recordings.fileMd5,
        })
        .from(transcriptions)
        .innerJoin(
            recordings,
            and(
                eq(recordings.id, transcriptions.recordingId),
                eq(recordings.userId, ownerUserId),
            ),
        )
        .where(
            and(
                eq(transcriptions.recordingId, itemId),
                eq(transcriptions.userId, ownerUserId),
                transcript.inputs
                    ? and(
                          eq(transcriptions.id, transcript.inputs.contentId),
                          eq(
                              transcriptions.revision,
                              transcript.inputs.contentRevision,
                          ),
                      )
                    : undefined,
                eq(transcriptions.source, "riffado"),
                eq(transcriptions.profileRevisionId, revisionId),
            ),
        )
        .limit(1);
    return Boolean(
        stored?.inputs &&
            stored.inputs.contentId === itemId &&
            stored.inputs.contentRevision === stored.audioMd5 &&
            stored.inputs.language === (step.language || null) &&
            stored.inputs.profileProviderId === step.provider.credentialId,
    );
}

const categorizeSchema = z
    .object({
        folderIds: z
            .array(z.string().min(1))
            .min(1)
            .max(MAX_CATEGORIZATION_FOLDERS),
        profileId: z.string().min(1).optional(),
        manualOnly: z.boolean().optional(),
    })
    .strict()
    .refine(({ profileId, manualOnly }) => !(profileId && manualOnly), {
        message: "profileId and manualOnly are mutually exclusive",
    });

function profileSummary(profile: ProfileRecord) {
    return {
        id: profile.id,
        name: profile.name,
        scope: profile.scope,
        channel: profile.channel,
    };
}

async function usableExplicitProfile(input: {
    ownerUserId: string;
    channel: "audio" | "mail";
    profileId: string;
}): Promise<ProfileRecord> {
    const resolved = await resolveSelectedProfile({
        profileId: input.profileId,
        actorUserId: input.ownerUserId,
        view: "private",
    });
    if (!resolved || resolved.profile.channel !== input.channel) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "The profile is not available for this item",
            400,
        );
    }
    return resolved.profile;
}

export const GET = apiHandler<IdContext>(async (request, context) => {
    const session = await requireApiSession(request);
    const { id: itemId } = await (context as IdContext).params;
    const panel = await loadPrivateCategorizationPanel(
        session.user.id,
        itemId,
        session.user.id,
        localeFromAcceptLanguage(request.headers.get("accept-language")),
    );
    if (!panel) throw new AppError(ErrorCode.NOT_FOUND, "Item not found", 404);
    return NextResponse.json(panel, {
        headers: { "Cache-Control": "private, no-store" },
    });
});

export const POST = apiHandler<IdContext>(async (request, context) => {
    const session = await requireApiSession(request);
    const ownerUserId = session.user.id;
    const { id: itemId } = await (context as IdContext).params;
    const parsed = categorizeSchema.safeParse(
        await request.json().catch(() => null),
    );
    if (!parsed.success) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Invalid request body",
            400,
            { issues: parsed.error.issues },
        );
    }

    const {
        item,
        folders,
        retainedFolderIds,
        resolution: placementResolution,
    } = await resolveCategorizationSelection({
        ownerUserId,
        itemId,
        folderIds: parsed.data.folderIds,
    });
    const personalFolderIds = folders
        .filter(({ scope }) => scope === "personal")
        .map(({ folderId }) => folderId);
    const intendedFolderIds = folders
        .filter(({ scope }) => scope === "org")
        .map(({ folderId }) => folderId);

    let selectedProfile: ProfileRecord | null = null;
    let selectedManualOnly: boolean | null = null;
    if (parsed.data.profileId) {
        selectedProfile = await usableExplicitProfile({
            ownerUserId,
            channel: item.kind,
            profileId: parsed.data.profileId,
        });
        selectedManualOnly = false;
    } else if (parsed.data.manualOnly) {
        selectedProfile = await resolveChannelDefaultProfile({
            ownerUserId,
            channel: item.kind,
            view: "private",
        });
        if (!selectedProfile) {
            throw new AppError(
                ErrorCode.CONFLICT,
                "The default processing profile is not available",
                409,
            );
        }
        selectedManualOnly = true;
    }

    const orgUserId = await getOrgUserId();
    const canCurate = await userCuratesOrganizationNow(ownerUserId);
    const result = await db.transaction(async (tx) => {
        if (orgUserId) await lockOrgTree(tx);
        for (const folderId of [...personalFolderIds].sort())
            await lockCategorizableFolderInTx(tx, ownerUserId, folderId);
        await lockItemForFolderMutation(tx, itemId, ownerUserId);
        const [ownedItem] = await tx
            .select({ id: chatterItems.id })
            .from(chatterItems)
            .where(
                and(
                    eq(chatterItems.id, itemId),
                    eq(chatterItems.userId, ownerUserId),
                    isNull(chatterItems.deletedAt),
                ),
            );
        if (!ownedItem)
            throw new AppError(ErrorCode.NOT_FOUND, "Item not found", 404);
        const [current] = await tx
            .select({
                profileId: itemProcessing.profileId,
                profileRevisionId: itemProcessing.profileRevisionId,
                manualOnly: itemProcessing.manualOnly,
                phases: itemProcessing.phases,
            })
            .from(itemProcessing)
            .where(
                and(
                    eq(itemProcessing.itemId, itemId),
                    eq(itemProcessing.userId, ownerUserId),
                    eq(itemProcessing.view, "private"),
                ),
            )
            .for("update")
            .limit(1);
        let profileId = current?.profileId ?? null;
        let profileRevisionId = current?.profileRevisionId ?? null;
        let manualOnly = current?.manualOnly ?? false;
        if (
            !selectedProfile &&
            (!profileId || !profileRevisionId) &&
            !parsed.data.profileId &&
            !parsed.data.manualOnly
        ) {
            if (placementResolution.status === "choose") {
                throw new AppError(
                    ErrorCode.CONFLICT,
                    "Choose a processing profile",
                    409,
                    {
                        candidates: placementResolution.candidates.map(
                            (candidate) =>
                                candidate.kind === "manual_only"
                                    ? { manualOnly: true }
                                    : {
                                          ...profileSummary(candidate.profile),
                                          manualOnly: false,
                                      },
                        ),
                    },
                );
            }
            if (placementResolution.status !== "resolved") {
                throw new AppError(
                    ErrorCode.CONFLICT,
                    "A processing profile is not available yet",
                    409,
                );
            }
            selectedProfile = placementResolution.profile;
            selectedManualOnly = placementResolution.manualOnly;
        }
        if (selectedProfile) {
            await lockProfileMutation(tx, selectedProfile.ownerUserId);
            const [latest] = await tx
                .select({
                    id: processingProfiles.id,
                    revisionId: processingProfiles.currentRevisionId,
                })
                .from(processingProfiles)
                .where(
                    and(
                        eq(processingProfiles.id, selectedProfile.id),
                        eq(
                            processingProfiles.ownerUserId,
                            selectedProfile.ownerUserId,
                        ),
                        eq(processingProfiles.channel, item.kind),
                        isNull(processingProfiles.deletedAt),
                        isNull(processingProfiles.archivedAt),
                    ),
                )
                .limit(1);
            if (!latest?.revisionId) {
                throw new AppError(
                    ErrorCode.CONFLICT,
                    "The processing profile has no current revision",
                    409,
                );
            }
            profileId = latest.id;
            profileRevisionId = latest.revisionId;
            manualOnly = selectedManualOnly ?? false;
        }

        const existingIntents = await tx
            .select({ folderId: mailPendingShares.folderId })
            .from(mailPendingShares)
            .where(
                and(
                    eq(mailPendingShares.itemId, itemId),
                    eq(mailPendingShares.userId, ownerUserId),
                ),
            )
            .for("update");
        const placements = new Map<
            string,
            "filed" | "withheld" | "intended" | "unchanged"
        >();
        const organizationRootPlacementIds: string[] = [];
        let removedWithheldPlacement = false;
        if (orgUserId) {
            const sharedPlacements = await tx
                .select({
                    folderId: recordingFolderAssignments.folderId,
                    withheld: recordingFolderAssignments.withheld,
                    restrictedAt: recordingFolders.restrictedAt,
                    restrictingAt: recordingFolders.restrictingAt,
                })
                .from(recordingFolderAssignments)
                .innerJoin(
                    recordingFolders,
                    and(
                        eq(
                            recordingFolders.id,
                            recordingFolderAssignments.folderId,
                        ),
                        eq(recordingFolders.userId, orgUserId),
                        isNotNull(recordingFolders.parentId),
                    ),
                )
                .where(
                    and(
                        eq(recordingFolderAssignments.itemId, itemId),
                        eq(recordingFolderAssignments.userId, ownerUserId),
                    ),
                );
            for (const {
                folderId,
                withheld,
                restrictedAt,
                restrictingAt,
            } of sharedPlacements) {
                if (
                    (!withheld || restrictedAt || restrictingAt) &&
                    intendedFolderIds.includes(folderId)
                )
                    placements.set(folderId, withheld ? "withheld" : "filed");
            }
            for (const folderId of retainedFolderIds) {
                if (
                    !sharedPlacements.some(
                        (placement) =>
                            placement.folderId === folderId &&
                            placement.withheld,
                    )
                )
                    throw new AppError(
                        ErrorCode.RESTRICTED_FOLDER_NO_ACCESS,
                        ErrorCode.RESTRICTED_FOLDER_NO_ACCESS,
                        403,
                    );
            }
            const organizationRoots = await tx
                .select({ folderId: recordingFolderAssignments.folderId })
                .from(recordingFolderAssignments)
                .innerJoin(
                    recordingFolders,
                    and(
                        eq(
                            recordingFolders.id,
                            recordingFolderAssignments.folderId,
                        ),
                        eq(recordingFolders.userId, orgUserId),
                        isNull(recordingFolders.parentId),
                    ),
                )
                .where(
                    and(
                        eq(recordingFolderAssignments.itemId, itemId),
                        eq(recordingFolderAssignments.userId, ownerUserId),
                    ),
                );
            organizationRootPlacementIds.push(
                ...organizationRoots.map(({ folderId }) => folderId),
            );
            if (
                sharedPlacements.some(
                    ({ folderId, withheld }) =>
                        !withheld && !intendedFolderIds.includes(folderId),
                )
            ) {
                throw new AppError(
                    ErrorCode.CONFLICT,
                    "Unshare it from the Organization folder first",
                    409,
                );
            }
            const removed = sharedPlacements.filter(
                ({ folderId, withheld }) =>
                    withheld && !intendedFolderIds.includes(folderId),
            );
            removedWithheldPlacement = removed.length > 0;
            for (const { folderId } of removed) {
                await notifyRestrictedAudienceInTx(tx, folderId);
                await tx
                    .delete(recordingFolderAssignments)
                    .where(
                        and(
                            eq(recordingFolderAssignments.itemId, itemId),
                            eq(recordingFolderAssignments.userId, ownerUserId),
                            eq(recordingFolderAssignments.folderId, folderId),
                            eq(recordingFolderAssignments.withheld, true),
                        ),
                    );
                await dropReleasedAudienceInTx(tx, folderId);
            }
        }
        const requestedIntents = new Set(
            intendedFolderIds.filter((folderId) => !placements.has(folderId)),
        );
        const organizationIntentChanged =
            existingIntents.length !== requestedIntents.size ||
            existingIntents.some(
                ({ folderId }) => !requestedIntents.has(folderId),
            );

        const ownedPlacements = await tx
            .select({ folderId: recordingFolderAssignments.folderId })
            .from(recordingFolderAssignments)
            .innerJoin(
                recordingFolders,
                and(
                    eq(
                        recordingFolders.id,
                        recordingFolderAssignments.folderId,
                    ),
                    orgUserId
                        ? ne(recordingFolders.userId, orgUserId)
                        : undefined,
                    isNotNull(recordingFolders.parentId),
                ),
            )
            .where(
                and(
                    eq(recordingFolderAssignments.itemId, itemId),
                    eq(recordingFolderAssignments.userId, ownerUserId),
                ),
            );
        const rootPlacements = await tx
            .select({ folderId: recordingFolderAssignments.folderId })
            .from(recordingFolderAssignments)
            .innerJoin(
                recordingFolders,
                and(
                    eq(
                        recordingFolders.id,
                        recordingFolderAssignments.folderId,
                    ),
                    eq(recordingFolders.userId, ownerUserId),
                    isNull(recordingFolders.parentId),
                ),
            )
            .where(
                and(
                    eq(recordingFolderAssignments.itemId, itemId),
                    eq(recordingFolderAssignments.userId, ownerUserId),
                ),
            );
        const ownedPlacementIds = ownedPlacements.map(
            ({ folderId }) => folderId,
        );
        if (ownedPlacementIds.length > 0) {
            await notifyFolderReceiversInTx(tx, ownerUserId, itemId);
            await tx
                .delete(recordingFolderAssignments)
                .where(
                    and(
                        eq(recordingFolderAssignments.itemId, itemId),
                        eq(recordingFolderAssignments.userId, ownerUserId),
                        inArray(
                            recordingFolderAssignments.folderId,
                            ownedPlacementIds,
                        ),
                    ),
                );
        }
        await tx
            .delete(mailPendingShares)
            .where(
                and(
                    eq(mailPendingShares.itemId, itemId),
                    eq(mailPendingShares.userId, ownerUserId),
                    requestedIntents.size
                        ? notInArray(mailPendingShares.folderId, [
                              ...requestedIntents,
                          ])
                        : undefined,
                ),
            );
        if (personalFolderIds.length > 0) {
            await tx.insert(recordingFolderAssignments).values(
                personalFolderIds.map((folderId) => ({
                    itemId,
                    userId: ownerUserId,
                    folderId,
                })),
            );
            for (const folderId of personalFolderIds)
                placements.set(folderId, "filed");
        }
        for (const treeOwnerId of new Set(
            folders
                .filter((folder) => folder.scope === "personal")
                .map((folder) => folder.ownerId),
        )) {
            const pruned = await pruneRedundantAssignmentsInTx(
                tx,
                treeOwnerId,
                itemId,
            );
            for (const folderId of pruned)
                if (placements.has(folderId))
                    placements.set(folderId, "unchanged");
        }
        if (rootPlacements.length > 0) {
            await tx
                .insert(recordingFolderAssignments)
                .values(
                    rootPlacements.map(({ folderId }) => ({
                        itemId,
                        userId: ownerUserId,
                        folderId,
                    })),
                )
                .onConflictDoNothing();
        }
        for (const folderId of requestedIntents) {
            const placement = await recordIntendedPlacementInTx(tx, {
                ownerUserId,
                itemId,
                folderId,
                requestPipeline: false,
                canCurate,
            });
            placements.set(folderId, placement);
        }
        if (orgUserId) {
            const pruned = await pruneRedundantAssignmentsInTx(
                tx,
                orgUserId,
                itemId,
            );
            for (const folderId of pruned)
                if (placements.has(folderId))
                    placements.set(folderId, "unchanged");
            if (organizationRootPlacementIds.length > 0) {
                await tx
                    .insert(recordingFolderAssignments)
                    .values(
                        organizationRootPlacementIds.map((folderId) => ({
                            itemId,
                            userId: ownerUserId,
                            folderId,
                        })),
                    )
                    .onConflictDoNothing();
            }
        }

        const advance = await requestAdvanceInTx(tx, {
            itemId,
            userId: ownerUserId,
            view: "private",
            reason: "categorized",
        });
        if (!advance) {
            throw new AppError(ErrorCode.NOT_FOUND, "Item not found", 404);
        }
        const profileChanged =
            current !== undefined &&
            (current.profileId !== profileId ||
                current.profileRevisionId !== profileRevisionId ||
                current.manualOnly !== manualOnly);
        const now = new Date();
        const phases = profileChanged
            ? markPhasesOutdatedForProfileChange(
                  current.phases,
                  advance.requestedGeneration,
                  now.toISOString(),
              )
            : current?.phases;
        if (
            profileChanged &&
            phases &&
            !current.profileId &&
            current.phases.categorize?.state !== "done" &&
            selectedProfile &&
            (await matchesEarlyTranscript(
                tx,
                ownerUserId,
                itemId,
                current.phases.transcribe,
                selectedProfile,
                profileRevisionId,
            ))
        ) {
            phases.transcribe = current.phases.transcribe;
        }
        await tx
            .update(itemProcessing)
            .set({
                profileId,
                profileRevisionId,
                manualOnly,
                ...(phases ? { phases } : {}),
                updatedAt: now,
            })
            .where(
                and(
                    eq(itemProcessing.itemId, itemId),
                    eq(itemProcessing.userId, ownerUserId),
                    eq(itemProcessing.view, "private"),
                ),
            );
        await updatePhaseInTx(
            tx,
            itemId,
            "private",
            ownerUserId,
            "categorize",
            {
                state: "done",
                reason: "categorized",
                profileChoice:
                    parsed.data.profileId || parsed.data.manualOnly
                        ? "manual"
                        : (current?.phases.categorize?.profileChoice ??
                          "placement"),
                profileSource:
                    parsed.data.profileId || parsed.data.manualOnly
                        ? undefined
                        : selectedProfile &&
                            placementResolution.status === "resolved"
                          ? placementResolution.source
                          : current?.phases.categorize?.profileSource,
                ...(parsed.data.profileId || parsed.data.manualOnly
                    ? { placementProfile: undefined, heldProfiles: undefined }
                    : {
                          placementProfile:
                              current?.phases.categorize?.placementProfile,
                          heldProfiles:
                              current?.phases.categorize?.heldProfiles,
                      }),
                generation: advance.requestedGeneration,
                at: now.toISOString(),
            },
        );
        if (orgUserId && removedWithheldPlacement && !selectedProfile)
            await bindPlacementProfileInTx(tx, {
                itemId,
                ownerUserId,
                orgUserId,
                canReadRestricted: canCurate,
                withdrawal: true,
            });
        return {
            advance,
            organizationIntentChanged,
            placements: [...placements].map(([folderId, placement]) => ({
                folderId,
                placement,
            })),
        };
    });
    await scheduleFolderExportProjection(ownerUserId);
    await notifyLibraryChanged(ownerUserId, readEventOrigin(request.headers));
    if (result.organizationIntentChanged && orgUserId) {
        await scheduleFolderExportProjection(orgUserId);
    }
    nudge();

    return NextResponse.json({
        itemId,
        requestedGeneration: result.advance.requestedGeneration,
        placement: "categorized",
        placements: result.placements,
        ...(await loadFolderWriteProcessing(
            request,
            ownerUserId,
            itemId,
            ownerUserId,
        )),
    });
});
