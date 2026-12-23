"use client";

/** The server has greeted this page, and the same connection still stands. */
let greeted = false;
let connected = false;
let pageBuild: string | null = null;
let serverBuild: string | undefined;
const listeners = new Set<(newBuild: string | null) => void>();

/** The build the server runs instead of this page's, or null. */
export function newBuild(): string | null {
    return pageBuild && serverBuild && serverBuild !== pageBuild
        ? serverBuild
        : null;
}

/** Note the first message of a stream. Returns whether an earlier stream had been greeted. */
export function noteGreeting(build: string | undefined): boolean {
    const again = greeted;
    greeted = true;
    connected = true;
    serverBuild = build;
    for (const listener of listeners) listener(newBuild());
    return again;
}

/** Note that the stream broke. It may come back from another server. */
export function noteConnectionLost(): void {
    connected = false;
}

/** Note that this page closed its stream itself. */
export function noteConnectionClosed(): void {
    greeted = false;
    connected = false;
}

/**
 * Whether the next page refresh may load the whole page: Next.js does that by itself once the server
 * runs another build, and a lost connection is how a replaced server looks from here.
 */
export function refreshMayReload(): boolean {
    return (greeted && !connected) || newBuild() !== null;
}

/** Learn when the server runs another build than this page, and when it no longer does. */
export function watchServerBuild(
    build: string,
    onChange: (newBuild: string | null) => void,
): () => void {
    pageBuild = build;
    listeners.add(onChange);
    const waiting = newBuild();
    if (waiting) onChange(waiting);
    return () => {
        listeners.delete(onChange);
    };
}
