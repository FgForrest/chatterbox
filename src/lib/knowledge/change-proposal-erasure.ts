import { and, eq, inArray, or } from "drizzle-orm";
import type { db } from "@/db";
import {
    almanacChangeProposals,
    knowledgeAliases,
    knowledgeFacts,
    people,
    transcriptCorrections,
} from "@/db/schema";
import {
    decryptJsonField,
    decryptText,
    encryptJsonField,
    encryptText,
} from "@/lib/encryption/fields";
import { normalizeName } from "@/lib/knowledge/name-match";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** What the title of a proposal becomes when it may name someone erased. */
export const ERASED_TITLE = "…";

interface StoredEntry {
    change?: {
        op?: string;
        kind?: string;
        record?: string;
        name?: string;
        email?: string | null;
        reason?: string | null;
        target?: { id?: string };
        subject?: { id?: string };
        object?: { text?: string };
    };
}

/** Whether `value`, or anything in it, is one of `ids`. */
function mentions(value: unknown, ids: ReadonlySet<string>): boolean {
    if (typeof value === "string") {
        // A conflict's option may be `kind:id`.
        return ids.has(value) || ids.has(value.slice(value.indexOf(":") + 1));
    }
    if (Array.isArray(value)) return value.some((item) => mentions(item, ids));
    return typeof value === "object" && value !== null
        ? Object.values(value).some((item) => mentions(item, ids))
        : false;
}

/** The words of `text` a name may be found by, whatever case it stands in. */
function wordsOf(text: string): string[] {
    return normalizeName(text).split(/[^\p{L}\p{N}]+/u);
}

/**
 * Whether `text` may name someone called one of `names`: a word of it starts
 * as a word of a name does, its ending aside, since Czech declines names.
 * Rather too often than not: what it finds is only taken out.
 */
export function mayName(text: string, names: readonly string[]): boolean {
    const parts = names.flatMap(wordsOf).filter((part) => part !== "");
    const words = wordsOf(text);
    return parts.some((name) => words.some((word) => isFormOf(word, name)));
}

/** Whether `word` may be a declined form of a word of a name; a short one only as it is. */
function isFormOf(word: string, name: string): boolean {
    return name.length < 3
        ? word === name
        : word.startsWith(name.slice(0, Math.max(3, name.length - 2)));
}

/**
 * Whether `text` names someone called one of `names` in full: every word of a
 * name of several. For texts of proposals that are not about them, where one
 * word may well be somebody else's.
 */
export function namesInFull(text: string, names: readonly string[]): boolean {
    const words = wordsOf(text);
    return names.some((name) => {
        const parts = wordsOf(name).filter((part) => part !== "");
        return (
            parts.length > 1 &&
            parts.every((part) => words.some((word) => isFormOf(word, part)))
        );
    });
}

/**
 * What people are called, nicknames included, and by whom. `owners` are the
 * accounts whose people they are: what those call them, everyone who has a
 * proposal about them reads.
 */
export async function namesOfPeopleInTx(
    tx: Tx,
    personIds: readonly string[],
): Promise<{
    given: { userId: string; name: string }[];
    owners: ReadonlySet<string>;
}> {
    const ids = [...personIds];
    const known = await tx
        .select({
            name: people.displayName,
            userId: people.userId,
            mergedIntoId: people.mergedIntoId,
        })
        .from(people)
        .where(inArray(people.id, ids));
    const nicknames = await tx
        .select({
            name: knowledgeAliases.text,
            userId: knowledgeAliases.userId,
        })
        .from(knowledgeAliases)
        .where(
            and(
                inArray(knowledgeAliases.personId, ids),
                eq(knowledgeAliases.kind, "alias"),
            ),
        );
    return {
        given: [...known, ...nicknames].map((row) => ({
            userId: row.userId,
            name: decryptText(row.name),
        })),
        owners: new Set(
            known.flatMap((row) => (row.mergedIntoId ? [] : [row.userId])),
        ),
    };
}

/** Take what a change says of the erased, and its reason, out of it. */
function forget(entry: StoredEntry, erased: ReadonlySet<string>): void {
    const { change } = entry;
    if (!change) return;
    if (change.reason) change.reason = "";
    const isErased = (id: string | undefined) => erased.has(id ?? "");
    if (isErased(change.record)) {
        if (change.name) change.name = "";
        if (change.email) change.email = "";
    }
    if (isErased(change.target?.id) && change.name) change.name = "";
    if (isErased(change.subject?.id) && change.object?.text) {
        change.object.text = "";
    }
}

/**
 * Take what proposals say of these people out of `ownerId`'s proposals, or
 * everyone's when null, decided ones included: new names, nicknames and
 * e-mails, the text of facts about them, the agent's reason for every change
 * that concerns them, and a title or another reason of the same proposal that
 * may name them. In a proposal about others, a title or reason goes that
 * names them in full. The changes stay in place, since outcomes go by position.
 *
 * Before the people, their facts and corrections are deleted, which say what
 * a change concerns. Under the Organization-people lock, before any recording
 * is locked, as deciding a proposal locks.
 */
export async function forgetProposedNamesInTx(
    tx: Tx,
    ownerId: string | null,
    personIds: readonly string[],
): Promise<void> {
    if (personIds.length === 0) return;
    const ids = [...personIds];
    const erased = new Set(ids);
    const rows = await tx
        .select({
            id: almanacChangeProposals.id,
            userId: almanacChangeProposals.userId,
            authorUserId: almanacChangeProposals.authorUserId,
            title: almanacChangeProposals.title,
            changes: almanacChangeProposals.changes,
        })
        .from(almanacChangeProposals)
        .where(ownerId ? eq(almanacChangeProposals.userId, ownerId) : undefined)
        .orderBy(almanacChangeProposals.id)
        .for("update");
    if (rows.length === 0) return;

    const facts = await tx
        .select({ id: knowledgeFacts.id })
        .from(knowledgeFacts)
        .where(
            or(
                inArray(knowledgeFacts.subjectPersonId, ids),
                inArray(knowledgeFacts.objectPersonId, ids),
            ),
        );
    const corrections = await tx
        .select({ id: transcriptCorrections.id })
        .from(transcriptCorrections)
        .where(inArray(transcriptCorrections.targetPersonId, ids));
    const concerned = new Set([
        ...ids,
        ...facts.map((row) => row.id),
        ...corrections.map((row) => row.id),
    ]);
    const { given, owners } = await namesOfPeopleInTx(tx, ids);

    for (const row of rows) {
        const stored = decryptJsonField(row.changes) as {
            changes?: StoredEntry[];
        } | null;
        const entries = stored?.changes ?? [];
        const about = entries.filter((entry) => mentions(entry, concerned));
        // What others alone call them stays out, a private record merged into theirs included: what goes would tell the reader of them.
        const names = [
            ...given.flatMap(({ userId, name }) =>
                owners.has(userId) ||
                userId === row.userId ||
                userId === row.authorUserId
                    ? [name]
                    : [],
            ),
        ];
        const says = about.length > 0 ? mayName : namesInFull;
        const title = says(decryptText(row.title), names);
        const reasons = entries.flatMap(({ change }) =>
            change?.reason && says(change.reason, names) ? [change] : [],
        );
        if (about.length === 0 && !title && reasons.length === 0) continue;
        for (const entry of about) forget(entry, erased);
        for (const change of reasons) change.reason = "";
        await tx
            .update(almanacChangeProposals)
            .set({
                changes: encryptJsonField(stored),
                ...(title ? { title: encryptText(ERASED_TITLE) } : {}),
            })
            .where(eq(almanacChangeProposals.id, row.id));
    }
}
