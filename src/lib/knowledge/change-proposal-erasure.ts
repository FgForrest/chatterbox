import { eq } from "drizzle-orm";
import type { db } from "@/db";
import { almanacChangeProposals } from "@/db/schema";
import { decryptJsonField, encryptJsonField } from "@/lib/encryption/fields";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

interface StoredUpdate {
    change?: {
        op?: string;
        kind?: string;
        record?: string;
        name?: string;
        subject?: { kind?: string; id?: string };
        object?: { text?: string };
    };
}

/**
 * Take the new names proposals gave these people, and the text of the facts
 * proposed about them, out of `ownerId`'s
 * proposals, or everyone's when null, decided ones included: the places a
 * proposal stores what a person is called or said to be, which erasing them must reach. Under the
 * Organization-people lock, before any recording is locked, as deciding a
 * proposal locks.
 */
export async function forgetProposedNamesInTx(
    tx: Tx,
    ownerId: string | null,
    personIds: readonly string[],
): Promise<void> {
    const erased = new Set(personIds);
    const rows = await tx
        .select({
            id: almanacChangeProposals.id,
            changes: almanacChangeProposals.changes,
        })
        .from(almanacChangeProposals)
        .where(ownerId ? eq(almanacChangeProposals.userId, ownerId) : undefined)
        .orderBy(almanacChangeProposals.id)
        .for("update");
    for (const row of rows) {
        const stored = decryptJsonField(row.changes) as {
            changes?: StoredUpdate[];
        } | null;
        let found = false;
        for (const { change } of stored?.changes ?? []) {
            if (
                change?.op === "update_record" &&
                change.kind === "person" &&
                change.name &&
                erased.has(change.record ?? "")
            ) {
                change.name = "";
                found = true;
            }
            if (
                (change?.op === "add_fact" || change?.op === "replace_fact") &&
                change.subject?.kind === "person" &&
                change.object?.text &&
                erased.has(change.subject.id ?? "")
            ) {
                change.object.text = "";
                found = true;
            }
        }
        if (!found) continue;
        await tx
            .update(almanacChangeProposals)
            .set({ changes: encryptJsonField(stored) })
            .where(eq(almanacChangeProposals.id, row.id));
    }
}
