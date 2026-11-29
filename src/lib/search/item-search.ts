import {
    and,
    desc,
    eq,
    inArray,
    isNotNull,
    isNull,
    lt,
    or,
    type SQL,
    sql,
} from "drizzle-orm";
import { db } from "@/db";
import { receivedItemCondition } from "@/db/queries/item-shares";
import {
    aiEnhancements,
    type ChatterItemKind,
    chatterItems,
    mailContents,
    mailParticipants,
    transcriptions,
} from "@/db/schema";
import { userCuratesOrganizationNow } from "@/lib/authz/curator";
import type { ContentSegment } from "@/lib/content/types";
import { decryptJsonField, decryptText } from "@/lib/encryption/fields";
import {
    decodeSearchOverlays,
    loadSearchOverlayRows,
} from "@/lib/learn/llm-input";
import { type OverlayCorrection, readTextOf } from "@/lib/learn/render";
import { secretAddressMasker } from "@/lib/mail/redact";
import { searchableMailParts } from "@/lib/mail/searchable-parts";
import { decodeKeyset, encodeKeyset } from "@/lib/mcp/cursor";
import { boundedScan } from "@/lib/mcp/scan";
import { getOrgUserId } from "@/lib/org/config";
import {
    runContentScan,
    type SearchRequestOrder,
} from "@/lib/search/content-scan";
import { snippetBounds } from "@/lib/search/snippets";
import { sharedItemCondition } from "@/lib/sharing/shared";
import type { RecordingView } from "@/lib/sharing/view";
import { readTranscriptTurns } from "@/lib/transcription/read-turns";

const BATCH = 50;
const SCAN_LIMIT = 1_000;
const DEADLINE_MS = 400;
const MAX_RESULTS = 100;
const SNIPPET_CHARS = 140;
const SNIPPET_CORRECTION_MARGIN = 30;
const VIEWS = ["private", "org", "received"] as const;
const CORRECTION_VIEWS = ["private", "org"] as const;
const EMPTY_RESULT: ItemSearchResult = {
    hits: [],
    scanned: 0,
    complete: true,
    continueBefore: null,
};

/** A field the bounded item search reads. */
export type ItemSearchScope = "title" | "content" | "summary";

/** An item a search found, with a few of its words around the match. */
export interface ItemSearchHit {
    id: string;
    kind: ChatterItemKind;
    snippet: string | null;
    view: RecordingView;
    matches: Partial<Record<RecordingView, string | null>>;
}

export interface ItemSearchResult {
    hits: ItemSearchHit[];
    scanned: number;
    /** The search reached the oldest item. */
    complete: boolean;
    /** Pass back as `before` to search further back. */
    continueBefore: string | null;
}

interface LoadedItem {
    id: string;
    userId: string;
    kind: ChatterItemKind;
    occurredAt: Date;
    title: string;
    contentTexts: string[];
    viewContentTexts: Partial<Record<RecordingView, string[]>>;
    views: RecordingView[];
    summaryTexts: string[];
    rawMatch?: {
        missing: string[];
        titleMatch: boolean;
    };
    rawSnippet?: Snippet | null;
    correctedSnippets?: Partial<Record<RecordingView, string>>;
}

type SearchTranscript = Pick<
    typeof transcriptions.$inferSelect,
    "id" | "userId" | "revision" | "text" | "transcriptionType"
> & { itemId: string; textIndex: number };

type CorrectionView = (typeof CORRECTION_VIEWS)[number];

interface CorrectedCandidate {
    item: LoadedItem;
    row: SearchTranscript;
    overlays: { view: CorrectionView; corrections: OverlayCorrection[] }[];
}

type SearchExecutor = Pick<typeof db, "select">;

interface Snippet {
    textIndex: number;
    start: number;
    end: number;
    value: string;
}

/** Lowercase, without accents: "Příliš" and "prilis" are one word. */
export function foldForSearch(text: string): string {
    return text
        .normalize("NFKD")
        .replace(/\p{Diacritic}/gu, "")
        .toLowerCase();
}

