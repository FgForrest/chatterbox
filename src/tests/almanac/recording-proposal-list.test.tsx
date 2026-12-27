// @vitest-environment jsdom

import {
    cleanup,
    fireEvent,
    render,
    screen,
    waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { refresh, toast } = vi.hoisted(() => ({
    refresh: vi.fn(),
    toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("sonner", () => ({ toast }));

import { RecordingProposalList } from "@/components/almanac/recording-proposal-list";
import type {
    FolderChangeView,
    ItemChangeView,
    OrganizationFilingView,
    SpeakerChangeView,
} from "@/lib/recordings/change-proposals";

type Change = Partial<Omit<ItemChangeView, "recording">> & {
    recording?: Partial<ItemChangeView["recording"]>;
};

function list(...changes: Change[]) {
    return (
        <RecordingProposalList
            proposals={[
                {
                    id: "proposal",
                    title: "Tidy the week",
                    clientId: null,
                    createdAt: "2026-12-26T10:00:00.000Z",
                    openChanges: changes.length,
                    changes: changes.map(({ recording, ...change }, index) => ({
                        index,
                        op: "file",
                        from: null,
                        folder: {
                            id: "clients",
                            path: ["Clients"],
                            isNew: false,
                            exported: false,
                        },
                        newTitle: null,
                        startsProcessing: false,
                        reason: null,
                        state: "open",
                        staleReason: null,
                        decidedAt: null,
                        decidedVia: null,
                        ...change,
                        recording: {
                            id: `rec-${index}`,
                            title: `Meeting ${index}`,
                            titledByPerson: false,
                            inOrganization: false,
                            sharedWithPeople: false,
                            recordedAt: "2026-12-20T10:00:00.000Z",
                            durationMs: 61_000,
                            ...recording,
                        },
                    })),
                },
            ]}
        />
    );
}
const show = (...changes: Change[]) => render(list(...changes));

const rename = (recording: Change["recording"] = {}): Change => ({
    op: "rename",
    folder: null,
    newTitle: "Offer",
    recording,
});
const ticked = () =>
    (screen.getAllByRole("checkbox") as HTMLInputElement[]).map(
        (box) => box.checked,
    );

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

describe("recordings an agent proposes to order", () => {
    it("says when a decision came through an agent", () => {
        show({
            state: "applied",
            decidedAt: "2026-12-26T11:00:00.000Z",
            decidedVia: "claude",
        });
        expect(screen.getByText(/Through an agent \(claude\)/)).toBeTruthy();
    });

    it("groups by the folder and says what applying does", () => {
        show(
            { startsProcessing: true, reason: "A client call" },
            {
                op: "move",
                from: ["Old"],
                folder: {
                    id: null,
                    path: ["Clients", "Acme"],
                    isNew: true,
                    exported: true,
                },
            },
            rename(),
        );
        expect(
            screen
                .getAllByRole("heading", { level: 4 })
                .map((h) => h.textContent),
        ).toEqual(["Into Clients", "Into Clients / Acme", "Rename"]);
        expect(
            screen.getByText("Filing it may start its processing."),
        ).toBeTruthy();
        expect(screen.getByText("Agent's reason: A client call")).toBeTruthy();
        expect(
            screen.getByText(
                "The folder will be created. Recordings in this folder are exported from the app.",
            ),
        ).toBeTruthy();
        expect(screen.getByText(/now in Old/)).toBeTruthy();
        expect(screen.getByLabelText(/Meeting 2.*Offer/)).toBeTruthy();
    });

    it("ticks only what copies nothing out and replaces nobody's title", () => {
        show(
            {},
            {
                folder: {
                    id: "out",
                    path: ["Out"],
                    isNew: false,
                    exported: true,
                },
            },
            { folder: { id: null, path: null, isNew: false, exported: false } },
            rename(),
            rename({ titledByPerson: true }),
            rename({ inOrganization: true }),
            rename({ sharedWithPeople: true }),
        );
        expect(ticked()).toEqual([
            true,
            false,
            false,
            true,
            false,
            false,
            false,
        ]);
        expect(
            screen.getByText(
                "People you share it with will see the new title.",
            ),
        ).toBeTruthy();
        expect(screen.getByText("You wrote the present title.")).toBeTruthy();
        expect(
            screen.getByText("The Organization will see the new title."),
        ).toBeTruthy();
    });

    it("unticks what was shared or exported since, and keeps the rest as chosen", () => {
        const { rerender } = show({}, rename(), {}, {});
        // Renames come last: this is the fourth change.
        fireEvent.click(screen.getAllByRole("checkbox")[2] as HTMLInputElement);
        rerender(
            list(
                {},
                rename({ sharedWithPeople: true }),
                {
                    folder: {
                        id: "clients",
                        path: ["Clients"],
                        isNew: false,
                        exported: true,
                    },
                },
                {},
            ),
        );
        expect(ticked()).toEqual([true, false, false, false]);
    });

    it("tells a screen reader where a change leads and what it does", () => {
        show({ startsProcessing: true });
        const box = screen.getByRole("checkbox");
        const described = (box.getAttribute("aria-describedby") ?? "")
            .split(" ")
            .map((id) => document.getElementById(id)?.textContent)
            .join(" ");
        expect(described).toContain("Into Clients");
        expect(described).toContain("Filing it may start its processing.");
    });

    it("says where a moved recording was", () => {
        show({
            op: "move",
            from: ["Old"],
            state: "applied",
            decidedAt: "2026-12-26T11:00:00.000Z",
        });
        expect(screen.getByText(/from Old/)).toBeTruthy();
        expect(screen.queryByText(/now in Old/)).toBeNull();
    });

    it("applies what is ticked and shows what became of it", async () => {
        const fetchMock = vi.fn(async () =>
            Response.json({
                decided: [
                    {
                        index: 0,
                        outcome: {
                            state: "applied",
                            at: "2026-12-26T11:00:00.000Z",
                        },
                    },
                    {
                        index: 1,
                        outcome: {
                            state: "stale",
                            reason: "changed",
                            at: "2026-12-26T11:00:00.000Z",
                        },
                    },
                ],
            }),
        );
        vi.stubGlobal("fetch", fetchMock);
        show({}, rename(), rename({ titledByPerson: true }));
        fireEvent.click(
            screen.getByRole("button", { name: "Apply selected (2)" }),
        );
        await waitFor(() => expect(ticked()).toEqual([false]));
        expect(fetchMock).toHaveBeenCalledWith(
            "/api/recordings/change-proposals/proposal",
            expect.objectContaining({
                body: JSON.stringify({ decision: "apply", changes: [0, 1] }),
            }),
        );
        expect(screen.getByText(/^Applied,/)).toBeTruthy();
        expect(
            screen.getByText(
                "Not applied: the recording was moved or renamed since the proposal.",
            ),
        ).toBeTruthy();
        expect(toast.warning).toHaveBeenCalled();
        expect(refresh).toHaveBeenCalled();
    });

    it("says when a decision failed, and reads the page again", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response("", { status: 500 })),
        );
        show({});
        fireEvent.click(
            screen.getByRole("button", { name: "Decline selected (1)" }),
        );
        await waitFor(() => expect(toast.error).toHaveBeenCalled());
        expect(refresh).toHaveBeenCalled();
    });

    it("offers nothing to decide about what is decided", () => {
        show({
            state: "stale",
            staleReason: "gone",
            decidedAt: "2026-12-26T11:00:00.000Z",
            recording: { title: null, recordedAt: null, durationMs: null },
        });
        expect(screen.queryByRole("checkbox")).toBeNull();
        expect(screen.queryByRole("button")).toBeNull();
        expect(screen.queryByRole("link")).toBeNull();
        expect(screen.getByText("A deleted recording")).toBeTruthy();
    });
});

describe("private folders an agent proposes to arrange", () => {
    const folderChange = (
        index: number,
        {
            subject,
            ...change
        }: Partial<Omit<FolderChangeView, "subject">> & {
            op: FolderChangeView["op"];
            subject?: Partial<FolderChangeView["subject"]>;
        },
    ): FolderChangeView => ({
        index,
        reason: null,
        state: "open",
        staleReason: null,
        decidedAt: null,
        decidedVia: null,
        folder: null,
        newName: null,
        startsExport: false,
        endsExport: false,
        ...change,
        subject: {
            id: `folder-${index}`,
            name: "Acme",
            path: ["Clients", "Acme"],
            sharedWithPeople: false,
            exported: false,
            inUse: false,
            ...subject,
        },
    });
    const into = (path: string[]) => ({
        id: "target",
        path,
        isNew: false,
        exported: false,
    });
    function showFolders(...changes: FolderChangeView[]) {
        render(
            <RecordingProposalList
                proposals={[
                    {
                        id: "proposal",
                        title: "Tidy the folders",
                        clientId: null,
                        createdAt: "2026-12-26T10:00:00.000Z",
                        openChanges: changes.length,
                        changes,
                    },
                ]}
            />,
        );
    }

    it("selects renaming and moving, never deleting or what others or an export would see", () => {
        showFolders(
            folderChange(0, { op: "rename_folder", newName: "Acme Ltd." }),
            folderChange(1, { op: "move_folder", folder: into([]) }),
            folderChange(2, { op: "delete_folder" }),
            folderChange(3, {
                op: "rename_folder",
                newName: "Acme Inc.",
                subject: { sharedWithPeople: true },
            }),
            folderChange(4, {
                op: "move_folder",
                folder: into(["Archive"]),
                startsExport: true,
            }),
        );
        expect(ticked()).toEqual([true, true, false, false, false]);
        for (const text of [
            "Acme Ltd.",
            /Move to the top of your private folders, now in Clients/,
            /Move into Archive/,
            /Its e-mail address stops working for good/,
            /People you share it with may see the new name/,
            /copied out of the app/,
        ]) {
            expect(screen.getByText(text)).toBeTruthy();
        }
    });

    it("says that a folder is gone, and nothing else about it", () => {
        showFolders(
            folderChange(0, { op: "delete_folder", subject: { path: null } }),
        );
        expect(screen.getByText("The folder no longer exists.")).toBeTruthy();
        expect(screen.queryByText(/The folder is empty/)).toBeNull();
        expect(ticked()).toEqual([false]);
    });

    it("keeps a deletion open that others come before", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () =>
                Response.json(
                    {
                        error: "The folder is not empty yet",
                        code: "CONFLICT",
                        details: { retryable: true },
                    },
                    { status: 409 },
                ),
            ),
        );
        showFolders(
            folderChange(0, {
                op: "delete_folder",
                subject: { inUse: true },
            }),
        );
        fireEvent.click(screen.getByRole("checkbox"));
        fireEvent.click(screen.getByRole("button", { name: /Apply selected/ }));
        await waitFor(() =>
            expect(toast.warning).toHaveBeenCalledWith(
                expect.stringMatching(/1 change still waits/),
            ),
        );
        expect(toast.error).not.toHaveBeenCalled();
        expect(screen.getByRole("checkbox")).toBeTruthy();
    });

    it("says what became of a change under the folder's old name", () => {
        showFolders(
            folderChange(0, {
                op: "delete_folder",
                state: "stale",
                staleReason: "not_empty",
            }),
            folderChange(1, {
                op: "rename_folder",
                newName: "Acme Ltd.",
                state: "applied",
                decidedAt: "2026-12-26T11:00:00.000Z",
            }),
        );
        expect(
            screen.getByText(/something was in the folder or used it/),
        ).toBeTruthy();
        expect(screen.getByText("Rename the folder to Acme Ltd.")).toBeTruthy();
        expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    });
});

