/**
 * Other names of a person or an entity.
 *
 * - `alias`: a name someone typed ("Honza" for Jan Novotný); it lasts.
 * - `heard_as`: how a transcription provider rendered the name in one
 *   language ("Novák" for Novotný), taught by the correction that put it
 *   right; it goes with that correction.
 *
 * An alias belongs to a scope, like everything else here: a user's
 * nickname for an Organization person is theirs alone, and the
 * Organization's aliases are everyone's.
 */

import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { db } from "@/db";
import {
    knowledgeAliases,
    knowledgeEntities,
    people,
    users,
} from "@/db/schema";
import { decryptText, encryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import {
    almanacTargetScope,
    assertAlmanacOwner,
} from "@/lib/knowledge/almanac-access";
import { entitiesVisibleTo } from "@/lib/knowledge/entities";
import {
    domainLookupHash,
    normalizeLabelForLookup,
} from "@/lib/knowledge/lookup-hash";
import { matchNames } from "@/lib/knowledge/name-match";
import {
    lockOrgPeopleShared,
    visibleOwnerCondition,
} from "@/lib/knowledge/org-people";
import { peopleVisibleTo } from "@/lib/knowledge/people";
import { bumpScopeInTx } from "@/lib/knowledge/scope-generation";
import { stemmingLanguage, stemVariants } from "@/lib/knowledge/stemming";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Pick<typeof db, "select">;

const TEXT_DOMAIN = "alias";
export const MAX_ALIAS_LENGTH = 200;

/** Who or what a name, a correction or a fact is about. */
export type KnowledgeTarget = { personId: string } | { entityId: string };

export interface Alias {
    id: string;
    kind: "alias" | "heard_as";
    text: string;
    language: string | null;
    provider: string | null;
    personId: string | null;
    entityId: string | null;
    scope: "personal" | "org";
}

/** SQL predicate: an alias `userId` may see -- their own, or the Organization's. */
export function aliasesVisibleTo(userId: string) {
    return visibleOwnerCondition(knowledgeAliases.userId, userId);
}

function aliasNotFound(): AppError {
    return new AppError(ErrorCode.NOT_FOUND, "Alias not found", 404);
}

function targetNotFound(target: KnowledgeTarget): AppError {
    return "personId" in target
        ? new AppError(ErrorCode.NOT_FOUND, "Person not found", 404)
        : new AppError(ErrorCode.NOT_FOUND, "Entity not found", 404);
}

/** A nickname tidied for storing; refused (400) when empty or too long. */
export function cleanAliasText(text: string): string {
    const clean = text.normalize("NFC").trim().replace(/\s+/g, " ");
    if (!clean) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "An alias needs text",
            400,
            {
                field: "text",
            },
        );
    }
    if (clean.length > MAX_ALIAS_LENGTH) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "The alias is too long",
            400,
            { field: "text" },
        );
    }
    return clean;
}

/**
 * The person or entity `actorUserId` may see behind `target`: their own or
 * the Organization's. A merged-away id resolves to the one it was folded
 * into; anything else answers as missing.
 */
export async function resolveTargetInTx(
    executor: Executor,
    actorUserId: string,
    target: KnowledgeTarget,
): Promise<KnowledgeTarget> {
    let id = "personId" in target ? target.personId : target.entityId;
    for (let hops = 0; hops < 2; hops++) {
        const [row] =
            "personId" in target
                ? await executor
                      .select({
                          id: people.id,
                          mergedIntoId: people.mergedIntoId,
                      })
                      .from(people)
                      .where(
                          and(eq(people.id, id), peopleVisibleTo(actorUserId)),
                      )
                      .limit(1)
                : await executor
                      .select({
                          id: knowledgeEntities.id,
                          mergedIntoId: knowledgeEntities.mergedIntoId,
                      })
                      .from(knowledgeEntities)
                      .where(
                          and(
                              eq(knowledgeEntities.id, id),
                              entitiesVisibleTo(actorUserId),
                          ),
                      )
                      .limit(1);
        if (!row) break;
        if (!row.mergedIntoId) {
            return "personId" in target
                ? { personId: row.id }
                : { entityId: row.id };
        }
        id = row.mergedIntoId;
    }
    throw targetNotFound(target);
}

function targetColumns(target: KnowledgeTarget) {
    return "personId" in target
        ? { personId: target.personId, entityId: null }
        : { personId: null, entityId: target.entityId };
}

function targetCondition(target: KnowledgeTarget) {
    return "personId" in target
        ? eq(knowledgeAliases.personId, target.personId)
        : eq(knowledgeAliases.entityId, target.entityId);
}