function matchBounds(text: string, start: number, end: number) {
    if (!/\P{ASCII}/u.test(text.slice(0, end))) return { start, end };
    let rawOffset = 0;
    let foldedOffset = 0;
    let rawStart = 0;
    for (const character of text) {
        const next =
            foldedOffset +
            (character.charCodeAt(0) < 128
                ? 1
                : foldForSearch(character).length);
        if (foldedOffset <= start && start < next) rawStart = rawOffset;
        rawOffset += character.length;
        if (next >= end) break;
        foldedOffset = next;
    }
    return { start: rawStart, end: rawOffset };
}

function snippetAt(
    text: string,
    textIndex: number,
    at: number,
    word: string,
): Snippet {
    const keep = matchBounds(text, at, at + word.length);
    const rawStart = Math.max(0, keep.start - Math.floor(SNIPPET_CHARS / 3));
    const { start, end } = snippetBounds(
        text,
        rawStart,
        Math.max(rawStart + SNIPPET_CHARS, keep.end),
        keep,
    );
    const piece = text.slice(start, end).replace(/\s+/g, " ").trim();
    return {
        textIndex,
        start,
        end,
        value: `${start > 0 ? "…" : ""}${piece}${end < text.length ? "…" : ""}`,
    };
}

async function loadBatch(
    executor: SearchExecutor,
    scope: SQL,
    visibility: Record<RecordingView, SQL>,
    viewerUserId: string,
    before: string | null,
    searchScopes: ReadonlySet<ItemSearchScope>,
    signal?: AbortSignal,
    afterCandidates?: () => Promise<void>,
) {
    const after = before ? decodeKeyset(before) : null;
    const rows = await executor
        .select({
            id: chatterItems.id,
            userId: chatterItems.userId,
            kind: chatterItems.kind,
            occurredAt: chatterItems.occurredAt,
            title: chatterItems.title,
            contentReapedAt: chatterItems.contentReapedAt,
            ...visibilityProjection(visibility),
        })
        .from(chatterItems)
        .where(
            and(
                scope,
                isNull(chatterItems.deletedAt),
                after
                    ? or(
                          lt(chatterItems.occurredAt, after.at),
                          and(
                              eq(chatterItems.occurredAt, after.at),
                              lt(chatterItems.id, after.id),
                          ),
                      )
                    : undefined,
            ),
        )
        .orderBy(desc(chatterItems.occurredAt), desc(chatterItems.id))
        .limit(BATCH);
    signal?.throwIfAborted();
    if (rows.length === 0) return null;
    await afterCandidates?.();
    signal?.throwIfAborted();
    const ownerOf = new Map(rows.map((row) => [row.id, row.userId]));
    const viewsOf = new Map(
        rows.map((row) => [row.id, VIEWS.filter((view) => row[view])]),
    );
    const ownerIds = [...new Set(rows.map((row) => row.userId))];
    const mailIds: string[] = [];
    const audioIds: string[] = [];
    if (searchScopes.has("content")) {
        for (const row of rows) {
            if (row.kind === "mail") mailIds.push(row.id);
            if (row.kind === "audio" && !row.contentReapedAt)
                audioIds.push(row.id);
        }
    }
    const [contents, senders, transcripts, summaries] = await Promise.all([
        mailIds.length > 0
            ? executor
                  .select({
                      itemId: mailContents.itemId,
                      userId: mailContents.userId,
                      segments: mailContents.segments,
                  })
                  .from(mailContents)
                  .where(
                      and(
                          inArray(mailContents.itemId, mailIds),
                          inArray(mailContents.userId, ownerIds),
                      ),
                  )
            : [],
        mailIds.length > 0
            ? executor
                  .select({
                      itemId: mailParticipants.itemId,
                      userId: mailParticipants.userId,
                      roles: mailParticipants.roles,
                      name: mailParticipants.name,
                      address: mailParticipants.address,
                  })
                  .from(mailParticipants)
                  .where(
                      and(
                          inArray(mailParticipants.itemId, mailIds),
                          inArray(mailParticipants.userId, ownerIds),
                      ),
                  )
            : [],
        audioIds.length > 0
            ? executor
                  .select({
                      id: transcriptions.id,
                      itemId: transcriptions.recordingId,
                      userId: transcriptions.userId,
                      revision: transcriptions.revision,
                      text: transcriptions.text,
                      transcriptionType: transcriptions.transcriptionType,
                  })
                  .from(transcriptions)
                  .where(
                      and(
                          inArray(transcriptions.recordingId, audioIds),
                          inArray(transcriptions.userId, ownerIds),
                      ),
                  )
            : [],
        searchScopes.has("summary")
            ? executor
                  .select({
                      itemId: aiEnhancements.itemId,
                      userId: aiEnhancements.userId,
                      summary: aiEnhancements.summary,
                  })
                  .from(aiEnhancements)
                  .where(
                      and(
                          inArray(
                              aiEnhancements.itemId,
                              rows.map((row) => row.id),
                          ),
                          inArray(aiEnhancements.userId, ownerIds),
                          isNotNull(aiEnhancements.summary),
                      ),
                  )
            : [],
    ]);
    signal?.throwIfAborted();
    const ownedTranscripts = transcripts.filter(
        (row) => ownerOf.get(row.itemId) === row.userId,
    );
    const overlays = [];
    for (const view of CORRECTION_VIEWS) {
        const transcriptIds = ownedTranscripts
            .filter((row) => viewsOf.get(row.itemId)?.includes(view))
            .map((row) => row.id);
        if (transcriptIds.length === 0) continue;
        overlays.push(
            await loadSearchOverlayRows({
                viewerUserId,
                view,
                transcriptIds,
                signal,
                executor,
            }),
        );
        signal?.throwIfAborted();
    }
    return {
        rows,
        ownerOf,
        viewsOf,
        contents,
        senders,
        transcripts: ownedTranscripts,
        summaries,
        overlays,
    };
}

