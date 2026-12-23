"use client";

import { useEffect, useState } from "react";

/**
 * Said on the window when the reviews waiting for the viewer may have
 * changed (a Learn review was finished, a speaker renamed), so whatever
 * counts them counts again.
 */
const LEARN_REVIEWS_CHANGED = "riffado:learn-reviews-changed";

export function announceLearnReviewsChanged(): void {
    window.dispatchEvent(new Event(LEARN_REVIEWS_CHANGED));
}

/** Call `listener` on every announcement; returns how to stop. */
export function onLearnReviewsChanged(listener: () => void): () => void {
    window.addEventListener(LEARN_REVIEWS_CHANGED, listener);
    return () => window.removeEventListener(LEARN_REVIEWS_CHANGED, listener);
}

/**
 * How many Learn reviews, task reviews, changed facts and records to merge
 * into the Organization's wait for the viewer.
 */
export function usePendingReviews(): number {
    const [pending, setPending] = useState(0);
    useEffect(() => {
        let cancelled = false;
        const count = () =>
            fetch("/api/learn/pending")
                .then((response) =>
                    response.ok ? response.json() : { count: 0 },
                )
                .then((body: { count?: number }) => {
                    if (!cancelled) setPending(body.count ?? 0);
                })
                .catch(() => {});
        void count();
        const stop = onLearnReviewsChanged(() => void count());
        return () => {
            cancelled = true;
            stop();
        };
    }, []);
    return pending;
}

/** Start Learn again from an item's Knowledge panel using its existing widget. */
export function relearnItem(itemId: string, forget: boolean): void {
    window.dispatchEvent(
        new CustomEvent("riffado:relearn-item", { detail: { itemId, forget } }),
    );
}

/** Listen for a request to rerun this item's existing Learn workflow. */
export function onRelearnItem(
    itemId: string,
    listener: (forget: boolean) => void,
): () => void {
    const handle = (event: Event) => {
        const detail = (
            event as CustomEvent<{ itemId?: string; forget?: boolean }>
        ).detail;
        if (detail?.itemId === itemId) listener(detail.forget === true);
    };
    window.addEventListener("riffado:relearn-item", handle);
    return () => window.removeEventListener("riffado:relearn-item", handle);
}
