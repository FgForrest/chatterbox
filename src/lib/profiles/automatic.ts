import { and, eq } from "drizzle-orm";
import type { db } from "@/db";
import { lockPipelineTargetsInTx } from "@/db/queries/pipeline-jobs";
import { itemProcessing } from "@/db/schema";
import { effectiveManualOnly } from "@/lib/pipeline/effective-profile";
import type { ProfileStepName } from "@/lib/pipeline/types";
import type { RecordingView } from "@/lib/sharing/view";
import { resolveItemProfile } from "./resolve";
import type { ProfileSettings } from "./settings";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Target = { itemId: string; userId: string };

/** Whether the recipe enables the step when no person requested it. */
export function stepIsAutomatic(
    settings: ProfileSettings,
    step: ProfileStepName,
): boolean {
    const steps: Partial<Record<ProfileStepName, { automatic: boolean }>> =
        settings.steps;
    return steps[step]?.automatic === true;
}

/** Read the assignment under the same processing lock used by placement and enqueue. */
export async function lockProfileAssignmentInTx(
    tx: Tx,
    target: Target,
    create: boolean,
) {
    await lockPipelineTargetsInTx(tx, [target], create);
    const [processing] = await tx
        .select()
        .from(itemProcessing)
        .where(
            and(
                eq(itemProcessing.itemId, target.itemId),
                eq(itemProcessing.userId, target.userId),
                eq(itemProcessing.view, "private"),
            ),
        )
        .limit(1);
    return processing;
}

/** Recheck current placement policy for a queued step that resolves its recipe at execution. */
export async function mayEnqueueAutomaticStepInTx(
    tx: Tx,
    target: Target,
    step: ProfileStepName,
    view: RecordingView = "private",
    actorUserId = target.userId,
): Promise<boolean> {
    const processing = await lockProfileAssignmentInTx(tx, target, true);
    if (effectiveManualOnly(processing)) return false;
    if (
        !processing?.profileId &&
        !processing?.phases.categorize?.placementProfile
    )
        return true;
    const profile = await resolveItemProfile(
        target.itemId,
        view,
        target.userId,
        actorUserId,
        undefined,
        undefined,
        tx,
    );
    return !profile.manualOnly && stepIsAutomatic(profile.settings, step);
}