async function decodeBatch(
    batch: Awaited<ReturnType<typeof loadBatch>>,
    scope: SQL,
    visibility: Record<RecordingView, SQL>,
    searchScopes: ReadonlySet<ItemSearchScope>,
    words: string[],
    signal?: AbortSignal,
): Promise<LoadedItem[]> {
    signal?.throwIfAborted();
    if (!batch) return [];
    const {
        rows,
        ownerOf,
        viewsOf,
        contents,
        senders,
        transcripts,
        summaries,
        overlays,
    } = batch;
    const decryptedContents = contents
        .filter((row) => ownerOf.get(row.itemId) === row.userId)
        .map((row) => ({
            ...row,
            segments: decryptJsonField<ContentSegment[]>(row.segments) ?? [],
        }));
    const outsideBatchByOwner = new Map<string, Set<string>>();
    for (const row of decryptedContents) {
        for (const segment of row.segments) {
            if (
                segment.role !== "quoted" ||
                !segment.knownItemId ||
                viewsOf.has(segment.knownItemId)
            )
                continue;
            const ids =
                outsideBatchByOwner.get(row.userId) ?? new Set<string>();
            ids.add(segment.knownItemId);
            outsideBatchByOwner.set(row.userId, ids);
        }
    }
    // Originals outside the batch use point-in-time visibility, like the live-view recheck.
    const originals =
        outsideBatchByOwner.size > 0
            ? await db
                  .select({
                      id: chatterItems.id,
                      userId: chatterItems.userId,
                      ...visibilityProjection(visibility),
                  })
                  .from(chatterItems)
                  .where(
                      and(
                          or(
                              ...[...outsideBatchByOwner].map(([userId, ids]) =>
                                  and(
                                      eq(chatterItems.userId, userId),
                                      inArray(chatterItems.id, [...ids]),
                                  ),
                              ),
                          ),
                          scope,
                          isNull(chatterItems.deletedAt),
                      ),
                  )
            : [];
    signal?.throwIfAborted();
    const originalsById = new Map(originals.map((row) => [row.id, row]));
    const contentTexts = new Map<string, string[]>();
    const summaryTexts = new Map<string, string[]>();
    const viewContentTexts = new Map<
        string,
        Partial<Record<RecordingView, string[]>>
    >();
    for (const row of senders) {
        if (
            ownerOf.get(row.itemId) !== row.userId ||
            !row.roles.includes("from")
        )
            continue;
        appendTexts(contentTexts, row.itemId, [
            ...(row.name ? [decryptText(row.name)] : []),
            ...(row.address ? [decryptText(row.address)] : []),
        ]);
    }
    for (const row of decryptedContents) {
        const byView = viewContentTexts.get(row.itemId) ?? {};
        for (const view of viewsOf.get(row.itemId) ?? []) {
            const knownIds = new Set<string>();
            for (const { role, knownItemId: id } of row.segments) {
                if (role !== "quoted" || !id) continue;
                const snapshotViews = viewsOf.get(id);
                if (snapshotViews) {
                    if (
                        ownerOf.get(id) === row.userId &&
                        snapshotViews.includes(view)
                    )
                        knownIds.add(id);
                    continue;
                }
                const original = originalsById.get(id);
                if (original?.userId === row.userId && original[view])
                    knownIds.add(id);
            }
            byView[view] = [
                ...(byView[view] ?? []),
                ...searchableMailParts(row.segments, knownIds).map(
                    (part) => part.text,
                ),
            ];
        }
        viewContentTexts.set(row.itemId, byView);
    }
    const indexedTranscripts: SearchTranscript[] = [];
    for (const row of transcripts) {
        signal?.throwIfAborted();
        const textIndex = appendTexts(contentTexts, row.itemId, [
            decryptText(row.text),
        ]);
        indexedTranscripts.push({ ...row, textIndex });
    }
    for (const row of summaries) {
        if (ownerOf.get(row.itemId) !== row.userId || !row.summary) continue;
        appendTexts(summaryTexts, row.itemId, [decryptText(row.summary)]);
    }
    const items: LoadedItem[] = rows.map((row) => ({
        id: row.id,
        userId: row.userId,
        kind: row.kind,
        occurredAt: row.occurredAt,
        title: decryptText(row.title),
        contentTexts: contentTexts.get(row.id) ?? [],
        viewContentTexts: viewContentTexts.get(row.id) ?? {},
        views: viewsOf.get(row.id) ?? [],
        summaryTexts: summaryTexts.get(row.id) ?? [],
    }));
    if (
        overlays.some(({ corrections }) =>
            corrections.some(
                (row) => row.kind !== "link" && row.replacement !== null,
            ),
        )
    ) {
        await renderCorrectedAudio({
            items,
            transcripts: indexedTranscripts,
            overlays: overlays.map((rows) => ({
                view: rows.view,
                byTranscript: decodeSearchOverlays(rows),
            })),
            visibility,
            searchScopes,
            words,
            signal,
        });
    }
    return items;
}

