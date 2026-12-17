// @vitest-environment jsdom

import {
    act,
    cleanup,
    fireEvent,
    render,
    screen,
    waitFor,
    within,
} from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TranscriptionPanel } from "@/components/dashboard/transcription-panel";
import { ItemDetailProvider } from "@/components/items/item-detail-store";
import type { SummaryData } from "@/hooks/use-transcription-summary";
import { processingFixture } from "@/tests/pipeline/processing-fixture";
import { SummaryWidgetWithSection } from "@/tests/summary/summary-widget-with-section";

vi.mock("next-intl", () => ({
    useLocale: () => "en",
    useExtracted: () => (message: string) => message,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/help/help-button", () => ({ HelpLink: () => null }));
vi.mock("@/components/product-name-provider", () => ({
    useProductName: () => "Chatterbox",
}));
vi.mock("@/components/dashboard/markdown-actions", () => ({
    MarkdownActions: ({ disabled }: { disabled?: boolean }) => (
        <>
            <button type="button" disabled={disabled}>
                Copy Markdown
            </button>
            <button type="button" disabled={disabled}>
                Download Markdown
            </button>
        </>
    ),
}));
vi.mock("@/components/dashboard/recording-language", () => ({
    RecordingLanguage: () => null,
}));
vi.mock("@/components/dashboard/transcript-view", () => ({
    TranscriptView: () => null,
}));
vi.mock("@/components/dashboard/transcript-chapter-bar", () => ({
    TranscriptChapterBar: () => null,
}));
vi.mock("@/components/dashboard/transcribe-in-browser-button", () => ({
    TranscribeInBrowserButton: () => null,
}));
vi.mock("@/components/people/speaker-tags", () => ({
    SpeakerTags: () => null,
    confirmedAttributions: () => ({}),
}));
vi.mock("@/hooks/use-transcript-topics", () => ({
    useTranscriptTopics: () => ({
        topics: [],
        detecting: false,
        detect: vi.fn(),
    }),
}));
vi.mock("@/hooks/use-learn-follow-ups", () => ({
    useLearnFollowUps: () => ({
        held: false,
        correcting: false,
        follow: vi.fn(),
    }),
}));
vi.mock("@/components/tasks/use-recording-tasks", () => ({
    useRecordingTasks: () => ({}),
}));
vi.mock("@/components/tasks/recording-tasks", () => ({
    RecordingTasks: () => null,
}));
vi.mock("@/components/tasks/task-review-dialog", () => ({
    TaskReviewLink: () => null,
}));

let summary: SummaryData;
let requests: ReturnType<typeof vi.fn<typeof fetch>>;
beforeEach(() => {
    vi.clearAllMocks();
    summary = {
        summaryId: "initial-row",
        summary: "Initial summary",
        source: "riffado",
        revision: 0,
        keyPoints: [],
        actionItems: [],
        availableSources: ["riffado"],
        canEditSummary: true,
    };
    requests = vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        if (url.startsWith("/api/settings/profiles"))
            return Response.json({
                profiles: [
                    {
                        id: "profile",
                        name: "Notes",
                        isDefault: true,
                        scope: "personal",
                        isYourDefault: true,
                    },
                    {
                        id: "org-profile",
                        name: "Organization notes",
                        isDefault: true,
                        scope: "organization",
                        isYourDefault: false,
                    },
                ],
            });
        if (url.includes("/remarks"))
            return Response.json({
                remarks: [],
                preview: {
                    available: true,
                    profileName: "Organization notes",
                    provider: "Local provider",
                    model: "local-model",
                },
            });
        if (init?.method === "PUT")
            return Response.json(
                { error: "The summary changed" },
                { status: 409 },
            );
        if (init?.method === "POST")
            return Response.json(
                { error: "The summary changed" },
                { status: 409 },
            );
        return Response.json(summary);
    });
    vi.stubGlobal("fetch", requests);
});
afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

const widget = (kind: "audio" | "mail", refreshKey: number) => (
    <SummaryWidgetWithSection
        itemId="item"
        kind={kind}
        canChange
        contentText="Transcript"
        workflowVisible={false}
        widgetId="summary"
        taskWidgetId="tasks"
        refreshKey={refreshKey}
    />
);

function versionedWidget(kind: "audio" | "mail", version: string) {
    const projection = {
        ...processingFixture({
            itemId: "item",
            kind,
            legacy: false,
            manualOnly: false,
            phases: {},
            profile: null,
            placements: [],
            intents: [],
            outputs: { transcript: true, summary: true, learn: false },
            processAgain: false,
            processAgainReason: null,
            learnFindingsWaiting: 0,
            taskReviewWaiting: 0,
            jobs: { transcription: null, summary: null },
            failures: [],
        }),
        versions: {
            item: version,
            summaries: { riffado: version },
            transcripts: {},
            learn: {},
            speakers: {},
            corrections: {},
            folders: "",
            tasks: "",
            title: "",
        },
    };
    return (
        <ItemDetailProvider
            itemId="item"
            kind={kind}
            enabled={false}
            initialData={projection}
        >
            {widget(kind, 0)}
        </ItemDetailProvider>
    );
}

describe.each([
    "audio",
    "mail",
] as const)("%s real summary hook and widget", (kind) => {
    it.each([
        "remarks",
        "editor",
    ] as const)("keeps the %s draft usable during a pending version refresh", async (draftKind) => {
        const view = render(versionedWidget(kind, "1"));
        const edit = await screen.findByRole<HTMLButtonElement>("button", {
            name: "Edit summary",
        });
        const rerun = screen.getByRole<HTMLButtonElement>("button", {
            name: "Re-summarize",
        });
        const copy = screen.getByRole<HTMLButtonElement>("button", {
            name: "Copy Markdown",
        });
        const download = screen.getByRole<HTMLButtonElement>("button", {
            name: "Download Markdown",
        });
        const isRemark = draftKind === "remarks";
        fireEvent.click(
            isRemark
                ? screen.getByRole("button", { name: "Summary remarks" })
                : edit,
        );
        const field = await screen.findByLabelText<HTMLTextAreaElement>(
            isRemark ? "New remark" : /Summary text/,
        );
        const dialog = isRemark ? screen.getByRole("dialog") : null;
        const save = screen.getByRole<HTMLButtonElement>("button", {
            name: isRemark ? "Correct summary" : "Save",
        });
        fireEvent.change(field, { target: { value: "Keep this draft" } });
        expect(save.disabled).toBe(false);

        const pending = Promise.withResolvers<Response>();
        const original = requests.getMockImplementation();
        requests.mockImplementation((url, init) =>
            String(url).includes("/summary?") && !init?.method
                ? pending.promise
                : (original?.(url, init) ??
                  Promise.resolve(new Response(null, { status: 404 }))),
        );
        requests.mockClear();
        view.rerender(versionedWidget(kind, "2"));
        await waitFor(() =>
            expect(
                requests.mock.calls.some(([url]) =>
                    String(url).includes("/summary?"),
                ),
            ).toBe(true),
        );

        expect(field.isConnected).toBe(true);
        expect(field.value).toBe("Keep this draft");
        expect(field.readOnly).toBe(false);
        expect(save.disabled).toBe(false);
        if (dialog) {
            expect(screen.getByRole("dialog")).toBe(dialog);
            for (const action of [edit, rerun, copy, download]) {
                expect(action.isConnected).toBe(true);
                expect(action.disabled).toBe(false);
            }
        }
        await act(async () =>
            pending.resolve(Response.json({ ...summary, revision: 1 })),
        );
        expect(field.isConnected).toBe(true);
        expect(field.value).toBe("Keep this draft");
    });

    it.each([
        "remarks",
        "editor",
    ] as const)("keeps the %s draft across a failed version refresh and recovery", async (draftKind) => {
        const view = render(versionedWidget(kind, "1"));
        const isRemark = draftKind === "remarks";
        fireEvent.click(
            await screen.findByRole("button", {
                name: isRemark ? "Summary remarks" : "Edit summary",
            }),
        );
        const field = await screen.findByLabelText<HTMLTextAreaElement>(
            isRemark ? "New remark" : /Summary text/,
        );
        const dialog = isRemark ? screen.getByRole("dialog") : null;
        const save = screen.getByRole<HTMLButtonElement>("button", {
            name: isRemark ? "Correct summary" : "Save",
        });
        fireEvent.change(field, { target: { value: "Keep this draft" } });
        expect(save.disabled).toBe(false);

        const original = requests.getMockImplementation();
        if (!original) throw new Error("missing fetch fixture");
        requests.mockImplementation((url, init) =>
            String(url).includes("/summary?") && !init?.method
                ? Promise.resolve(new Response(null, { status: 500 }))
                : original(url, init),
        );
        view.rerender(versionedWidget(kind, "2"));
        await screen.findByText("The summary could not be refreshed.");

        expect(field.isConnected).toBe(true);
        expect(field.value).toBe("Keep this draft");
        expect(field.disabled).toBe(false);
        expect(field.readOnly).toBe(!isRemark);
        expect(save.disabled).toBe(true);
        if (dialog) expect(screen.getByRole("dialog")).toBe(dialog);

        requests.mockImplementation(original);
        summary = { ...summary, revision: 1 };
        view.rerender(versionedWidget(kind, "3"));
        await waitFor(() => expect(save.disabled).toBe(false));

        expect(field.isConnected).toBe(true);
        expect(field.value).toBe("Keep this draft");
        expect(field.readOnly).toBe(false);
        if (dialog) expect(screen.getByRole("dialog")).toBe(dialog);
    });

    it.each([
        "profile-unavailable",
        "provider-unavailable",
    ])("keeps remark deletion available with %s", async (reason) => {
        const original = requests.getMockImplementation();
        requests.mockImplementation(async (input, init) => {
            if (String(input).includes("/remarks"))
                return Response.json(
                    init?.method === "DELETE"
                        ? { success: true }
                        : {
                              remarks: [
                                  {
                                      id: "saved-remark",
                                      text: "Keep the deadline.",
                                      authorName: "Jitka Dvořáková",
                                      createdAt: "2026-10-28T10:00:00Z",
                                  },
                              ],
                              preview: { available: false, reason },
                          },
                );
            if (!original) throw new Error("missing fetch fixture");
            return original(input, init);
        });
        render(widget(kind, 0));
        fireEvent.click(
            await screen.findByRole("button", { name: "Summary remarks" }),
        );
        expect(await screen.findByText("Keep the deadline.")).toBeTruthy();
        expect(
            (
                screen.getByRole("button", {
                    name: "Correct summary",
                }) as HTMLButtonElement
            ).disabled,
        ).toBe(true);
        await act(async () =>
            fireEvent.click(
                screen.getByRole("button", { name: "Delete remark" }),
            ),
        );
        expect(screen.queryByText("Keep the deadline.")).toBeNull();
        expect(
            requests.mock.calls.some(([, init]) => init?.method === "DELETE"),
        ).toBe(true);
        expect(
            requests.mock.calls.some(([, init]) => init?.method === "POST"),
        ).toBe(false);
    });
    it("keeps the draft and its initial identity/revision across a background refresh and reports conflict", async () => {
        const view = render(widget(kind, 0));
        fireEvent.click(
            await screen.findByRole("button", { name: "Edit summary" }),
        );
        fireEvent.change(screen.getByLabelText(/Summary text/), {
            target: { value: "My original draft" },
        });
        summary = {
            ...summary,
            summaryId: "recreated-row",
            summary: "Other tab changed it",
            revision: 1,
        };
        await act(async () => view.rerender(widget(kind, 1)));
        await waitFor(() =>
            expect(
                requests.mock.calls.filter(
                    ([url, init]) =>
                        String(url).includes("/summary?") && !init?.method,
                ),
            ).toHaveLength(2),
        );
        await act(async () =>
            fireEvent.click(screen.getByRole("button", { name: "Save" })),
        );
        const put = requests.mock.calls.find(
            ([, init]) => init?.method === "PUT",
        );
        expect(JSON.parse(String(put?.[1]?.body))).toMatchObject({
            summaryId: "initial-row",
            revision: 0,
            summary: "My original draft",
        });
        expect(
            (screen.getByLabelText(/Summary text/) as HTMLTextAreaElement)
                .value,
        ).toBe("My original draft");
        expect(toast.error).toHaveBeenCalledWith(
            "The summary changed. Your draft is kept. Reload before trying again.",
        );
        expect(screen.queryByText("Summary saved")).toBeNull();
    });

    it("keeps the version the user agreed to replace while the confirmation is open", async () => {
        summary.editedAt = "2026-10-28T10:00:00Z";
        const view = render(widget(kind, 0));
        const rerun = await screen.findByRole("button", {
            name: "Re-summarize",
        });
        await waitFor(() =>
            expect((rerun as HTMLButtonElement).disabled).toBe(false),
        );
        fireEvent.click(rerun);
        summary = {
            ...summary,
            summaryId: "new-row",
            revision: 2,
            summary: "Other tab changed it",
        };
        await act(async () => view.rerender(widget(kind, 1)));
        await waitFor(() =>
            expect(screen.getByText("Other tab changed it")).toBeTruthy(),
        );
        await act(async () =>
            fireEvent.click(
                within(screen.getByRole("dialog")).getByRole("button", {
                    name: "Re-summarize",
                }),
            ),
        );
        const post = requests.mock.calls.find(
            ([, init]) => init?.method === "POST",
        );
        expect(JSON.parse(String(post?.[1]?.body))).toMatchObject({
            replaceEdited: true,
            summaryId: "initial-row",
            revision: 0,
        });
        expect(toast.error).toHaveBeenCalled();
    });
});

describe("dashboard transcription panel with the real summary widget and hook", () => {
    it.each([
        { view: undefined, readOnly: false, icons: true },
        { view: "private" as const, readOnly: false, icons: true },
        { view: "org" as const, readOnly: false, icons: true },
        { view: "org" as const, readOnly: true, icons: false },
        { view: "received" as const, readOnly: true, icons: false },
    ])("uses the shared panel view for the summary of a $view item, read-only: $readOnly", async ({
        view,
        readOnly,
        icons,
    }) => {
        render(
            <TranscriptionPanel
                recording={{
                    id: "item",
                    filename: "Meeting.ogg",
                    duration: 1000,
                    filesize: 10,
                    startTime: "2026-10-01T00:00:00Z",
                    deviceSn: "demo-device",
                    view,
                }}
                transcripts={[{ source: "riffado", text: "Transcript" }]}
                isTranscribing={false}
                onTranscribe={vi.fn()}
                shared
                readOnly={readOnly}
            />,
        );
        await screen.findByText("Initial summary");
        expect(
            Boolean(screen.queryByRole("button", { name: "Edit summary" })),
        ).toBe(icons);
        expect(
            Boolean(screen.queryByRole("button", { name: "Summary remarks" })),
        ).toBe(icons);
        const summaryGet = requests.mock.calls.find(([url]) =>
            String(url).includes("/summary?"),
        );
        expect(
            new URL(
                String(summaryGet?.[0]),
                "https://example.test",
            ).searchParams.get("view") ?? "private",
        ).toBe(view === "received" ? "received" : "org");
        if (icons) {
            fireEvent.click(
                screen.getByRole("button", { name: "Summary remarks" }),
            );
            await screen.findByLabelText("New remark");
            const remarksGet = requests.mock.calls.find(([url]) =>
                String(url).includes("/remarks?"),
            );
            expect(String(remarksGet?.[0])).toContain(
                "profileId=org-profile&view=org",
            );
            fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        }
        if (icons && view !== "org") {
            fireEvent.click(screen.getByRole("button", { name: "Plaud" }));
            await waitFor(() =>
                expect(
                    requests.mock.calls.some(([url]) =>
                        String(url).includes("source=plaud"),
                    ),
                ).toBe(true),
            );
            expect(
                screen.queryByRole("button", { name: "Edit summary" }),
            ).toBeNull();
            expect(
                screen.queryByRole("button", { name: "Summary remarks" }),
            ).toBeNull();
        }
    });
});
