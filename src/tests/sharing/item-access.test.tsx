// @vitest-environment jsdom

import {
    act,
    cleanup,
    fireEvent,
    render,
    screen,
    waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ItemHeader } from "@/components/items/item-header";
import {
    ItemAccess,
    ItemAccessProvider,
    type ItemReaders,
} from "@/components/sharing/item-access";
import {
    type ItemFolderAudience,
    type ItemShare,
    requestItemSharingDialog,
    useItemSharingDialogRequests,
} from "@/components/sharing/item-sharing-store";
import { PersonSharingProvider } from "@/components/sharing/person-sharing";
import { RestrictedFolderProvider } from "@/components/sharing/restricted-folder-context";
import type { ClientEvent } from "@/lib/events/types";
import type { RecordingFolder } from "@/types/folder";

const events = vi.hoisted(() => ({
    listeners: new Set<(event: ClientEvent) => void>(),
}));
vi.mock("@/lib/events/client", () => ({
    subscribeEvents: (listener: (event: ClientEvent) => void) => {
        events.listeners.add(listener);
        return () => {
            events.listeners.delete(listener);
        };
    },
}));
vi.mock("next/navigation", () => ({
    useRouter: () => ({ refresh: vi.fn(), replace: vi.fn() }),
    useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/components/recordings/ai-cost-summary", () => ({
    AiCostSummary: () => null,
}));

interface Person {
    userId: string;
    name: string;
    email: string;
}
const person = (userId: string, name: string): Person => ({
    userId,
    name,
    email: `${userId}@example.com`,
});
const viewer = person("viewer", "Lada Cloudfern");
const owner = person("owner", "Robin Fields");
const jitka = person("jitka", "Jitka Dvořáková");
const bea = person("bea", "Bea Moorland");
const cyril = person("cyril", "Cyril Ashgrove");
const zora = person("zora", "Zora Quill");
const ema = person("ema", "Ema Holt");

const locked: RecordingFolder = {
    id: "locked",
    parentId: "org",
    name: "Acme pilot",
    kind: "custom",
    scope: "org",
    sortOrder: 0,
    version: 1,
    restricted: true,
    access: true,
};
const openFolder: RecordingFolder = {
    ...locked,
    id: "open",
    name: "Open project",
    restricted: undefined,
};
const ownFolder: RecordingFolder = {
    ...locked,
    id: "own",
    parentId: "private",
    name: "Notes",
    scope: "personal",
    restricted: undefined,
};