/**
 * Give a person or an entity another name, in the actor's scope. 409 when
 * the actor already gave them that name.
 */
export async function addAlias(
    actorUserId: string,
    target: KnowledgeTarget,
    text: string,
): Promise<string> {
    return db.transaction(async (tx) => {
        await lockOrgPeopleShared(tx);
        const resolved = await resolveTargetInTx(tx, actorUserId, target);
        const scopeUserId = await almanacTargetScope(tx, actorUserId, resolved);
        const id = await addAliasInTx(
            tx,
            scopeUserId,
            resolved,
            text,
            actorUserId,
        );
        if (!id) {
            throw new AppError(
                ErrorCode.CONFLICT,
                "They already have that name",
                409,
                { field: "text" },
            );
        }
        await bumpScopeInTx(tx, [scopeUserId]);
        return id;
    });
}

/**
 * `addAlias` inside a caller's transaction, which holds the
 * Organization-people lock (shared suffices) and bumps the actor's scope.
 * Null when the actor already gave them that name.
 */
export async function addAliasInTx(
    tx: Tx,
    actorUserId: string,
    target: KnowledgeTarget,
    text: string,
    createdByUserId = actorUserId,
): Promise<string | null> {
    const clean = cleanAliasText(text);
    const resolved = await resolveTargetInTx(tx, actorUserId, target);
    const [row] = await tx
        .insert(knowledgeAliases)
        .values({
            userId: actorUserId,
            ...targetColumns(resolved),
            kind: "alias",
            text: encryptText(clean),
            textHmac: domainLookupHash(TEXT_DOMAIN, clean),
            createdByUserId,
        })
        .onConflictDoNothing()
        .returning({ id: knowledgeAliases.id });
    return row?.id ?? null;
}

/**
 * Keep the name a private record had as its owner's nickname for the
 * Organization's record it was folded into, so what is heard under it is
 * still known. Both names are ciphertext. Nothing when they are one name.
 */
export async function addFormerNameInTx(
    tx: Tx,
    ownerUserId: string,
    target: KnowledgeTarget,
    { former, current }: { former: string; current: string },
): Promise<void> {
    const name = decryptText(former);
    if (
        normalizeLabelForLookup(name) ===
        normalizeLabelForLookup(decryptText(current))
    ) {
        return;
    }
    await addAliasInTx(tx, ownerUserId, target, name);
}

/**
 * Take back a name the actor gave. A heard-as form goes with its
 * correction instead. 404 alike for a missing alias and another account's.
 */
export async function removeAlias(
    actorUserId: string,
    aliasId: string,
): Promise<void> {
    await db.transaction(async (tx) => {
        await lockOrgPeopleShared(tx);
        const [row] = await tx
            .select({ userId: knowledgeAliases.userId })
            .from(knowledgeAliases)
            .where(
                and(
                    eq(knowledgeAliases.id, aliasId),
                    aliasesVisibleTo(actorUserId),
                    eq(knowledgeAliases.kind, "alias"),
                ),
            )
            .limit(1);
        if (!row) throw aliasNotFound();
        await assertAlmanacOwner(actorUserId, row.userId);
        const deleted = await tx
            .delete(knowledgeAliases)
            .where(
                and(
                    eq(knowledgeAliases.id, aliasId),
                    eq(knowledgeAliases.userId, row.userId),
                    eq(knowledgeAliases.kind, "alias"),
                ),
            )
            .returning({ id: knowledgeAliases.id });
        if (deleted.length === 0) throw aliasNotFound();
        await bumpScopeInTx(tx, [row.userId]);
    });
}

/** The owner's own rows giving `target` the name `text`: nicknames and misheard forms alike. */
function namedBy(ownerUserId: string, target: KnowledgeTarget, text: string) {
    return and(
        eq(knowledgeAliases.userId, ownerUserId),
        targetCondition(target),
        eq(knowledgeAliases.textHmac, domainLookupHash(TEXT_DOMAIN, text)),
    );
}

/** What `ownerUserId` calls `target` by `text`, in id order; a name heard in several languages has several rows. */
export async function ownedNames(
    executor: Executor,
    ownerUserId: string,
    target: KnowledgeTarget,
    text: string,
): Promise<{ id: string; kind: Alias["kind"] }[]> {
    return executor
        .select({ id: knowledgeAliases.id, kind: knowledgeAliases.kind })
        .from(knowledgeAliases)
        .where(namedBy(ownerUserId, target, text))
        .orderBy(knowledgeAliases.id);
}

/**
 * Forget that `target` is called or misheard as `text` in `ownerUserId`'s
 * scope. A correction that taught the form stays in its transcript. The
 * caller holds the Organization-people lock and bumps the scope. 404 when
 * there is none.
 */
