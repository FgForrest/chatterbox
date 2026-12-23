/**
 * Whether Learn can run: for whom, and with what.
 *
 * Learn reads recordings with the provider resolved for the actor. Without
 * the embedding service it still runs, matching names by their words only,
 * and says so.
 */

import { resolveStepProviderSelection } from "@/lib/profiles/providers";
import type { ProviderPin } from "@/lib/profiles/settings";

/**
 * Learn can run for `userId`: the item pin, personal defaults, or
 * Organization defaults resolve to a chat provider.
 */
export async function isLearnAvailableFor(
    userId: string,
    pin: ProviderPin | null = null,
): Promise<boolean> {
    try {
        await resolveStepProviderSelection({
            step: "learn",
            pin,
            actorUserId: userId,
        });
        return true;
    } catch {
        return false;
    }
}

/**
 * Automatic Learn is offered to `userId`: wherever Learn can run for them.
 * It stays off until they turn it on.
 */
export function isAutoLearnOffered(userId: string): Promise<boolean> {
    return isLearnAvailableFor(userId);
}