function share(
    { userId, name, email }: Person,
    state: ItemShare["state"],
): ItemShare {
    return {
        id: `share-${userId}`,
        receiverUserId: userId,
        name,
        email,
        state,
        version: 0,
        invitedAt: new Date("2026-11-01T12:00:00Z"),
        respondedAt: null,
    };
}
function folderPath(
    { userId, name, email }: Person,
    state: ItemFolderAudience[number]["state"],
): ItemFolderAudience[number] {
    return {
        folderId: "research",
        folderName: "Research",
        canManage: true,
        receiverUserId: userId,
        name,
        email,
        state,
    };
}
function restrictedReaders(
    readers: Person[],
    overrides: Partial<ItemReaders> = {},
): ItemReaders {
    return {
        ownerUserId: owner.userId,
        restricted: true,
        organization: false,
        curatorsCanRead: true,
        readers,
        ...overrides,
    };
}
function deferred() {
    let resolve!: (response: Response) => void;
    const promise = new Promise<Response>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

const fetchMock = vi.fn<typeof fetch>();
let readers: ItemReaders | (() => Promise<Response>);
let sharing: { shares: ItemShare[]; folderAudience: ItemFolderAudience };

beforeEach(() => {
    events.listeners.clear();
    readers = restrictedReaders([owner, viewer]);
    sharing = { shares: [], folderAudience: [] };
    fetchMock.mockReset().mockImplementation(async (input) => {
        const url = String(input);
        if (url === "/api/items/item/readers")
            return typeof readers === "function"
                ? readers()
                : Response.json(readers);
        if (url === "/api/items/item/shares") return Response.json(sharing);
        if (url.endsWith("/audience"))
            return Response.json({ members: [], role: "member" });
        if (url.endsWith("/access-requests"))
            return Response.json({ requests: [] });
        return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

function mount(
    ui: ReactNode,
    { userId = viewer.userId, personSharing = false } = {},
) {
    return render(
        <RestrictedFolderProvider writable userId={userId}>
            <PersonSharingProvider value={personSharing}>
                {ui}
            </PersonSharingProvider>
        </RestrictedFolderProvider>,
    );
}
function accessSlot(container: HTMLElement) {
    return container.querySelector('[data-slot="item-access"]');
}
function accessLine(container: HTMLElement) {
    return [...(accessSlot(container)?.firstElementChild?.children ?? [])].map(
        (part) => part.textContent,
    );
}
function emit(event: ClientEvent) {
    act(() => {
        for (const listener of [...events.listeners]) listener(event);
    });
}
function SharingDialogListener({
    itemId,
    onOpen,
    enabled = true,
}: {
    itemId: string;
    onOpen: () => void;
    enabled?: boolean;
}) {
    useItemSharingDialogRequests(itemId, onOpen, enabled);
    return null;
}

describe("people the owner shared the item with", () => {
    it("names everyone with active access once, pending people last with a waiting note", async () => {
        sharing = {
            shares: [
                share(jitka, "pending"),
                share(bea, "accepted"),
                share(zora, "declined"),
                share(ema, "removed"),
            ],
            folderAudience: [
                folderPath(cyril, "accepted"),
                folderPath(bea, "accepted"),
            ],
        };
        const { container } = mount(
            <ItemAccess itemId="item" folders={[ownFolder]} isOwner />,
            { userId: owner.userId, personSharing: true },
        );
        await waitFor(() =>
            expect(accessLine(container)).toEqual([
                "Visible to",
                "Bea Moorland, Cyril Ashgrove, and Jitka Dvořáková (waiting)",
            ]),
        );
        const group = accessSlot(container)?.querySelector("button");
        expect(group?.classList.contains("text-person-share")).toBe(true);
        expect(group?.querySelector(".lucide-folder-output")).toBeTruthy();
        expect(screen.getByText("(waiting)").className).toContain(
            "text-muted-foreground",
        );
        expect(
            fetchMock.mock.calls.some(([url]) =>
                String(url).endsWith("/readers"),
            ),
        ).toBe(false);
    });

    it("shows three names and counts the rest", async () => {
        sharing = {
            shares: [jitka, bea, cyril, zora, ema].map((entry) =>
                share(entry, "accepted"),
            ),
            folderAudience: [],
        };
        const { container } = mount(
            <ItemAccess itemId="item" folders={[]} isOwner />,
            { userId: owner.userId, personSharing: true },
        );
        await waitFor(() =>
            expect(accessLine(container)).toEqual([
                "Visible to",
                "Jitka Dvořáková, Bea Moorland, Cyril Ashgrove, and 2 more",
            ]),
        );
        expect(screen.getByText("2 more").className).toContain(
            "decoration-dotted",
        );
        expect(screen.queryByText("Zora Quill")).toBeNull();
    });

    it("asks the item's sharing dialog to open from the people group", async () => {
        sharing = { shares: [share(bea, "accepted")], folderAudience: [] };
        const open = vi.fn();
        const other = vi.fn();
        const disabled = vi.fn();
        const { container } = mount(
            <>
                <SharingDialogListener itemId="item" onOpen={open} />
                <SharingDialogListener itemId="other" onOpen={other} />
                <SharingDialogListener
                    itemId="item"
                    onOpen={disabled}
                    enabled={false}
                />
                <ItemAccess itemId="item" folders={[]} isOwner />
            </>,
            { userId: owner.userId, personSharing: true },
        );
        await waitFor(() =>
            expect(accessLine(container)).toEqual([
                "Visible to",
                "Bea Moorland",
            ]),
        );
        fireEvent.click(screen.getByRole("button", { name: "Bea Moorland" }));
        expect(open).toHaveBeenCalledOnce();
        expect(other).not.toHaveBeenCalled();
        expect(disabled).not.toHaveBeenCalled();
    });

    it("stops answering dialog requests once the listener unmounts", () => {
        const open = vi.fn();
        const { unmount } = mount(
            <SharingDialogListener itemId="item" onOpen={open} />,
        );
        requestItemSharingDialog("item");
        expect(open).toHaveBeenCalledOnce();
        unmount();
        requestItemSharingDialog("item");
        expect(open).toHaveBeenCalledOnce();
    });

    it("shows no people to a viewer who does not own the item", async () => {
        sharing = { shares: [share(bea, "accepted")], folderAudience: [] };
        const { container } = mount(<ItemAccess itemId="item" folders={[]} />, {
            personSharing: true,
        });
        await act(async () => {});
        expect(accessSlot(container)).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("renders nothing for a private unshared item until sharing reaches someone", async () => {
        const { container } = mount(
            <ItemAccess itemId="item" folders={[ownFolder]} isOwner />,
            { userId: owner.userId, personSharing: true },
        );
        await waitFor(() =>
            expect(fetchMock).toHaveBeenCalledWith(
                "/api/items/item/shares",
                expect.anything(),
            ),
        );
        await act(async () => {});
        expect(accessSlot(container)).toBeNull();
        sharing = { shares: [share(bea, "pending")], folderAudience: [] };
        emit({ type: "share" });
        await waitFor(() =>
            expect(accessLine(container)).toEqual([
                "Visible to",
                "Bea Moorland (waiting)",
            ]),
        );
    });

    it("loads nothing without person sharing", async () => {
        const { container } = mount(
            <ItemAccess itemId="item" folders={[ownFolder]} isOwner />,
            { userId: owner.userId },
        );
        await act(async () => {});
        expect(accessSlot(container)).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe("restricted folder readers", () => {
    it("names the readers except the viewer, the owner first and the rest alphabetically, with curators", async () => {
        readers = restrictedReaders([zora, viewer, jitka, owner, cyril, bea]);
        const { container } = mount(
            <ItemAccess itemId="item" folders={[locked]} />,
        );
        await screen.findByText(owner.name);
        expect(accessLine(container)).toEqual([
            "Visible to",
            "Robin Fields, Bea Moorland, Cyril Ashgrove, 2 more, and curators",
        ]);
        expect(screen.queryByText(viewer.name)).toBeNull();
        expect(screen.queryByText(zora.name)).toBeNull();
        const group = accessSlot(container)?.querySelector("button");
        expect(group?.classList.contains("text-restricted")).toBe(true);
        expect(group?.querySelector(".lucide-folder-lock")).toBeTruthy();
        expect(accessSlot(container)?.querySelector('[role="img"]')).toBeNull();
        expect(
            screen.getByText(
                "The Organization Almanac does not learn from this item while its folder is restricted. Speaker names are the owner's.",
            ),
        ).toBeTruthy();
    });

    it("leaves curators out when they cannot read the folder", async () => {
        readers = restrictedReaders([owner, viewer], {
            curatorsCanRead: false,
        });
        const { container } = mount(
            <ItemAccess itemId="item" folders={[locked]} />,
        );
        await screen.findByText(owner.name);
        expect(accessLine(container)).toEqual(["Visible to", "Robin Fields"]);
    });

    it("names the other readers to the owner without the Almanac note", async () => {
        readers = restrictedReaders([owner, jitka, bea]);
        const { container } = mount(
            <ItemAccess itemId="item" folders={[locked]} isOwner />,
            { userId: owner.userId },
        );
        await screen.findByText(bea.name);
        expect(accessLine(container)).toEqual([
            "Visible to",
            "Bea Moorland, Jitka Dvořáková, and curators",
        ]);
        expect(
            screen.queryByText(/The Organization Almanac does not learn/),
        ).toBeNull();
    });

    it.each([
        [true, "the folder's audience and curators"],
        [false, "the folder's audience"],
    ] as const)("tells an owner who is the only named reader who sees it when curators can read: %s", async (curatorsCanRead, text) => {
        readers = restrictedReaders([owner], { curatorsCanRead });
        const { container } = mount(
            <ItemAccess
                itemId="item"
                folders={[{ ...locked, access: false }]}
                isOwner
            />,
            { userId: owner.userId },
        );
        await screen.findByText(text);
        expect(accessLine(container)).toEqual(["Visible to", text]);
        expect(screen.queryByText(owner.name)).toBeNull();
        expect(
            screen.queryByText(/The Organization Almanac does not learn/),
        ).toBeNull();
    });

    it("lists a person once when they are both a reader and shared with directly", async () => {
        readers = restrictedReaders([owner, jitka]);
        sharing = {
            shares: [share(jitka, "accepted"), share(bea, "pending")],
            folderAudience: [],
        };
        const { container } = mount(
            <ItemAccess itemId="item" folders={[locked]} isOwner />,
            { userId: owner.userId, personSharing: true },
        );
        await waitFor(() =>
            expect(accessLine(container)).toEqual([
                "Visible to",
                "Jitka Dvořáková and curators",
                "Bea Moorland (waiting)",
            ]),
        );
        expect(screen.getAllByText(jitka.name)).toHaveLength(1);
    });

    it("opens the audience of a single readable restricted folder", async () => {
        readers = restrictedReaders([owner, viewer]);
        const { container } = mount(
            <ItemAccess itemId="item" folders={[locked]} />,
        );
        await screen.findByText(owner.name);
        fireEvent.click(
            accessSlot(container)?.querySelector("button") as Element,
        );
        expect(
            await screen.findByRole("dialog", { name: /Who can see it/ }),
        ).toBeTruthy();
        expect(fetchMock).toHaveBeenCalledWith(
            "/api/folders/locked/audience",
            expect.anything(),
        );
    });

    it.each([
        ["an unreadable folder", [{ ...locked, access: false }]],
        [
            "two restricted folders",
            [locked, { ...locked, id: "second", name: "Second pilot" }],
        ],
        [
            "a folder still restricting",
            [{ ...locked, restricted: undefined, restricting: true as const }],
        ],
    ])("does not offer the audience for %s", async (_case, folders) => {
        readers = restrictedReaders([owner, viewer]);
        const { container } = mount(
            <ItemAccess itemId="item" folders={folders} />,
        );
        await screen.findByText(owner.name);
        expect(accessSlot(container)?.querySelector("button")).toBeNull();
    });

    it("keeps a placeholder while a restricted folder's readers load", () => {
        readers = () => new Promise<Response>(() => {});
        const { container } = mount(
            <ItemAccess itemId="item" folders={[locked]} />,
        );
        expect(accessLine(container)).toEqual(["Visible to", ""]);
        expect(
            accessSlot(container)?.querySelector(".animate-pulse"),
        ).toBeTruthy();
        expect(screen.queryByText("Restricting…")).toBeNull();
    });

    it.each([
        "http",
        "network",
    ])("drops the placeholder and names nobody after a %s failure", async (failure) => {
        readers = async () => {
            if (failure === "network") throw new TypeError("Network failure");
            return Response.json({}, { status: 404 });
        };
        const { container } = mount(
            <ItemAccess itemId="item" folders={[locked]} />,
        );
        await waitFor(() => expect(accessSlot(container)).toBeNull());
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it("says Restricting… until the server reports the folder restricted", async () => {
        const pending = deferred();
        readers = () => pending.promise;
        const { container } = mount(
            <ItemAccess
                itemId="item"
                folders={[
                    { ...locked, restricted: undefined, restricting: true },
                ]}
            />,
        );
        expect(accessLine(container)).toEqual(["Visible to", "Restricting…"]);
        await act(async () => {
            pending.resolve(
                Response.json(
                    restrictedReaders([owner, viewer], { restricted: false }),
                ),
            );
        });
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(accessLine(container)).toEqual(["Visible to", "Restricting…"]);
        expect(screen.queryByText(owner.name)).toBeNull();
    });
});

describe("Organization and received items", () => {
    it("shows the whole Organization for an open Organization folder instead of people", async () => {
        sharing = { shares: [share(bea, "accepted")], folderAudience: [] };
        const { container } = mount(
            <ItemAccess itemId="item" folders={[openFolder]} isOwner />,
            { userId: owner.userId, personSharing: true },
        );
        await waitFor(() =>
            expect(fetchMock).toHaveBeenCalledWith(
                "/api/items/item/shares",
                expect.anything(),
            ),
        );
        await act(async () => {});
        expect(accessLine(container)).toEqual([
            "Visible to",
            "the whole Organization",
        ]);
        const group = accessSlot(container)?.children[0]?.children[1];
        expect(group?.classList.contains("text-organization")).toBe(true);
        expect(group?.querySelector(".lucide-users")).toBeTruthy();
        expect(screen.queryByText(bea.name)).toBeNull();
    });

    it.each([
        [
            false,
            ["Visible to", "the whole Organization", "Shared by Robin Fields"],
        ],
        [true, ["Visible to", "the whole Organization"]],
    ])("names the owner on the Organization view only to a colleague (owner=%s)", (isOwner, line) => {
        const { container } = mount(
            <ItemAccess
                itemId="item"
                folders={[]}
                view="org"
                ownerName={owner.name}
                isOwner={isOwner}
            />,
        );
        expect(accessLine(container)).toEqual(line);
    });

    it("shows the whole Organization when the readers say the item is open there", async () => {
        readers = restrictedReaders([owner], {
            organization: true,
            restricted: false,
        });
        const { container } = mount(
            <ItemAccess itemId="item" folders={[locked]} />,
        );
        await waitFor(() =>
            expect(accessLine(container)).toEqual([
                "Visible to",
                "the whole Organization",
            ]),
        );
        expect(
            screen.queryByText(/The Organization Almanac does not learn/),
        ).toBeNull();
    });

    it.each([
        [owner.name, "Shared with you by Robin Fields"],
        [null, "Shared with you by a colleague"],
    ])("says who shared a received item (%s)", (ownerName, text) => {
        const { container } = mount(
            <ItemAccess
                itemId="item"
                folders={[]}
                view="received"
                ownerName={ownerName}
            />,
        );
        expect(accessLine(container)).toEqual([text]);
    });

    it("shows the restricted readers instead of the sender on a received item", async () => {
        const { container } = mount(
            <ItemAccess
                itemId="item"
                folders={[locked]}
                view="received"
                ownerName={owner.name}
            />,
        );
        await screen.findByText(owner.name);
        expect(accessLine(container)).toEqual([
            "Visible to",
            "Robin Fields and curators",
        ]);
    });
});

describe("received item header", () => {
    it.each([
        [true, "border-restricted", "border-person-share"],
        [false, "border-person-share", "border-restricted"],
    ])("follows the restricted placement from the access context (%s)", (restrictedPlacement, band, other) => {
        const { container } = mount(
            <ItemAccessProvider value={{ restrictedPlacement }}>
                <ItemHeader
                    itemId="item"
                    kind="audio"
                    title="Pilot call"
                    metadata={[]}
                    view="received"
                    isOwn={false}
                    ownerName={owner.name}
                />
            </ItemAccessProvider>,
        );
        const header = container.querySelector("header");
        expect(header?.classList.contains(band)).toBe(true);
        expect(
            header?.classList.contains(
                restrictedPlacement ? "bg-restricted/5" : "bg-person-share/5",
            ),
        ).toBe(true);
        expect(header?.className).not.toContain(other);
        expect(screen.queryByText(/Shared with you by/)).toBeNull();
    });
});