export async function removeOwnedNameInTx(
    tx: Tx,
    ownerUserId: string,
    target: KnowledgeTarget,
    text: string,
): Promise<void> {
    const removed = await tx
        .delete(knowledgeAliases)
        .where(namedBy(ownerUserId, target, text))
        .returning({ id: knowledgeAliases.id });
    if (removed.length === 0) throw aliasNotFound();
}

/** The other names of a person or entity that `viewerUserId` may see. */
export async function listAliases(
    viewerUserId: string,
    target: KnowledgeTarget,
): Promise<Alias[]> {
    const rows = await db
        .select({
            id: knowledgeAliases.id,
            ownerRole: users.role,
            kind: knowledgeAliases.kind,
            text: knowledgeAliases.text,
            language: knowledgeAliases.language,
            provider: knowledgeAliases.provider,
            personId: knowledgeAliases.personId,
            entityId: knowledgeAliases.entityId,
        })
        .from(knowledgeAliases)
        .innerJoin(users, eq(users.id, knowledgeAliases.userId))
        .where(and(targetCondition(target), aliasesVisibleTo(viewerUserId)))
        .orderBy(knowledgeAliases.createdAt);
    return rows.map(({ ownerRole, ...row }) => ({
        ...row,
        text: decryptText(row.text),
        scope: ownerRole === "org" ? "org" : "personal",
    }));
}

/**
 * The other names `viewerUserId` may see of people, or of entities, by the
 * id of the record each names, each name once: a list is searched by
 * nickname too.
 */
export async function aliasTextsVisibleTo(
    viewerUserId: string,
    of: "person" | "entity",
): Promise<Map<string, string[]>> {
    const column =
        of === "person" ? knowledgeAliases.personId : knowledgeAliases.entityId;
    const rows = await db
        .select({ text: knowledgeAliases.text, id: column })
        .from(knowledgeAliases)
        .where(and(isNotNull(column), aliasesVisibleTo(viewerUserId)));
    const byTarget = new Map<string, Set<string>>();
    for (const row of rows) {
        if (!row.id) continue;
        const text = decryptText(row.text);
        const held = byTarget.get(row.id);
        if (held) held.add(text);
        else byTarget.set(row.id, new Set([text]));
    }
    return new Map(
        [...byTarget].map(([id, texts]) => [id, [...texts]] as const),
    );
}

/**
 * Remember how the transcription heard a name a person just corrected, in
 * the scope the correction was made in (`scopeUserId`: the owner on a
 * private recording, the organization account on a shared one). Only a
 * person's confirmation teaches: callers skip pre-ticked corrections, and bump `scopeUserId`.
 * Inflected forms already covered by a heard-as name in the same language
 * and provider are omitted.
 */
export async function teachHeardAsInTx(
    tx: Tx,
    {
        scopeUserId,
        target,
        heard,
        language,
        provider,
        correctionId,
    }: {
        scopeUserId: string;
        target: KnowledgeTarget;
        heard: string;
        language: string | null;
        provider: string | null;
        correctionId: string;
    },
): Promise<void> {
    const clean = cleanAliasText(heard);
    const languageCode = language?.slice(0, 16) ?? null;
    const providerName = provider?.slice(0, 64) ?? null;
    const existing = await tx
        .select({ text: knowledgeAliases.text })
        .from(knowledgeAliases)
        .where(
            and(
                eq(knowledgeAliases.userId, scopeUserId),
                targetCondition(target),
                eq(knowledgeAliases.kind, "heard_as"),
                languageCode === null
                    ? isNull(knowledgeAliases.language)
                    : eq(knowledgeAliases.language, languageCode),
                providerName === null
                    ? isNull(knowledgeAliases.provider)
                    : eq(knowledgeAliases.provider, providerName),
            ),
        );
    const key = stemmingLanguage(languageCode);
    if (
        matchNames(
            clean,
            existing.map((row, index) => ({
                id: String(index),
                names: [decryptText(row.text)],
            })),
            key ? { key, stem: (word) => stemVariants(word, key) } : undefined,
        ).some((match) => match.reason === "exact" || match.reason === "stem")
    ) {
        return;
    }
    await tx
        .insert(knowledgeAliases)
        .values({
            userId: scopeUserId,
            ...targetColumns(target),
            kind: "heard_as",
            text: encryptText(clean),
            textHmac: domainLookupHash(TEXT_DOMAIN, clean),
            language: languageCode,
            provider: providerName,
            correctionId,
            createdByUserId: scopeUserId,
        })
        .onConflictDoNothing();
}
