import { TZDate, tz } from "@date-fns/tz";
import { differenceInCalendarDays } from "date-fns/differenceInCalendarDays";
import { differenceInDays } from "date-fns/differenceInDays";
import { format } from "date-fns/format";
import { formatDistance } from "date-fns/formatDistance";
import { cs } from "date-fns/locale/cs";
import { enUS } from "date-fns/locale/en-US";
import type { DateTimeFormat } from "@/types/common";

export type { DateTimeFormat };

/** Return the viewer's calendar date as YYYY-MM-DD. */
export function dateInTimeZone(date: Date, timeZone: string): string {
    return format(date, "yyyy-MM-dd", { in: tz(timeZone) });
}

function dateLocale(locale: string) {
    return locale.toLowerCase().startsWith("cs") ? cs : enUS;
}

export function formatDateTime(
    date: Date | string,
    formatType: DateTimeFormat,
    locale: string,
    timeZone: string,
    now: Date,
): string {
    const timestamp = typeof date === "string" ? new Date(date) : date;

    switch (formatType) {
        case "absolute": {
            const calendarDate = new Intl.DateTimeFormat(locale, {
                year: "numeric",
                month: locale.toLowerCase().startsWith("cs")
                    ? "numeric"
                    : "short",
                day: "numeric",
                timeZone,
            }).format(timestamp);
            const clockTime = new Intl.DateTimeFormat(locale, {
                hour: "numeric",
                minute: "2-digit",
                timeZone,
            }).format(timestamp);
            return `${calendarDate} ${clockTime}`;
        }
        case "iso":
            return timestamp.toISOString();
        default:
            // date-fns adjusts for offset changes unless the dates use a fixed offset.
            return formatDistance(TZDate.tz("UTC", timestamp), now, {
                addSuffix: true,
                locale: dateLocale(locale),
            });
    }
}

/** Short localized relative time for compact status surfaces. */
export function formatCompactRelativeTime(
    date: Date,
    locale: string,
    now: number,
): string {
    const difference = date.getTime() - now;
    const absolute = Math.abs(difference);
    const sign = difference < 0 ? -1 : 1;
    let unit: Intl.RelativeTimeFormatUnit = "day";
    let magnitude = Math.round(absolute / 86_400_000);
    const seconds = Math.round(absolute / 1000);
    const minutes = Math.round(absolute / 60_000);
    const hours = Math.round(absolute / 3_600_000);
    if (seconds < 60) {
        unit = "second";
        magnitude = seconds;
    } else if (minutes < 60) {
        unit = "minute";
        magnitude = minutes;
    } else if (hours < 24) {
        unit = "hour";
        magnitude = hours;
    }
    const value = sign * magnitude;
    return new Intl.RelativeTimeFormat(locale, {
        numeric: "auto",
        style: "short",
    }).format(value, unit);
}

export interface DateGroupLabels {
    today: string;
    yesterday: string;
    thisWeek: string;
    earlierThisMonth: string;
}

/** Create a recording-list group label formatter for the viewer's calendar. */
export function createDateGroupLabel(
    labels: DateGroupLabels,
    locale: string,
    timeZone: string,
    now: Date,
): (date: Date | string) => string {
    const inTimeZone = tz(timeZone);
    const today = inTimeZone(now);
    const options = { locale: dateLocale(locale) };
    return (value) => {
        const date = inTimeZone(value);
        const days = differenceInCalendarDays(today, date);
        if (days === 0) return labels.today;
        if (days === 1) return labels.yesterday;
        const fullDays = differenceInDays(today, date);
        if (fullDays >= 0 && fullDays < 7) return labels.thisWeek;

        const sameYear = date.getFullYear() === today.getFullYear();
        if (sameYear && date.getMonth() === today.getMonth()) {
            return labels.earlierThisMonth;
        }
        return format(date, sameYear ? "LLLL" : "LLLL yyyy", options);
    };
}