function rawMatchOf(
    item: LoadedItem,
    scopes: ReadonlySet<ItemSearchScope>,
    words: string[],
): NonNullable<LoadedItem["rawMatch"]> {
    const title = scopes.has("title") ? foldForSearch(item.title) : "";
    const content = foldForSearch(item.contentTexts.join("\n"));
    const summary = foldForSearch(item.summaryTexts.join("\n"));
    return {
        missing: words.filter(
            (word) =>
                !title.includes(word) &&
                !content.includes(word) &&
                !summary.includes(word),
        ),
        titleMatch: words.every((word) => title.includes(word)),
    };
}

function changesText(
    correction: OverlayCorrection,
): correction is OverlayCorrection & {
    replacement: string;
} {
    return (
        correction.kind !== "link" &&
        correction.replacement !== null &&
        correction.replacement !== correction.heard
    );
}

function correctionMayTouchSnippet(
    correction: OverlayCorrection,
    nearby: string,
): boolean {
    if (!changesText(correction)) return false;
    const heard = foldForSearch(correction.heard);
    if (correction.charStart !== 0) return nearby.includes(heard);
    for (
        let at = nearby.indexOf(heard);
        at >= 0;
        at = nearby.indexOf(heard, at + 1)
    ) {
        if (at === 0 || /\s/u.test(nearby[at - 1])) return true;
    }
    return false;
}

function replacementMayAdd(replacement: string, word: string): boolean {
    // Case conversion, combining marks and surrogate pairs can depend on adjacent text.
    if (
        /[ςσ\p{Mark}\p{Surrogate}]/u.test(word) ||
        /\p{Surrogate}/u.test(replacement)
    )
        return true;
    if (replacement.includes(word) || word.includes(replacement)) return true;
    for (
        let size = Math.min(replacement.length, word.length) - 1;
        size > 0;
        size--
    ) {
        if (
            word.endsWith(replacement.slice(0, size)) ||
            word.startsWith(replacement.slice(-size))
        )
            return true;
    }
    return false;
}

function correctionsMayAdd(
    corrections: OverlayCorrection[],
    words: string[],
): boolean {
    return corrections.some((correction) => {
        if (!changesText(correction)) return false;
        const replacement = foldForSearch(correction.replacement);
        return words.some((word) => replacementMayAdd(replacement, word));
    });
}

