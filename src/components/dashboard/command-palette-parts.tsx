"use client";

import { Command } from "cmdk";
import {
    FileText,
    Keyboard,
    Loader2,
    Mic,
    Monitor,
    Moon,
    RefreshCw,
    Settings,
    Sparkles,
    Sun,
    Upload,
} from "lucide-react";
import { useExtracted, useLocale } from "next-intl";
import type { ReactNode } from "react";
import { useDateTimeFormatter } from "@/hooks/use-date-time-formatter";
import type { DateTimeFormat } from "@/lib/format-date";
import { formatDurationMs } from "@/lib/format-duration";
import type { RecordingView } from "@/lib/sharing/view";
import type { Recording } from "@/types/recording";

export const RECORDING_CAP = 200;

/** The stable command value shared by a Chatter hit and its shortcuts. */
export function chatterPaletteValue(
    id: string,
    view: RecordingView = "private",
): string {
    return `chatter:${view}:${id}`;
}

export function TranscribeAction({
    title,
    onTranscribe,
}: {
    title: string;
    onTranscribe: () => void;
}) {
    const i18n = useExtracted();
    return (
        <button
            type="button"
            className="cmd-row-action"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
                event.stopPropagation();
                onTranscribe();
            }}
            aria-label={i18n("Transcribe {name}", { name: title })}
        >
            <Sparkles className="size-3" aria-hidden="true" />{" "}
            {i18n("Transcribe")}
        </button>
    );
}

export function Row({
    icon,
    title,
    subtitle,
    accessory,
}: {
    icon: ReactNode;
    title: ReactNode;
    subtitle?: ReactNode;
    accessory?: ReactNode;
}) {
    return (
        <>
            <span aria-hidden="true" className="shrink-0">
                {icon}
            </span>
            <span className="cmd-body">
                <span className="cmd-title">{title}</span>
                {subtitle ? (
                    <span className="cmd-subtitle">{subtitle}</span>
                ) : null}
            </span>
            {accessory ? (
                <span className="cmd-accessory">{accessory}</span>
            ) : null}
        </>
    );
}

export function Kbd({ children }: { children: ReactNode }) {
    return <kbd className="cmd-kbd">{children}</kbd>;
}

/** Whether a recent recording offers the transcribe shortcut. */
export function canTranscribeRecent(recording: Recording): boolean {
    return (
        recording.kind !== "mail" &&
        recording.view !== "received" &&
        !recording.hasTranscript
    );
}

export function RecordingsGroup({
    recordings,
    currentRecording,
    inFlightActions,
    dateTimeFormat,
    onSelectRecording,
    onItemHover,
    onTranscribeRecording,
    runAction,
}: {
    recordings: Recording[];
    currentRecording: Recording | null;
    inFlightActions: Map<string, "transcribing" | "summarizing">;
    dateTimeFormat: DateTimeFormat;
    onSelectRecording: (r: Recording) => void;
    onItemHover?: (r: Recording | null) => void;
    onTranscribeRecording: (id: string) => void;
    runAction: (fn: () => void) => () => void;
}) {
    const i18n = useExtracted();
    const locale = useLocale();
    const formatDateTime = useDateTimeFormatter();
    if (recordings.length === 0) return null;

    return (
        <Command.Group heading={i18n("Recent")}>
            {recordings.map((r) => {
                const inFlight = inFlightActions.get(r.id);
                const isCurrent =
                    currentRecording?.id === r.id &&
                    currentRecording.view === r.view;

                let stateIcon: ReactNode;
                let stateLabel: string;
                if (inFlight) {
                    stateIcon = (
                        <Loader2 className="size-4 animate-spin text-primary" />
                    );
                    stateLabel =
                        inFlight === "transcribing"
                            ? "Transcribing"
                            : "Summarizing";
                } else if (!r.hasTranscript) {
                    stateIcon = (
                        <Mic className="size-4 text-muted-foreground" />
                    );
                    stateLabel = "Audio only";
                } else if (!r.hasSummary) {
                    stateIcon = (
                        <FileText className="size-4 text-foreground/70" />
                    );
                    stateLabel = "Transcribed";
                } else {
                    stateIcon = <Sparkles className="size-4 text-primary" />;
                    stateLabel = "Transcribed & summarized";
                }

                const durationText =
                    r.duration != null ? formatDurationMs(r.duration) : null;
                const timeText = formatDateTime(
                    r.startTime,
                    dateTimeFormat,
                    locale,
                );
                const subtitle = durationText
                    ? `${durationText} · ${timeText}`
                    : timeText;
                const value = chatterPaletteValue(r.id, r.view);

                let accessory: ReactNode = null;
                if (inFlight) {
                    accessory = (
                        <span className="cmd-pill">
                            <Loader2 className="size-3 animate-spin" />{" "}
                            {inFlight === "transcribing"
                                ? i18n("Transcribing")
                                : i18n("Summarizing")}
                        </span>
                    );
                } else if (canTranscribeRecent(r)) {
                    accessory = (
                        <TranscribeAction
                            title={r.filename}
                            onTranscribe={() => onTranscribeRecording(r.id)}
                        />
                    );
                } else if (isCurrent) {
                    accessory = (
                        <span className="cmd-pill">
                            <span
                                aria-hidden="true"
                                className="inline-block size-1.5 rounded-full bg-primary"
                            />{" "}
                            {i18n("Selected")}
                        </span>
                    );
                }

                return (
                    <Command.Item
                        key={value}
                        value={value}
                        onPointerEnter={(event) => {
                            if (event.pointerType !== "touch") onItemHover?.(r);
                        }}
                        onPointerLeave={() => onItemHover?.(null)}
                        onSelect={runAction(() => onSelectRecording(r))}
                    >
                        <Row
                            icon={
                                <span title={stateLabel} aria-hidden="true">
                                    {stateIcon}
                                </span>
                            }
                            title={r.filename}
                            subtitle={subtitle}
                            accessory={accessory}
                        />
                    </Command.Item>
                );
            })}
        </Command.Group>
    );
}

