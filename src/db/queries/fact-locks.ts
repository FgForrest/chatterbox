import { sql } from "drizzle-orm";
import type { db } from "@/db";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Take turns writing the facts of these subjects and relations in a scope,
 * until the transaction ends. Several are locked in one order, so two
 * transactions that need the same ones never wait on each other: whoever
 * writes more than one key takes them all here first.
 */
export async function lockFactWriters(
    tx: Tx,
    scopeUserId: string,
    facts: readonly { subjectKey: string; relationKey: string }[],
): Promise<void> {
    const keys = new Set(
        facts.map(
            (fact) =>
                `riffado:fact:${scopeUserId}|${fact.subjectKey}|${fact.relationKey}`,
        ),
    );
    for (const key of [...keys].sort()) {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`);
    }
}
