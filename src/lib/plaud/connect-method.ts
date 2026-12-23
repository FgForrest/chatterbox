import type { PlaudServerKey } from "./servers";

const PLAUD_CONNECT_METHODS = ["connector", "email", "token"] as const;

/** How a Plaud account was signed in: connector extension, email code or pasted token. */
export type PlaudConnectMethod = (typeof PLAUD_CONNECT_METHODS)[number];

/** Reads a connect method from a request or a stored row; anything unknown is null. */
export function parsePlaudConnectMethod(
    value: unknown,
): PlaudConnectMethod | null {
    return PLAUD_CONNECT_METHODS.find((method) => method === value) ?? null;
}

/** What the last sign-in tells the reconnect dialog, so the user does not repeat it. */
export interface PlaudPreviousSignIn {
    method: PlaudConnectMethod | null;
    email: string | null;
    server: PlaudServerKey;
    /** Set only for the "custom" server. */
    apiBase?: string;
}