export function ActionsGroup({
    onSync,
    onUpload,
    onOpenSettings,
    onOpenShortcuts,
    runAction,
}: {
    onSync: () => void;
    onUpload: () => void;
    onOpenSettings: () => void;
    onOpenShortcuts: () => void;
    runAction: (fn: () => void) => () => void;
}) {
    const i18n = useExtracted();
    return (
        <Command.Group heading={i18n("Actions")}>
            <Command.Item onSelect={runAction(onSync)}>
                <Row
                    icon={
                        <RefreshCw className="size-4 text-muted-foreground" />
                    }
                    title={i18n("Sync device")}
                />
            </Command.Item>
            <Command.Item onSelect={runAction(onUpload)}>
                <Row
                    icon={<Upload className="size-4 text-muted-foreground" />}
                    title={i18n("Upload")}
                />
            </Command.Item>
            <Command.Item onSelect={runAction(onOpenSettings)}>
                <Row
                    icon={<Settings className="size-4 text-muted-foreground" />}
                    title={i18n("Open settings")}
                    accessory={<Kbd>,</Kbd>}
                />
            </Command.Item>
            <Command.Item onSelect={runAction(onOpenShortcuts)}>
                <Row
                    icon={<Keyboard className="size-4 text-muted-foreground" />}
                    title={i18n("Keyboard shortcuts")}
                    accessory={<Kbd>?</Kbd>}
                />
            </Command.Item>
        </Command.Group>
    );
}

export function ThemeGroup({
    currentTheme,
    onSetTheme,
    runAction,
}: {
    currentTheme: "light" | "dark" | "system";
    onSetTheme: (t: "light" | "dark" | "system") => void;
    runAction: (fn: () => void) => () => void;
}) {
    const i18n = useExtracted();
    return (
        <Command.Group heading={i18n("Theme")}>
            <Command.Item onSelect={runAction(() => onSetTheme("light"))}>
                <Row
                    icon={<Sun className="size-4 text-muted-foreground" />}
                    title={i18n("Light")}
                    accessory={
                        currentTheme === "light" ? (
                            <span className="cmd-pill">{i18n("Active")}</span>
                        ) : null
                    }
                />
            </Command.Item>
            <Command.Item onSelect={runAction(() => onSetTheme("dark"))}>
                <Row
                    icon={<Moon className="size-4 text-muted-foreground" />}
                    title={i18n("Dark")}
                    accessory={
                        currentTheme === "dark" ? (
                            <span className="cmd-pill">{i18n("Active")}</span>
                        ) : null
                    }
                />
            </Command.Item>
            <Command.Item onSelect={runAction(() => onSetTheme("system"))}>
                <Row
                    icon={<Monitor className="size-4 text-muted-foreground" />}
                    title={i18n("Auto")}
                    accessory={
                        currentTheme === "system" ? (
                            <span className="cmd-pill">{i18n("Active")}</span>
                        ) : null
                    }
                />
            </Command.Item>
        </Command.Group>
    );
}

export function PaletteFooter({
    showTranscribeHint,
}: {
    showTranscribeHint: boolean;
}) {
    const i18n = useExtracted();
    return (
        <div className="cmd-footer">
            <div className="cmd-footer-group">
                <span className="cmd-footer-hint">
                    <Kbd>↑</Kbd>
                    <Kbd>↓</Kbd> {i18n("navigate")}
                </span>
                <span className="cmd-footer-hint">
                    <Kbd>↵</Kbd> {i18n("select")}
                </span>
                <span className="cmd-footer-hint">
                    <Kbd>{i18n("esc")}</Kbd> {i18n("close")}
                </span>
                {showTranscribeHint && (
                    <span className="cmd-footer-hint">
                        <Kbd>⌘</Kbd>
                        <Kbd>↵</Kbd> {i18n("transcribe")}
                    </span>
                )}
            </div>
            <span className="cmd-footer-hint">
                <Kbd>{i18n("⌘K")}</Kbd> {i18n("toggle")}
            </span>
        </div>
    );
}
