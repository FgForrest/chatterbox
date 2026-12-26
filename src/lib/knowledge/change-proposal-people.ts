/**
 * Changes to people a proposal over MCP asks for (`change-proposals.ts`):
 * deleting a person, turning a record that is no person into a thing, and
 * setting an e-mail. `ownerId` is the account the Almanac belongs to.
 *
 * What would refuse a change is one list of checks for proposing and for
 * applying (`personChangeIssues`), not a trial run: a deletion locks
 * recordings and every proposal naming the person. Someone with an account
 * here is never deleted, turned into a thing or given another address this
 * way: their address is what ties tasks to them, and taking it away first
 * would let a later deletion through.
 */

import {
    and,
    count,
    countDistinct,
    eq,
    inArray,
    isNull,
    ne,
    or,
} from "drizzle-orm";
import { z } from "zod";
import type { db } from "@/db";
import {
    chatterItems,
    knowledgeAliases,
    knowledgeEntities,
    knowledgeEntityNotes,
    knowledgeFacts,
    knowledgeRelationTypes,
    people,
    personNotes,
    recordings,
    recordingTasks,
    transcriptCorrections,
    transcriptions,
    transcriptSpeakers,
} from "@/db/schema";
import { decryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import {
    entityTypesOf,
    factsNamingRecords,
} from "@/lib/knowledge/change-proposal-records";
import {
    severalCurrentNaming,
    statementEffects,
} from "@/lib/knowledge/change-proposal-statements";
import {
    createEntityInTx,
    entityNameHmac,
    findEntityByNameInTx,
    MAX_ENTITY_DESCRIPTION_LENGTH,
} from "@/lib/knowledge/entities";
import { deleteFactsInTx } from "@/lib/knowledge/fact-chains";
import { moveFactsInTx } from "@/lib/knowledge/fact-merge";
import { relationFits } from "@/lib/knowledge/fact-rules";
import {
    lockRecordingsNaming,
    recordingSharedCondition,
} from "@/lib/knowledge/org-people";
import {
    assertPersonEmail,
    deletePersonInTx,
    findPersonByEmail,
    updatePersonInTx,
} from "@/lib/knowledge/people";
import { isNameRejected } from "@/lib/knowledge/rejected-things";
import {
    accountsNamingEntities,
    accountsNamingPeople,
} from "@/lib/knowledge/route-helpers";
import {
    bumpScopeInTx,
    scopesNamingInTx,
} from "@/lib/knowledge/scope-generation";
import { isOrgAccount } from "@/lib/org/config";
import {
    accountEmails,
    peopleWithAccount,
} from "@/lib/tasks/assignee-accounts";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Pick<typeof db, "select">;

/** A change to one of an Almanac's people. */
export type PersonChange =
    | { op: "delete_person"; kind: "person"; record: string; reason: string }
    | {
          op: "person_to_thing";
          kind: "person";
          record: string;
          /** The type of thing it becomes. */
          type: string;
          /** The owner's facts that do not fit the type and go. */
          dropFacts: string[];
          reason: string;
      }
    | {
          op: "set_email";
          kind: "person";
          record: string;
          /** Null clears it; empty once the person is erased. */
          email: string | null;
          reason: string;
      };

/** The operations of {@link PersonChange}. */
export const PERSON_OPS = [
    "delete_person",
    "person_to_thing",
    "set_email",
] as const satisfies readonly PersonChange["op"][];

/** Longest e-mail of a person, as on their page. */
export const MAX_PERSON_EMAIL = 320;

/** Whether `change` changes a person this way. */
export function isPersonChange(change: { op: string }): change is PersonChange {
    return PERSON_OPS.some((op) => op === change.op);
}

/** Why a change to a person cannot be stored or applied. */
export interface PersonIssue {
    reason:
        | "unknown_type"
        | "label_taken"
        | "does_not_fit"
        | "nothing_changes"
        | "refused";
    record?: string;
    type?: string;
    /** The owner's facts concerned. */
    factIds?: string[];
    message: string;
}

interface PersonRow {
    id: string;
    name: string;
    email: string | null;
    emailHash: string | null;
    notes: string | null;
}

async function ownPerson(
    executor: Executor,
    ownerId: string,
    id: string,
): Promise<PersonRow | null> {
    const [row] = await executor
        .select({
            id: people.id,
            name: people.displayName,
            email: people.primaryEmail,
            emailHash: people.primaryEmailHash,
            notes: people.notes,
        })
        .from(people)
        .where(
            and(
                eq(people.id, id),
                eq(people.userId, ownerId),
                isNull(people.mergedIntoId),
            ),
        )
        .limit(1);
    if (!row) return null;
    return {
        ...row,
        name: decryptText(row.name),
        email: row.email ? decryptText(row.email) : null,
        notes: row.notes ? decryptText(row.notes) : null,
    };
}

/**
 * The facts naming a person, of every account, that a thing of type `type`
 * could not have in the person's place: the owner's, and the others', which
 * nobody is told about. A relation nobody can read the shape of any more
 * loses nothing by moving.
 */
async function misfits(
    executor: Executor,
    ownerId: string,
    personId: string,
    type: string,
): Promise<{ own: string[]; others: string[] }> {
    const rows = await executor
        .select({
            id: knowledgeFacts.id,
            userId: knowledgeFacts.userId,
            relationKey: knowledgeFacts.relationKey,
            subjectPersonId: knowledgeFacts.subjectPersonId,
            subjectEntityId: knowledgeFacts.subjectEntityId,
            objectPersonId: knowledgeFacts.objectPersonId,
            objectEntityId: knowledgeFacts.objectEntityId,
        })
        .from(knowledgeFacts)
        .where(
            or(
                eq(knowledgeFacts.subjectPersonId, personId),
                eq(knowledgeFacts.objectPersonId, personId),
            ),
        )
        .orderBy(knowledgeFacts.id);
    if (rows.length === 0) return { own: [], others: [] };
    // By key alone: keys of own relations are random, so a key names one relation whoever's it is.
    const relations = new Map(
        (
            await executor
                .select({
                    key: knowledgeRelationTypes.key,
                    subjectTypes: knowledgeRelationTypes.subjectTypes,
                    objectTypes: knowledgeRelationTypes.objectTypes,
                    objectKind: knowledgeRelationTypes.objectKind,
                })
                .from(knowledgeRelationTypes)
                .where(
                    inArray(knowledgeRelationTypes.key, [
                        ...new Set(rows.map((row) => row.relationKey)),
                    ]),
                )
        ).map((row) => [row.key, row]),
    );
    const thingIds = rows.flatMap((row) =>
        [row.subjectEntityId, row.objectEntityId].filter((id) => id !== null),
    );
    const things = new Map(
        thingIds.length > 0
            ? (
                  await executor
                      .select({
                          id: knowledgeEntities.id,
                          typeKey: knowledgeEntities.typeKey,
                      })
                      .from(knowledgeEntities)
                      .where(
                          inArray(knowledgeEntities.id, [...new Set(thingIds)]),
                      )
              ).map((row) => [row.id, row.typeKey])
            : [],
    );
    const typeOf = (person: string | null, thing: string | null): string => {
        if (person === personId) return type;
        return person ? "person" : (things.get(thing ?? "") ?? "");
    };
    const unfit = rows.filter((row) => {
        const relation = relations.get(row.relationKey);
        if (!relation) return false;
        return !relationFits(
            relation,
            typeOf(row.subjectPersonId, row.subjectEntityId),
            row.objectPersonId || row.objectEntityId
                ? { type: typeOf(row.objectPersonId, row.objectEntityId) }
                : { literal: true },
        );
    });
    return {
        own: unfit.filter((row) => row.userId === ownerId).map(({ id }) => id),
        others: unfit
            .filter((row) => row.userId !== ownerId)
            .map(({ id }) => id),
    };
}

/**
 * The owner's facts that go with a person, and the earlier values that become
 * current again without them.
 */
export async function factsLeaving(
    executor: Executor,
    ownerId: string,
    change: Exclude<PersonChange, { op: "set_email" }>,
): Promise<{ facts: string[]; restored: string[] }> {
    const facts =
        change.op === "person_to_thing"
            ? change.dropFacts
            : (
                  await factsNamingRecords(executor, ownerId, [change.record])
              ).map((fact) => fact.id);
    if (facts.length === 0) return { facts, restored: [] };
    const deletion = { op: "delete_facts" as const, facts, reason: "" };
    const effects = await statementEffects(executor, ownerId, [deletion]);
    return { facts, restored: effects.get(deletion)?.restored ?? [] };
}

/**
 * What else a person's going depends on: the values it brings back, and
 * whether anything names them at all, since a record nobody used that came
 * into use is no longer the one the agent judged. Not how much: that changes
 * daily, and the card shows it.
 */
async function leavingState(
    executor: Executor,
    ownerId: string,
    change: Exclude<PersonChange, { op: "set_email" }>,
): Promise<object> {
    const { restored } = await factsLeaving(executor, ownerId, change);
    const usage = (
        await personUsageOf(
            executor,
            ownerId,
            [change.record],
            await isOrgAccount(ownerId, executor),
        )
    ).get(change.record);
    return {
        restored: restored.toSorted(),
        used: [
            (usage?.recordings ?? 0) > 0,
            (usage?.tasks ?? 0) > 0,
            (usage?.corrections ?? 0) > 0,
        ],
    };
}

/**
 * The state a change to a person acts on, for its fingerprint: their name and
 * address, who was merged into them, whether they or a new address have an
 * account here, and of one that becomes a thing the owner's facts that would
 * not fit. Members' facts are left out, so nothing they do makes a curator's
 * proposal go stale. The facts a deletion
 * takes are stored with it instead.
 */
export async function personChangeState(
    executor: Executor,
    ownerId: string,
    change: PersonChange,
): Promise<unknown> {
    const person = await ownPerson(executor, ownerId, change.record);
    if (!person) return { person: null };
    const linked = await peopleWithAccount(executor, ownerId, [person.id]);
    const merged = await executor
        .select({ id: people.id })
        .from(people)
        // A member's own record merged into one of the Organization's is not the curator's to know of.
        .where(
            and(eq(people.mergedIntoId, person.id), eq(people.userId, ownerId)),
        )
        .orderBy(people.id);
    const state = {
        person: [person.id, person.name, person.emailHash],
        // They go with the person.
        merged: merged.map(({ id }) => id),
        linked: linked.has(person.id),
    };
    if (change.op === "set_email") {
        if (!change.email) return state;
        const accounts = await accountEmails(executor, [change.email]);
        return { ...state, account: accounts.size > 0 };
    }
    const leaving = await leavingState(executor, ownerId, change);
    if (change.op === "delete_person") return { ...state, ...leaving };
    const { own } = await misfits(executor, ownerId, person.id, change.type);
    return { ...state, ...leaving, misfits: own };
}

const HAS_ACCOUNT: Record<PersonChange["op"], string> = {
    delete_person:
        "This person has an account here, so they are deleted on their page only",
    person_to_thing: "This person has an account here, so they are a person",
    set_email:
        "This person has an account here and the address ties their tasks to them, so it is changed on their page only",
};

async function emailIssues(
    ownerId: string,
    person: PersonRow,
    email: string | null,
): Promise<PersonIssue[]> {
    const issue = (
        reason: PersonIssue["reason"],
        message: string,
        record = person.id,
    ): PersonIssue[] => [{ reason, record, message }];
    if ((email ?? "") === (person.email ?? "")) {
        return issue("nothing_changes", "The person has this e-mail already");
    }
    if (email === null) return [];
    if (!z.email().max(MAX_PERSON_EMAIL).safeParse(email).success) {
        return issue("refused", "Not an e-mail address");
    }
    try {
        assertPersonEmail(email);
    } catch (error) {
        if (!(error instanceof AppError)) throw error;
        return issue("refused", error.message);
    }
    const holder = await findPersonByEmail(ownerId, email);
    return holder && holder.id !== person.id
        ? issue(
              "label_taken",
              "Another person has this e-mail; `merge_records` if they are the same",
              holder.id,
          )
        : [];
}

/** Values left current beside each other would be settled without anyone choosing. */
async function severalCurrentIssues(
    executor: Executor,
    ownerId: string,
    change: Exclude<PersonChange, { op: "set_email" }>,
): Promise<PersonIssue[]> {
    const { facts } = await factsLeaving(executor, ownerId, change);
    const several = await severalCurrentNaming(
        executor,
        ownerId,
        change.record,
        facts,
    );
    if (several.length === 0) return [];
    return [
        {
            reason: "refused",
            record: change.record,
            factIds: several,
            message:
                "These are several current values of a relation that keeps one; settle that conflict first",
        },
    ];
}

async function conversionIssues(
    executor: Tx | typeof db,
    ownerId: string,
    person: PersonRow,
    change: Extract<PersonChange, { op: "person_to_thing" }>,
): Promise<PersonIssue[]> {
    const { type } = change;
    const types = await entityTypesOf(executor, ownerId, [type]);
    if (type === "person" || !types.has(type)) {
        return [
            {
                reason: "unknown_type",
                type,
                message: "Not a type of thing this Almanac knows",
            },
        ];
    }
    const issues: PersonIssue[] = [];
    const existing = await findEntityByNameInTx(
        executor as Tx,
        ownerId,
        type,
        person.name,
    );
    if (existing) {
        issues.push({
            reason: "label_taken",
            record: existing,
            message:
                "A thing of this type has this name already. Add what is missing to it and propose `delete_person`, or rename one first",
        });
    }
    if (await isNameRejected(executor, ownerId, entityNameHmac(person.name))) {
        issues.push({
            reason: "refused",
            record: person.id,
            message:
                "A curator rejected things of this name; it has to be allowed again in Organization care first",
        });
    }
    if ((person.notes ?? "").trim().length > MAX_ENTITY_DESCRIPTION_LENGTH) {
        issues.push({
            reason: "refused",
            record: person.id,
            message:
                "The notes on this person are too long for a thing's description",
        });
    }
    const { own } = await misfits(executor, ownerId, person.id, type);
    const dropped = new Set(change.dropFacts);
    const left = own.filter((id) => !dropped.delete(id));
    if (left.length > 0) {
        issues.push({
            reason: "does_not_fit",
            record: person.id,
            factIds: left,
            message:
                "The relations of these facts do not take a thing of this type; name them in `drop_facts` to delete them, or put them right first",
        });
    }
    issues.push(...(await severalCurrentIssues(executor, ownerId, change)));
    if (dropped.size > 0) {
        issues.push({
            reason: "refused",
            record: person.id,
            message: `These facts would move along, so they are not dropped: ${[...dropped].join(", ")}`,
        });
    }
    return issues;
}

/** Every reason not to make this change now; the same when proposing and when applying. */
export async function personChangeIssues(
    executor: Tx | typeof db,
    ownerId: string,
    change: PersonChange,
): Promise<PersonIssue[]> {
    const person = await ownPerson(executor, ownerId, change.record);
    if (!person) {
        return [
            {
                reason: "refused",
                record: change.record,
                message: "Not one of this Almanac's own people",
            },
        ];
    }
    const linked = await peopleWithAccount(executor, ownerId, [person.id]);
    if (linked.has(person.id)) {
        return [
            {
                reason: "refused",
                record: person.id,
                message: HAS_ACCOUNT[change.op],
            },
        ];
    }
    switch (change.op) {
        case "delete_person":
            return severalCurrentIssues(executor, ownerId, change);
        case "set_email":
            return emailIssues(ownerId, person, change.email);
        case "person_to_thing":
            return conversionIssues(executor, ownerId, person, change);
    }
}

/** What applying a change to a person leaves to do once it is committed. */
interface AppliedPersonChange {
    /** The thing a person became. */
    into?: string;
    /** Accounts whose exports carry a name that changed. */
    replan: Iterable<string>;
}

/**
 * Apply a change to a person inside the caller's transaction, under the
 * Organization-people lock, once its fingerprint held.
 */
export async function applyPersonChangeInTx(
    tx: Tx,
    ownerId: string,
    actorId: string,
    change: PersonChange,
): Promise<AppliedPersonChange> {
    const [issue] = await personChangeIssues(tx, ownerId, change);
    if (issue) throw new AppError(ErrorCode.CONFLICT, issue.message, 409);
    const named = await accountsNamingPeople([change.record], tx);
    switch (change.op) {
        case "set_email": {
            const scopes = await updatePersonInTx(tx, actorId, change.record, {
                primaryEmail: change.email,
            });
            return { replan: [...scopes, ...named] };
        }
        case "delete_person": {
            const scopes = await deletePersonInTx(tx, actorId, change.record);
            await bumpScopeInTx(tx, scopes);
            return { replan: [...scopes, ...named] };
        }
        case "person_to_thing": {
            const { into, scopes } = await becomeThingInTx(
                tx,
                ownerId,
                actorId,
                change,
            );
            return {
                into,
                replan: [
                    ...scopes,
                    ...named,
                    ...(await accountsNamingEntities([into], tx)),
                ],
            };
        }
    }
}

/**
 * Make a thing of a record that is no person: its facts that fit, nicknames,
 * corrections and everyone's notes move to it, whoever's they are; the facts
 * that do not fit go, members' included; the record of a person is deleted,
 * and with it what a thing cannot have (speakers, tasks, addresses).
 */
async function becomeThingInTx(
    tx: Tx,
    ownerId: string,
    actorId: string,
    change: Extract<PersonChange, { op: "person_to_thing" }>,
): Promise<{ into: string; scopes: Set<string> }> {
    const personId = change.record;
    const person = await ownPerson(tx, ownerId, personId);
    if (!person) throw new Error("The person to change was not read");
    await lockRecordingsNaming(tx, { personIds: [personId] });
    // Before anything that names them moves.
    const scopes = await scopesNamingInTx(tx, { personIds: [personId] });
    const { own, others } = await misfits(tx, ownerId, personId, change.type);
    const entityId = await createEntityInTx(tx, ownerId, {
        typeKey: change.type,
        name: person.name,
        description: person.notes,
        createdByUserId: actorId,
    });
    await deleteFactsInTx(tx, [...own, ...others]);
    await moveFactsInTx(tx, { personId }, { entityId });
    const now = new Date();
    await tx
        .update(knowledgeAliases)
        .set({ personId: null, entityId, updatedAt: now })
        .where(eq(knowledgeAliases.personId, personId));
    await tx
        .update(transcriptCorrections)
        .set({ targetPersonId: null, targetEntityId: entityId, updatedAt: now })
        .where(eq(transcriptCorrections.targetPersonId, personId));
    const notes = await tx
        .select({ userId: personNotes.userId, notes: personNotes.notes })
        .from(personNotes)
        .where(eq(personNotes.personId, personId));
    if (notes.length > 0) {
        await tx
            .insert(knowledgeEntityNotes)
            .values(notes.map((note) => ({ ...note, entityId })));
    }
    for (const scope of await deletePersonInTx(tx, actorId, personId, {
        becameThing: true,
    })) {
        scopes.add(scope);
    }
    scopes.add(ownerId);
    await bumpScopeInTx(tx, scopes);
    return { into: entityId, scopes };
}

/** What of the Almanac names a person, beside its facts. */
export interface PersonUsageView {
    /** Nicknames and misheard forms. */
    names: number;
    corrections: number;
    /** Recordings they speak in. */
    recordings: number;
    /** Tasks assigned to them. */
    tasks: number;
}

/**
 * What names each of the owner's people among `ids`: of the Organization's,
 * in its recordings only, since members' private ones are nobody else's to
 * count; of a member's own, in the member's.
 */
export async function personUsageOf(
    executor: Executor,
    ownerId: string,
    ids: readonly string[],
    organization: boolean,
): Promise<Map<string, PersonUsageView>> {
    if (ids.length === 0) return new Map();
    const wanted = [...new Set(ids)];
    const [names, corrections, spoken, tasks] = await Promise.all([
        executor
            .select({ id: knowledgeAliases.personId, count: count() })
            .from(knowledgeAliases)
            .where(
                and(
                    eq(knowledgeAliases.userId, ownerId),
                    inArray(knowledgeAliases.personId, wanted),
                ),
            )
            .groupBy(knowledgeAliases.personId),
        executor
            .select({
                id: transcriptCorrections.targetPersonId,
                count: count(),
            })
            .from(transcriptCorrections)
            .where(
                and(
                    eq(transcriptCorrections.userId, ownerId),
                    inArray(transcriptCorrections.targetPersonId, wanted),
                ),
            )
            .groupBy(transcriptCorrections.targetPersonId),
        executor
            .select({
                id: transcriptSpeakers.personId,
                count: countDistinct(transcriptions.recordingId),
            })
            .from(transcriptSpeakers)
            .innerJoin(
                transcriptions,
                eq(transcriptions.id, transcriptSpeakers.transcriptionId),
            )
            .innerJoin(
                recordings,
                eq(recordings.id, transcriptions.recordingId),
            )
            .innerJoin(chatterItems, eq(chatterItems.id, recordings.id))
            .where(
                and(
                    inArray(transcriptSpeakers.personId, wanted),
                    eq(transcriptSpeakers.status, "confirmed"),
                    isNull(chatterItems.deletedAt),
                    organization
                        ? recordingSharedCondition(transcriptions.recordingId)
                        : eq(transcriptions.userId, ownerId),
                ),
            )
            .groupBy(transcriptSpeakers.personId),
        executor
            .select({ id: recordingTasks.assigneePersonId, count: count() })
            .from(recordingTasks)
            .where(
                and(
                    inArray(recordingTasks.assigneePersonId, wanted),
                    organization
                        ? // A task assigned directly is its author's and assignee's.
                          and(
                              recordingSharedCondition(recordingTasks.itemId),
                              ne(recordingTasks.source, "direct"),
                          )
                        : eq(recordingTasks.userId, ownerId),
                ),
            )
            .groupBy(recordingTasks.assigneePersonId),
    ]);
    const of = (rows: { id: string | null; count: number }[], id: string) =>
        rows.find((row) => row.id === id)?.count ?? 0;
    return new Map(
        wanted.map((id) => [
            id,
            {
                names: of(names, id),
                corrections: of(corrections, id),
                recordings: of(spoken, id),
                tasks: of(tasks, id),
            },
        ]),
    );
}

/** An e-mail a proposal sets. */
export interface EmailView {
    /** While open, the one they have now. */
    from?: string | null;
    to: string | null;
    /** While open: it is a member's login address, so tasks assigned to the person become that member's. */
    account?: boolean;
}

/** The e-mails open changes set, beside those the people have now. */
export async function emailViews(
    executor: Executor,
    ownerId: string,
    changes: readonly PersonChange[],
): Promise<Map<PersonChange, EmailView>> {
    const sets = changes.filter((change) => change.op === "set_email");
    if (sets.length === 0) return new Map();
    const now = new Map(
        (
            await executor
                .select({ id: people.id, email: people.primaryEmail })
                .from(people)
                .where(
                    and(
                        eq(people.userId, ownerId),
                        inArray(
                            people.id,
                            sets.map((change) => change.record),
                        ),
                    ),
                )
        ).map((row) => [row.id, row.email ? decryptText(row.email) : null]),
    );
    const accounts = await accountEmails(
        executor,
        sets.flatMap((change) => change.email || []),
    );
    return new Map(
        sets.map((change) => [
            change,
            {
                from: now.get(change.record) ?? null,
                to: change.email,
                account: accounts.has(
                    (change.email ?? "").trim().toLowerCase(),
                ),
            },
        ]),
    );
}