async function renderCorrectedAudio({
    items,
    transcripts,
    overlays,
    visibility,
    searchScopes,
    words,
    signal,
}: {
    items: LoadedItem[];
    transcripts: SearchTranscript[];
    overlays: {
        view: CorrectionView;
        byTranscript: Map<string, OverlayCorrection[]>;
    }[];
    visibility: Record<RecordingView, SQL>;
    searchScopes: ReadonlySet<ItemSearchScope>;
    words: string[];
    signal?: AbortSignal;
}) {
    signal?.throwIfAborted();
    const itemById = new Map(items.map((item) => [item.id, item]));
    const candidates: CorrectedCandidate[] = [];
    for (const row of transcripts) {
        signal?.throwIfAborted();
        const item = itemById.get(row.itemId);
        if (!item) continue;
        const applicable = overlays.flatMap(({ view, byTranscript }) => {
            const corrections = byTranscript.get(row.id);
            return corrections?.some(changesText)
                ? [{ view, corrections }]
                : [];
        });
        if (applicable.length === 0) continue;
        item.rawMatch ??= rawMatchOf(item, searchScopes, words);
        const { missing, titleMatch } = item.rawMatch;
        if (missing.length === 0) {
            if (item.rawSnippet === undefined) {
                item.rawSnippet = titleMatch
                    ? null
                    : snippetForWords(
                          [...item.contentTexts, ...item.summaryTexts],
                          words,
                      );
            }
            const snippet = item.rawSnippet;
            if (snippet?.textIndex !== row.textIndex) continue;
            const nearby = foldForSearch(
                item.contentTexts[row.textIndex].slice(
                    Math.max(0, snippet.start - SNIPPET_CORRECTION_MARGIN),
                    snippet.end + SNIPPET_CORRECTION_MARGIN,
                ),
            );
            const snippetOverlays = applicable.filter(({ corrections }) =>
                corrections.some((correction) =>
                    correctionMayTouchSnippet(correction, nearby),
                ),
            );
            if (snippetOverlays.length > 0)
                candidates.push({ item, row, overlays: snippetOverlays });
            continue;
        }
        if (
            // Older browser writes could leave turns from a previous transcript beside the stored text.
            row.transcriptionType === "browser" ||
            applicable.some(({ corrections }) =>
                correctionsMayAdd(corrections, missing),
            )
        ) {
            candidates.push({ item, row, overlays: applicable });
        }
    }

    signal?.throwIfAborted();
    if (candidates.length === 0) return;
    const turns = await loadTurns(candidates, visibility);
    signal?.throwIfAborted();
    const turnsById = new Map(turns.map((row) => [row.id, row]));
    for (const { item, row, overlays } of candidates) {
        signal?.throwIfAborted();
        const stored = turnsById.get(row.id);
        if (!stored) continue;
        const timedTurns = readTranscriptTurns(stored);
        for (const { view, corrections } of overlays) {
            if (!stored[view]) continue;
            const text = readTextOf(timedTurns, corrections);
            if (!text) continue;
            if (item.rawSnippet !== undefined) {
                const corrected = snippetForWords([text], words);
                if (corrected) {
                    item.correctedSnippets ??= {};
                    item.correctedSnippets[view] = corrected.value;
                }
                continue;
            }
            item.viewContentTexts[view] ??= [];
            item.viewContentTexts[view].push(text);
        }
    }
}

function loadTurns(
    candidates: CorrectedCandidate[],
    visibility: Record<RecordingView, SQL>,
) {
    const candidateViews = CORRECTION_VIEWS.map((view) => {
        const ids = candidates
            .filter(({ overlays }) =>
                overlays.some((overlay) => overlay.view === view),
            )
            .map(({ row }) => row.id);
        return ids.length > 0
            ? and(visibility[view], inArray(transcriptions.id, ids))
            : undefined;
    });
    return db
        .select({
            id: transcriptions.id,
            turns: transcriptions.turns,
            private: sql<boolean>`${visibility.private}`,
            org: sql<boolean>`${visibility.org}`,
        })
        .from(transcriptions)
        .innerJoin(
            chatterItems,
            and(
                eq(chatterItems.id, transcriptions.recordingId),
                eq(chatterItems.userId, transcriptions.userId),
            ),
        )
        .where(
            and(
                isNull(chatterItems.deletedAt),
                isNull(chatterItems.contentReapedAt),
                or(...candidateViews),
                or(
                    ...candidates.map(({ row }) =>
                        and(
                            eq(transcriptions.id, row.id),
                            eq(transcriptions.recordingId, row.itemId),
                            eq(transcriptions.userId, row.userId),
                            eq(transcriptions.revision, row.revision),
                        ),
                    ),
                ),
            ),
        );
}

