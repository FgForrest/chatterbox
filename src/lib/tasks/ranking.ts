/** Number of earlier-task candidates sent to one summary call. */
export const TASK_CANDIDATE_LIMIT = 40;

const CONTENT_CHUNK_WORDS = 256;
const CONTENT_CHUNK_OVERLAP_WORDS = 32;

const STOP_WORDS = new Set([
    "a",
    "an",
    "and",
    "are",
    "as",
    "at",
    "be",
    "been",
    "by",
    "for",
    "from",
    "in",
    "is",
    "it",
    "of",
    "on",
    "or",
    "that",
    "the",
    "this",
    "to",
    "was",
    "were",
    "will",
    "with",
    "aby",
    "ale",
    "ani",
    "az",
    "bez",
    "by",
    "byl",
    "byla",
    "byli",
    "co",
    "do",
    "ho",
    "i",
    "jak",
    "je",
    "jsem",
    "jsme",
    "jsou",
    "k",
    "ke",
    "na",
    "nebo",
    "od",
    "po",
    "pod",
    "pro",
    "se",
    "si",
    "s",
    "ta",
    "tak",
    "ten",
    "to",
    "u",
    "ve",
    "v",
    "za",
    "ze",
    "z",
]);

export interface TaskRankingCandidate {
    id: string;
    text: string;
    assigneePersonId: string | null;
    statementAt: Date;
    vector?: Float32Array | null;
}

export interface TaskRankingInput<T extends TaskRankingCandidate> {
    itemText: string;
    participantPersonIds: readonly string[];
    candidates: readonly T[];
    itemVectors?: readonly Float32Array[];
}

export interface RankedTaskCandidate<T extends TaskRankingCandidate> {
    candidate: T;
    similarity: number;
    sharedParticipants: number;
    recency: number;
}

function normalizedWords(text: string): Set<string> {
    const folded = text
        .normalize("NFKD")
        .replace(/\p{M}+/gu, "")
        .toLocaleLowerCase("und");
    return new Set(
        (folded.match(/[\p{L}\p{N}]+/gu) ?? []).filter(
            (word) => word.length > 1 && !STOP_WORDS.has(word),
        ),
    );
}

function searchTokens(text: string): string[] {
    const folded = text
        .normalize("NFKD")
        .replace(/\p{M}+/gu, "")
        .toLocaleLowerCase("und");
    return [
        ...new Set(
            (folded.match(/[\p{L}\p{N}]+/gu) ?? []).filter(
                (word) => word.length >= 2,
            ),
        ),
    ];
}

function searchTokenMatches(queryToken: string, taskToken: string): boolean {
    if (taskToken.startsWith(queryToken)) return true;
    return (
        queryToken.length >= 4 &&
        queryToken.length === taskToken.length &&
        /[aeiouy]$/u.test(queryToken) &&
        /[aeiouy]$/u.test(taskToken) &&
        queryToken.slice(0, -1) === taskToken.slice(0, -1)
    );
}

export type TaskSearchTier = "folder" | "other";
export type TaskSearchGroup = TaskSearchTier | "similar";

const SEARCH_TIERS: readonly TaskSearchTier[] = ["folder", "other"];
const SIMILAR_TASK_LIMIT = 10;
const MIN_QUERY_SIMILARITY = 0.5;

function taskSearchMatcher(queryText: string) {
    const queryTokens = searchTokens(queryText);
    return (taskText: string) => {
        if (queryTokens.length === 0) return "unmatched";
        const taskTokens = searchTokens(taskText);
        const matched = queryTokens.filter((queryToken) =>
            taskTokens.some((taskToken) =>
                searchTokenMatches(queryToken, taskToken),
            ),
        ).length;
        if (matched === queryTokens.length) return "complete";
        return matched > 0 ? "partial" : "unmatched";
    };
}

/** Order empty or lexical results by tier, preserving ranking within each match group. */
export function rankTaskSearchCandidates<
    T extends TaskRankingCandidate & { tier: TaskSearchTier },
>(ranked: readonly RankedTaskCandidate<T>[], queryText: string) {
    const match = taskSearchMatcher(queryText);
    const rankedMatches = ranked.map((entry) => ({
        ...entry,
        match: queryText ? match(entry.candidate.text) : "complete",
    }));
    return SEARCH_TIERS.flatMap((group) => {
        const tier = rankedMatches.filter(
            ({ candidate }) => candidate.tier === group,
        );
        return [
            ...tier.filter((entry) => entry.match === "complete"),
            ...tier.filter((entry) => entry.match === "partial"),
        ].map((entry) => ({ ...entry, group }));
    });
}

