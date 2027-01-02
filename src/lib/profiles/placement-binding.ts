import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { db } from "@/db";
import { settleTerminalJobInTx } from "@/db/queries/async-jobs";
import { lockProfileRevisionInTx } from "@/db/queries/profile-revision-guard";
import {
    placementVisibleCondition,
    restrictedMemberCondition,
} from "@/db/queries/restricted-folders";
import {
    asyncJobs,
    chatterItems,
    itemProcessing,
    learnRuns,
    processingProfiles,
    recordingFolderAssignments,
    recordingFolders,
} from "@/db/schema";
import { AppError, ErrorCode } from "@/lib/errors";
import { releaseAutoLearnHoldInTx } from "@/lib/learn/auto-learn";
import { LEARN_JOB_KIND } from "@/lib/learn/learn-job";
import type { PhaseRecord, ProfileStepName } from "@/lib/pipeline/types";
import { stepIsAutomatic } from "@/lib/profiles/automatic";
import { loadItemProfileRevision } from "@/lib/profiles/resolve";
import {
    resolveChannelDefaultProfile,
    resolveProfileForPlacements,
} from "@/lib/profiles/resolve-for-placement";
import type { ProfileSettings } from "@/lib/profiles/settings";
import { TITLE_JOB_KIND } from "@/lib/recordings/title-job";
import { TRIM_JOB_KIND } from "@/lib/recordings/trim-job";
import { recordingJobSubject } from "@/lib/sharing/view";
import { SUMMARY_JOB_KIND } from "@/lib/summary/summary-job";
import { TOPICS_JOB_KIND } from "@/lib/topics/topics-job";
import { TRANSCRIPTION_JOB_KIND } from "@/lib/transcription/transcription-job";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const JOB_STEPS: Record<string, ProfileStepName> = {
    [SUMMARY_JOB_KIND]: "summary",
    [TOPICS_JOB_KIND]: "topics",
    [TITLE_JOB_KIND]: "title",
    [TRANSCRIPTION_JOB_KIND]: "transcribe",
    [LEARN_JOB_KIND]: "learn",
    [TRIM_JOB_KIND]: "trim",
};

