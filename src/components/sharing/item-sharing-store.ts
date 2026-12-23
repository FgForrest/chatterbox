import { useCallback, useEffect, useSyncExternalStore } from "react";
import { subscribeEvents } from "@/lib/events/client";
import type {
    listItemFolderAudience,
    listItemShares,
} from "@/lib/sharing/person-shares";

export type ItemShare = Awaited<ReturnType<typeof listItemShares>>[number];
export type ItemFolderAudience = Awaited<
    ReturnType<typeof listItemFolderAudience>
>;

/** An owner's direct shares of one item and the people its shared folders reach. */
export interface ItemSharing {
    shares: ItemShare[];
    folderAudience: ItemFolderAudience;
}

/** One person who can open the item, once, with every folder path to it. */
export interface ItemSharePerson {
    receiverUserId: string;
    name: string | null;
    email: string;
    paths: ItemFolderAudience;
    pending: boolean;
}

interface Snapshot {
    value: ItemSharing | null;
    current: boolean;
}

const EMPTY: Snapshot = { value: null, current: false };

interface Entry {
    snapshot: Snapshot;
    listeners: Set<() => void>;
    generation: number;
    abort?: AbortController;
    stopEvents?: () => void;
}

const entries = new Map<string, Entry>();
const dialogRequests = new Map<string, Set<() => void>>();

function update(entry: Entry, snapshot: Snapshot) {
    entry.snapshot = snapshot;
    for (const listener of entry.listeners) listener();
}

async function load(itemId: string) {
    const entry = entries.get(itemId);
    if (!entry) return;
    entry.abort?.abort();
    const abort = new AbortController();
    entry.abort = abort;
    const generation = ++entry.generation;
    if (entry.snapshot.current)
        update(entry, { value: entry.snapshot.value, current: false });
    try {
        const response = await fetch(
            `/api/items/${encodeURIComponent(itemId)}/shares`,
            { signal: abort.signal },
        );
        if (!response.ok) return;
        const data = (await response.json()) as {
            shares: ItemShare[];
            folderAudience?: ItemFolderAudience;
        };
        if (abort.signal.aborted || generation !== entry.generation) return;
        update(entry, {
            value: {
                shares: data.shares,
                folderAudience: data.folderAudience ?? [],
            },
            current: true,
        });
    } catch {}
}

function subscribe(itemId: string, listener: () => void) {
    let entry = entries.get(itemId);
    if (!entry) {
        entry = { snapshot: EMPTY, listeners: new Set(), generation: 0 };
        entries.set(itemId, entry);
    }
    const current = entry;
    current.listeners.add(listener);
    if (current.listeners.size === 1) {
        current.stopEvents = subscribeEvents((event) => {
            if (event.type === "share" || event.type === "resync")
                void load(itemId);
        });
        void load(itemId);
    }
    return () => {
        current.listeners.delete(listener);
        if (current.listeners.size > 0) return;
        current.stopEvents?.();
        current.abort?.abort();
        if (entries.get(itemId) === current) entries.delete(itemId);
    };
}

const unsubscribed = () => {};

/**
 * The owner's sharing of one item, loaded once for every component that shows
 * it and reloaded when sharing changes. `sharing` is the last answer (`null`
 * until the first); `current` is false while a reload is in flight or after it
 * failed, so a surface that states who can open the item can stay neutral.
 */
export function useItemSharing(itemId: string, enabled: boolean) {
    const { value: sharing, current } = useSyncExternalStore(
        useCallback(
            (listener: () => void) =>
                enabled ? subscribe(itemId, listener) : unsubscribed,
            [itemId, enabled],
        ),
        () => (enabled ? (entries.get(itemId)?.snapshot ?? EMPTY) : EMPTY),
        () => EMPTY,
    );
    const reload = useCallback(() => {
        void load(itemId);
    }, [itemId]);
    const replace = useCallback(
        (value: ItemSharing) => {
            const entry = entries.get(itemId);
            if (!entry) return;
            entry.abort?.abort();
            entry.generation++;
            update(entry, { value, current: true });
        },
        [itemId],
    );
    return { sharing, current, reload, replace };
}

/** Everyone with active access: direct pending or accepted shares and folder paths, each person once. */
export function itemSharePeople(
    sharing: ItemSharing | null,
): ItemSharePerson[] {
    if (!sharing) return [];
    const active = sharing.shares.filter(
        (share) => share.state === "pending" || share.state === "accepted",
    );
    const ids = [
        ...new Set(
            [...active, ...sharing.folderAudience].map(
                (person) => person.receiverUserId,
            ),
        ),
    ];
    return ids.flatMap((id) => {
        const direct = active.find((person) => person.receiverUserId === id);
        const paths = sharing.folderAudience.filter(
            (person) => person.receiverUserId === id,
        );
        const person = direct ?? paths[0];
        if (!person) return [];
        return [
            {
                receiverUserId: id,
                name: person.name,
                email: person.email,
                paths,
                pending:
                    direct?.state !== "accepted" &&
                    !paths.some((path) => path.state === "accepted"),
            },
        ];
    });
}

/** Ask the item's header to open its sharing dialog. */
export function requestItemSharingDialog(itemId: string) {
    for (const open of dialogRequests.get(itemId) ?? []) open();
}

/** Open this item's sharing dialog when another part of the page asks for it. */
export function useItemSharingDialogRequests(
    itemId: string,
    open: () => void,
    enabled: boolean,
) {
    useEffect(() => {
        if (!enabled) return;
        const handlers = dialogRequests.get(itemId) ?? new Set<() => void>();
        handlers.add(open);
        dialogRequests.set(itemId, handlers);
        return () => {
            handlers.delete(open);
            if (!handlers.size) dialogRequests.delete(itemId);
        };
    }, [itemId, open, enabled]);
}
