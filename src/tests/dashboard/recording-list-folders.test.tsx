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
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogProvider } from "@/components/confirm-dialog";
import { RecordingList } from "@/components/dashboard/recording-list";
import { folderRowLocations } from "@/lib/folders/navigation";
import type { RecordingFolder } from "@/types/folder";
import type { Recording } from "@/types/recording";

const privateRoot: RecordingFolder = {
    id: "private",
    name: "Private",
    parentId: null,
    kind: "private",
    scope: "personal",
    sortOrder: 0,
    version: 0,
};
const organization: RecordingFolder = {
    ...privateRoot,
    id: "org",
    name: "Organization",
    kind: "public",
    scope: "org",
};
const parent: RecordingFolder = {
    ...privateRoot,
    id: "parent",
    name: "Vespari",
    kind: "custom",
    parentId: privateRoot.id,
};
const nested: RecordingFolder = {
    ...parent,
    id: "nested",
    name: "Nerivo",
    parentId: parent.id,
};
const orgChild: RecordingFolder = {
    ...parent,
    id: "org-child",
    name: "Talvori",
    scope: "org",
    parentId: organization.id,
};
const folders = [privateRoot, organization, parent, nested, orgChild];
const recording: Recording = {
    id: "r1",
    filename: "Vespari review",
    duration: 60_000,
    filesize: 1_000,
    startTime: "2026-10-22T10:00:00.000Z",
    deviceSn: "local",
};

function showList(props: Partial<ComponentProps<typeof RecordingList>> = {}) {
    return render(
        <ConfirmDialogProvider>
            <RecordingList
                recordings={[recording]}
                currentRecording={null}
                pendingUploads={[]}
                inFlightActions={new Map()}
                onSelect={vi.fn()}
                onDelete={vi.fn()}
                initialDateTimeFormat="relative"
                initialSortOrder="newest"
                initialChunkSize={50}
                folders={folders}
                {...props}
            />
        </ConfirmDialogProvider>,
    );
}

function row() {
    return screen.getByRole("button", { name: /Vespari review/ });
}

