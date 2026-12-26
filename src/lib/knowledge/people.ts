import { and, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/db";
import {
    dropMeetPersonInTx,
    type MeetScope,
    readMeetBindings,
} from "@/db/queries/meet-identities";
import { countPersonUsage, type PersonUsage } from "@/db/queries/person-usage";
import {
    knowledgeAliases,
    mailParticipants,
    meetPersonUnlinks,
    people,
    personEmails,
    personNotes,
    recordingTasks,
    taskUpdateProposals,
    transcriptCorrections,
    transcriptSpeakerRejections,
    transcriptSpeakers,
    users,
} from "@/db/schema";
import { retryOnDeadlock } from "@/lib/deadlock-retry";
import { decryptText, encryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import { addFormerNameInTx } from "@/lib/knowledge/aliases";
import { assertAlmanacOwner } from "@/lib/knowledge/almanac-access";
import { forgetProposedNamesInTx } from "@/lib/knowledge/change-proposal-erasure";
import { type Entity, getEntity } from "@/lib/knowledge/entities";
import { deleteFactsNamingInTx } from "@/lib/knowledge/fact-chains";
import { moveFactsInTx } from "@/lib/knowledge/fact-merge";
import { lookupHash } from "@/lib/knowledge/lookup-hash";
import {
    eraseMeetPersonInTx,
    mergeMeetPersonInTx,
} from "@/lib/knowledge/meet-identities";
import {
    finishMergeChoices,
    type MergeChoices,
    prepareMergeChoices,
} from "@/lib/knowledge/merge-choices";
import { planSpeakerMerge } from "@/lib/knowledge/merge-plan";
import { MAX_ALMANAC_NAME_LENGTH } from "@/lib/knowledge/name-limits";
import {
    lockOrgPeople,
    lockOrgPeopleShared,
    lockRecordingsNaming,
    orgOwnedCondition,
    visibleOwnerCondition,
} from "@/lib/knowledge/org-people";
import {
    assertPersonName,
    createSuggestedEntityInTx,
} from "@/lib/knowledge/person-name-write";
import {
    bumpScopeInTx,
    scopesNamingInTx,
} from "@/lib/knowledge/scope-generation";
import { isInternalMailAddress } from "@/lib/mail/internal-address";
import { forgetPeopleInRecordingProposalsInTx } from "@/lib/recordings/change-proposal-erasure";

/** The bound on `people.displayName`, shared by every route that writes it. */
export const MAX_DISPLAY_NAME_LENGTH = MAX_ALMANAC_NAME_LENGTH;

/**
 * `personal` people belong to one account. `org` people are the
 * Organization's: one record everyone names speakers with, curated by
 * Organization curators.
 */
export type PersonScope = "personal" | "org";

/** A person as feature code sees them: decrypted, never the stored row. */
export interface Person {
    id: string;
    displayName: string;
    primaryEmail: string | null;
    /**
     * The viewer's notes. For an Organization person these are the viewer's
     * own private notes, never anyone else's.
     */
    notes: string | null;
    /**
     * Set when this row is a tombstone left behind by a merge, naming the
     * person it redirects to. `listPeople` and `findPersonByEmail` filter
     * these out; `getPerson` does not, because callers hold ids that may
     * have been merged away since they were read, and answering "not found"
     * would lose the redirect that exists to prevent exactly that.
     */
    mergedIntoId: string | null;
    scope: PersonScope;
    createdAt: Date;
    updatedAt: Date;
}

export interface CreatePersonArgs {
    userId: string;
    displayName: string;
    primaryEmail?: string | null;
    notes?: string | null;
    /** Who named an Organization person; `userId` is then the org account. */
    createdByUserId?: string | null;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Pick<typeof db, "select">;

interface PersonRow {
    id: string;
    userId: string;
    ownerRole: string;
    displayName: string;
    primaryEmail: string | null;
    notes: string | null;
    mergedIntoId: string | null;
    createdAt: Date;
    updatedAt: Date;
}

const personColumns = {
    id: people.id,
    userId: people.userId,
    ownerRole: users.role,
    displayName: people.displayName,
    primaryEmail: people.primaryEmail,
    notes: people.notes,
    mergedIntoId: people.mergedIntoId,
    createdAt: people.createdAt,
    updatedAt: people.updatedAt,
};

export { orgOwnedCondition };

/** SQL predicate: a person `userId` may see -- their own, or the Organization's. */
export function peopleVisibleTo(userId: string) {
    return visibleOwnerCondition(people.userId, userId);
}

function toPerson(row: PersonRow, viewerNotes?: string | null): Person {
    const scope: PersonScope = row.ownerRole === "org" ? "org" : "personal";
    const notes = scope === "org" ? (viewerNotes ?? null) : row.notes;
    return {
        id: row.id,
        displayName: decryptText(row.displayName),
        primaryEmail: row.primaryEmail ? decryptText(row.primaryEmail) : null,
        notes: notes ? decryptText(notes) : null,
        mergedIntoId: row.mergedIntoId,
        scope,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
    };
}

async function readPersonRow(
    executor: Executor,
    personId: string,
): Promise<PersonRow | null> {
    const [row] = await executor
        .select(personColumns)
        .from(people)
        .innerJoin(users, eq(users.id, people.userId))
        .where(eq(people.id, personId))
        .limit(1);
    return row ?? null;
}

async function viewerNotesFor(
    userId: string,
    personIds: string[],
): Promise<Map<string, string>> {
    if (personIds.length === 0) return new Map();
    const rows = await db
        .select({ personId: personNotes.personId, notes: personNotes.notes })
        .from(personNotes)
        .where(
            and(
                eq(personNotes.userId, userId),
                inArray(personNotes.personId, personIds),
            ),
        );
    return new Map(rows.map((row) => [row.personId, row.notes]));
}

/**
 * Create a person from a name the user typed.
 *
 * Deliberately requires no external identifier: naming a speaker in a
 * transcript supplies a name and nothing else. An email is optional, and
 * only some people will ever have one.
 */
export async function createPerson(args: CreatePersonArgs): Promise<Person> {
    assertPersonEmail(args.primaryEmail);
    return db.transaction(async (tx) => {
        const person = await createPersonInTx(tx, args);
        await bumpScopeInTx(tx, [args.userId]);
        return person;
    });
}

/**
 * `createPerson` inside a caller's transaction, e.g. with the change naming
 * them. The caller bumps `userId`'s scope generation at its end.
 */
export async function createPersonInTx(
    executor: Pick<typeof db, "select" | "insert">,
    {
        userId,
        displayName,
        primaryEmail,
        notes,
        createdByUserId,
    }: CreatePersonArgs,
): Promise<Person> {
    const trimmedName = displayName.trim();
    if (!trimmedName) {
        throw new Error("A person needs a name");
    }
    const email =
        primaryEmail && !isInternalMailAddress(primaryEmail)
            ? primaryEmail.trim() || null
            : null;

    const [created] = await executor
        .insert(people)
        .values({
            userId,
            displayName: encryptText(trimmedName),
            primaryEmail: email ? encryptText(email) : null,
            primaryEmailHash: email ? lookupHash(email) : null,
            notes: notes?.trim() ? encryptText(notes.trim()) : null,
            createdByUserId: createdByUserId ?? null,
        })
        .returning({ id: people.id });

    const row = created ? await readPersonRow(executor, created.id) : null;
    if (!row) throw new Error("Person was not created");
    return toPerson(row);
}

/**
 * Find a person by email address among those `userId` can see.
 *
 * Matches on the HMAC rather than the stored ciphertext, which is not
 * deterministic and could not be compared. Tombstoned losers of a merge are
 * excluded so a stale address never resolves to a row the user has already
 * folded away.
 * A run can restrict the lookup to its scope and frozen people, include
 * extra-address hashes, and observe ambiguity instead of picking a row.
 */
export async function findPersonByEmail(
    userId: string,
    email: string,
    options?: {
        scopeUserId: string;
        personIds: readonly string[];
        onAmbiguous: () => void;
    },
): Promise<Person | null> {
    if (isInternalMailAddress(email)) return null;
    if (options?.personIds.length === 0) return null;
    const hash = lookupHash(email);
    const rows = await db
        .select(personColumns)
        .from(people)
        .innerJoin(users, eq(users.id, people.userId))
        .where(
            and(
                peopleVisibleTo(userId),
                options ? eq(people.userId, options.scopeUserId) : undefined,
                options
                    ? inArray(people.id, [...options.personIds])
                    : undefined,
                options
                    ? or(
                          eq(people.primaryEmailHash, hash),
                          exists(
                              db
                                  .select({ id: personEmails.personId })
                                  .from(personEmails)
                                  .where(
                                      and(
                                          eq(personEmails.personId, people.id),
                                          eq(
                                              personEmails.userId,
                                              people.userId,
                                          ),
                                          eq(personEmails.emailHash, hash),
                                      ),
                                  ),
                          ),
                      )
                    : eq(people.primaryEmailHash, hash),
                isNull(people.mergedIntoId),
            ),
        )
        .limit(options ? 2 : 1);

    if (rows.length > 1) {
        options?.onAmbiguous();
        return null;
    }
    const row = rows[0];
    return row ? toPerson(row) : null;
}

/**
 * The people `userId` can name speakers with: their own, and the
 * Organization's. Most recently updated first; tombstones excluded.
 */
export async function listPeople(userId: string): Promise<Person[]> {
    const rows = await db
        .select(personColumns)
        .from(people)
        .innerJoin(users, eq(users.id, people.userId))
        .where(and(peopleVisibleTo(userId), isNull(people.mergedIntoId)))
        .orderBy(sql`${people.updatedAt} desc`);

    const notes = await viewerNotesFor(
        userId,
        rows.filter((row) => row.ownerRole === "org").map((row) => row.id),
    );
    return rows.map((row) => toPerson(row, notes.get(row.id)));
}

/** Look up a person by id, tombstones included -- see `Person.mergedIntoId`. */
export async function getPerson(
    userId: string,
    personId: string,
): Promise<Person | null> {
    const [row] = await db
        .select(personColumns)
        .from(people)
        .innerJoin(users, eq(users.id, people.userId))
        .where(and(peopleVisibleTo(userId), eq(people.id, personId)))
        .limit(1);
    if (!row) return null;
    const notes =
        row.ownerRole === "org"
            ? (await viewerNotesFor(userId, [row.id])).get(row.id)
            : undefined;
    return toPerson(row, notes);
}

/** Refuse (400) an address that takes mail in for the app, which is nobody's. */
export function assertPersonEmail(email: string | null | undefined): void {
    if (email && isInternalMailAddress(email)) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "An inbound mail address cannot be used as a person's email address.",
            400,
            { field: "primaryEmail", reason: "internal_mail_address" },
        );
    }
}

function hasInternalPrimaryEmail(row: {
    primaryEmail: string | null;
}): boolean {
    return Boolean(
        row.primaryEmail &&
            isInternalMailAddress(decryptText(row.primaryEmail)),
    );
}

function curatorOnly(): AppError {
    return new AppError(
        ErrorCode.FORBIDDEN,
        "Only an Organization curator can change an Organization person",
        403,
    );
}

function personNotFound(): AppError {
    return new AppError(ErrorCode.NOT_FOUND, "Person not found", 404);
}

async function requireManageable(
    executor: Executor,
    actorId: string,
    personId: string,
): Promise<PersonRow> {
    const row = await readPersonRow(executor, personId);
    if (!row) throw personNotFound();
    await assertAlmanacOwner(actorId, row.userId, personNotFound());
    return row;
}

/** Preview the impact of erasure with the same authorization as erasure itself. */
export async function getPersonUsage(
    actorId: string,
    personId: string,
): Promise<PersonUsage> {
    const [person] = await db
        .select({ userId: people.userId })
        .from(people)
        .where(
            and(
                eq(people.id, personId),
                peopleVisibleTo(actorId),
                isNull(people.mergedIntoId),
            ),
        );
    if (!person) throw personNotFound();

    await assertAlmanacOwner(actorId, person.userId, personNotFound());
    const usage = await countPersonUsage(personId, person.userId);
    if (!usage) throw personNotFound();
    return usage;
}

/**
 * Rename a person or change their email.
 *
 * An Organization person is renamed for everyone, in every recording that
 * names them -- private recordings included -- which is why only the
 * Organization curators may do it.
 */
export async function updatePerson(
    actorId: string,
    personId: string,
    changes: { displayName?: string; primaryEmail?: string | null },
    manual?: { confirmedPerson: boolean },
): Promise<Person> {
    await db.transaction(async (tx) => {
        // Under the promotion lock: a promotion checks email uniqueness
        // against the Organization's people and must not race an edit of it.
        await lockOrgPeople(tx);
        await updatePersonInTx(tx, actorId, personId, changes, manual);
    });
    const updated = await getPerson(actorId, personId);
    if (!updated) throw personNotFound();
    return updated;
}

/**
 * `updatePerson` inside the caller's transaction, which holds the
 * Organization-people lock. Returns the scopes whose knowledge names them.
 */
export async function updatePersonInTx(
    tx: Tx,
    actorId: string,
    personId: string,
    changes: { displayName?: string; primaryEmail?: string | null },
    manual?: { confirmedPerson: boolean },
): Promise<Set<string>> {
    const row = await requireManageable(tx, actorId, personId);
    if (row.mergedIntoId) throw personNotFound();

    const set: Partial<typeof people.$inferInsert> = { updatedAt: new Date() };
    if (changes.displayName !== undefined) {
        const name = changes.displayName.trim();
        if (!name) {
            throw new AppError(
                ErrorCode.MISSING_REQUIRED_FIELD,
                "A person needs a name",
                400,
                { field: "displayName" },
            );
        }
        if (manual && name !== decryptText(row.displayName)) {
            await assertPersonName(tx, actorId, name, manual.confirmedPerson);
        }
        set.displayName = encryptText(name);
    }
    if (changes.primaryEmail !== undefined) {
        const email = changes.primaryEmail?.trim() || null;
        assertPersonEmail(email);
        if (email) {
            const holder = await findPersonByEmail(row.userId, email);
            if (holder && holder.id !== personId) {
                throw new AppError(
                    ErrorCode.CONFLICT,
                    `${holder.displayName} already has that email address`,
                    409,
                    { field: "primaryEmail" },
                );
            }
        }
        set.primaryEmail = email ? encryptText(email) : null;
        set.primaryEmailHash = email ? lookupHash(email) : null;
    }

    await tx
        .update(people)
        .set(set)
        .where(and(eq(people.id, personId), eq(people.userId, row.userId)));
    // A new name reads differently everywhere the person is named.
    const scopes = await scopesNamingInTx(tx, { personIds: [personId] });
    await bumpScopeInTx(tx, scopes);
    return scopes;
}

/** Adds a thing suggested while renaming a person the actor may edit. */
export async function addThingFromPersonRename(
    actorId: string,
    personId: string,
    name: string,
    typeKey: string,
): Promise<Entity> {
    const id = await db.transaction(async (tx) => {
        await lockOrgPeople(tx);
        const row = await requireManageable(tx, actorId, personId);
        if (row.mergedIntoId) throw personNotFound();
        if (name === decryptText(row.displayName)) {
            throw new AppError(
                ErrorCode.INVALID_INPUT,
                "Enter a new name",
                400,
            );
        }
        const created = await createSuggestedEntityInTx(
            tx,
            actorId,
            name,
            typeKey,
        );
        await bumpScopeInTx(tx, [actorId]);
        return created;
    });
    const entity = await getEntity(actorId, id);
    if (!entity)
        throw new AppError(ErrorCode.NOT_FOUND, "Entity not found", 404);
    return entity;
}

/**
 * Move `loserId`'s attributions onto `winnerId` and leave a tombstone.
 *
 * Works on person ids alone: an Organization person is named in many
 * accounts' transcripts, so every attribution row is moved, whoever's it
 * is. Callers authorize first.
 *
 * A transcript rewrite replaces its speaker rows under its recording's
 * lock, so the recordings of every transcript naming either person are
 * held first: otherwise a rewrite could re-insert a row this merge moved,
 * or move one it is about to.
 */
async function mergeInTx(
    tx: Tx,
    winnerId: string,
    loserId: string,
): Promise<void> {
    await lockRecordingsNaming(tx, { personIds: [winnerId, loserId] });

    const attributionColumns = {
        id: transcriptSpeakers.id,
        transcriptionId: transcriptSpeakers.transcriptionId,
        label: transcriptSpeakers.label,
        status: transcriptSpeakers.status,
    };
    const winners = await tx
        .select(attributionColumns)
        .from(transcriptSpeakers)
        .where(eq(transcriptSpeakers.personId, winnerId));
    const losers = await tx
        .select(attributionColumns)
        .from(transcriptSpeakers)
        .where(eq(transcriptSpeakers.personId, loserId));

    const plan = planSpeakerMerge(winners, losers);
    const dropped = [...plan.dropLoserIds, ...plan.dropWinnerIds];
    if (dropped.length > 0) {
        await tx
            .delete(transcriptSpeakers)
            .where(inArray(transcriptSpeakers.id, dropped));
    }
    if (plan.repointLoserIds.length > 0) {
        await tx
            .update(transcriptSpeakers)
            .set({ personId: winnerId, updatedAt: new Date() })
            .where(inArray(transcriptSpeakers.id, plan.repointLoserIds));
    }

    const [from] = await tx
        .select({ id: people.id, userId: people.userId })
        .from(people)
        .where(eq(people.id, loserId));
    const [to] = await tx
        .select({ id: people.id, userId: people.userId })
        .from(people)
        .where(eq(people.id, winnerId));
    if (from && to) await mergeMeetPersonInTx(tx, from, to);

    // "Not this person" said about the loser is said about the same human.
    const loserRejections = await tx
        .select({
            userId: transcriptSpeakerRejections.userId,
            transcriptionId: transcriptSpeakerRejections.transcriptionId,
            label: transcriptSpeakerRejections.label,
        })
        .from(transcriptSpeakerRejections)
        .where(eq(transcriptSpeakerRejections.personId, loserId));
    if (loserRejections.length > 0) {
        await tx
            .insert(transcriptSpeakerRejections)
            .values(
                loserRejections.map((row) => ({ ...row, personId: winnerId })),
            )
            .onConflictDoNothing();
        await tx
            .delete(transcriptSpeakerRejections)
            .where(eq(transcriptSpeakerRejections.personId, loserId));
    }
    await settleContradictions(tx, winnerId);

    // Everyone's private notes about the loser follow the attributions.
    const loserNotes = await tx
        .select({ userId: personNotes.userId, notes: personNotes.notes })
        .from(personNotes)
        .where(eq(personNotes.personId, loserId));
    for (const note of loserNotes) {
        await appendOverlayNotes(tx, winnerId, note.userId, note.notes);
    }
    if (loserNotes.length > 0) {
        await tx.delete(personNotes).where(eq(personNotes.personId, loserId));
    }

    // The knowledge naming the loser follows: corrections (two never cover
    // the same words, so nothing collides), aliases (the survivor's own copy
    // of a name wins), and facts (combined where they then say the same).
    await tx
        .update(transcriptCorrections)
        .set({ targetPersonId: winnerId, updatedAt: new Date() })
        .where(eq(transcriptCorrections.targetPersonId, loserId));
    // Tasks assigned to the loser are the survivor's to do.
    await tx
        .update(recordingTasks)
        .set({ assigneePersonId: winnerId })
        .where(eq(recordingTasks.assigneePersonId, loserId));
    await tx
        .update(taskUpdateProposals)
        .set({ proposedAssigneePersonId: winnerId })
        .where(eq(taskUpdateProposals.proposedAssigneePersonId, loserId));
    const other = alias(knowledgeAliases, "other");
    await tx
        .update(knowledgeAliases)
        .set({ personId: winnerId, updatedAt: new Date() })
        .where(
            and(
                eq(knowledgeAliases.personId, loserId),
                sql`not exists (${tx
                    .select({ id: other.id })
                    .from(other)
                    .where(
                        and(
                            eq(other.personId, winnerId),
                            eq(other.userId, knowledgeAliases.userId),
                            eq(other.kind, knowledgeAliases.kind),
                            eq(other.textHmac, knowledgeAliases.textHmac),
                            sql`${other.correctionId} is not distinct from ${knowledgeAliases.correctionId}`,
                        ),
                    )})`,
            ),
        );
    await tx
        .delete(knowledgeAliases)
        .where(eq(knowledgeAliases.personId, loserId));
    await moveFactsInTx(tx, { personId: loserId }, { personId: winnerId });
    await tx
        .update(personEmails)
        .set({ personId: winnerId })
        .where(eq(personEmails.personId, loserId));
    await tx
        .update(mailParticipants)
        .set({ personId: winnerId })
        .where(eq(mailParticipants.personId, loserId));

    // Chains collapse to the final winner rather than forming a linked
    // list nobody walks: anything already pointing at the loser is
    // repointed in the same transaction.
    //
    // The lookup key goes with the name it belonged to. A tombstone
    // exists to redirect an id, and holding the unique email hash would
    // reserve an address nothing displays and nothing can release.
    await tx
        .update(people)
        .set({
            mergedIntoId: winnerId,
            primaryEmailHash: null,
            updatedAt: new Date(),
        })
        .where(eq(people.id, loserId));
    await tx
        .update(people)
        .set({ mergedIntoId: winnerId, updatedAt: new Date() })
        .where(eq(people.mergedIntoId, loserId));
}

/**
 * A merge can meet two answers about one label that now name the same
 * person: "it is them" and "it is not them" (said about the other record
 * of that human). The confirmation stands and the rejection goes, as when a
 * person confirms someone they once rejected; a mere suggestion the
 * rejection rules out goes instead.
 */
async function settleContradictions(tx: Tx, personId: string): Promise<void> {
    // Both sides name `personId` on the same label of the same transcript.
    const sameAnswer = and(
        eq(transcriptSpeakers.personId, personId),
        eq(transcriptSpeakerRejections.personId, personId),
        eq(
            transcriptSpeakers.transcriptionId,
            transcriptSpeakerRejections.transcriptionId,
        ),
        eq(transcriptSpeakers.label, transcriptSpeakerRejections.label),
    );
    await tx.delete(transcriptSpeakerRejections).where(
        and(
            eq(transcriptSpeakerRejections.personId, personId),
            exists(
                tx
                    .select({ id: transcriptSpeakers.id })
                    .from(transcriptSpeakers)
                    .where(
                        and(
                            sameAnswer,
                            eq(transcriptSpeakers.status, "confirmed"),
                        ),
                    ),
            ),
        ),
    );
    await tx
        .delete(transcriptSpeakers)
        .where(
            and(
                eq(transcriptSpeakers.personId, personId),
                eq(transcriptSpeakers.status, "suggested"),
                exists(
                    tx
                        .select({ id: transcriptSpeakerRejections.id })
                        .from(transcriptSpeakerRejections)
                        .where(sameAnswer),
                ),
            ),
        );
}

/**
 * After `losers` were folded into `keep`, all of one scope: give the
 * survivor the name chosen, the first primary email a mail client could
 * use and the others as further emails, and settle the facts chosen.
 */
async function finishChosenMergeInTx(
    tx: Tx,
    actorId: string,
    keep: PersonRow,
    losers: readonly PersonRow[],
    prepared: Awaited<ReturnType<typeof prepareMergeChoices>>,
): Promise<void> {
    const rows = [keep, ...losers];
    const primaryEmail =
        rows
            .map((row) => row.primaryEmail)
            .find(
                (value) => value && !isInternalMailAddress(decryptText(value)),
            ) ?? null;
    const primaryHash = primaryEmail
        ? lookupHash(decryptText(primaryEmail))
        : null;
    for (const row of rows) {
        if (!row.primaryEmail) continue;
        const email = decryptText(row.primaryEmail);
        const hash = lookupHash(email);
        if (isInternalMailAddress(email) || hash === primaryHash) continue;
        const [held] = await tx
            .select({ personId: personEmails.personId })
            .from(personEmails)
            .where(
                and(
                    eq(personEmails.userId, keep.userId),
                    eq(personEmails.emailHash, hash),
                ),
            )
            .limit(1);
        if (held && held.personId !== keep.id)
            throw new AppError(
                ErrorCode.CONFLICT,
                "An email belongs to another person",
                409,
                { reason: "email_conflict" },
            );
        await tx
            .insert(personEmails)
            .values({
                userId: keep.userId,
                personId: keep.id,
                email: row.primaryEmail,
                emailHash: hash,
            })
            .onConflictDoNothing();
    }
    if (primaryHash)
        await tx
            .delete(personEmails)
            .where(
                and(
                    eq(personEmails.userId, keep.userId),
                    eq(personEmails.personId, keep.id),
                    eq(personEmails.emailHash, primaryHash),
                ),
            );
    await tx
        .update(people)
        .set({
            displayName: encryptText(prepared.name),
            primaryEmail,
            primaryEmailHash: primaryHash,
            updatedAt: new Date(),
        })
        .where(and(eq(people.id, keep.id), eq(people.userId, keep.userId)));
    await finishMergeChoices(
        tx,
        keep.userId,
        actorId,
        "person",
        keep.id,
        losers.map((loser) => loser.id),
        prepared,
    );
}

/**
 * Fold one owner's people `loserIds` into `keepId` (the Organization's as a
 * curator, or the actor's own), the name and the facts that clash chosen for all of them at once
 * (`mergeState`). Inside the caller's transaction, under the
 * Organization-people lock. Returns the scopes whose knowledge names them.
 */
export async function mergeOwnedPeopleInTx(
    tx: Tx,
    actorId: string,
    ownerId: string,
    keepId: string,
    loserIds: readonly string[],
    choices: MergeChoices,
): Promise<Set<string>> {
    const ids = [keepId, ...loserIds];
    // Refuses a record that is not a live one of the owner's.
    const prepared = await prepareMergeChoices(
        tx,
        actorId,
        ownerId,
        "person",
        ids,
        choices,
    );
    const keep = await readPersonRow(tx, keepId);
    const losers: PersonRow[] = [];
    for (const id of loserIds) {
        const row = await readPersonRow(tx, id);
        if (row) losers.push(row);
    }
    if (!keep || losers.length !== loserIds.length) throw personNotFound();
    const scopes = await scopesNamingInTx(tx, { personIds: ids });
    // All of them before the first moves, in one order.
    await lockRecordingsNaming(tx, { personIds: ids });
    for (const loser of losers) await mergeInTx(tx, keepId, loser.id);
    await finishChosenMergeInTx(tx, actorId, keep, losers, prepared);
    await bumpScopeInTx(tx, scopes);
    return scopes;
}

/**
 * Fold `loserId` into `keepId`.
 *
 * Two people become one constantly: a name typed into the speaker picker and
 * the same human arriving later from a calendar invite are different rows
 * until somebody says otherwise.
 *
 * The hard part is not moving rows, it is the ones that cannot move.
 * `transcript_speakers` is unique on `(transcriptionId, label)`, so when both
 * people are attributed in the same transcript the loser's row has nowhere to
 * go. `planSpeakerMerge` decides which survives; the losing row is
 * dropped rather than repointed.
 *
 * The losing person row is kept as a tombstone carrying `mergedIntoId` so
 * that anything still holding the old id resolves to the winner instead of
 * dangling.
 *
 * `keepId` may itself be a tombstone -- the picker and the API both accept an
 * id that was merged away since the caller read it -- so it is resolved to
 * the person it redirects to before anything moves.
 *
 * `actorId` must be able to change the loser: their own person, or, for
 * a curator, an Organization person. The target may be the
 * actor's own or an Organization person, so anyone can fold a private
 * duplicate into the shared record, but never the reverse. The name it had
 * stays as the actor's own nickname for them.
 * Comparison choices require two live Organization records and current
 * curator access; the name and conflicting facts are chosen atomically,
 * with both primary emails and the other name retained.
 */
export async function mergePeople(
    actorId: string,
    keepId: string,
    loserId: string,
    choices?: MergeChoices,
): Promise<void> {
    if (keepId === loserId) return;

    await db.transaction(async (tx) => {
        // Before anything is read: a share promoting either person decides
        // whose they are, and a merge must see the outcome.
        await lockOrgPeople(tx);
        const loser = await requireManageable(tx, actorId, loserId);
        const keep = await readPersonRow(tx, keepId);
        if (!keep || (keep.userId !== actorId && keep.ownerRole !== "org")) {
            throw personNotFound();
        }
        if (loser.ownerRole === "org" && keep.ownerRole !== "org") {
            throw curatorOnly();
        }
        const prepared = choices
            ? await prepareMergeChoices(
                  tx,
                  actorId,
                  loser.userId,
                  "person",
                  [keepId, loserId],
                  choices,
              )
            : null;
        if (prepared && keep.userId !== loser.userId) throw curatorOnly();

        // Every tombstone is repointed at the surviving person when its own
        // target is merged away (the collapse in `mergeInTx`), so a redirect
        // is never more than one hop deep and following it cannot loop.
        const winnerId = keep.mergedIntoId ?? keepId;
        if (winnerId === loserId) return;
        const scopes = await scopesNamingInTx(tx, {
            personIds: [winnerId, loserId],
        });
        await mergeInTx(tx, winnerId, loserId);
        if (prepared) {
            await finishChosenMergeInTx(tx, actorId, keep, [loser], prepared);
        } else if (loser.ownerRole === "org" && loser.primaryEmail) {
            const email = decryptText(loser.primaryEmail);
            if (!isInternalMailAddress(email)) {
                const primaryEmailHash = lookupHash(email);
                const [updated] = await tx
                    .update(people)
                    .set({
                        primaryEmail: loser.primaryEmail,
                        primaryEmailHash,
                        updatedAt: new Date(),
                    })
                    .where(
                        and(
                            eq(people.id, winnerId),
                            eq(people.userId, loser.userId),
                            isNull(people.primaryEmail),
                        ),
                    )
                    .returning({ id: people.id });
                if (updated)
                    await tx
                        .delete(personEmails)
                        .where(
                            and(
                                eq(personEmails.userId, loser.userId),
                                eq(personEmails.personId, winnerId),
                                eq(personEmails.emailHash, primaryEmailHash),
                            ),
                        );
            }
        }
        if (loser.ownerRole !== "org" && keep.ownerRole === "org") {
            await moveNotesToOverlay(tx, loser, winnerId);
            await addFormerNameInTx(
                tx,
                loser.userId,
                { personId: winnerId },
                { former: loser.displayName, current: keep.displayName },
            );
        }
        await bumpScopeInTx(tx, scopes);
    });
}

/**
 * Erase a person.
 *
 * A named third party asking to be removed is a data-subject request, so it
 * has to be one action. For a private person, attributions cascade with the
 * row; the transcript keeps its raw `speaker_N` label and simply loses the
 * overlay, which is the right outcome -- the recording is not the thing
 * being erased. An Organization person is named in other people's
 * transcripts too, so their attributions are unlinked rather than deleted.
 *
 * The tombstones of anyone merged into this person go with them. They hold
 * the same human's encrypted name and email, `mergedIntoId` carries no
 * foreign key so nothing cascades to them, and no surface lists them -- so
 * leaving them behind would quietly keep the data the request is about.
 */
export async function deletePerson(
    actorId: string,
    personId: string,
): Promise<void> {
    await retryOnDeadlock(() =>
        db.transaction(async (tx) => {
            const scopes = await deletePersonInTx(tx, actorId, personId);
            await bumpScopeInTx(tx, scopes);
        }),
    );
}

/**
 * Existing erasure path inside a caller's transaction; returns scopes to bump
 * last. `becameThing`: the record never was a person and lives on as a thing,
 * so proposals keep what they say of it.
 */
export async function deletePersonInTx(
    tx: Tx,
    actorId: string,
    personId: string,
    { becameThing = false }: { becameThing?: boolean } = {},
): Promise<Set<string>> {
    // Before anything is read: a share may be promoting this person,
    // and the private record it read would be the Organization's by
    // the time it is deleted.
    await lockOrgPeople(tx);
    const row = await requireManageable(tx, actorId, personId);
    // Read before the delete: it takes everyone's aliases, notes, facts
    // and corrections naming this person or their tombstones.
    const doomed = await tx
        .select({ id: people.id })
        .from(people)
        .where(or(eq(people.id, personId), eq(people.mergedIntoId, personId)));
    // A member's proposal may still name someone a share has since made the
    // Organization's.
    if (!becameThing) {
        await forgetProposedNamesInTx(
            tx,
            row.ownerRole === "org" ? null : row.userId,
            doomed.map((person) => person.id),
        );
    }
    await lockRecordingsNaming(tx, {
        personIds: doomed.map((person) => person.id),
    });
    // In the order deleting a recording has: recording, its tasks, the proposals.
    await tx
        .select({ id: recordingTasks.id })
        .from(recordingTasks)
        .where(
            inArray(
                recordingTasks.assigneePersonId,
                doomed.map((person) => person.id),
            ),
        )
        .orderBy(recordingTasks.id)
        .for("no key update");
    if (!becameThing) {
        await forgetPeopleInRecordingProposalsInTx(
            tx,
            row.ownerRole === "org" ? null : row.userId,
            doomed.map((person) => person.id),
        );
    }
    const scopes = await scopesNamingInTx(tx, {
        personIds: doomed.map((person) => person.id),
    });
    await eraseMeetPersonInTx(
        tx,
        { userId: row.userId, organization: row.ownerRole === "org" },
        personId,
    );
    if (row.ownerRole === "org") {
        await tx
            .update(transcriptSpeakers)
            .set({ personId: null, updatedAt: new Date() })
            .where(eq(transcriptSpeakers.personId, personId));
    }
    // Before the cascade would: facts naming them as the value of a
    // chain leave it whole.
    await deleteFactsNamingInTx(tx, {
        personIds: doomed.map((person) => person.id),
    });
    await tx
        .delete(people)
        .where(or(eq(people.id, personId), eq(people.mergedIntoId, personId)));
    return scopes;
}

/**
 * Add `notes` (ciphertext) to `userId`'s private notes on a person, after
 * whatever they already wrote there -- two records of one human each carried
 * something, and neither may be dropped.
 */
async function appendOverlayNotes(
    tx: Tx,
    personId: string,
    userId: string,
    notes: string,
): Promise<void> {
    const [current] = await tx
        .select({ id: personNotes.id, notes: personNotes.notes })
        .from(personNotes)
        .where(
            and(
                eq(personNotes.personId, personId),
                eq(personNotes.userId, userId),
            ),
        )
        .limit(1);
    if (!current) {
        await tx.insert(personNotes).values({ personId, userId, notes });
        return;
    }
    const combined = [decryptText(current.notes), decryptText(notes)]
        .filter((text) => text.trim())
        .join("\n\n");
    await tx
        .update(personNotes)
        .set({ notes: encryptText(combined), updatedAt: new Date() })
        .where(eq(personNotes.id, current.id));
}

async function moveNotesToOverlay(
    tx: Tx,
    from: Pick<PersonRow, "id" | "userId" | "notes">,
    orgPersonId: string,
): Promise<void> {
    if (!from.notes) return;
    await appendOverlayNotes(tx, orgPersonId, from.userId, from.notes);
    await tx
        .update(people)
        .set({ notes: null, updatedAt: new Date() })
        .where(eq(people.id, from.id));
}

/** Store `userId`'s private notes on an Organization person. */
export async function addPersonNotes(
    personId: string,
    userId: string,
    notes: string,
): Promise<void> {
    const trimmed = notes.trim();
    if (!trimmed) return;
    await db.transaction(async (tx) => {
        await lockOrgPeopleShared(tx);
        await appendOverlayNotes(tx, personId, userId, encryptText(trimmed));
        await bumpScopeInTx(tx, [userId]);
    });
}

/**
 * What sharing would make of a person, decided without writing anything
 * (`promotePersonInTx` acts on it): the Organization person they are or
 * would become, and for a private one the record promoted and the
 * Organization person with the same email it would fold into. Null when
 * they are gone. A merged-away id stands for the one it was folded into.
 */
export interface PersonPromotion {
    /** The Organization person's id, now or once promoted. */
    orgPersonId: string;
    /** The private record to promote; null when already the Organization's. */
    row: PersonRow | null;
    foldInto: string | null;
}

export async function planPersonPromotionInTx(
    tx: Tx,
    personId: string,
    orgUserId: string,
): Promise<PersonPromotion | null> {
    const row = await readPersonRow(tx, personId);
    if (!row) return null;
    if (row.mergedIntoId) {
        return planPersonPromotionInTx(tx, row.mergedIntoId, orgUserId);
    }
    if (row.userId === orgUserId || row.ownerRole === "org") {
        return { orgPersonId: row.id, row: null, foldInto: null };
    }
    const [emailRow] = await tx
        .select({ hash: people.primaryEmailHash })
        .from(people)
        .where(eq(people.id, row.id))
        .limit(1);
    if (emailRow?.hash && !hasInternalPrimaryEmail(row)) {
        const [known] = await tx
            .select({ id: people.id })
            .from(people)
            .where(
                and(
                    eq(people.userId, orgUserId),
                    eq(people.primaryEmailHash, emailRow.hash),
                    isNull(people.mergedIntoId),
                ),
            )
            .limit(1);
        if (known) return { orgPersonId: known.id, row, foldInto: known.id };
    }
    return { orgPersonId: row.id, row, foldInto: null };
}

/**
 * Make a private person an Organization person.
 *
 * Promotion reassigns the row rather than copying it, so every attribution
 * -- the owner's private ones included -- keeps pointing at the same id and
 * the owner's knowledge base cannot drift from the Organization's. When the
 * Organization already knows someone with the same email, the private
 * record is folded into theirs instead. The owner's notes are never
 * promoted: they move to that owner's private overlay.
 *
 * Returns the id of the Organization person. Permanent: unsharing the
 * recording that caused it does not demote anyone.
 */
export async function promotePersonInTx(
    tx: Tx,
    personId: string,
    orgUserId: string,
): Promise<string | null> {
    const plan = await planPersonPromotionInTx(tx, personId, orgUserId);
    if (!plan) return null;
    const { row, foldInto } = plan;
    if (!row) return plan.orgPersonId;
    if (foldInto) {
        await mergeInTx(tx, foldInto, row.id);
        await moveNotesToOverlay(tx, row, foldInto);
        return foldInto;
    }

    await moveNotesToOverlay(tx, row, row.id);
    await dropMeetPersonInTx(tx, row.userId, row.id);
    const [promoted] = await tx
        .update(people)
        .set({
            userId: orgUserId,
            ...(hasInternalPrimaryEmail(row)
                ? { primaryEmail: null, primaryEmailHash: null }
                : {}),
            createdByUserId: row.userId,
            updatedAt: new Date(),
        })
        .where(eq(people.id, row.id))
        .returning({ id: people.id });
    // Deleted since it was read: there is nobody to promote.
    return promoted?.id ?? null;
}

/**
 * Fold a private person into the Organization's with the same primary email,
 * as `promotePersonInTx` would; without one they stay private. The name they
 * had stays as their owner's nickname for them. The caller holds the
 * Organization-people lock and bumps the scopes. Whether they were folded.
 */
export async function foldPersonTwinInTx(
    tx: Tx,
    personId: string,
    orgUserId: string,
): Promise<boolean> {
    const plan = await planPersonPromotionInTx(tx, personId, orgUserId);
    if (!plan?.row || !plan.foldInto) return false;
    const keep = await readPersonRow(tx, plan.foldInto);
    if (!keep) return false;
    await mergeInTx(tx, keep.id, plan.row.id);
    await moveNotesToOverlay(tx, plan.row, keep.id);
    await addFormerNameInTx(
        tx,
        plan.row.userId,
        { personId: keep.id },
        { former: plan.row.displayName, current: keep.displayName },
    );
    return true;
}

async function meetAccountStatus(
    executor: Pick<typeof db, "select" | "execute">,
    scope: MeetScope,
    personId: string,
) {
    const [linked, unlinks] = await Promise.all([
        readMeetBindings(scope, { personId }, executor),
        executor
            .select({
                id: meetPersonUnlinks.actionId,
                at: meetPersonUnlinks.unlinkedAt,
            })
            .from(meetPersonUnlinks)
            .where(
                and(
                    eq(meetPersonUnlinks.userId, scope.userId),
                    eq(meetPersonUnlinks.personId, personId),
                ),
            )
            .orderBy(
                sql`${meetPersonUnlinks.unlinkedAt} desc`,
                meetPersonUnlinks.actionId,
            ),
    ]);
    return {
        linked: linked.length > 0,
        undos: unlinks.map(({ id, at }) => ({ id, at: at.toISOString() })),
    };
}

/** Returns the Meet controls available to someone who can manage this person. */
export async function personMeetAccountStatus(
    actorId: string,
    personId: string,
) {
    const row = await requireManageable(db, actorId, personId);
    if (row.mergedIntoId) return null;
    return meetAccountStatus(
        db,
        { userId: row.userId, organization: row.ownerRole === "org" },
        personId,
    );
}

/** Vetoes the current account pair or deletes one named unlink for this person. */
export async function changePersonMeetAccount(
    actorId: string,
    personId: string,
    action: { action: "unlink" } | { action: "undo"; id: string },
) {
    return db.transaction(async (tx) => {
        await lockOrgPeople(tx);
        const row = await requireManageable(tx, actorId, personId);
        if (row.mergedIntoId) throw personNotFound();
        const scope = {
            userId: row.userId,
            organization: row.ownerRole === "org",
        };
        if (action.action === "undo") {
            await tx
                .delete(meetPersonUnlinks)
                .where(
                    and(
                        eq(meetPersonUnlinks.userId, scope.userId),
                        eq(meetPersonUnlinks.personId, personId),
                        eq(meetPersonUnlinks.actionId, action.id),
                    ),
                );
        } else {
            const [binding] = await readMeetBindings(scope, { personId }, tx);
            if (binding) {
                await tx
                    .insert(meetPersonUnlinks)
                    .values({
                        userId: scope.userId,
                        personId,
                        googleIdHash: binding.googleIdHash,
                        googleUserId: binding.googleUserId,
                    })
                    .onConflictDoNothing();
            }
        }
        return meetAccountStatus(tx, scope, personId);
    });
}
