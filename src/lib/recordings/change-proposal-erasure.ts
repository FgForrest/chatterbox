import { and, eq, inArray } from "drizzle-orm";
import type { db } from "@/db";
import { recordingChangeProposals, recordingTasks } from "@/db/schema";
import { decryptText, encryptText } from "@/lib/encryption/fields";
import {
    namesInFull,
    namesOfPeopleInTx,
} from "@/lib/knowledge/change-proposal-erasure";
import { normalizeName } from "@/lib/knowledge/name-match";
import {
    FORGOTTEN,
    outcomeNow,
    readChanges,
    readOutcomes,
    storedChanges,
    storedOutcomes,
} from "@/lib/recordings/change-proposal-store";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Take what proposals for recordings say of these people out of `ownerId`'s
 * proposals, or everyone's when null, decided ones included: who a speaker is
 * said to be and the words it rests on, and a proposal's title and reasons
 * that may name them. An open change that named them is stale. Proposed
 * titles of recordings stay, as the titles of recordings do.
 *
 * Before the people and their nicknames are deleted. After the recordings
 * naming them are locked: deciding a change locks its recording first, then
 * its proposal.
 */
export async function forgetPeopleInRecordingProposalsInTx(
    tx: Tx,
    ownerId: string | null,
    personIds: readonly string[],
): Promise<void> {
    if (personIds.length === 0) return;
    // Deleting a recording locks its tasks before the proposals too.
    await tx
        .select({ id: recordingTasks.id })
        .from(recordingTasks)
        .where(inArray(recordingTasks.assigneePersonId, [...personIds]))
        .orderBy(recordingTasks.id)
        .for("no key update");
    const rows = await tx
        .select()
        .from(recordingChangeProposals)
        .where(
            ownerId ? eq(recordingChangeProposals.userId, ownerId) : undefined,
        )
        .orderBy(recordingChangeProposals.id)
        .for("update");
    if (rows.length === 0) return;
    const erased = new Set(personIds);
    const { given, owners } = await namesOfPeopleInTx(tx, personIds);
    const read = rows.map((row) => ({
        row,
        changes: readChanges(row.changes),
    }));
    // What a proposal that made them called them, should they be called otherwise now.
    for (const { row, changes } of read) {
        for (const { change } of changes) {
            if (change.op !== "name_speaker" || "id" in change.person) continue;
            const { name, made } = change.person;
            if (made && name && erased.has(made)) {
                given.push({ userId: row.userId, name });
            }
        }
    }

    for (const { row, changes } of read) {
        // What others alone call them stays out: what goes would tell the reader of them.
        const names = given.flatMap(({ userId, name }) =>
            owners.has(userId) || userId === row.userId ? [name] : [],
        );
        const known = new Set(names.map(normalizeName));
        const outcomes = readOutcomes(row.outcomes, changes.length);
        let about = false;
        for (const [index, stored] of changes.entries()) {
            const { change } = stored;
            if (change.op !== "name_speaker") continue;
            const { person } = change;
            const named =
                "id" in person
                    ? erased.has(person.id)
                    : erased.has(person.made ?? "") ||
                      known.has(normalizeName(person.name));
            if (!named) continue;
            about = true;
            change.person = { name: "" };
            change.quote = "";
            change.reason = null;
            outcomes[index] ??= outcomeNow("stale", "gone");
        }
        // One about them may call them what they are called no more.
        const says = (text: string) => about || namesInFull(text, names);
        let reasons = false;
        for (const { change } of changes) {
            if (!change.reason || !says(change.reason)) continue;
            change.reason = null;
            reasons = true;
        }
        const title = says(decryptText(row.title));
        if (!about && !title && !reasons) continue;
        await tx
            .update(recordingChangeProposals)
            .set({
                changes: storedChanges(changes),
                ...storedOutcomes(outcomes),
                ...(title ? { title: encryptText(FORGOTTEN) } : {}),
            })
            .where(
                and(
                    eq(recordingChangeProposals.id, row.id),
                    eq(recordingChangeProposals.userId, row.userId),
                ),
            );
    }
}
