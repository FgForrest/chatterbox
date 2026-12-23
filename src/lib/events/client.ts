"use client";

import {
    newBuild,
    noteConnectionClosed,
    noteConnectionLost,
    noteGreeting,
} from "@/lib/events/server-build";
import {
    type ClientEvent,
    parseClientEvent,
    parseHello,
} from "@/lib/events/types";

export type ConnectionState = "connecting" | "open" | "error" | "unavailable";
interface Subscriber {
    onEvent: (event: ClientEvent) => void;
    onState?: (state: ConnectionState) => void;
}

/** Tabs that lost the same server do not all ask it in the same moment. */
const RESYNC_SPREAD_MS = 2_000;
/** A proxy that keeps cutting streams must not make every page read everything each time. */
const RESYNC_INTERVAL_MS = 60_000;
/** A stream that opens later than this after the page load may have missed something. */
const LATE_START_MS = 10_000;
/** `EventSource.CLOSED`. */
const CLOSED = 2;
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;

const subscribers = new Set<Subscriber>();
let source: EventSource | null = null;
let state: ConnectionState = "unavailable";
let resyncDue = false;
let resyncTimer: ReturnType<typeof setTimeout> | undefined;
let lastResync = Number.NEGATIVE_INFINITY;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let retryDelay = FIRST_RETRY_MS;

function setState(next: ConnectionState): void {
    state = next;
    for (const subscriber of subscribers) subscriber.onState?.(next);
}

function deliver(event: ClientEvent): void {
    for (const subscriber of subscribers) subscriber.onEvent(event);
}

function scheduleResync(): void {
    clearTimeout(resyncTimer);
    if (!resyncDue || document.visibilityState === "hidden") return;
    const wait = Math.max(0, lastResync + RESYNC_INTERVAL_MS - Date.now());
    resyncTimer = setTimeout(
        () => {
            resyncDue = false;
            lastResync = Date.now();
            // A page of another build is about to reload, which brings everything.
            if (!newBuild()) deliver({ type: "resync" });
        },
        wait + Math.random() * RESYNC_SPREAD_MS,
    );
}

function requestResync(): void {
    resyncDue = true;
    scheduleResync();
}

function receive(data: string): void {
    const hello = parseHello(data);
    if (hello) {
        retryDelay = FIRST_RETRY_MS;
        const again = noteGreeting(hello.build);
        if (again || performance.now() > LATE_START_MS) requestResync();
        return;
    }
    const event = parseClientEvent(data);
    if (event?.type === "resync") requestResync();
    else if (event) deliver(event);
}

function connect(): void {
    try {
        const opened = new EventSource("/api/events");
        source = opened;
        opened.onopen = () => setState("open");
        opened.onerror = () => {
            noteConnectionLost();
            // The browser retries a broken stream, but gives up for good after an error page, which is
            // what a proxy answers while the server is being replaced.
            if (opened.readyState === CLOSED) {
                clearTimeout(retryTimer);
                retryTimer = setTimeout(
                    connect,
                    retryDelay * (1 + Math.random() / 2),
                );
                retryDelay = Math.min(retryDelay * 2, MAX_RETRY_MS);
            }
            setState("error");
        };
        opened.onmessage = (message) => receive(message.data);
    } catch {
        state = "unavailable";
    }
}

function disconnect(): void {
    clearTimeout(retryTimer);
    clearTimeout(resyncTimer);
    document.removeEventListener("visibilitychange", scheduleResync);
    if (source) {
        source.onopen = null;
        source.onerror = null;
        source.onmessage = null;
        source.close();
        source = null;
    }
    retryDelay = FIRST_RETRY_MS;
    resyncDue = false;
    noteConnectionClosed();
    state = "unavailable";
}

/** Share one EventSource in this tab until its last subscriber leaves. */
export function subscribeEvents(
    onEvent: Subscriber["onEvent"],
    onState?: Subscriber["onState"],
): () => void {
    const subscriber = { onEvent, onState };
    subscribers.add(subscriber);
    if (!source && typeof EventSource !== "undefined") {
        state = "connecting";
        document.addEventListener("visibilitychange", scheduleResync);
        connect();
    }
    onState?.(state);
    return () => {
        subscribers.delete(subscriber);
        if (subscribers.size === 0) disconnect();
    };
}
