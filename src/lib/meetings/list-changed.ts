import { notifyLibraryChanged } from "@/lib/events/personal";
import { orgTreeChanged } from "@/lib/folders/folders";

/**
 * Tell open pages that a meeting appeared in their lists, changed there or disappeared: everybody when
 * it is filed in the Organization, otherwise the people named. Its receivers learn of it inside the
 * transaction (`notifyItemReceiversInTx`). Call it after the change committed.
 */
export async function meetingListChanged(
    shared: boolean,
    userIds: readonly string[],
    origin?: string,
): Promise<void> {
    if (shared) {
        await orgTreeChanged();
        return;
    }
    for (const userId of new Set(userIds))
        await notifyLibraryChanged(userId, origin);
}
