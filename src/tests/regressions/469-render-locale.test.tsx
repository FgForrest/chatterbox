// @vitest-environment jsdom

import { act, cleanup, render, screen } from "@testing-library/react";
import type * as NextIntl from "next-intl";
import { NextIntlClientProvider } from "next-intl";
import { type ComponentProps, useLayoutEffect } from "react";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import type { TranslationValues } from "use-intl/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogProvider } from "@/components/confirm-dialog";
import { RecordingList } from "@/components/dashboard/recording-list";
import { RecordingPlayerHeader } from "@/components/dashboard/recording-player-header";
import { MailDetailPane } from "@/components/mail/mail-detail-pane";
import { MeetingRow } from "@/components/meetings/meeting-row";
import { UsageHero } from "@/components/settings-sections/storage/usage-hero";
import { DueDateField } from "@/components/tasks/task-fields";
import { TooltipProvider } from "@/components/ui/tooltip";
import { formatDateTime } from "@/lib/format-date";
import type { AppLocale } from "@/lib/i18n/config";
import {
    messagesForLocale,
    translatedSourceMessage,
} from "@/lib/i18n/messages";
import { row } from "@/tests/meetings/ui-fixtures";
import type { Recording } from "@/types/recording";

vi.mock("next-intl", async (importOriginal) => {
    const original = await importOriginal<typeof NextIntl>();
    return {
        ...original,
        useExtracted: () => {
            const locale = original.useLocale() as AppLocale;
            return (
                message: string | { message: string },
                values?: TranslationValues,
            ) =>
                translatedSourceMessage(
                    locale,
                    typeof message === "string" ? message : message.message,
                    values,
                );
        },
    };
});

function recording(filename: string, startTime: string): Recording {
    return {
        id: filename,
        filename,
        startTime,
        duration: 60_000,
        filesize: 1_000,
        deviceSn: "local",
    };
}

function recordingList(
    recordings: Recording[],
    locale: AppLocale,
    timeZone: string,
    now: string,
    sortOrder: ComponentProps<typeof RecordingList>["initialSortOrder"],
    dateTimeFormat: ComponentProps<
        typeof RecordingList
    >["initialDateTimeFormat"] = "absolute",
) {
    return (
        <NextIntlClientProvider
            locale={locale}
            messages={messagesForLocale(locale)}
            timeZone={timeZone}
            now={new Date(now)}
        >
            <ConfirmDialogProvider>
                <RecordingList
                    recordings={recordings}
                    transcriptions={new Map()}
                    currentRecording={null}
                    pendingUploads={[]}
                    inFlightActions={new Map()}
                    onSelect={vi.fn()}
                    onDelete={vi.fn()}
                    initialDateTimeFormat={dateTimeFormat}
                    initialSortOrder={sortOrder}
                    initialChunkSize={50}
                />
            </ConfirmDialogProvider>
        </NextIntlClientProvider>
    );
}

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

it.each([
    "en-US",
    "cs-CZ",
])("renders the Czech recording count with a %s runtime default", (runtimeLocale) => {
    const nativeNumberFormat = Number.prototype.toLocaleString;
    vi.spyOn(Number.prototype, "toLocaleString").mockImplementation(function (
        this: number,
        locale,
        options,
    ) {
        return nativeNumberFormat.call(this, locale ?? runtimeLocale, options);
    });
    const hero = (
        <NextIntlClientProvider
            locale="cs-CZ"
            messages={messagesForLocale("cs-CZ")}
            timeZone="UTC"
        >
            <UsageHero
                usedBytes={0}
                recordingCount={1234}
                totalDurationMs={0}
                diskFreeBytes={null}
                quotaBytes={null}
            />
        </NextIntlClientProvider>
    );
    expect(renderToStaticMarkup(hero)).toContain("1\u00a0234 záznamů");
    expect(render(hero).container.textContent).toContain("1\u00a0234 záznamů");
});

it.each([
    "2026-03-29",
    "2026-10-25",
])("counts 40 elapsed minutes across the Prague clock change on %s", (day) => {
    const now = new Date(`${day}T01:20:00Z`);
    for (const timeZone of ["UTC", "Europe/Prague"]) {
        expect(
            formatDateTime(
                `${day}T00:40:00Z`,
                "relative",
                "cs-CZ",
                timeZone,
                now,
            ),
        ).toBe("před 40 minutami");
    }
});

