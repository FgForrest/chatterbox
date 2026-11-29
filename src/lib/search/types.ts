import type { RecordingView } from "@/lib/sharing/view";

export type PageSearchScope = "chatter" | "almanac" | "tasks";
export type AppSearchScope = PageSearchScope | "all";
export const CHATTER_SEARCH_LIMIT = 50;
export const MAX_SEARCH_ITEM_IDS = 100;
export const MAX_SEARCH_ITEM_ID_LENGTH = 64;

/** A client-only key for a mounted search surface. */
export function newSearchKey(): string {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
        byte.toString(16).padStart(2, "0"),
    ).join("");
}

export interface AlmanacSearchHit {
    id: string;
    kind: "person" | "entity" | "glossary";
    name: string;
    typeKey: string;
    typeLabel: string;
    description: string | null;
    scope: "personal" | "org";
    heard: string | null;
    href: string;
}

export interface TaskSearchHit {
    id: string;
    text: string;
    status: "open" | "done";
    dueDate: string | null;
    folder?: { id: string; name: string; path: string } | null;
    recording: {
        id: string;
        title: string;
        view: RecordingView;
    } | null;
    href: string;
}

export interface ChatterSearchHit {
    id: string;
    view: RecordingView;
    title: string;
    snippet: string | null;
    href: string;
}

export interface AppSearchResults {
    chatter: ChatterSearchHit[];
    almanac: AlmanacSearchHit[];
    tasks: TaskSearchHit[];
    limited: boolean;
}

export function pageSearchScope(pathname: string): PageSearchScope {
    if (pathname.startsWith("/almanac")) return "almanac";
    if (pathname.startsWith("/tasks")) return "tasks";
    return "chatter";
}
