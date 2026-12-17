"use client";

import { useExtracted } from "next-intl";
import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { subscribeEvents } from "@/lib/events/client";
import { refreshMayReload, watchServerBuild } from "@/lib/events/server-build";
import { reloadPage } from "@/lib/reload-page";
import {
    unsavedWork,
    watchPerson,
    workInProgress,
} from "@/lib/work-in-progress";

/** Pages that notice a new build together do not all load it in the same moment. */
const RELOAD_SPREAD_MS = 5_000;
const RECHECK_MS = 2_000;
const NOTICE_ID = "new-build";
const RELOADS_KEY = "chatterbox:build-reloads";
/**
 * While servers are replaced one by one, a reload can land on an old one again, and page and stream can
 * answer from different builds. So the limit counts every reload, whatever the build.
 */
const MAX_RELOADS = 2;
const RELOAD_WINDOW_MS = 30 * 60_000;

function recentReloads(): number[] | null {
    try {
        const stored: unknown = JSON.parse(
            sessionStorage.getItem(RELOADS_KEY) ?? "[]",
        );
        const since = Date.now() - RELOAD_WINDOW_MS;
        return Array.isArray(stored)
            ? stored.filter((at) => typeof at === "number" && at > since)
            : [];
    } catch {
        return null;
    }
}

/** Reload unless that happened too often lately, or cannot be remembered. */
function reloadOnce(): boolean {
    const recent = recentReloads();
    if (!recent || recent.length >= MAX_RELOADS) return false;
    try {
        sessionStorage.setItem(
            RELOADS_KEY,
            JSON.stringify([...recent, Date.now()]),
        );
    } catch {
        return false;
    }
    reloadPage();
    return true;
}

/**
 * Keep an event stream open on every visible signed-in page, and load the page again when the server
 * runs a new build: at once when nobody uses it, otherwise as soon as they are done.
 */
export function BuildWatcher({ build }: { build: string | null }) {
    const i18n = useExtracted();
    const texts = {
        waiting: i18n(
            "A new version is available. This page reloads by itself when you finish what you are doing.",
        ),
        manual: i18n("A new version is available."),
        reload: i18n("Reload"),
    };
    const latestTexts = useRef(texts);
    latestTexts.current = texts;

    useEffect(() => watchPerson(), []);
    // A hidden page that follows nothing else gives its connection up: over HTTP/1.1 a browser opens
    // only six to one server, for all its tabs together.
    useEffect(() => {
        let unsubscribe: (() => void) | undefined;
        const follow = () => {
            if (document.visibilityState === "hidden") {
                unsubscribe?.();
                unsubscribe = undefined;
            } else unsubscribe ??= subscribeEvents(() => {});
        };
        follow();
        document.addEventListener("visibilitychange", follow);
        return () => {
            document.removeEventListener("visibilitychange", follow);
            unsubscribe?.();
        };
    }, []);
    useEffect(() => {
        const askFirst = (event: BeforeUnloadEvent) => {
            if (refreshMayReload() && unsavedWork()) event.preventDefault();
        };
        window.addEventListener("beforeunload", askFirst);
        return () => window.removeEventListener("beforeunload", askFirst);
    }, []);
    useEffect(() => {
        if (!build) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let noticed = false;
        const attempt = () => {
            if (!workInProgress() && reloadOnce()) return;
            const exhausted =
                (recentReloads()?.length ?? MAX_RELOADS) >= MAX_RELOADS;
            if (!noticed) {
                noticed = true;
                const { waiting, manual, reload } = latestTexts.current;
                toast(exhausted ? manual : waiting, {
                    id: NOTICE_ID,
                    duration: Number.POSITIVE_INFINITY,
                    action: {
                        label: reload,
                        onClick: (event) => {
                            // Stay, in case the person keeps the page when the browser asks.
                            event.preventDefault();
                            reloadPage();
                        },
                    },
                });
            }
            if (!exhausted) timer = setTimeout(attempt, RECHECK_MS);
        };
        const stop = watchServerBuild(build, (target) => {
            clearTimeout(timer);
            if (target) {
                timer = setTimeout(attempt, Math.random() * RELOAD_SPREAD_MS);
            } else if (noticed) {
                noticed = false;
                toast.dismiss(NOTICE_ID);
            }
        });
        return () => {
            stop();
            clearTimeout(timer);
        };
    }, [build]);
    return null;
}
