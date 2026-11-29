"use client";

import { useTimeZone } from "use-intl/react";
import { useLiveNow } from "@/hooks/use-live-now";
import { formatDateTime } from "@/lib/format-date";
import type { DateTimeFormat } from "@/types/common";

/** Read the viewer's resolved time zone from the app's intl provider. */
export function useViewerTimeZone(): string {
    const timeZone = useTimeZone();
    if (!timeZone)
        throw new Error(
            "The viewer's time zone is missing from the intl provider",
        );
    return timeZone;
}

/** Bind custom relative/absolute/ISO formatting to the request's resolved zone. */
export function useDateTimeFormatter(now?: Date) {
    const timeZone = useViewerTimeZone();
    const liveNow = useLiveNow(now === undefined);
    const referenceTime = now ?? liveNow;
    return (
        date: Date | string,
        format: DateTimeFormat = "relative",
        locale = "en",
    ) => formatDateTime(date, format, locale, timeZone, referenceTime);
}