/** Bind future steps to the current placement while the caller holds the item lock. */
export async function bindPlacementProfileInTx(
    tx: Tx,
    input: {
        itemId: string;
        ownerUserId: string;
        orgUserId: string;
        canReadRestricted?: boolean;
        destinationFolderId?: string;
        preserveFolderChoice?: boolean;
        withdrawal?: boolean;
    },
): Promise<void> {
    const ownedProcessing = and(
        eq(itemProcessing.itemId, input.itemId),
        eq(itemProcessing.userId, input.ownerUserId),
        eq(itemProcessing.view, "private"),
    );
    const [processing] = await tx
        .select()
        .from(itemProcessing)
        .where(ownedProcessing)
        .for("update")
        .limit(1);
    if (!processing) return;
    const previousChoice = processing.phases.categorize?.profileChoice;
    if (previousChoice === "manual") return;
    const [item] = await tx
        .select({ kind: chatterItems.kind })
        .from(chatterItems)
        .where(
            and(
                eq(chatterItems.id, input.itemId),
                eq(chatterItems.userId, input.ownerUserId),
            ),
        )
        .limit(1);
    if (!item || item.kind === "meeting") return;
    const phases = processing.phases;
    const categorized = phases.categorize ?? {
        state: "pending" as const,
        reason: "placement",
        generation: processing.requestedGeneration,
        at: new Date().toISOString(),
    };
    const placements = await tx
        .select({
            folderId: recordingFolders.id,
            ownerId: recordingFolders.userId,
            withheld: recordingFolderAssignments.withheld,
            restrictedAt: recordingFolders.restrictedAt,
            restrictingAt: recordingFolders.restrictingAt,
            visible: sql<boolean>`coalesce(${and(
                placementVisibleCondition({
                    userId: input.ownerUserId,
                    isCurator: input.canReadRestricted ?? false,
                }),
                input.canReadRestricted
                    ? undefined
                    : or(
                          isNull(recordingFolders.restrictingAt),
                          restrictedMemberCondition(input.ownerUserId),
                      ),
            )}, false)`,
        })
        .from(recordingFolderAssignments)
        .innerJoin(
            recordingFolders,
            eq(recordingFolders.id, recordingFolderAssignments.folderId),
        )
        .where(
            and(
                eq(recordingFolderAssignments.itemId, input.itemId),
                eq(recordingFolderAssignments.userId, input.ownerUserId),
                inArray(recordingFolders.userId, [
                    input.ownerUserId,
                    input.orgUserId,
                ]),
            ),
        );
    if (!previousChoice && processing.profileId) {
        const automatic = await resolveProfileForPlacements({
            ownerUserId: input.ownerUserId,
            itemId: input.itemId,
            channel: item.kind,
            folderIds: placements
                .filter((row) => row.ownerId === input.ownerUserId)
                .map((row) => row.folderId),
            view: "private",
            executor: tx,
            isCurator: input.canReadRestricted ?? false,
            organizationUserId: input.orgUserId,
            ignoreItemAssignment: true,
            seedProfiles: false,
            throwOnUnavailable: false,
        });
        if (
            automatic.status !== "resolved" ||
            automatic.profile.id !== processing.profileId
        )
            return;
    }
    const previous = categorized.placementProfile ?? {
        profileId: processing.profileId,
        profileRevisionId: processing.profileRevisionId,
        manualOnly: processing.manualOnly,
    };
    const organizationPlacements = placements.filter(
        (row) => row.ownerId === input.orgUserId,
    );
    const open = organizationPlacements.filter(
        (row) => !row.withheld && !row.restrictedAt && !row.restrictingAt,
    );
    const destination = organizationPlacements.find(
        (row) => row.folderId === input.destinationFolderId,
    );
    const shared = open.length > 0;
    if (
        !destination &&
        !shared &&
        organizationPlacements.some((row) => !row.visible)
    )
        return;

    const resolveAsOrganization = Boolean(destination || shared);
    const folderIds = destination
        ? [destination.folderId]
        : (shared ? open : placements)
              .filter((row) => row.visible)
              .map((row) => row.folderId);
    if (
        !resolveAsOrganization &&
        !organizationPlacements.length &&
        !input.withdrawal &&
        !categorized.placementProfile
    )
        return;

    if (categorized.profileSource === "folder" && input.preserveFolderChoice)
        return;

    const resolution = await resolveProfileForPlacements({
        ownerUserId: input.ownerUserId,
        itemId: input.itemId,
        channel: item.kind,
        folderIds,
        view: resolveAsOrganization ? "org" : "private",
        executor: tx,
        isCurator: input.canReadRestricted ?? false,
        organizationUserId: input.orgUserId,
        ignoreItemAssignment: true,
        seedProfiles: false,
        throwOnUnavailable: false,
    });
    const profileSource =
        resolution.status === "resolved" ? resolution.source : undefined;
    if (
        resolveAsOrganization &&
        profileSource !== "folder" &&
        categorized.profileSource === "folder" &&
        previous.profileId
    ) {
        const [organizationProfile] = await tx
            .select({ id: processingProfiles.id })
            .from(processingProfiles)
            .where(
                and(
                    eq(processingProfiles.id, previous.profileId),
                    eq(processingProfiles.ownerUserId, input.orgUserId),
                    eq(processingProfiles.scope, "organization"),
                ),
            )
            .limit(1);
        if (organizationProfile) return;
    }
    const withdrawing = input.withdrawal && !organizationPlacements.length;
    if (resolution.status !== "resolved" && !withdrawing) return;
    if (!resolveAsOrganization && !withdrawing && profileSource !== "folder")
        return;

    const profileOwnerUserId =
        resolution.status === "resolved"
            ? resolution.profile.ownerUserId
            : null;
    const placementProfile =
        resolution.status === "resolved" && resolution.profile.currentRevisionId
            ? {
                  profileId: resolution.profile.id,
                  profileRevisionId:
                      profileSource === "folder" &&
                      categorized.profileSource === "folder" &&
                      previous.profileId === resolution.profile.id &&
                      previous.profileRevisionId
                          ? previous.profileRevisionId
                          : resolution.profile.currentRevisionId,
                  manualOnly: resolution.manualOnly,
              }
            : undefined;
    if (placementProfile && profileOwnerUserId) {
        try {
            await lockProfileRevisionInTx(
                tx,
                profileOwnerUserId,
                placementProfile.profileRevisionId,
            );
        } catch (error) {
            if (
                !(error instanceof AppError) ||
                error.code !== ErrorCode.CONFLICT
            )
                throw error;
            console.warn(
                "Placement profile revision disappeared before binding",
                {
                    itemId: input.itemId,
                    profileRevisionId: placementProfile.profileRevisionId,
                },
            );
            return;
        }
    }
    const jobs = await tx
        .select({
            id: asyncJobs.id,
            kind: asyncJobs.kind,
            status: asyncJobs.status,
            payload: asyncJobs.payload,
        })
        .from(asyncJobs)
        .where(
            and(
                eq(asyncJobs.userId, input.ownerUserId),
                inArray(asyncJobs.subjectId, [
                    recordingJobSubject(input.itemId, "private"),
                    recordingJobSubject(input.itemId, "org"),
                ]),
                inArray(asyncJobs.status, ["pending", "processing"]),
                inArray(asyncJobs.kind, Object.keys(JOB_STEPS)),
            ),
        )
        .orderBy(asyncJobs.id)
        .for("update");
    const oldRevision =
        previous.profileRevisionId ??
        (jobs.some((job) => job.status === "processing")
            ? (
                  await resolveChannelDefaultProfile({
                      ownerUserId: input.ownerUserId,
                      channel: item.kind,
                      view: "private",
                      seedProfiles: false,
                      throwOnUnavailable: false,
                      executor: tx,
                      organizationUserId: input.orgUserId,
                  })
              )?.currentRevisionId
            : undefined);
    const newRevision =
        placementProfile?.profileRevisionId ?? processing.profileRevisionId;
    const newSettings =
        placementProfile && resolution.status === "resolved"
            ? newRevision === resolution.profile.currentRevisionId
                ? resolution.profile.settings
                : (
                      await loadItemProfileRevision({
                          itemId: input.itemId,
                          ownerUserId: input.ownerUserId,
                          revisionId: placementProfile.profileRevisionId,
                          executor: tx,
                      })
                  ).settings
            : undefined;
    const heldProfiles: NonNullable<PhaseRecord["heldProfiles"]> = {};
    for (const job of jobs) {
        const step = JOB_STEPS[job.kind];
        if (!step || job.status !== "processing") continue;
        const held = categorized.heldProfiles?.[step];
        const revision =
            held?.jobId === job.id ? held.profileRevisionId : oldRevision;
        if (revision && revision !== newRevision)
            heldProfiles[step] = { jobId: job.id, profileRevisionId: revision };
    }
    await tx
        .update(itemProcessing)
        .set({
            ...(!processing.profileId && placementProfile
                ? {
                      profileId: placementProfile.profileId,
                      profileRevisionId: placementProfile.profileRevisionId,
                      manualOnly: placementProfile.manualOnly,
                  }
                : {}),
            phases: {
                ...phases,
                ...(phases.trim &&
                newRevision &&
                jobs.some(
                    (job) =>
                        job.id === phases.trim?.jobId &&
                        job.status === "pending",
                )
                    ? {
                          trim: {
                              ...phases.trim,
                              profileRevisionId: newRevision,
                          },
                      }
                    : {}),
                categorize: {
                    ...categorized,
                    profileChoice: "placement",
                    profileSource,
                    placementProfile,
                    heldProfiles,
                },
            },
            updatedAt: new Date(),
        })
        .where(ownedProcessing);
    await rebindPendingJobsInTx(
        tx,
        input,
        jobs,
        newRevision,
        placementProfile?.manualOnly ?? false,
        newSettings,
    );
}

