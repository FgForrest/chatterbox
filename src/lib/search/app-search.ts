import { and, desc, eq, inArray, isNull, or, type SQL, sql } from "drizzle-orm";
import { db } from "@/db";
import { receivedItemCondition } from "@/db/queries/item-shares";
import { chatterItems } from "@/db/schema";
import { decryptText } from "@/lib/encryption/fields";
import { knowledgeView } from "@/lib/knowledge/knowledge-loader";
import { vocabularyVisibleTo } from "@/lib/knowledge/vocabulary";
import { secretAddressMasker } from "@/lib/mail/redact";
import { getOrgUserId } from "@/lib/org/config";
import {
    foldForSearch,
    type ItemSearchHit,
    searchItemPage,
} from "@/lib/search/item-search";
import {
    type AlmanacSearchHit,
    type AppSearchResults,
    type AppSearchScope,
    CHATTER_SEARCH_LIMIT,
    type ChatterSearchHit,
    type TaskSearchHit,
} from "@/lib/search/types";
import { sharedItemCondition } from "@/lib/sharing/shared";
import { type RecordingView, withRecordingView } from "@/lib/sharing/view";
import type { TaskViewer } from "@/lib/tasks/access";
import { type CallerTaskQuery, listCallerTasks } from "@/lib/tasks/tasks";

const RESULT_LIMIT = 50;
const CHATTER_DEADLINE_MS = 1_500;
const TASK_PAGE_SIZE = 100;
const TASK_SCAN_LIMIT = 1000;
const TASK_DEADLINE_MS = 5_000;

function searchWords(query: string): string[] {
    return foldForSearch(query).split(/\s+/).filter(Boolean);
}

function matchesWords(text: string, words: readonly string[]): boolean {
    const folded = foldForSearch(text);
    return words.every((word) => folded.includes(word));
}