describe("speakers an agent proposes to name", () => {
    const named = (
        index: number,
        {
            recording,
            ...change
        }: Partial<Omit<SpeakerChangeView, "recording">> & {
            recording?: Partial<SpeakerChangeView["recording"]>;
        } = {},
    ): SpeakerChangeView => ({
        index,
        op: "name_speaker",
        reason: null,
        state: "open",
        staleReason: null,
        decidedAt: null,
        decidedVia: null,
        folder: null,
        speaker: { label: "speaker_0", name: null, markedUnknown: false },
        person: { name: "Jitka Dvořáková", isNew: false },
        quote: { text: "Tady Jitka", label: "speaker_1", startMs: 65_000 },
        waitsToBeShared: false,
        ...change,
        recording: {
            id: "rec",
            title: "Offer",
            titledByPerson: false,
            inOrganization: false,
            sharedWithPeople: false,
            recordedAt: "2026-12-20T10:00:00.000Z",
            durationMs: 61_000,
            ...recording,
        },
    });
    function showSpeakers(...changes: SpeakerChangeView[]) {
        render(
            <RecordingProposalList
                proposals={[
                    {
                        id: "proposal",
                        title: "Name the speakers",
                        clientId: null,
                        createdAt: "2026-12-26T10:00:00.000Z",
                        openChanges: changes.length,
                        changes,
                    },
                ]}
            />,
        );
    }

    it("shows the words a name rests on and plays them", () => {
        showSpeakers(named(0));
        expect(
            screen.getByRole("heading", { level: 4, name: "Who is speaking" }),
        ).toBeTruthy();
        expect(screen.getByLabelText(/Speaker 0.*Jitka/)).toBeTruthy();
        expect(screen.getByText("Tady Jitka")).toBeTruthy();
        expect(
            screen
                .getByRole("link", { name: /play from/ })
                .getAttribute("href"),
        ).toContain("playFrom=65000");
        expect(ticked()).toEqual([true]);
    });

    it("ticks no name that replaces an answer, that others see or that may share", () => {
        showSpeakers(
            named(0, {
                speaker: {
                    label: "speaker_0",
                    name: "Petr Malý",
                    markedUnknown: false,
                },
            }),
            named(1, {
                speaker: {
                    label: "speaker_0",
                    name: null,
                    markedUnknown: true,
                },
            }),
            named(2, {
                recording: { inOrganization: true },
                person: { name: "Jitka Dvořáková", isNew: true },
            }),
            named(3, { recording: { sharedWithPeople: true } }),
            named(4, { waitsToBeShared: true }),
            named(5, { person: { name: null, isNew: false } }),
        );
        expect(ticked()).toEqual(Array(6).fill(false));
        for (const text of [
            /already confirmed Petr Malý/,
            /nobody knows them/,
            /added to the Organization's Almanac/,
            /People you share it with will see the name/,
            /may let everyone there open it/,
            /no longer in the Almanac/,
        ]) {
            expect(screen.getByText(text)).toBeTruthy();
        }
    });

    it("says why a name was not applied", () => {
        showSpeakers(
            named(0, {
                state: "stale",
                staleReason: "gone",
                person: { name: null, isNew: false },
                quote: null,
            }),
        );
        expect(
            screen.getByText(
                "Not applied: the recording, its transcript or the person was deleted.",
            ),
        ).toBeTruthy();
        expect(screen.queryByRole("checkbox")).toBeNull();
    });
});

