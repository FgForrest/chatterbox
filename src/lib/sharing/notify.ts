import { notifyItemReaders } from "@/db/queries/item-shares";
import { enqueueExportPlansForUser } from "@/lib/folder-exports/jobs";
import { getOrgUserId } from "@/lib/org/config";
import { notifyOrgChange } from "@/lib/org/events";
import { isRecordingShared } from "@/lib/sharing/shared";

/**
 * The Organization view of a recording changed: tell every open tab, and
 * re-plan the organization's filesystem exports, which project that view.
 * Best effort, like every notification: it never fails the change itself.
 */
export async function orgContentChanged(
    recordingId: string,
    origin?: string,
): Promise<void> {
    await notifyOrgChange({
        type: "recording",
        recordingId,
        ...(origin ? { origin } : {}),
    });
    try {
        const orgUserId = await getOrgUserId();
        if (orgUserId) await enqueueExportPlansForUser(orgUserId);
    } catch (error) {
        console.error("[org-events] could not schedule exports:", error);
    }
}

/**
 * Re-plan the folder exports that show an item: its owner's and, while it is
 * published, the Organization's. For a change whose transaction already
 * published its event. Best effort: it never fails the change itself.
 */
export async function replanItemExports(
    ownerUserId: string,
    itemId: string,
): Promise<void> {
    try {
        await enqueueExportPlansForUser(ownerUserId);
        const orgUserId = await getOrgUserId();
        if (orgUserId && (await isRecordingShared(itemId, orgUserId)))
            await enqueueExportPlansForUser(orgUserId);
    } catch (error) {
        console.error("[events] could not schedule exports:", error);
    }
}

/**
 * Tell everybody who can open an item that its content changed: Organization
 * viewers while it is published there, otherwise its owner and the people it
 * is shared with. One event per viewer, because an Organization event also
 * reaches the owner and every receiver.
 *
 * Call it after the change committed, also for a change the owner made in
 * private: the Organization view shows the owner's rows. `origin` is the tab
 * that made the change. Best effort, like every notification: it never fails
 * the change that caused it.
 */
export async function notifyItemChanged(
    itemId: string,
    origin?: string,
): Promise<void> {
    try {
        const orgUserId = await getOrgUserId();
        if (orgUserId && (await isRecordingShared(itemId, orgUserId)))
            await orgContentChanged(itemId, origin);
        else await notifyItemReaders(itemId, origin);
    } catch (error) {
        console.error("[events] could not announce a changed item:", error);
    }
}
