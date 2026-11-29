import { newSearchKey } from "@/lib/search/types";
import type { Recording } from "@/types/recording";

export interface SearchClient {
    key: string;
    sequence: number;
}

/** Compare the searchable item set independently of array identity and row order. */
export function searchItemsVersion(recordings: readonly Recording[]): string {
    const rows = recordings.map((item) =>
        JSON.stringify([
            item.id,
            item.view ?? "private",
            item.filename,
            item.searchContentVersion,
        ]),
    );
    return JSON.stringify([...new Set(rows)].sort());
}

/** Send each attempt in order, retrying supersession once and capacity with backoff. */
export async function fetchItemSearch(
    clientRef: { current: SearchClient | null },
    params: URLSearchParams,
    signal: AbortSignal,
): Promise<Response> {
    clientRef.current ??= { key: newSearchKey(), sequence: 0 };
    const client = clientRef.current;
    params.set("searchKey", client.key);
    let retriedSupersession = false;
    for (;;) {
        signal.throwIfAborted();
        params.set("searchSequence", String(++client.sequence));
        const response = await fetch(`/api/items/search?${params}`, { signal });
        signal.throwIfAborted();
        if (response.status === 499 && !retriedSupersession) {
            retriedSupersession = true;
            continue;
        }
        if (
            response.status !== 429 ||
            response.headers.get("X-Search-Busy") !== "1"
        )
            return response;
        await waitToRetry(signal);
    }
}

function waitToRetry(signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        }, 1000);
        signal.addEventListener("abort", onAbort, { once: true });
    });
}
