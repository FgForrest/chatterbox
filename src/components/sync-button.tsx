"use client";

import { AlertCircle, RefreshCw } from "lucide-react";
import { useExtracted, useLocale } from "next-intl";
import { Button } from "@/components/ui/button";
import {
    Tooltip,
    TooltipContent,
    TooltipTrigger,
} from "@/components/ui/tooltip";
import { useDateTimeFormatter } from "@/hooks/use-date-time-formatter";
import { useLiveNow } from "@/hooks/use-live-now";
import { cn } from "@/lib/utils";

// Terse on purpose: the label sits in the header, and the whole first minute reads as "now".
function formatLastSyncTime(from: Date, locale: string, now: Date): string {
    const syncedAt = from.getTime();
    if (!Number.isFinite(syncedAt)) return "";
    const formatter = new Intl.RelativeTimeFormat(locale, {
        numeric: "auto",
        style: "narrow",
    });
    const seconds = Math.floor((now.getTime() - syncedAt) / 1000);
    if (seconds < 60) return formatter.format(0, "second");
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return formatter.format(-minutes, "minute");
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return formatter.format(-hours, "hour");
    const days = Math.floor(hours / 24);
    if (days < 7) return formatter.format(-days, "day");
    return formatter.format(-Math.floor(days / 7), "week");
}

interface SyncButtonProps {
    lastSyncTime: Date | null;
    nextSyncTime: Date | null;
    isAutoSyncing: boolean;
    lastSyncResult: {
        success: boolean;
        newRecordings?: number;
        error?: string;
    } | null;
    onSync: () => void;
    className?: string;
}

export function SyncButton({
    lastSyncTime,
    nextSyncTime,
    isAutoSyncing,
    lastSyncResult,
    onSync,
    className,
}: SyncButtonProps) {
    const i18n = useExtracted();
    const locale = useLocale();
    const now = useLiveNow(!!(lastSyncTime || nextSyncTime));
    const formatDateTime = useDateTimeFormatter(now);
    const failed = !isAutoSyncing && lastSyncResult?.success === false;

    const label = (() => {
        if (isAutoSyncing) return i18n("Syncing…");
        if (failed) return i18n("Retry sync");
        if (lastSyncTime) {
            try {
                return i18n("Synced {time}", {
                    time: formatLastSyncTime(lastSyncTime, locale, now),
                });
            } catch {
                return i18n("Synced recently");
            }
        }
        return i18n("Sync device");
    })();

    const title = (() => {
        const parts: string[] = [];
        if (failed && lastSyncResult?.error) {
            parts.push(lastSyncResult.error);
        }
        if (!isAutoSyncing && nextSyncTime) {
            try {
                const diff = nextSyncTime.getTime() - now.getTime();
                if (diff < 60000) {
                    parts.push(i18n("Next auto-sync soon"));
                } else {
                    parts.push(
                        i18n("Next auto-sync {time}", {
                            time: formatDateTime(
                                nextSyncTime,
                                "relative",
                                locale,
                            ),
                        }),
                    );
                }
            } catch {}
        }
        parts.push(
            isAutoSyncing
                ? i18n("Sync in progress")
                : i18n("Click to sync now"),
        );
        return parts.join(" \u00b7 ");
    })();

    let ariaLabel: string;
    if (isAutoSyncing) {
        ariaLabel = i18n("Syncing device");
    } else if (failed) {
        ariaLabel = i18n("Retry sync");
    } else {
        ariaLabel = i18n("Sync device");
    }

    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Button
                    type="button"
                    onClick={onSync}
                    disabled={isAutoSyncing}
                    variant="outline"
                    size="sm"
                    className={cn(
                        "h-9",
                        failed &&
                            "border-destructive/40 text-destructive hover:bg-destructive/10",
                        className,
                    )}
                    aria-label={ariaLabel}
                >
                    {failed ? (
                        <AlertCircle
                            className="size-4 sm:mr-2"
                            aria-hidden="true"
                        />
                    ) : (
                        <RefreshCw
                            className={cn(
                                "size-4 sm:mr-2",
                                isAutoSyncing && "animate-spin",
                            )}
                            aria-hidden="true"
                        />
                    )}
                    <span className="hidden sm:inline">{label}</span>
                </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{title}</TooltipContent>
        </Tooltip>
    );
}
