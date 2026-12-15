const ITEM_PROCESSING_INVALIDATED = "riffado:item-processing-invalidated";
const RECENT_INVALIDATION_MS = 30_000;

const invalidatedAt = new Map<string, number>();

function pruneInvalidations(now: number): void {
    for (const [itemId, at] of invalidatedAt) {
        if (now - at > RECENT_INVALIDATION_MS) invalidatedAt.delete(itemId);
    }
}

type ContentInvalidation = "reload" | "clear" | "screenshots";

/** Ask every mounted projection of an item to refetch until its state moves. */
export function invalidateItemProcessing(
    itemId: string,
    content?: ContentInvalidation,
): void {
    if (content !== "screenshots") {
        const now = Date.now();
        pruneInvalidations(now);
        invalidatedAt.set(itemId, now);
    }
    if (typeof window === "undefined") return;
    window.dispatchEvent(
        new CustomEvent(ITEM_PROCESSING_INVALIDATED, {
            detail: { itemId, content },
        }),
    );
}

/** Return a recent invalidation so a newly mounted item can continue it. */
export function recentItemProcessingInvalidation(
    itemId: string,
): number | null {
    const now = Date.now();
    pruneInvalidations(now);
    return invalidatedAt.get(itemId) ?? null;
}

/** Listen for processing invalidations for one item. */
export function onItemProcessingInvalidated(
    itemId: string,
    listener: (at: number, content?: ContentInvalidation) => void,
): () => void {
    return onAnyItemProcessingInvalidated((id, content) => {
        if (id === itemId) listener(Date.now(), content);
    });
}

/** Listen for invalidations of open or prewarmed items. */
export function onAnyItemProcessingInvalidated(
    listener: (itemId: string, content?: ContentInvalidation) => void,
): () => void {
    const handle = (event: Event) => {
        const detail = (
            event as CustomEvent<{
                itemId?: unknown;
                content?: ContentInvalidation;
            }>
        ).detail;
        if (typeof detail?.itemId === "string")
            listener(detail.itemId, detail.content);
    };
    window.addEventListener(ITEM_PROCESSING_INVALIDATED, handle);
    return () =>
        window.removeEventListener(ITEM_PROCESSING_INVALIDATED, handle);
}

/** How long an invalidated idle projection waits for delayed server work. */
export const ITEM_PROCESSING_REVALIDATION_MS = RECENT_INVALIDATION_MS;
