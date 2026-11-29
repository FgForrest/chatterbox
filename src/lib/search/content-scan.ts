export interface SearchRequestOrder {
    key: string;
    sequence: number;
}

export class ContentScanBusy extends Error {}

interface UserScans {
    count: number;
    byKey: Map<string, SearchRequestOrder & { controller: AbortController }>;
}

const MAX_SCANS_PER_USER = 2;
const activeUsers = new Map<string, UserScans>();

/** Limit concurrent scans and supersede older requests from the same surface. */
export async function runContentScan<T>(
    userId: string,
    order: SearchRequestOrder | undefined,
    requestSignal: AbortSignal | undefined,
    scan: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
    requestSignal?.throwIfAborted();
    const user: UserScans = activeUsers.get(userId) ?? {
        count: 0,
        byKey: new Map(),
    };
    const previous = order && user.byKey.get(order.key);
    if (previous && order.sequence <= previous.sequence) {
        throw new DOMException("Search superseded", "AbortError");
    }
    previous?.controller.abort();
    if (user.count >= MAX_SCANS_PER_USER) throw new ContentScanBusy();

    const controller = new AbortController();
    const signal = requestSignal
        ? AbortSignal.any([requestSignal, controller.signal])
        : controller.signal;
    const active = order && { ...order, controller };
    if (active) user.byKey.set(active.key, active);
    user.count++;
    activeUsers.set(userId, user);
    const clearKey = () => {
        if (active && user.byKey.get(active.key) === active)
            user.byKey.delete(active.key);
    };
    signal.addEventListener("abort", clearKey, { once: true });
    try {
        const result = await scan(signal);
        signal.throwIfAborted();
        return result;
    } finally {
        signal.removeEventListener("abort", clearKey);
        clearKey();
        // An aborted SQL read still owns its slot until it settles.
        if (--user.count === 0) activeUsers.delete(userId);
    }
}