describe("recordings an agent proposes to share with the Organization", () => {
    const filing = (change: Partial<OrganizationFilingView> = {}): Change =>
        ({
            op: "file_in_organization",
            folder: {
                id: "team",
                path: ["Team"],
                isNew: false,
                exported: false,
            },
            gains: "everyone",
            members: [],
            restricted: false,
            startsProcessing: false,
            problems: [],
            deletedInTime: false,
            waitsToBeShared: false,
            ...change,
        }) as unknown as Change;

    it("puts them last, unticked, and says who will open them", () => {
        show(
            filing({ deletedInTime: true }),
            filing({
                folder: {
                    id: "board",
                    path: ["Board"],
                    isNew: false,
                    exported: false,
                },
                gains: "members",
                restricted: true,
                startsProcessing: true,
                members: ["Jitka Dvořáková", "Petr Malý"],
            }),
            filing({ gains: "nobody_new", from: ["Old"] }),
            {},
            rename(),
        );
        expect(
            screen
                .getAllByRole("heading", { level: 4 })
                .map((h) => h.textContent),
        ).toEqual([
            "Into Clients",
            "Rename",
            "Into the Organization: Team",
            "Into the Organization: Board",
        ]);
        expect(ticked()).toEqual([true, true, false, false, false]);
        for (const text of [
            "Everyone in the Organization will be able to open it.",
            "Jitka Dvořáková, Petr Malý and the Organization's curators will be able to open it.",
            "Everyone in the Organization can open it already.",
            /stay there even if you take the recording out later.*retention rules/,
            /now in Old/,
            /open it at once.*added to the folder later/,
            /may start its processing/,
            /If the folder has it processed first/,
        ]) {
            expect(screen.getByText(text)).toBeTruthy();
        }
    });

    it("says what it waits for, before and after it is applied", () => {
        show(
            filing({
                problems: [
                    {
                        kind: "unresolved_speakers",
                        source: "riffado",
                        labels: ["speaker_0"],
                    },
                ],
            }),
            filing({ state: "applied", gains: null, waitsToBeShared: true }),
            filing({ state: "stale", staleReason: "changed", gains: null }),
            filing({ gains: null }),
            filing({ problems: null }),
        );
        for (const text of [
            /It cannot be shared yet\. 1 speaker is/,
            /It waits to be shared until/,
            /other people can open the folder than when/,
            /It cannot be filed there now/,
            /shared only once its speakers are named/,
        ]) {
            expect(screen.getByText(text)).toBeTruthy();
        }
    });
});
