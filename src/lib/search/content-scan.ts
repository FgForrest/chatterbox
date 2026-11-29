export interface SearchRequestOrder {
    key: string;
    sequence: number;
}

export class ContentScanBusy extends Error {}

interface ActiveScan {
    order: SearchRequestOrder | undefined;
    controller: AbortController;
    signal: AbortSignal;
}

const MAX_LIVE_SCANS_PER_USER = 2;
const MAX_ABORTED_SCANS_PER_USER = 2;
const activeUsers = new Map<string, Set<ActiveScan>>();

/** Limit concurrent scans and supersede older requests from the same surface. */
export async function runContentScan<T>(
    userId: string,
    order: SearchRequestOrder | undefined,
    requestSignal: AbortSignal | undefined,
    scan: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
    requestSignal?.throwIfAborted();
    const scans = activeUsers.get(userId) ?? new Set<ActiveScan>();
    let aborted = 0;
    let previous: AbortController | undefined;
    for (const active of scans) {
        if (order && active.order?.key === order.key) {
            if (order.sequence <= active.order.sequence)
                throw new DOMException("Search superseded", "AbortError");
            if (!active.signal.aborted) previous = active.controller;
        }
        if (active.signal.aborted) aborted++;
    }
    const live = scans.size - aborted;
    // An aborted SQL read keeps its connection until it settles.
    if (
        aborted >= MAX_ABORTED_SCANS_PER_USER ||
        (!previous && live >= MAX_LIVE_SCANS_PER_USER)
    )
        throw new ContentScanBusy();

    const controller = new AbortController();
    const signal = requestSignal
        ? AbortSignal.any([requestSignal, controller.signal])
        : controller.signal;
    const active = { order, controller, signal };
    scans.add(active);
    activeUsers.set(userId, scans);
    try {
        previous?.abort();
        signal.throwIfAborted();
        const result = await scan(signal);
        signal.throwIfAborted();
        return result;
    } finally {
        scans.delete(active);
        if (scans.size === 0) activeUsers.delete(userId);
    }
}
