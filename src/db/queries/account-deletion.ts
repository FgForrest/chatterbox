import { eq } from "drizzle-orm";
import { db } from "@/db";
import { removeAccountAgendaTaskSourcesInTx } from "@/db/queries/account-agenda-sources";
import {
    learnSeenOrganizationScopeInTx,
    removeLearnSeenSourcesInTx,
} from "@/db/queries/learn-seen-sources";
import { queueAccountScreenshotDeletionsInTx } from "@/db/queries/storage-deletions";
import { chatterItems, users } from "@/db/schema";
import { retryOnDeadlock } from "@/lib/deadlock-retry";
import { blockUserAddressesInTx } from "@/lib/mail/address-blocking";

/**
 * Hard-delete a user and everything that cascades from them. Their screenshots
 * are queued for erasure; the stored audio and mail are the caller's to remove.
 * Returns whether this call deleted the user.
 */
export async function deleteUser(userId: string): Promise<boolean> {
    return retryOnDeadlock(
        () =>
            db.transaction(async (tx) => {
                const [user] = await tx
                    .select({ id: users.id })
                    .from(users)
                    .where(eq(users.id, userId))
                    .limit(1)
                    .for("update");
                if (!user) return false;

                // Their mail addresses stay taken, blocked for good.
                await blockUserAddressesInTx(tx, userId);
                const orgUserId = await learnSeenOrganizationScopeInTx(tx);
                await removeAccountAgendaTaskSourcesInTx(tx, userId, orgUserId);
                const ownedItems =
                    orgUserId && orgUserId !== userId
                        ? await tx
                              .select({ id: chatterItems.id })
                              .from(chatterItems)
                              .where(eq(chatterItems.userId, userId))
                        : [];
                await queueAccountScreenshotDeletionsInTx(tx, userId);
                const deleted = await tx
                    .delete(users)
                    .where(eq(users.id, userId))
                    .returning({ id: users.id });
                if (orgUserId && ownedItems.length && deleted.length) {
                    await removeLearnSeenSourcesInTx(
                        tx,
                        orgUserId,
                        ownedItems.map(({ id }) => id),
                    );
                }
                return deleted.length > 0;
            }),
        { retrySerialization: true },
    );
}