function appendTexts(
    destination: Map<string, string[]>,
    itemId: string,
    values: string[],
) {
    const texts = destination.get(itemId) ?? [];
    const start = texts.length;
    texts.push(...values);
    destination.set(itemId, texts);
    return start;
}

function visibilityProjection(visibility: Record<RecordingView, SQL>) {
    return {
        private: sql<boolean>`${visibility.private}`,
        org: sql<boolean>`${visibility.org}`,
        received: sql<boolean>`${visibility.received}`,
    };
}

interface ItemSearchOptions {
    viewerUserId: string;
    viewerIsCurator?: boolean;
    /** An explicit set searches exactly those views. The personal pile includes received items. */
    view: RecordingView | readonly RecordingView[];
    query: string;
    before?: string | null;
    scopes?: readonly ItemSearchScope[];
    itemIds?: readonly string[];
    maxResults?: number;
    order?: SearchRequestOrder;
    signal?: AbortSignal;
    afterCandidates?: () => Promise<void>;
}

/** Bounded search of authorized item views for every case- and accent-folded query term. */
export async function searchItems(
    options: ItemSearchOptions,
): Promise<ItemSearchResult> {
    return runContentScan(
        options.viewerUserId,
        options.order,
        options.signal,
        (signal) => searchItemPage({ ...options, signal }),
    );
}

/** Search one page within an already admitted content scan. */
export async function searchItemPage(
    options: Omit<ItemSearchOptions, "order">,
): Promise<ItemSearchResult> {
    const {
        scopes = ["title", "content", "summary"],
        signal,
        viewerUserId,
        viewerIsCurator,
        view,
        before = null,
        itemIds,
        maxResults = MAX_RESULTS,
        afterCandidates,
    } = options;
    signal?.throwIfAborted();
    const words = foldForSearch(options.query).split(/\s+/).filter(Boolean);
    const searchScopes = new Set(scopes);
    if (words.length === 0 || searchScopes.size === 0) return EMPTY_RESULT;
    let views: readonly RecordingView[];
    if (view === "private") views = ["private", "received"];
    else if (typeof view === "string") views = [view];
    else views = view;
    const [orgUserId, isCurator] = await Promise.all([
        views.includes("org") ? getOrgUserId() : null,
        views.includes("received")
            ? (viewerIsCurator ?? userCuratesOrganizationNow(viewerUserId))
            : false,
    ]);
    signal?.throwIfAborted();
    const visibility = {
        private: views.includes("private")
            ? eq(chatterItems.userId, viewerUserId)
            : sql`false`,
        org: orgUserId
            ? sharedItemCondition(orgUserId, chatterItems.id)
            : sql`false`,
        received: views.includes("received")
            ? receivedItemCondition(viewerUserId, chatterItems.id, isCurator)
            : sql`false`,
    };
    const scope = sql`(${visibility.private} or ${visibility.org} or ${visibility.received})`;
    const candidateScope = itemIds
        ? sql`${scope} and ${inArray(chatterItems.id, itemIds)}`
        : scope;
    const scan = await boundedScan({
        batches: async (stamp) => {
            const batch = await db.transaction(
                (tx) =>
                    loadBatch(
                        tx,
                        candidateScope,
                        visibility,
                        viewerUserId,
                        stamp,
                        searchScopes,
                        signal,
                        afterCandidates,
                    ),
                { isolationLevel: "repeatable read", accessMode: "read only" },
            );
            const items = await decodeBatch(
                batch,
                candidateScope,
                visibility,
                searchScopes,
                words,
                signal,
            );
            await maskForeignMail(items, viewerUserId, signal);
            return items;
        },
        stampOf: (item) => encodeKeyset({ at: item.occurredAt, id: item.id }),
        visit: (item): ItemSearchHit | null => {
            const { missing, titleMatch } =
                item.rawMatch ?? rawMatchOf(item, searchScopes, words);
            const matches: ItemSearchHit["matches"] = {};
            for (const view of item.views) {
                if (item.rawSnippet !== undefined) {
                    matches[view] =
                        item.correctedSnippets?.[view] ??
                        item.rawSnippet?.value ??
                        null;
                    continue;
                }
                const viewTexts = item.viewContentTexts[view] ?? [];
                const adjusted =
                    missing.length > 0
                        ? foldForSearch(viewTexts.join("\n"))
                        : "";
                if (!missing.every((word) => adjusted.includes(word))) continue;
                if (titleMatch) {
                    matches[view] = null;
                    continue;
                }
                const snippet =
                    missing.length > 0
                        ? snippetForWords(viewTexts, missing)
                        : snippetForWords(
                              [
                                  ...viewTexts,
                                  ...item.contentTexts,
                                  ...item.summaryTexts,
                              ],
                              words,
                          );
                matches[view] = snippet?.value ?? null;
            }
            return hitFromMatches(item, matches);
        },
        limit: SCAN_LIMIT,
        deadlineMs: DEADLINE_MS,
        maxResults,
        before,
        signal,
        stopBeforeBatch: true,
        finishBatchAfterDeadline: true,
    });
    signal?.throwIfAborted();
    const sharedIds = new Set(
        scan.results
            .filter(
                ({ matches }) =>
                    Object.hasOwn(matches, "org") ||
                    Object.hasOwn(matches, "received"),
            )
            .map(({ id }) => id),
    );
    const liveViews =
        sharedIds.size > 0
            ? await db
                  .select({
                      id: chatterItems.id,
                      ...visibilityProjection(visibility),
                  })
                  .from(chatterItems)
                  .where(
                      and(
                          candidateScope,
                          isNull(chatterItems.deletedAt),
                          inArray(chatterItems.id, [...sharedIds]),
                      ),
                  )
            : [];
    signal?.throwIfAborted();
    const visibleById = new Map(liveViews.map((row) => [row.id, row]));
    const hits = scan.results.flatMap((hit) => {
        if (!sharedIds.has(hit.id)) return [hit];
        const live = visibleById.get(hit.id);
        if (!live) return [];
        const matches = { ...hit.matches };
        for (const view of VIEWS) {
            if (!live[view]) delete matches[view];
        }
        return hitFromMatches(hit, matches) ?? [];
    });
    return {
        hits,
        scanned: scan.scanned,
        complete: scan.complete,
        continueBefore: scan.continueBefore,
    };
}