async function rebindPendingJobsInTx(
    tx: Tx,
    input: { itemId: string; ownerUserId: string; orgUserId: string },
    jobs: Pick<
        typeof asyncJobs.$inferSelect,
        "id" | "kind" | "status" | "payload"
    >[],
    revisionId: string | null,
    manualOnly: boolean,
    settings: ProfileSettings | undefined,
): Promise<void> {
    const disabledReason = (step: ProfileStepName) =>
        manualOnly
            ? "manual_only"
            : settings && !stepIsAutomatic(settings, step)
              ? "profile_off"
              : undefined;
    for (const job of jobs) {
        if (job.status !== "pending" || job.payload.trigger === "manual")
            continue;
        const step = JOB_STEPS[job.kind];
        if (!step) continue;
        const reason = disabledReason(step);
        if (
            job.kind === LEARN_JOB_KIND &&
            typeof job.payload.runId === "string"
        ) {
            const runWhere = and(
                eq(learnRuns.id, job.payload.runId),
                eq(learnRuns.jobId, job.id),
                eq(learnRuns.userId, input.ownerUserId),
                eq(learnRuns.itemId, input.itemId),
                eq(learnRuns.trigger, "auto"),
                inArray(learnRuns.status, ["queued", "running"]),
            );
            if (reason) {
                const now = new Date();
                const [run] = await tx
                    .update(learnRuns)
                    .set({
                        status: "failed",
                        errorCode: reason,
                        finishedAt: now,
                        updatedAt: now,
                    })
                    .where(runWhere)
                    .returning({ id: learnRuns.id });
                if (!run) continue;
            } else {
                await tx
                    .update(learnRuns)
                    .set({
                        profileRevisionId: revisionId,
                        updatedAt: new Date(),
                    })
                    .where(runWhere);
            }
        } else if (
            !reason &&
            revisionId &&
            typeof job.payload.profileRevisionId === "string" &&
            job.payload.profileRevisionId !== revisionId
        ) {
            await tx
                .update(asyncJobs)
                .set({
                    payload: { ...job.payload, profileRevisionId: revisionId },
                    updatedAt: new Date(),
                })
                .where(
                    and(
                        eq(asyncJobs.id, job.id),
                        eq(asyncJobs.userId, input.ownerUserId),
                    ),
                );
        }
        if (reason) {
            await settleTerminalJobInTx(tx, {
                jobId: job.id,
                cancelForUserId: input.ownerUserId,
                status: "failed",
                code: reason,
                result: { outcome: { kind: "skipped", reason } },
            });
        }
    }
    if (disabledReason("learn"))
        await releaseAutoLearnHoldInTx(tx, input.itemId, input.orgUserId, {
            ownerUserId: input.ownerUserId,
        });
}