it.each([
    { timeZone: "UTC", time: "9:00 AM" },
    { timeZone: "Europe/Prague", time: "10:00 AM" },
])("renders an absolute mail date in $timeZone", ({ timeZone, time }) => {
    vi.stubGlobal(
        "fetch",
        vi.fn(() => new Promise<Response>(() => {})),
    );
    const mail = {
        ...recording("Winter schedule", "2026-01-15T09:00:00Z"),
        kind: "mail" as const,
        view: "org" as const,
        isOwn: false,
    };
    const pane = (
        <NextIntlClientProvider locale="en" timeZone={timeZone}>
            <TooltipProvider>
                <ConfirmDialogProvider>
                    <MailDetailPane
                        mail={mail}
                        itemLinkQuery=""
                        dateTimeFormat="absolute"
                        hiddenOnMobile={false}
                        onBackToList={vi.fn()}
                        onChanged={vi.fn()}
                        folders={[]}
                        folderAssignments={[]}
                        onSelectFolder={vi.fn()}
                        onAddToFolder={vi.fn()}
                        onRemoveFromFolder={vi.fn()}
                        onMoveBetweenFolders={vi.fn()}
                    />
                </ConfirmDialogProvider>
            </TooltipProvider>
        </NextIntlClientProvider>
    );
    const expected = `Jan 15, 2026 ${time}`;
    expect(renderToStaticMarkup(pane)).toContain(`>${expected}<`);
    render(pane);
    expect(screen.getByText(expected)).toBeTruthy();
});

describe("recording list locale and time zone", () => {
    beforeEach(() => {
        vi.stubGlobal(
            "IntersectionObserver",
            class {
                observe() {}
                disconnect() {}
            },
        );
    });

    it.each([
        { locale: "cs-CZ", expected: ["Hovor", "Chůze"] },
        { locale: "en", expected: ["Chůze", "Hovor"] },
    ] as const)("sorts recording titles in $locale", ({ locale, expected }) => {
        const list = recordingList(
            [
                recording("Chůze", "2026-11-28T23:45:00Z"),
                recording("Hovor", "2026-11-28T23:45:00Z"),
            ],
            locale,
            "Europe/Prague",
            "2026-11-29T00:30:00Z",
            "name",
        );
        const server = new DOMParser().parseFromString(
            renderToStaticMarkup(list),
            "text/html",
        );
        expect(
            Array.from(server.querySelectorAll("h3"), (row) => row.textContent),
        ).toEqual(expected);
        render(list);
        expect(
            screen
                .getAllByRole("heading", { level: 3 })
                .map((row) => row.textContent),
        ).toEqual(expected);
    });

    it.each([
        {
            now: "2026-11-29T00:30:00Z",
            start: "2026-11-28T23:45:00Z",
            utc: "Včera",
            prague: "Dnes",
        },
        {
            now: "2026-11-29T23:30:00Z",
            start: "2026-11-29T22:45:00Z",
            utc: "Dnes",
            prague: "Včera",
        },
        {
            now: "2026-11-15T23:30:00Z",
            start: "2026-11-08T23:45:00Z",
            utc: "Tento týden",
            prague: "Tento týden",
        },
        {
            now: "2026-11-15T23:45:00Z",
            start: "2026-11-08T23:45:00Z",
            utc: "Dříve tento měsíc",
            prague: "Dříve tento měsíc",
        },
        {
            now: "2026-02-15T12:00:00Z",
            start: "2025-12-31T23:45:00Z",
            utc: "prosinec 2025",
            prague: "leden",
        },
    ])("groups $start at $now by the viewer's calendar", ({
        now,
        start,
        utc,
        prague,
    }) => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date(now));
        for (const [timeZone, expected, other] of [
            ["UTC", utc, prague],
            ["Europe/Prague", prague, utc],
        ]) {
            const list = recordingList(
                [recording("Hovor", start)],
                "cs-CZ",
                timeZone,
                now,
                "newest",
            );
            const server = renderToStaticMarkup(list);
            expect(server).toContain(`>${expected}<`);
            if (expected !== other) expect(server).not.toContain(`>${other}<`);
            const mounted = render(list);
            expect(screen.getByText(expected)).toBeTruthy();
            if (expected !== other)
                expect(screen.queryByText(other)).toBeNull();
            mounted.unmount();
        }
    });

    it("hydrates default relative timestamps and refreshes the dashboard clock immediately", () => {
        const requestNow = "2026-11-29T22:59:59Z";
        const item = recording("Hovor", "2026-11-29T22:59:30Z");
        expectHydration(
            recordingList(
                [item],
                "cs-CZ",
                "Europe/Prague",
                requestNow,
                "newest",
                "relative",
            ),
            requestNow,
            ["Dnes", "před méně než 1 minutou"],
            ["Včera", "před 1 minutou"],
        );
    });

    it("refreshes stale groups as soon as the dashboard mounts after midnight", () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-11-29T23:00:01Z"));
        render(
            recordingList(
                [recording("Hovor", "2026-11-29T22:59:30Z")],
                "cs-CZ",
                "Europe/Prague",
                "2026-11-29T22:59:59Z",
                "newest",
            ),
        );
        expect(screen.getByText("Včera")).toBeTruthy();
        expect(screen.queryByText("Dnes")).toBeNull();
    });
});