function hitFromMatches(
    { id, kind }: Pick<ItemSearchHit, "id" | "kind">,
    matches: ItemSearchHit["matches"],
): ItemSearchHit | null {
    const view = VIEWS.find((candidate) => Object.hasOwn(matches, candidate));
    if (!view) return null;
    return { id, kind, view, snippet: matches[view] ?? null, matches };
}

function snippetForWords(texts: string[], words: string[]): Snippet | null {
    if (words.length > 1) {
        for (const [index, text] of texts.entries()) {
            const folded = foldForSearch(text);
            if (words.every((word) => folded.includes(word)))
                return snippetAt(
                    text,
                    index,
                    folded.indexOf(words[0]),
                    words[0],
                );
        }
    }
    for (const word of words) {
        for (const [index, text] of texts.entries()) {
            const at = foldForSearch(text).indexOf(word);
            if (at >= 0) return snippetAt(text, index, at, word);
        }
    }
    return null;
}

async function maskForeignMail(
    items: LoadedItem[],
    viewerUserId: string,
    signal?: AbortSignal,
) {
    const foreign = items.filter(
        (item) => item.kind === "mail" && item.userId !== viewerUserId,
    );
    if (foreign.length === 0) return;
    const mask = await secretAddressMasker(
        foreign.flatMap((item) => [
            item.title,
            ...item.contentTexts,
            ...item.summaryTexts,
            ...Object.values(item.viewContentTexts).flat(),
        ]),
        signal,
    );
    signal?.throwIfAborted();
    for (const item of foreign) {
        item.title = mask(item.title);
        item.contentTexts = item.contentTexts.map(mask);
        item.summaryTexts = item.summaryTexts.map(mask);
        for (const view of item.views) {
            const texts = item.viewContentTexts[view];
            if (texts) item.viewContentTexts[view] = texts.map(mask);
        }
    }
}
