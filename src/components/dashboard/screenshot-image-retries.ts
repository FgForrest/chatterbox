"use client";

/** Waits before the second and the third load of a screenshot image that failed. */
const RETRY_MS = [1000, 3000];

interface ImageLoads {
    generation: number;
    retries: number;
    state: "shown" | "waiting" | "broken" | "checking";
    reported: boolean;
}

// Outside React: a panel that mounts again must not start the loads of a broken image over.
const images = new Map<string, ImageLoads>();
const subscribers = new Set<() => void>();
let revision = 0;

function changed() {
    revision++;
    for (const listener of subscribers) listener();
}

function loadAgain(loads: ImageLoads) {
    loads.state = "shown";
    loads.generation++;
    changed();
}

export function subscribeScreenshotImages(listener: () => void) {
    subscribers.add(listener);
    return () => {
        subscribers.delete(listener);
    };
}

export function screenshotImageRevision() {
    return revision;
}

/** The current load of the image at `url`. Use it as the element's key: a new value loads again. */
export function screenshotImageGeneration(url: string) {
    return images.get(url)?.generation ?? 0;
}

/** Whether the image at `url` failed to load and both retries did too. */
export function screenshotImageBroken(url: string) {
    const state = images.get(url)?.state;
    return state === "broken" || state === "checking";
}

/** Record that a copy of the image at `url` failed. All its copies share one schedule of retries. */
export function screenshotImageFailed(url: string, generation: number) {
    const loads: ImageLoads = images.get(url) ?? {
        generation: 0,
        retries: 0,
        state: "shown",
        reported: false,
    };
    if (loads.state !== "shown" || loads.generation !== generation) return;
    images.set(url, loads);
    const wait = RETRY_MS[loads.retries];
    if (wait === undefined) {
        loads.state = "broken";
        changed();
        return;
    }
    loads.state = "waiting";
    setTimeout(() => {
        loads.retries++;
        loadAgain(loads);
    }, wait);
}

/**
 * The set was read again: try its broken images once more. They stay broken on screen until one has
 * loaded, so an image that never loads does not come and go with every read.
 */
export function recheckScreenshotImages(urls: readonly string[]) {
    for (const url of urls) {
        const loads = images.get(url);
        if (loads?.state === "shown") loads.retries = 0;
        if (loads?.state !== "broken") continue;
        loads.state = "checking";
        const check = new Image();
        check.onload = () => {
            loads.retries = 0;
            loadAgain(loads);
        };
        check.onerror = () => {
            loads.state = "broken";
        };
        check.src = url;
    }
}

/**
 * Whether one of `urls` broke and nobody was told yet. An image answers true once for the life of
 * the page, so the read it causes can never cause another one.
 */
export function takeBrokenScreenshotImages(urls: readonly string[]) {
    let taken = false;
    for (const url of urls) {
        const loads = images.get(url);
        if (!loads || loads.reported || !screenshotImageBroken(url)) continue;
        loads.reported = true;
        taken = true;
    }
    return taken;
}