function HydrationProbe({ onCommit }: { onCommit: () => void }) {
    useLayoutEffect(() => {
        onCommit();
    }, [onCommit]);
    return null;
}

function expectHydration(
    child: React.ReactNode,
    requestNow: string,
    initialLabels: string[],
    liveLabels: string[],
) {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date(requestNow));
    const container = document.createElement("div");
    document.body.append(container);
    const firstCommit = vi.fn(() => container.textContent);
    const tree = (
        <>
            {child}
            <HydrationProbe onCommit={firstCommit} />
        </>
    );
    container.innerHTML = renderToString(tree);
    const serverText = container.textContent;
    for (const label of initialLabels) expect(serverText).toContain(label);

    vi.setSystemTime(new Date(Date.parse(requestNow) + 2000));
    const onRecoverableError = vi.fn();
    const hydrated = render(tree, {
        container,
        hydrate: true,
        onRecoverableError,
    });
    try {
        expect(onRecoverableError).not.toHaveBeenCalled();
        expect(firstCommit).toHaveReturnedWith(serverText);
        for (const label of liveLabels)
            expect(container.textContent).toContain(label);
    } finally {
        hydrated.unmount();
        container.remove();
    }
}

it("hydrates the recording header's relative time from the request clock", () => {
    const requestNow = "2026-11-29T22:59:59Z";
    expectHydration(
        <NextIntlClientProvider
            locale="cs-CZ"
            timeZone="Europe/Prague"
            now={new Date(requestNow)}
        >
            <TooltipProvider>
                <RecordingPlayerHeader
                    recording={recording("Hovor", "2026-11-29T22:59:30Z")}
                />
            </TooltipProvider>
        </NextIntlClientProvider>,
        requestNow,
        ["před méně než 1 minutou"],
        ["před 1 minutou"],
    );
});

it("hydrates a live meeting at the request's elapsed minute", () => {
    const requestNow = "2026-11-29T22:59:59Z";
    expectHydration(
        <NextIntlClientProvider
            locale="cs-CZ"
            timeZone="Europe/Prague"
            now={new Date(requestNow)}
        >
            <MeetingRow
                meeting={row({
                    state: "live",
                    liveStartedAt: "2026-11-29T22:55:00Z",
                })}
                selected={false}
                onSelect={vi.fn()}
            />
        </NextIntlClientProvider>,
        requestNow,
        ["00:04"],
        ["00:05"],
    );
});

it("marks a due date overdue at midnight in the viewer's zone without shifting the label", () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const beforeMidnight = new Date("2026-07-01T11:59:59Z");
    vi.setSystemTime(beforeMidnight);
    render(
        <NextIntlClientProvider
            locale="en"
            timeZone="Pacific/Auckland"
            now={beforeMidnight}
        >
            <DueDateField
                value="2026-07-01"
                overdue
                disabled
                onChange={vi.fn()}
            />
        </NextIntlClientProvider>,
    );
    const date = screen.getByText(/Wed, Jul 1/);
    expect(date.parentElement?.classList.contains("text-destructive")).toBe(
        false,
    );
    act(() => vi.advanceTimersByTime(60_000));
    expect(date.parentElement?.classList.contains("text-destructive")).toBe(
        true,
    );
});
