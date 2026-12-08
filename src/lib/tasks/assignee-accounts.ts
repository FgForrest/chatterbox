import { and, eq, inArray, sql } from "drizzle-orm";
import type { db } from "@/db";
import { people, users } from "@/db/schema";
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