/** Search the viewer's own and Organization knowledge, including taught forms. */
export async function searchAlmanac(
    userId: string,
    query: string,
    signal?: AbortSignal,
): Promise<{ hits: AlmanacSearchHit[]; limited: boolean }> {
    signal?.throwIfAborted();
    const words = searchWords(query);
    const [view, vocabulary] = await Promise.all([
        knowledgeView({ kind: "pages", viewerUserId: userId }),
        vocabularyVisibleTo(userId),
    ]);
    signal?.throwIfAborted();
    const labels = new Map(
        vocabulary.entityTypes.map((type) => [type.key, type.label]),
    );
    const hits: AlmanacSearchHit[] = [];
    for (const item of view.items) {
        signal?.throwIfAborted();
        const href =
            item.kind === "person"
                ? `/almanac/${encodeURIComponent(item.id)}`
                : `/almanac/things/${encodeURIComponent(item.id)}`;
        const base = {
            id: item.id,
            name: item.name,
            typeKey: item.typeKey,
            typeLabel: labels.get(item.typeKey) ?? item.typeKey,
            description: item.description,
            scope: item.scope,
            href,
        };
        if (
            matchesWords(
                [
                    item.name,
                    item.description,
                    ...item.names.map((name) => name.text),
                ]
                    .filter(Boolean)
                    .join(" "),
                words,
            )
        ) {
            hits.push({ ...base, kind: item.kind, heard: null });
        }
        const seenForms = new Set<string>();
        for (const name of item.names) {
            if (
                seenForms.has(name.text) ||
                name.kind !== "heard_as" ||
                !matchesWords(`${name.text} ${item.name}`, words)
            )
                continue;
            seenForms.add(name.text);
            hits.push({ ...base, kind: "glossary", heard: name.text });
        }
    }
    hits.sort(
        (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
    );
    return {
        hits: hits.slice(0, RESULT_LIMIT),
        limited: Boolean(query) && hits.length > RESULT_LIMIT,
    };
}

/** Search the union of Mine and Tracked, open tasks before completed tasks. */
export async function searchTasks(
    viewer: TaskViewer,
    query: string,
    signal?: AbortSignal,
): Promise<{ hits: TaskSearchHit[]; limited: boolean }> {
    const hits: TaskSearchHit[] = [];
    let scanned = 0;
    const started = Date.now();
    const words = searchWords(query);
    for (const status of ["open", "done"] as const) {
        let after: CallerTaskQuery["after"] = null;
        for (;;) {
            signal?.throwIfAborted();
            if (Date.now() - started >= TASK_DEADLINE_MS)
                return { hits, limited: Boolean(query) };
            const rows = await listCallerTasks(viewer, {
                status,
                after,
                limit: TASK_PAGE_SIZE,
                assigneePersonId: null,
                recordingId: null,
                dueBefore: null,
                recordingCondition: null,
            });
            signal?.throwIfAborted();
            for (const row of rows) {
                if (Date.now() - started >= TASK_DEADLINE_MS)
                    return { hits, limited: Boolean(query) };
                scanned++;
                if (
                    matchesWords(
                        `${row.text} ${row.note ?? ""} ${row.recording?.title ?? ""}`,
                        words,
                    )
                ) {
                    hits.push({
                        id: row.id,
                        text: row.text,
                        status,
                        dueDate: row.dueDate,
                        recording: row.recording,
                        folder: row.folder,
                        href: `/tasks/${encodeURIComponent(row.id)}`,
                    });
                }
                if (hits.length >= RESULT_LIMIT || scanned >= TASK_SCAN_LIMIT)
                    return { hits, limited: Boolean(query) };
            }
            const last = rows.at(-1);
            if (rows.length < TASK_PAGE_SIZE || !last) break;
            after = { at: new Date(last.createdAt), id: last.id };
        }
    }
    return { hits, limited: false };
}

/** Decorate authorized item search hits with titles and links for the palette. */
export async function searchChatter(
    userId: string,
    query: string,
    signal?: AbortSignal,
    isCurator = false,
): Promise<{ hits: ChatterSearchHit[]; limited: boolean }> {
    const started = performance.now();
    signal?.throwIfAborted();
    const orgUserId = await getOrgUserId();
    signal?.throwIfAborted();
    const received = receivedItemCondition(userId, chatterItems.id, isCurator);
    const shared = orgUserId
        ? sharedItemCondition(orgUserId, chatterItems.id)
        : sql`false`;
    if (!query) {
        const hits = await decorateChatter(
            userId,
            orgUserId,
            received,
            shared,
            null,
            signal,
        );
        return { hits, limited: false };
    }
    const hits: ChatterSearchHit[] = [];
    let before: string | null = null;
    for (;;) {
        if (performance.now() - started >= CHATTER_DEADLINE_MS)
            return { hits, limited: true };
        const page = await searchItemPage({
            viewerUserId: userId,
            viewerIsCurator: isCurator,
            view: ["private", "org", "received"],
            query,
            before,
            maxResults: CHATTER_SEARCH_LIMIT - hits.length,
            signal,
        });
        if (page.hits.length)
            hits.push(
                ...(await decorateChatter(
                    userId,
                    orgUserId,
                    received,
                    shared,
                    page.hits,
                    signal,
                )),
            );
        signal?.throwIfAborted();
        if (page.complete) return { hits, limited: false };
        if (hits.length >= CHATTER_SEARCH_LIMIT) return { hits, limited: true };
        if (!page.continueBefore || page.continueBefore === before)
            throw new Error("Item search did not advance");
        before = page.continueBefore;
    }
}

async function decorateChatter(
    userId: string,
    orgUserId: string | null,
    received: SQL,
    shared: SQL,
    pageHits: ItemSearchHit[] | null,
    signal?: AbortSignal,
): Promise<ChatterSearchHit[]> {
    signal?.throwIfAborted();
    const visibility = or(eq(chatterItems.userId, userId), received, shared);
    const hitsById = new Map(pageHits?.map((hit) => [hit.id, hit]));
    const rows = await db
        .select({
            id: chatterItems.id,
            userId: chatterItems.userId,
            title: chatterItems.title,
            kind: chatterItems.kind,
            received: sql<boolean>`${received}`,
            shared: sql<boolean>`${shared}`,
        })
        .from(chatterItems)
        .where(
            and(
                visibility,
                isNull(chatterItems.deletedAt),
                pageHits
                    ? inArray(chatterItems.id, [...hitsById.keys()])
                    : undefined,
            ),
        )
        .orderBy(desc(chatterItems.occurredAt), desc(chatterItems.id))
        .limit(CHATTER_SEARCH_LIMIT);
    signal?.throwIfAborted();
    const preference: readonly RecordingView[] =
        userId === orgUserId
            ? ["org", "private", "received"]
            : ["private", "org", "received"];
    const decoded = rows.flatMap((row) => {
        const hit = hitsById.get(row.id);
        if (pageHits && !hit) return [];
        const eligible: Record<RecordingView, boolean> = {
            private: row.userId === userId,
            org: row.shared,
            received: row.received,
        };
        const view = preference.find(
            (view) =>
                eligible[view] && (!hit || Object.hasOwn(hit.matches, view)),
        );
        if (!view) return [];
        return {
            id: row.id,
            kind: row.kind,
            view,
            title: decryptText(row.title),
            snippet: hit?.matches[view] ?? null,
            maskTitle: row.kind === "mail" && row.userId !== userId,
        };
    });
    const foreignMailTitles = decoded.flatMap((row) =>
        row.maskTitle ? row.title : [],
    );
    const mask =
        foreignMailTitles.length > 0
            ? await secretAddressMasker(foreignMailTitles, signal)
            : (text: string) => text;
    signal?.throwIfAborted();
    return decoded.map((row) => ({
        id: row.id,
        title: row.maskTitle ? mask(row.title) : row.title,
        snippet: row.snippet,
        view: row.view,
        href:
            row.kind === "meeting"
                ? `/meetings/${encodeURIComponent(row.id)}`
                : withRecordingView(
                      `/dashboard?recording=${encodeURIComponent(row.id)}`,
                      row.view,
                  ),
    }));
}

/** The palette's sections with the viewer's visibility rules; callers admit Chatter scopes through `runContentScan`. */
export async function searchApp(
    viewer: TaskViewer,
    scope: AppSearchScope | "almanac-tasks",
    query: string,
    signal?: AbortSignal,
): Promise<AppSearchResults> {
    const chatterSearch =
        scope === "chatter" || scope === "all"
            ? searchChatter(viewer.userId, query, signal, viewer.isCurator)
            : null;
    const [chatter, almanac, tasks] = await Promise.all([
        chatterSearch,
        scope === "almanac" || scope === "all" || scope === "almanac-tasks"
            ? searchAlmanac(viewer.userId, query, signal)
            : null,
        scope === "tasks" || scope === "all" || scope === "almanac-tasks"
            ? searchTasks(viewer, query, signal)
            : null,
    ]).catch(async (error) => {
        // The caller's scan slot must outlive the Chatter read.
        await chatterSearch?.catch(() => {});
        throw error;
    });
    return {
        chatter: chatter?.hits ?? [],
        almanac: almanac?.hits ?? [],
        tasks: tasks?.hits ?? [],
        limited: Boolean(
            chatter?.limited || almanac?.limited || tasks?.limited,
        ),
    };
}
