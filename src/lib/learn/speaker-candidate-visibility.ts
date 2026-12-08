import { and, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { people } from "@/db/schema";
import { readableScopes } from "@/lib/knowledge/scope";
import { getOrgUserId } from "@/lib/org/config";

/** Find the supplied speaker candidates who are still live in these readable scopes. */
export async function liveSpeakerCandidateIds(
    ids: Iterable<string>,
    scopes: readonly string[],
    executor: Pick<typeof db, "select"> = db,
): Promise<Set<string>> {
    const personIds = [...ids];
    if (personIds.length === 0 || scopes.length === 0) return new Set();
    const rows = await executor
        .select({ id: people.id })
        .from(people)
        .where(
            and(
                sql`${people.id} = any(${sql.param(personIds)}::text[])`,
                inArray(people.userId, [...scopes]),
                isNull(people.mergedIntoId),
            ),
        );
    return new Set(rows.map(({ id }) => id));
}

type StoredReviewItem = { kind: string; payload: unknown };

function shortlist(item: StoredReviewItem) {
    const { kind, payload } = item;
    if (
        kind === "speaker" &&
        payload &&
        typeof payload === "object" &&
        "candidates" in payload &&
        Array.isArray(payload.candidates)
    )
        return { payload, candidates: payload.candidates as unknown[] };
}

function hasPersonId(candidate: unknown): candidate is { personId: string } {
    return (
        candidate !== null &&
        typeof candidate === "object" &&
        "personId" in candidate &&
        typeof candidate.personId === "string"
    );
}

/** Filter decrypted shortlist payloads in place against current readable people. */
export async function filterStoredSpeakerCandidates(
    items: readonly StoredReviewItem[],
    scopes: readonly string[],
): Promise<void> {
    const lists = items.flatMap((item) => {
        const list = shortlist(item);
        return list
            ? [
                  {
                      payload: list.payload,
                      candidates: list.candidates.filter(hasPersonId),
                  },
              ]
            : [];
    });
    const ids = new Set(
        lists.flatMap(({ candidates }) =>
            candidates.map(({ personId }) => personId),
        ),
    );
    const live = await liveSpeakerCandidateIds(ids, scopes);
    for (const { payload, candidates } of lists)
        payload.candidates = candidates.filter(({ personId }) =>
            live.has(personId),
        );
}

/** Apply the review's read scope to each archived shortlist. */
export async function filterArchivedSpeakerCandidates<
    T extends StoredReviewItem & { runId: string },
>(
    scopeUserId: string,
    runs: readonly { id: string; view: "private" | "org" }[],
    items: T[],
): Promise<T[]> {
    const organizationRuns = new Set(
        runs.filter(({ view }) => view === "org").map(({ id }) => id),
    );
    const personal = [];
    const organization = [];
    for (const item of items) {
        if (!shortlist(item)?.candidates.length) continue;
        if (organizationRuns.has(item.runId)) organization.push(item);
        else personal.push(item);
    }
    const personalScopes =
        personal.length === 0
            ? []
            : readableScopes(
                  {
                      kind: "recording",
                      ownerUserId: scopeUserId,
                      shared: false,
                  },
                  await getOrgUserId(),
              );
    await Promise.all([
        filterStoredSpeakerCandidates(organization, [scopeUserId]),
        filterStoredSpeakerCandidates(personal, personalScopes),
    ]);
    return items;
}