beforeEach(() => {
    vi.stubGlobal(
        "IntersectionObserver",
        class {
            observe() {}
            disconnect() {}
        },
    );
    vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
            Response.json({
                hits: [],
                complete: true,
                continueBefore: null,
            }),
        ),
    );
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe("recording row folder metadata", () => {
    it("shows the first assignment in Recent using Organization colour", () => {
        showList({
            assignments: [
                { recordingId: recording.id, folderId: orgChild.id },
                { recordingId: recording.id, folderId: nested.id },
            ],
        });
        const folder = within(row()).getByText(orgChild.name);
        expect(folder.parentElement?.title).toBe("Organization / Talvori");
        expect(
            folder.parentElement
                ?.querySelector("svg")
                ?.classList.contains("text-organization"),
        ).toBe(true);
        expect(within(row()).queryByText(nested.name)).toBeNull();
        expect(folder.classList.contains("truncate")).toBe(true);
        expect(folder.parentElement?.classList.contains("min-w-0")).toBe(true);
    });

    it("shows only the nested private folder name with a full path tooltip", () => {
        showList({
            assignments: [{ recordingId: recording.id, folderId: nested.id }],
        });
        const folder = within(row()).getByText(nested.name);
        expect(folder.parentElement?.title).toBe("Private / Vespari / Nerivo");
        expect(
            folder.parentElement
                ?.querySelector("svg")
                ?.classList.contains("text-primary"),
        ).toBe(true);
        expect(within(row()).queryByText(parent.name)).toBeNull();
    });

    it("shows only duration and date without an assignment", () => {
        showList();
        const metadata =
            row().querySelector("h3")?.parentElement?.nextElementSibling;
        expect(metadata?.children).toHaveLength(1);
        expect(metadata?.textContent).toContain("1:00");
        expect(metadata?.querySelector("svg")).toBeNull();
    });

    it.each([
        parent,
        organization,
    ])("does not repeat the current folder $id", (folder) => {
        const assignments = [
            { recordingId: recording.id, folderId: folder.id },
        ];
        showList({
            folder,
            assignments,
            rowLocations: folderRowLocations(folders, assignments, folder),
        });
        expect(row().querySelector("svg.lucide-folder")).toBeNull();
        expect(within(row()).queryByText(folder.name)).toBeNull();
    });

    it.each([
        { folder: parent, child: nested, colour: "text-primary" },
        { folder: organization, child: orgChild, colour: "text-organization" },
    ])("keeps the subfolder line once in $folder.id", ({
        folder,
        child,
        colour,
    }) => {
        const assignments = [{ recordingId: recording.id, folderId: child.id }];
        showList({
            folder,
            assignments,
            rowLocations: folderRowLocations(folders, assignments, folder),
        });
        expect(within(row()).getAllByText(child.name)).toHaveLength(1);
        expect(
            row()
                .querySelector("svg.lucide-folder")
                ?.classList.contains(colour),
        ).toBe(true);
        expect(row().querySelector("[title]")).toBeNull();
    });

    it("keeps the mail sender instead of folder or transcript", () => {
        showList({
            recordings: [
                {
                    ...recording,
                    kind: "mail",
                    mail: {
                        from: "Tavira <tavira@example.test>",
                        senderVerified: true,
                        hasAttachments: false,
                        waitingToShare: true,
                        autoGenerated: false,
                    },
                },
            ],
            assignments: [{ recordingId: recording.id, folderId: orgChild.id }],
        });
        expect(
            within(row()).getByText("Tavira <tavira@example.test>"),
        ).toBeTruthy();
        expect(within(row()).queryByText(orgChild.name)).toBeNull();
        expect(
            row()
                .querySelector("svg.lucide-share2")
                ?.classList.contains("text-organization"),
        ).toBe(true);
    });

    it.each([
        "audio",
        "mail",
    ] as const)("keeps a server search snippet for %s and restores the folder or sender on clear", async (kind) => {
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue(
                Response.json({
                    hits: [
                        {
                            id: recording.id,
                            matches: {
                                private: "The Talvori result in context",
                            },
                        },
                    ],
                    complete: true,
                    continueBefore: null,
                }),
            ),
        );
        showList({
            recordings: [
                {
                    ...recording,
                    kind,
                    ...(kind === "mail"
                        ? {
                              mail: {
                                  from: "Tavira",
                                  senderVerified: true,
                                  hasAttachments: false,
                                  waitingToShare: false,
                                  autoGenerated: false,
                              },
                          }
                        : {}),
                },
            ],
            assignments: [{ recordingId: recording.id, folderId: orgChild.id }],
        });
        const search = screen.getByRole("searchbox", {
            name: "Search recordings",
        });
        fireEvent.change(search, { target: { value: "Talvori" } });
        await waitFor(() =>
            expect(
                within(row()).getByText("The Talvori result in context"),
            ).toBeTruthy(),
        );
        expect(within(row()).queryByText(orgChild.name)).toBeNull();
        fireEvent.change(search, { target: { value: "" } });
        expect(
            within(row()).queryByText("The Talvori result in context"),
        ).toBeNull();
        expect(
            within(row()).getByText(kind === "mail" ? "Tavira" : orgChild.name),
        ).toBeTruthy();
    });

    it("uses only Organization assignments in the Organization view", () => {
        showList({
            searchView: "org",
            recordings: [{ ...recording, view: "org" }],
            assignments: [
                { recordingId: recording.id, folderId: nested.id },
                { recordingId: recording.id, folderId: orgChild.id },
            ],
        });
        expect(within(row()).getByText(orgChild.name)).toBeTruthy();
        expect(within(row()).queryByText(nested.name)).toBeNull();
    });
    it("debounces after the two-character floor and follows continuation in the actual views", async () => {
        vi.useFakeTimers();
        const fetch = vi
            .fn()
            .mockResolvedValueOnce(
                Response.json({
                    hits: [{ id: "r1", matches: { org: "Wrong view" } }],
                    complete: false,
                    continueBefore: "next-stamp",
                }),
            )
            .mockResolvedValueOnce(
                Response.json({
                    hits: [
                        { id: "r1", matches: { private: "Private needle" } },
                        { id: "r2", matches: { org: "Organization needle" } },
                        { id: "r3", matches: { received: "Received needle" } },
                        {
                            id: "elsewhere",
                            matches: { private: "Outside the location" },
                        },
                    ],
                    complete: true,
                    continueBefore: null,
                }),
            );
        vi.stubGlobal("fetch", fetch);
        showList({
            folder: organization,
            searchView: "org",
            recordings: [
                recording,
                {
                    ...recording,
                    id: "r2",
                    filename: "Organization item",
                    view: "org",
                },
                {
                    ...recording,
                    id: "r3",
                    filename: "Received item",
                    view: "received",
                },
            ],
        });
        const search = screen.getByRole("searchbox", {
            name: "Search recordings",
        });
        fireEvent.change(search, { target: { value: "V" } });
        expect(
            screen.getByText("Enter at least 2 characters to search content."),
        ).toBeTruthy();
        expect(row()).toBeTruthy();
        await act(async () => vi.advanceTimersByTimeAsync(300));
        expect(fetch).not.toHaveBeenCalled();
        fireEvent.change(search, { target: { value: "needle" } });
        expect(screen.getByText("Searching…")).toBeTruthy();
        await act(async () => vi.advanceTimersByTimeAsync(299));
        expect(fetch).not.toHaveBeenCalled();
        await act(async () => vi.advanceTimersByTimeAsync(1));
        expect(fetch).toHaveBeenCalledTimes(2);
        const [first, second] = fetch.mock.calls.map(
            ([input]) => new URL(String(input), "https://example.test"),
        );
        expect(first?.searchParams.getAll("view")).toEqual([
            "org",
            "private",
            "received",
        ]);
        expect(second?.searchParams.get("before")).toBe("next-stamp");
        for (const snippet of [
            "Private needle",
            "Organization needle",
            "Received needle",
        ])
            expect(screen.getByText(snippet)).toBeTruthy();
        for (const hidden of [
            "Wrong view",
            "Outside the location",
            "Searching…",
        ])
            expect(screen.queryByText(hidden)).toBeNull();
    });

    it("aborts superseded list requests and ignores a late excerpt", async () => {
        vi.useFakeTimers();
        const late = Promise.withResolvers<Response>();
        const fetch = vi
            .fn()
            .mockReturnValueOnce(late.promise)
            .mockResolvedValueOnce(
                Response.json({
                    hits: [
                        { id: "r1", matches: { private: "Current excerpt" } },
                    ],
                    complete: true,
                    continueBefore: null,
                }),
            );
        vi.stubGlobal("fetch", fetch);
        showList();
        const search = screen.getByRole("searchbox", {
            name: "Search recordings",
        });
        fireEvent.change(search, { target: { value: "stale" } });
        await act(async () => vi.advanceTimersByTimeAsync(300));
        const firstSignal = fetch.mock.calls[0]?.[1].signal;
        fireEvent.change(search, { target: { value: "current" } });
        expect(firstSignal.aborted).toBe(true);
        await act(async () => vi.advanceTimersByTimeAsync(300));
        expect(screen.getByText("Current excerpt")).toBeTruthy();
        await act(async () => {
            late.resolve(
                Response.json({
                    hits: [{ id: "r1", matches: { private: "Stale excerpt" } }],
                    complete: false,
                    continueBefore: "stale-stamp",
                }),
            );
        });
        expect(screen.queryByText("Stale excerpt")).toBeNull();
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it.each([
        {
            stopped: "incomplete",
            status: "More results may be available. Refine your search.",
        },
        { stopped: "error", status: "Could not search. Try again." },
    ])("shows the $stopped state and keeps matches already found", async ({
        stopped,
        status,
    }) => {
        vi.useFakeTimers();
        const fetch = vi
            .fn()
            .mockResolvedValueOnce(
                Response.json({
                    hits: [
                        { id: "r1", matches: { private: "Partial excerpt" } },
                    ],
                    complete: false,
                    continueBefore: "next",
                }),
            )
            .mockImplementation(() =>
                Promise.resolve(
                    stopped === "error"
                        ? new Response(null, { status: 500 })
                        : Response.json({
                              hits: [],
                              complete: false,
                              continueBefore: "next",
                          }),
                ),
            );
        vi.stubGlobal("fetch", fetch);
        showList();
        fireEvent.change(
            screen.getByRole("searchbox", { name: "Search recordings" }),
            { target: { value: "excerpt" } },
        );
        await act(async () => vi.advanceTimersByTimeAsync(300));
        expect(screen.getByText(status)).toBeTruthy();
        expect(screen.getByText("Partial excerpt")).toBeTruthy();
    });
});
