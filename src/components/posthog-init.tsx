"use client";

import posthog from "posthog-js";
import { useEffect } from "react";
import { sanitizeAnalyticsEvent } from "@/lib/posthog/client-privacy";

interface PostHogInitProps {
    apiKey: string;
    uiHost: string;
}

/**
 * Calls `posthog.init()` once on mount. Only ever rendered by
 * `<PostHogAnalytics>` after the `IS_HOSTED` + `POSTHOG_KEY` gate has
 * already passed server-side -- `apiKey` is never empty here.
 */
export function PostHogInit({ apiKey, uiHost }: PostHogInitProps) {
    useEffect(() => {
        if (posthog.__loaded) return;

        posthog.init(apiKey, {
            api_host: "/psthg",
            ui_host: uiHost,
            defaults: "2026-01-30",
            capture_exceptions: true,
            disable_session_recording: true,
            session_recording: { maskAllInputs: true },
            autocapture: { capture_copied_text: false },
            mask_all_text: true,
            mask_all_element_attributes: true,
            disable_capture_url_hashes: true,
            save_campaign_params: false,
            before_send: sanitizeAnalyticsEvent,
            debug: process.env.NODE_ENV === "development",
        });
    }, [apiKey, uiHost]);

    return null;
}