/** Exclude lexical hits and keep only close matches with current stored vectors. */
export function rankSimilarTaskCandidates<
    T extends TaskRankingCandidate & { tier: TaskSearchTier },
>(
    candidates: readonly T[],
    queryText: string,
    vectors: ReadonlyMap<string, Float32Array>,
    queryVector?: Float32Array,
) {
    if (!queryVector) return [];
    return filterTaskSearchCandidates(candidates, queryText, true)
        .flatMap((candidate) => {
            const vector = vectors.get(candidate.id);
            if (!vector) return [];
            const similarity = cosine(vector, queryVector);
            return similarity >= MIN_QUERY_SIMILARITY
                ? [{ candidate, similarity, group: "similar" as const }]
                : [];
        })
        .sort(
            (left, right) =>
                right.similarity - left.similarity ||
                left.candidate.id.localeCompare(right.candidate.id),
        )
        .slice(0, SIMILAR_TASK_LIMIT)
        .sort(
            (left, right) =>
                SEARCH_TIERS.indexOf(left.candidate.tier) -
                SEARCH_TIERS.indexOf(right.candidate.tier),
        );
}

/** Retain only lexical matches or, for semantic search, only the remaining tasks. */
export function filterTaskSearchCandidates<T extends { text: string }>(
    candidates: readonly T[],
    queryText: string,
    unmatched: boolean,
): T[] {
    const match = taskSearchMatcher(queryText);
    return candidates.filter(
        (candidate) => (match(candidate.text) === "unmatched") === unmatched,
    );
}

function wordOverlap(left: Set<string>, rightText: string): number {
    const right = normalizedWords(rightText);
    if (left.size === 0 || right.size === 0) return 0;
    let shared = 0;
    for (const word of left) {
        if (right.has(word)) shared++;
    }
    return shared / (left.size + right.size - shared);
}

function cosine(left: Float32Array, right: Float32Array): number {
    if (left.length === 0 || left.length !== right.length) return 0;
    let dot = 0;
    let leftLength = 0;
    let rightLength = 0;
    for (let index = 0; index < left.length; index++) {
        const leftValue = left[index] ?? 0;
        const rightValue = right[index] ?? 0;
        dot += leftValue * rightValue;
        leftLength += leftValue * leftValue;
        rightLength += rightValue * rightValue;
    }
    const divisor = Math.sqrt(leftLength * rightLength);
    return divisor > 0 ? dot / divisor : 0;
}

function vectorSimilarity(
    task: Float32Array,
    content: readonly Float32Array[],
): number {
    let best = Number.NEGATIVE_INFINITY;
    for (const chunk of content) best = Math.max(best, cosine(task, chunk));
    return Number.isFinite(best) ? best : 0;
}

/** Rank task candidates without I/O, exposing every lexicographic score part. */
export function rankTaskCandidates<T extends TaskRankingCandidate>(
    input: TaskRankingInput<T>,
): RankedTaskCandidate<T>[] {
    const participants = new Set(input.participantPersonIds);
    const itemWords = normalizedWords(input.itemText);
    return input.candidates
        .map((candidate, index) => ({
            index,
            candidate,
            similarity:
                candidate.vector && input.itemVectors?.length
                    ? vectorSimilarity(candidate.vector, input.itemVectors)
                    : wordOverlap(itemWords, candidate.text),
            sharedParticipants:
                candidate.assigneePersonId &&
                participants.has(candidate.assigneePersonId)
                    ? 1
                    : 0,
            recency: candidate.statementAt.getTime(),
        }))
        .sort(
            (left, right) =>
                right.similarity - left.similarity ||
                right.sharedParticipants - left.sharedParticipants ||
                right.recency - left.recency ||
                left.index - right.index,
        )
        .map(({ index: _index, ...entry }) => entry);
}

/** Rank and retain the candidates that fit in one summary prompt. */
export function topTaskCandidates<T extends TaskRankingCandidate>(
    input: TaskRankingInput<T>,
    limit = TASK_CANDIDATE_LIMIT,
): RankedTaskCandidate<T>[] {
    return rankTaskCandidates(input).slice(0, limit);
}

/** Split item content into bounded embedding inputs without losing words. */
export function taskContentChunks(text: string): string[] {
    const words = text.trim().split(/\s+/u).filter(Boolean);
    const chunks: string[] = [];
    const step = CONTENT_CHUNK_WORDS - CONTENT_CHUNK_OVERLAP_WORDS;
    for (let start = 0; start < words.length; start += step) {
        chunks.push(words.slice(start, start + CONTENT_CHUNK_WORDS).join(" "));
        if (start + CONTENT_CHUNK_WORDS >= words.length) break;
    }
    return chunks;
}
