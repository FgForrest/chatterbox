import { NextResponse } from "next/server";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { isLearnAvailableFor } from "@/lib/knowledge/availability";
import {
    finishKnownFactsOnly,
    learnQuickFinishPolicy,
    loadReview,
    requestedReviewSource,
    touchLearnReview,
} from "@/lib/learn/review";
import { needsLearnReview, withoutKnownFacts } from "@/lib/learn/review-policy";
import { resolveItemProfile } from "@/lib/profiles/resolve";
import { requireLearnAccess } from "@/lib/sharing/learn-access";

type IdContext = { params: Promise<{ id: string }> };

/**
 * The latest Learn run in this view and what it proposed: open when ready,
 * with each item's outcome once finished, and why it failed when it did. A
 * run whose last open facts the Almanac learned elsewhere since has nothing
 * left to ask, so its actor opening it finishes it.
 */
export const GET = apiHandler<IdContext>(async (request, context) => {
    const { id } = await (context as IdContext).params;
    const { access, actorUserId } = await requireLearnAccess(request, id);
    let available = false;
    let availabilityReason: "profile_unavailable" | undefined;
    let profile: Awaited<ReturnType<typeof resolveItemProfile>> | null = null;
    try {
        profile = await resolveItemProfile(
            id,
            access.view,
            access.ownerUserId,
            actorUserId,
        );
    } catch (error) {
        if (!(error instanceof AppError) || error.code !== ErrorCode.CONFLICT) {
            throw error;
        }
        availabilityReason = "profile_unavailable";
    }
    if (profile) {
        available = await isLearnAvailableFor(
            actorUserId,
            profile.settings.steps.learn.provider,
        );
    }
    const source = requestedReviewSource(request);
    let review = await loadReview(access, source);
    if (
        review.run?.status === "ready" &&
        review.items.some((item) => item.knownTo === true) &&
        !withoutKnownFacts(review.items).some(needsLearnReview) &&
        (await finishKnownFactsOnly(review.run.id, actorUserId))
    )
        review = await loadReview(access, source);
    const quickFinish =
        profile && review.run?.status === "ready"
            ? await learnQuickFinishPolicy(access, actorUserId)
            : { automaticSummary: false, skipTasks: false };
    return NextResponse.json({
        ...review,
        available,
        quickFinish,
        ...(availabilityReason ? { availabilityReason } : {}),
    });
});

export const PATCH = apiHandler<IdContext>(async (request, context) => {
    const { id } = await (context as IdContext).params;
    const { access } = await requireLearnAccess(request, id);
    await touchLearnReview(access, requestedReviewSource(request));
    return NextResponse.json({ changed: true });
});
