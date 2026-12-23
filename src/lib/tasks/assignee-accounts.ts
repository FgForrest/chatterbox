import { and, eq, inArray, sql } from "drizzle-orm";
import type { db } from "@/db";
import { people, personEmails, users } from "@/db/schema";
import { decryptText } from "@/lib/encryption/fields";
import { lookupHash, normalizeForLookup } from "@/lib/knowledge/lookup-hash";

/** Find login accounts matching the current primary email hash of an in-scope person. */
export async function taskAssigneeAccounts(
    executor: Pick<typeof db, "select">,
    personId: string | null,
    personOwners: string[],
) {
    if (!personId || !personOwners.length) return [];
    const [person] = await executor
        .select({ email: people.primaryEmail, hash: people.primaryEmailHash })
        .from(people)
        .where(
            and(eq(people.id, personId), inArray(people.userId, personOwners)),
        );
    if (!person?.email || !person.hash) return [];
    const email = normalizeForLookup(decryptText(person.email));
    const accounts = await executor
        .select({
            id: users.id,
            name: sql<string>`coalesce(nullif(${users.name}, ''), ${users.email})`,
            email: users.email,
        })
        .from(users)
        .where(
            and(
                eq(sql`lower(btrim(${users.email}))`, email),
                eq(users.role, "user"),
            ),
        );
    return accounts.filter(
        (account) => lookupHash(account.email) === person.hash,
    );
}

/** Those of `emails` that are the login address of a member's account, normalized. */
export async function accountEmails(
    executor: Pick<typeof db, "select">,
    emails: readonly string[],
): Promise<Set<string>> {
    const wanted = [...new Set(emails.map(normalizeForLookup))];
    if (wanted.length === 0) return new Set();
    const rows = await executor
        .select({ email: users.email })
        .from(users)
        .where(
            and(
                inArray(sql`lower(btrim(${users.email}))`, wanted),
                eq(users.role, "user"),
            ),
        );
    return new Set(rows.map((row) => normalizeForLookup(row.email)));
}

/**
 * Those of `ownerId`'s people among `personIds` who have an account here: one
 * of the addresses the owner knows them by, further ones included, is a
 * member's login address.
 */
export async function peopleWithAccount(
    executor: Pick<typeof db, "select">,
    ownerId: string,
    personIds: readonly string[],
): Promise<Set<string>> {
    if (personIds.length === 0) return new Set();
    const ids = [...new Set(personIds)];
    const primary = await executor
        .select({ id: people.id, email: people.primaryEmail })
        .from(people)
        .where(and(eq(people.userId, ownerId), inArray(people.id, ids)));
    const further = await executor
        .select({ id: personEmails.personId, email: personEmails.email })
        .from(personEmails)
        .where(
            and(
                eq(personEmails.userId, ownerId),
                inArray(personEmails.personId, ids),
            ),
        );
    const addresses = [...primary, ...further].flatMap(({ id, email }) =>
        email ? [{ id, email: normalizeForLookup(decryptText(email)) }] : [],
    );
    const accounts = await accountEmails(
        executor,
        addresses.map(({ email }) => email),
    );
    return new Set(
        addresses
            .filter(({ email }) => accounts.has(email))
            .map(({ id }) => id),
    );
}
