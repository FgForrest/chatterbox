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
import type * as NextIntl from "next-intl";
import { toast } from "sonner";
import type { TranslationValues } from "use-intl/core";
import { IntlProvider, useTranslations } from "use-intl/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import CareLoading from "@/app/(app)/almanac/care/loading";
import CarePage from "@/app/(app)/almanac/care/page";
import { AlmanacTabs } from "@/components/almanac/almanac-tabs";
import { CareQueue } from "@/components/almanac/care-queue";
import { ChangeProposalList } from "@/components/almanac/change-proposal-list";
import { EntityActions } from "@/components/almanac/entity-actions";
import { mergeLikelihoods } from "@/components/almanac/merge-likelihoods";
import { MergeTargetPicker } from "@/components/almanac/merge-target-picker";
import { ConfirmDialogProvider } from "@/components/confirm-dialog";
import { announceLearnReviewsChanged } from "@/components/learn/review-events";
import { PersonActions } from "@/components/people/person-actions";
import { userCuratesOrganizationNow } from "@/lib/authz/curator";
import { messagesForLocale } from "@/lib/i18n/messages";
import type {
    ChangeView,
    ProposalView,
} from "@/lib/knowledge/change-proposals";
import type { DuplicateComparison } from "@/lib/knowledge/duplicate-comparison";
import {
    type DuplicateCandidate,
    listDuplicateCandidates,
} from "@/lib/knowledge/duplicates";
import {
    type ChangedFact,
    organizationChangedFacts,
} from "@/lib/knowledge/evidence-review";
import {
    listVocabularyProposals,
    vocabularyVisibleTo,
} from "@/lib/knowledge/vocabulary";

vi.mock("next-intl", async (importOriginal) => {
    const original = await importOriginal<typeof NextIntl>();
    return {
        ...original,
        useExtracted: () => {
            const translate = useTranslations();
            const ids = new Map(
                Object.entries(messagesForLocale("en")).map(([id, source]) => [
                    source,
                    id,
                ]),
            );
            return (
                message: string | { id: string; message: string },
                values?: TranslationValues,
            ) =>
                translate(
                    typeof message === "string"
                        ? (ids.get(message) ?? message)
                        : message.id,
                    values,
                );
        },
    };
});

vi.mock("next/navigation", () => ({
    usePathname: () => "/almanac/care",
    useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
    notFound: () => {
        throw new Error("Not found");
    },
}));
vi.mock("@/lib/auth-server", () => ({
    requireAuth: async () => ({ user: { id: "curator" } }),
}));
vi.mock("@/lib/authz/curator", () => ({
    userCuratesOrganizationNow: vi.fn(async () => true),
}));
vi.mock("@/lib/knowledge/care-access", () => ({
    canOpenCare: (actorId: string) => userCuratesOrganizationNow(actorId),
}));
vi.mock("next-intl/server", () => ({
    getExtracted: async () => (message: string) => message,
}));
vi.mock("@/lib/knowledge/duplicates", () => ({
    listDuplicateCandidates: vi.fn(async () => ({
        candidates: [],
        nextCursor: null,
        limited: false,
    })),
}));
vi.mock("@/lib/knowledge/change-proposals", () => ({
    listChangeProposals: vi.fn(async () => []),
}));
vi.mock("@/lib/knowledge/rejected-things", () => ({
    listRejectedThings: vi.fn(async () => []),
}));
vi.mock("@/lib/knowledge/vocabulary", () => ({
    listVocabularyProposals: vi.fn(async () => []),
    vocabularyVisibleTo: vi.fn(async () => ({
        entityTypes: [],
        relationTypes: [],
    })),
}));
vi.mock("@/lib/knowledge/vocabulary-labels-server", () => ({
    getVocabularyLabels: vi.fn(async () => ({
        entityType: (key: string, label?: string) => label ?? key,
        relation: (key: string, label?: string) => label ?? key,
    })),
}));
vi.mock("@/lib/knowledge/evidence-review", () => ({
    organizationChangedFacts: vi.fn(async () => ({ facts: [], more: 0 })),
}));
vi.mock("@/components/learn/review-events", () => ({
    announceLearnReviewsChanged: vi.fn(),
    usePendingReviews: () => 0,
}));
vi.mock("sonner", () => ({
    toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
} as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => {};

const changedFact: ChangedFact = {
    evidenceId: "ev-1",
    revision: 1,
    subject: { kind: "person", id: "p1", text: "Jana Malá" },
    relation: { key: "o_guides", label: "guides" },
    object: { kind: "literal", text: "the pilot" },
    scope: "org",
    recording: {
        id: "rec-1",
        title: "Weekly",
        recordedAt: "2026-12-20T10:00:00.000Z",
        audioAvailable: true,
        view: "org",
    },
    startMs: 12_000,
    change: "words",
    speaker: null,
    before: "Jana guides the pilot",
    now: "Jana likes the pilot",
    keepable: true,
};

const candidate: DuplicateCandidate = {
    key: "person:left:right",
    score: 0.84,
    confidence: "high",
    for: ["nickname"],
    against: ["different_emails"],
    survivorId: "left",
    left: {
        id: "left",
        kind: "person",
        name: "Ondřej Kalous",
        typeKey: "person",
        primaryEmail: "ondrej@kestrel.example",
        emails: [],
        aliases: ["OK"],
        heardAs: [],
        evidenceCount: 8,
    },
    right: {
        id: "right",
        kind: "person",
        name: "Ondra Kalous",
        typeKey: "person",
        primaryEmail: null,
        emails: [],
        aliases: [],
        heardAs: ["Kalus"],
        evidenceCount: 2,
    },
};
const comparison: DuplicateComparison = {
    kind: "person",
    survivorId: "left",
    version: "a".repeat(64),
    itemsLimited: false,
    relationLabels: { o_position: "Position" },
    clashes: [
        { relationKey: "o_position", factIds: ["fact-left", "fact-right"] },
    ],
    left: {
        ...candidate.left,
        facts: [
            {
                id: "fact-left",
                relationKey: "o_position",
                text: "Coordinator",
                direction: "subject",
            },
        ],
        appearances: [{ itemId: "shared", title: "Planning session" }],
        tasks: [{ id: "task-1", itemId: "shared", text: "Send notes" }],
    },
    right: {
        ...candidate.right,
        facts: [
            {
                id: "fact-right",
                relationKey: "o_position",
                text: "Lead",
                direction: "subject",
            },
        ],
        appearances: [],
        tasks: [],
    },
};
const initial = { candidates: [candidate], nextCursor: null, limited: false };

function respond({ rejectDismiss = false, staleMerge = false } = {}) {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/compare")) {
            if (init?.method === "POST")
                return staleMerge
                    ? Response.json(
                          {
                              error: "These records changed. Compare them again.",
                              code: "CONFLICT",
                              details: { reason: "stale_comparison" },
                          },
                          { status: 409 },
                      )
                    : Response.json({ survivorId: "left" });
            return Response.json(comparison);
        }
        if (init?.method === "POST")
            return rejectDismiss
                ? Response.json({ error: "Try again" }, { status: 503 })
                : Response.json({ dismissed: true });
        return Response.json(initial);
    });
    vi.stubGlobal("fetch", fetch);
    return fetch;
}
afterEach(async () => {
    cleanup();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    sessionStorage.clear();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

describe("Almanac curator care", () => {
    it("only shows Care to curators and marks it active, with no count yet", () => {
        render(<AlmanacTabs canCurate={false} />);
        expect(
            screen.queryByRole("link", { name: "Organization care" }),
        ).toBeNull();
        cleanup();
        render(<AlmanacTabs canCurate />);
        expect(
            screen
                .getByRole("link", { name: "Organization care" })
                .getAttribute("aria-current"),
        ).toBe("page");
    });
    it("refuses a member opening the page directly", async () => {
        vi.mocked(userCuratesOrganizationNow).mockResolvedValueOnce(false);
        await expect(
            CarePage({ searchParams: Promise.resolve({}) }),
        ).rejects.toThrow("Not found");
    });
    it("shows paired records, evidence and amber contrary signals, then remembers Not the same", async () => {
        const fetch = respond();
        render(<CareQueue initial={initial} sessionKey="curator" />);
        expect(screen.getByText("Ondřej Kalous")).toBeTruthy();
        expect(
            screen.getByText("Known given-name nickname, same surname"),
        ).toBeTruthy();
        expect(
            screen.getByText("Different emails at different domains").className,
        ).toContain("amber");
        fireEvent.click(screen.getByRole("button", { name: "Not the same" }));
        await waitFor(() =>
            expect(fetch).toHaveBeenCalledWith(
                "/api/knowledge/duplicates",
                expect.objectContaining({
                    method: "POST",
                    body: JSON.stringify({
                        kind: "person",
                        left: "left",
                        right: "right",
                    }),
                }),
            ),
        );
        expect(screen.queryByText("Ondřej Kalous")).toBeNull();
        expect(screen.getByText("All done here.")).toBeTruthy();
    });
    it("restores a card when a dismissal fails", async () => {
        respond({ rejectDismiss: true });
        render(<CareQueue initial={initial} sessionKey="curator" />);
        fireEvent.click(screen.getByRole("button", { name: "Not the same" }));
        await screen.findByText("Ondřej Kalous");
    });
    it("Later lasts for the tab session without persisting a dismissal", async () => {
        const fetch = respond();
        render(<CareQueue initial={initial} sessionKey="curator" />);
        fireEvent.click(screen.getByRole("button", { name: "Later" }));
        expect(fetch).not.toHaveBeenCalled();
        cleanup();
        render(<CareQueue initial={initial} sessionKey="curator" />);
        await waitFor(() =>
            expect(screen.queryByText("Ondřej Kalous")).toBeNull(),
        );
    });
    it("requires a clash choice and sends chosen name and fact to compare-and-join", async () => {
        const fetch = respond();
        render(<CareQueue initial={initial} sessionKey="curator" />);
        fireEvent.click(screen.getByRole("button", { name: "Merge…" }));
        await screen.findByRole("radio", { name: "Lead" });
        expect(
            (
                screen.getByRole("button", {
                    name: "Merge into “Ondřej Kalous”",
                }) as HTMLButtonElement
            ).disabled,
        ).toBe(true);
        expect(screen.getByText("Planning session")).toBeTruthy();
        expect(screen.getByText("Send notes")).toBeTruthy();
        fireEvent.click(screen.getByRole("radio", { name: "Ondra Kalous" }));
        fireEvent.click(screen.getByRole("radio", { name: "Lead" }));
        fireEvent.click(
            screen.getByRole("button", { name: "Merge into “Ondra Kalous”" }),
        );
        await waitFor(() =>
            expect(fetch).toHaveBeenCalledWith(
                "/api/knowledge/duplicates/compare",
                expect.objectContaining({
                    method: "POST",
                    body: JSON.stringify({
                        kind: "person",
                        survivorId: "left",
                        loserId: "right",
                        nameSourceId: "right",
                        factChoices: { o_position: "fact-right" },
                        version: comparison.version,
                    }),
                }),
            ),
        );
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });
    it("removes every pending pair involving either merged record", async () => {
        respond();
        const related: DuplicateCandidate = {
            ...candidate,
            key: "person:left:third",
            right: { ...candidate.right, id: "third", name: "Jitka Dvořáková" },
        };
        render(
            <CareQueue
                initial={{ ...initial, candidates: [candidate, related] }}
                sessionKey="curator"
            />,
        );
        fireEvent.click(screen.getAllByRole("button", { name: "Merge…" })[0]);
        fireEvent.click(await screen.findByRole("radio", { name: "Lead" }));
        fireEvent.click(
            screen.getByRole("button", { name: "Merge into “Ondřej Kalous”" }),
        );
        await waitFor(() =>
            expect(screen.queryByText("Jitka Dvořáková")).toBeNull(),
        );
        expect(screen.getByText("All done here.")).toBeTruthy();
    });
    it("keeps a failed stale merge open and offers a fresh comparison", async () => {
        respond({ staleMerge: true });
        render(<CareQueue initial={initial} sessionKey="curator" />);
        fireEvent.click(screen.getByRole("button", { name: "Merge…" }));
        fireEvent.click(await screen.findByRole("radio", { name: "Lead" }));
        fireEvent.click(
            screen.getByRole("button", { name: "Merge into “Ondřej Kalous”" }),
        );
        expect(await screen.findByRole("alert")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Compare again" }));
        await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
        expect(screen.getByRole("dialog")).toBeTruthy();
    });
    it("shows what waits in the Organization: relations members suggested and facts to check", async () => {
        vi.mocked(listVocabularyProposals).mockResolvedValueOnce([
            { id: "s1", phrase: "mentors", count: 2, status: "open" },
            { id: "s2", phrase: "likes", count: 1, status: "rejected" },
        ]);
        vi.mocked(vocabularyVisibleTo).mockResolvedValueOnce({
            entityTypes: [],
            relationTypes: [
                { key: "o_guides", label: "guides", adoptedAsKey: null },
                { key: "u_old", label: "old", adoptedAsKey: "o_guides" },
            ],
        } as unknown as Awaited<ReturnType<typeof vocabularyVisibleTo>>);
        vi.mocked(organizationChangedFacts).mockResolvedValueOnce({
            facts: [changedFact],
            more: 3,
        });
        const page = await CarePage({ searchParams: Promise.resolve({}) });
        const { rerender } = render(page);
        expect(
            screen.getByRole("heading", { name: "Organization care" }),
        ).toBeTruthy();

        fireEvent.click(
            screen.getByRole("button", { name: /Suggested relations \(1\)/ }),
        );
        expect(screen.getByText('"mentors"')).toBeTruthy();
        expect(screen.getByRole("option", { name: "guides" })).toBeTruthy();
        expect(screen.queryByRole("option", { name: "old" })).toBeNull();

        fireEvent.click(
            screen.getByRole("button", { name: /Facts to check \(4\)/ }),
        );
        expect(screen.getByRole("link", { name: /Weekly/ })).toBeTruthy();

        // The last one decided: the section stays open and says so.
        rerender(await CarePage({ searchParams: Promise.resolve({}) }));
        expect(
            screen.getByRole("button", { name: /Facts to check/ }),
        ).toBeTruthy();
        expect(screen.getByText("All done here.")).toBeTruthy();
        expect(
            screen.queryByRole("button", { name: /Suggested relations/ }),
        ).toBeNull();
    });
    it("asks for no suggestions for an account that opens Care without curating", async () => {
        vi.mocked(userCuratesOrganizationNow)
            .mockResolvedValueOnce(true) // canOpenCare
            .mockResolvedValueOnce(false);
        vi.mocked(listVocabularyProposals).mockClear();
        render(await CarePage({ searchParams: Promise.resolve({}) }));
        expect(listVocabularyProposals).not.toHaveBeenCalled();
        expect(
            screen.queryByRole("button", { name: /Suggested relations/ }),
        ).toBeNull();
    });
    it("loads only people on the server and provides a route loading state", async () => {
        const page = await CarePage({ searchParams: Promise.resolve({}) });
        expect(listDuplicateCandidates).toHaveBeenCalledWith("curator", {
            kind: "person",
        });
        render(page);
        expect(screen.getByText("All done here.")).toBeTruthy();
        cleanup();
        render(await CareLoading());
        expect(screen.getByText("Loading…")).toBeTruthy();
    });
    it("renders loading immediately and requests only the selected kind", async () => {
        const requests: { url: string; signal?: AbortSignal | null }[] = [];
        vi.stubGlobal(
            "fetch",
            vi.fn((url: string, init?: RequestInit) => {
                requests.push({ url, signal: init?.signal });
                return new Promise<Response>(() => {});
            }),
        );
        render(<CareQueue sessionKey="curator" />);
        expect(screen.getByText("Loading…")).toBeTruthy();
        expect(screen.queryByText("All done here.")).toBeNull();
        expect(requests.map(({ url }) => url)).toEqual([
            "/api/knowledge/duplicates?kind=person",
        ]);
        fireEvent.click(screen.getByRole("button", { name: "Things" }));
        expect(requests.map(({ url }) => url)).toEqual([
            "/api/knowledge/duplicates?kind=person",
            "/api/knowledge/duplicates?kind=entity",
        ]);
        expect(requests[0].signal?.aborted).toBe(true);
    });
    it("does not persist an in-flight dismissal when another card is postponed", async () => {
        let finish: (response: Response) => void = () => {};
        vi.stubGlobal(
            "fetch",
            vi.fn(
                () =>
                    new Promise<Response>((resolve) => {
                        finish = resolve;
                    }),
            ),
        );
        const second: DuplicateCandidate = {
            ...candidate,
            key: "person:second:third",
            left: { ...candidate.left, id: "second", name: "Zavi Duspektor" },
            right: { ...candidate.right, id: "third", name: "Zavi Duspektar" },
        };
        const page = { ...initial, candidates: [candidate, second] };
        render(<CareQueue initial={page} sessionKey="curator" />);
        fireEvent.click(
            screen.getAllByRole("button", { name: "Not the same" })[0],
        );
        fireEvent.click(screen.getByRole("button", { name: "Later" }));
        expect(screen.queryByText(candidate.left.name)).toBeNull();
        await act(async () =>
            finish(
                Response.json(
                    { error: "Try again", code: "SERVICE_UNAVAILABLE" },
                    { status: 503 },
                ),
            ),
        );
        expect(screen.getByText(candidate.left.name)).toBeTruthy();
        cleanup();
        render(<CareQueue initial={page} sessionKey="curator" />);
        expect(screen.getByText(candidate.left.name)).toBeTruthy();
        expect(screen.queryByText(second.left.name)).toBeNull();
    });
    it("translates stale comparisons and task headings into Czech", async () => {
        respond({ staleMerge: true });
        render(<CareQueue initial={initial} sessionKey="curator" />, {
            wrapper: ({ children }) => (
                <IntlProvider
                    locale="cs-CZ"
                    messages={messagesForLocale("cs-CZ")}
                >
                    {children}
                </IntlProvider>
            ),
        });
        fireEvent.click(screen.getByRole("button", { name: "Sloučit…" }));
        fireEvent.click(await screen.findByRole("radio", { name: "Lead" }));
        expect(screen.getByText("Otevřené úkoly")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: /Sloučit do/ }));
        expect((await screen.findByRole("alert")).textContent).toContain(
            "Tyto záznamy se změnily. Porovnejte je znovu.",
        );
    });
    it.each([
        "person",
        "entity",
    ] as const)("shows %s merge candidates before slow scores and re-ranks after arrival", async (kind) => {
        let finish: (response: Response) => void = () => {};
        const rows = [
            {
                id: "first",
                displayName: "Nelo Xavitor",
                name: "Nelo Xavitor",
                primaryEmail: null,
                scope: "org",
            },
            {
                id: "strong",
                displayName: "Vemi Ziltor",
                name: "Vemi Ziltor",
                primaryEmail: null,
                scope: "org",
            },
        ];
        vi.stubGlobal(
            "fetch",
            vi.fn((url: string) =>
                url.includes("/duplicates")
                    ? new Promise<Response>((resolve) => {
                          finish = resolve;
                      })
                    : Promise.resolve(
                          Response.json({ people: rows, entities: rows }),
                      ),
            ),
        );
        render(
            kind === "person" ? (
                <PersonActions
                    canCurateOrganization
                    person={{
                        id: "source",
                        displayName: "Zavi Duspektor",
                        primaryEmail: null,
                        scope: "org",
                    }}
                />
            ) : (
                <EntityActions
                    canCurateOrganization
                    entity={{
                        id: "source",
                        name: "Zavi Duspektor",
                        typeKey: "project",
                        description: null,
                        notes: null,
                        scope: "org",
                    }}
                    canManage
                    types={[]}
                />
            ),
        );
        fireEvent.click(screen.getByRole("button", { name: "Merge into…" }));
        await screen.findByRole("option", { name: /Nelo Xavitor/ });
        expect(screen.getAllByRole("option")[0].textContent).toContain(
            "Nelo Xavitor",
        );
        await act(async () =>
            finish(
                Response.json({
                    ...initial,
                    candidates: [
                        {
                            ...candidate,
                            left: { ...candidate.left, id: "source" },
                            right: { ...candidate.right, id: "strong" },
                        },
                    ],
                }),
            ),
        );
        await waitFor(() =>
            expect(screen.getAllByRole("option")[0].textContent).toContain(
                "Vemi Ziltor",
            ),
        );
    });
    it("bounds picker score requests to three seconds and returns the plain list on abort", async () => {
        const controller = new AbortController();
        const timeout = vi
            .spyOn(AbortSignal, "timeout")
            .mockReturnValue(controller.signal);
        vi.stubGlobal(
            "fetch",
            vi.fn(
                (_url: string, init?: RequestInit) =>
                    new Promise<Response>((_resolve, reject) =>
                        init?.signal?.addEventListener("abort", () =>
                            reject(new Error("aborted")),
                        ),
                    ),
            ),
        );
        try {
            const result = mergeLikelihoods("person", "source");
            expect(timeout).toHaveBeenCalledWith(3000);
            controller.abort();
            expect(await result).toBeNull();
        } finally {
            timeout.mockRestore();
        }
    });
    it("uses the request signal when AbortSignal.any is unavailable", async () => {
        const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, "any");
        Object.defineProperty(AbortSignal, "any", {
            configurable: true,
            value: undefined,
        });
        const controller = new AbortController();
        const fetch = vi.fn(
            (_url: string, init?: RequestInit) =>
                new Promise<Response>((_resolve, reject) => {
                    expect(init?.signal).toBe(controller.signal);
                    init?.signal?.addEventListener("abort", () =>
                        reject(new Error("aborted")),
                    );
                }),
        );
        vi.stubGlobal("fetch", fetch);
        try {
            const result = mergeLikelihoods(
                "person",
                "source",
                controller.signal,
            );
            expect(fetch).toHaveBeenCalledOnce();
            controller.abort();
            expect(await result).toBeNull();
        } finally {
            if (descriptor)
                Object.defineProperty(AbortSignal, "any", descriptor);
            else Reflect.deleteProperty(AbortSignal, "any");
        }
    });
    it("shows None in every facts cell when both records have no facts", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () =>
                Response.json({
                    ...comparison,
                    clashes: [],
                    left: { ...comparison.left, facts: [] },
                    right: { ...comparison.right, facts: [] },
                }),
            ),
        );
        render(<CareQueue initial={initial} sessionKey="curator" />);
        fireEvent.click(screen.getByRole("button", { name: "Merge…" }));
        const label = await screen.findByText("Facts");
        const row = label.closest("tr");
        expect(row).toBeTruthy();
        if (row) expect(within(row).getAllByText("None")).toHaveLength(3);
        expect(
            screen.getByText("Record that stays").parentElement?.className,
        ).toContain("gap-1");
    });
    it.each([
        [
            "GET",
            "stale_comparison",
            "Tyto záznamy se změnily. Porovnejte je znovu.",
        ],
        [
            "GET",
            "too_many_forms",
            "Příliš mnoho jmen nebo e-mailů pro jedno porovnání",
        ],
        ["GET", "too_many_facts", "Příliš mnoho faktů pro jedno porovnání"],
        [
            "POST",
            "missing_clash_choice",
            "U každého rozporu vyberte hodnotu, která zůstane",
        ],
        ["POST", "chosen_fact_changed", "Vybraný fakt se změnil"],
        ["POST", "email_conflict", "E-mail patří jiné osobě"],
        ["POST", "type_mismatch", "Sloučit lze pouze věci stejného typu"],
        [
            "POST",
            "incompatible_facts",
            "Fakt by neodpovídal ponechanému typu. Nejprve jej změňte nebo smažte.",
        ],
        ["POST", "name_conflict", "Věc tohoto typu už má toto jméno"],
    ])("translates %s conflict %s into Czech", async (method, reason, translated) => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async (_url: string, init?: RequestInit) =>
                (init?.method ?? "GET") === method
                    ? Response.json(
                          {
                              error: "Untranslated server conflict",
                              code: "CONFLICT",
                              details: { reason },
                          },
                          { status: 409 },
                      )
                    : Response.json(comparison),
            ),
        );
        render(<CareQueue initial={initial} sessionKey="curator" />, {
            wrapper: ({ children }) => (
                <IntlProvider
                    locale="cs-CZ"
                    messages={messagesForLocale("cs-CZ")}
                >
                    {children}
                </IntlProvider>
            ),
        });
        fireEvent.click(screen.getByRole("button", { name: "Sloučit…" }));
        if (method === "POST") {
            fireEvent.click(await screen.findByRole("radio", { name: "Lead" }));
            fireEvent.click(screen.getByRole("button", { name: /Sloučit do/ }));
        }
        expect((await screen.findByRole("alert")).textContent).toContain(
            translated,
        );
    });
    it("groups likely matches before unrelated people", async () => {
        render(
            <MergeTargetPicker
                source={{ id: "source", name: "Ondra Kalous", kind: "person" }}
                value=""
                onChange={vi.fn()}
                candidates={[
                    { id: "unrelated", name: "Zim Teral" },
                    { id: "match", name: "Ondřej Kalous" },
                ]}
            />,
        );
        await waitFor(() =>
            expect(screen.getAllByRole("option")[0].textContent).toContain(
                "Ondřej Kalous",
            ),
        );
        expect(screen.getByText("Likely match")).toBeTruthy();
    });

    it("honors server contrary evidence and dismissals when ranking a curator's merge picker", () => {
        render(
            <MergeTargetPicker
                source={{ id: "source", name: "Ondra Kalous", kind: "person" }}
                value=""
                onChange={vi.fn()}
                candidates={[
                    {
                        id: "dismissed",
                        name: "Ondra Kalous",
                        duplicateScore: 0,
                    },
                    {
                        id: "speakers",
                        name: "Ondra Kalous",
                        duplicateScore: 0.2,
                    },
                    {
                        id: "match",
                        name: "Ondřej Kalous",
                        duplicateScore: 0.84,
                    },
                ]}
            />,
        );
        expect(screen.getAllByRole("option")[0].textContent).toContain(
            "Ondřej Kalous",
        );
        expect(screen.getAllByText("Likely match")).toHaveLength(1);
    });

    it("shows a custom Organization type's readable label", () => {
        const thing: DuplicateCandidate = {
            ...candidate,
            key: "entity:left:right",
            left: {
                ...candidate.left,
                kind: "entity",
                typeKey: "o_internal",
                typeLabel: "Initiative",
            },
            right: {
                ...candidate.right,
                kind: "entity",
                typeKey: "o_internal",
                typeLabel: "Initiative",
            },
        };
        render(
            <CareQueue
                initial={{ ...initial, candidates: [thing] }}
                sessionKey="curator"
            />,
        );
        expect(screen.getAllByText("Initiative")).toHaveLength(2);
        expect(screen.queryByText("o_internal")).toBeNull();
    });

    describe("rejected things", () => {
        const thing = {
            id: "r1",
            name: "Veltrix",
            typeKey: "o_tool",
            typeLabel: "Tool",
            rejectedAt: "2026-12-21T09:00:00.000Z",
            rejectedBy: "Dana Nováková",
        };
        const show = () => {
            render(
                <CareQueue
                    initial={initial}
                    sessionKey="curator"
                    rejected={[thing]}
                />,
            );
            fireEvent.click(
                screen.getByRole("button", { name: /Rejected things/ }),
            );
        };

        it("lists what is rejected and allows one again", async () => {
            const fetch = vi.fn(async () => Response.json({ allowed: true }));
            vi.stubGlobal("fetch", fetch);
            show();
            expect(screen.getByText("Veltrix (Tool)")).toBeTruthy();
            expect(screen.getByText(/Rejected by Dana Nováková/)).toBeTruthy();
            fireEvent.click(
                screen.getByRole("button", { name: "Allow Veltrix again" }),
            );
            expect(
                await screen.findByText("Nothing is rejected."),
            ).toBeTruthy();
            expect(fetch).toHaveBeenCalledWith(
                "/api/knowledge/rejected-things/r1",
                { method: "DELETE" },
            );
        });

        it("keeps one that could not be allowed", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () => new Response(null, { status: 500 })),
            );
            show();
            fireEvent.click(
                screen.getByRole("button", { name: "Allow Veltrix again" }),
            );
            await waitFor(() => expect(toast.error).toHaveBeenCalled());
            expect(screen.getByText("Veltrix (Tool)")).toBeTruthy();
        });
    });

    describe("agent proposals", () => {
        const merge: ChangeView = {
            index: 0,
            op: "merge_relations",
            subjects: [
                {
                    key: "o_works_on",
                    label: "works on",
                    layer: "org",
                    orgFacts: 3,
                },
                {
                    key: "o_busy_with",
                    label: "busy with",
                    layer: "org",
                    orgFacts: 2,
                },
            ],
            into: {
                key: null,
                label: "contributes to",
                layer: "new",
                subjectTypes: [{ key: "person", label: "person" }],
                objectTypes: [{ key: "project", label: "project" }],
                objectKind: "entity",
            },
            reason: "Same meaning",
            state: "open",
            staleReason: null,
            decidedAt: null,
            decidedBy: null,
            decidedVia: null,
        };
        const reject: ChangeView = {
            index: 1,
            op: "reject_relation",
            subjects: [
                {
                    key: "o_likes",
                    label: "likes",
                    layer: "org",
                    orgFacts: 4,
                },
            ],
            reason: "Not useful",
            state: "open",
            staleReason: null,
            decidedAt: null,
            decidedBy: null,
            decidedVia: null,
        };
        const proposal: ProposalView = {
            id: "proposal-1",
            title: "Tidy the relations",
            authorUserId: "curator",
            authorName: "Dana Nováková",
            clientId: "claude",
            createdAt: "2026-12-20T10:00:00.000Z",
            openChanges: 2,
            changes: [merge, reject],
        };
        function decide(outcome: "applied" | "declined") {
            const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
                const body = JSON.parse(String(init?.body)) as {
                    changes: number[];
                };
                return Response.json({
                    decided: body.changes.map((index) => ({
                        index,
                        outcome: {
                            state: outcome,
                            at: "2026-12-21T09:00:00.000Z",
                            by: "curator",
                        },
                    })),
                });
            });
            vi.stubGlobal("fetch", fetch);
            return fetch;
        }
        function renderQueue(proposals: ProposalView[]) {
            render(
                <ConfirmDialogProvider>
                    <CareQueue
                        initial={initial}
                        sessionKey="curator"
                        proposals={proposals}
                    />
                </ConfirmDialogProvider>,
            );
        }

        it("opens on open proposals, selecting nothing that merges or deletes, with the impact of each", () => {
            renderQueue([proposal]);
            expect(
                screen.getByRole("button", { name: /Agent proposals \(2\)/ }),
            ).toBeTruthy();
            expect(screen.getByText("Tidy the relations")).toBeTruthy();
            expect(
                (screen.getAllByRole("checkbox") as HTMLInputElement[]).map(
                    (box) => box.checked,
                ),
            ).toEqual([false, false]);
            expect(screen.getByText(/Only you see this proposal/)).toBeTruthy();
            expect(
                screen.getByText(/Moves 5 facts of the Organization/),
            ).toBeTruthy();
            expect(
                screen.getByText(/Deletes the relation and 4 facts/),
            ).toBeTruthy();
            expect(
                screen.getByText("Agent's reason: Same meaning"),
            ).toBeTruthy();
        });

        it("applies only the selected changes without a confirmation when nothing is deleted", async () => {
            const fetch = decide("applied");
            renderQueue([proposal]);
            fireEvent.click(screen.getAllByRole("checkbox")[0]);
            fireEvent.click(
                screen.getByRole("button", { name: "Apply selected (1)" }),
            );
            await waitFor(() =>
                expect(fetch).toHaveBeenCalledWith(
                    "/api/knowledge/change-proposals/proposal-1",
                    expect.objectContaining({
                        method: "POST",
                        body: JSON.stringify({
                            decision: "apply",
                            changes: [0],
                        }),
                    }),
                ),
            );
            await waitFor(() =>
                expect(screen.getAllByRole("checkbox")).toHaveLength(1),
            );
        });

        it("asks before applying a rejection, which deletes facts", async () => {
            const fetch = decide("applied");
            renderQueue([proposal]);
            fireEvent.click(
                screen.getByRole("button", { name: "Select all (2)" }),
            );
            fireEvent.click(
                screen.getByRole("button", { name: "Apply selected (2)" }),
            );
            const dialog = await screen.findByRole("alertdialog");
            expect(dialog.textContent).toContain("deletes its facts");
            expect(fetch).not.toHaveBeenCalled();
            fireEvent.click(
                within(dialog).getByRole("button", { name: "Apply" }),
            );
            await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
        });

        it("declines without asking", async () => {
            const fetch = decide("declined");
            renderQueue([proposal]);
            fireEvent.click(
                screen.getByRole("button", { name: "Select all (2)" }),
            );
            fireEvent.click(
                screen.getByRole("button", { name: "Decline selected (2)" }),
            );
            await waitFor(() =>
                expect(fetch).toHaveBeenCalledWith(
                    "/api/knowledge/change-proposals/proposal-1",
                    expect.objectContaining({
                        body: JSON.stringify({
                            decision: "decline",
                            changes: [0, 1],
                        }),
                    }),
                ),
            );
            expect(await screen.findAllByText(/^Declined/)).toHaveLength(2);
        });

        it("selects small changes at first, and applies none a newer version stored", async () => {
            const fetch = decide("applied");
            renderQueue([
                {
                    ...proposal,
                    openChanges: 2,
                    changes: [
                        { ...reject, index: 0, op: "keep_relation" },
                        { ...reject, index: 1, op: "unknown", subjects: [] },
                    ],
                },
            ]);
            const boxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
            expect(boxes.map((box) => box.checked)).toEqual([true, false]);
            fireEvent.click(boxes[1]);
            expect(
                screen.getByRole("button", { name: "Decline selected (2)" }),
            ).toBeTruthy();
            fireEvent.click(
                screen.getByRole("button", { name: "Apply selected (1)" }),
            );
            await waitFor(() =>
                expect(fetch).toHaveBeenCalledWith(
                    "/api/knowledge/change-proposals/proposal-1",
                    expect.objectContaining({
                        body: JSON.stringify({
                            decision: "apply",
                            changes: [0],
                        }),
                    }),
                ),
            );
        });

        it("shows decided proposals only as history and starts on duplicates", () => {
            renderQueue([
                {
                    ...proposal,
                    openChanges: 0,
                    changes: [
                        {
                            ...merge,
                            state: "stale",
                            staleReason: "changed",
                            decidedAt: "2026-12-21T09:00:00.000Z",
                        },
                    ],
                },
            ]);
            expect(screen.getByText("Ondřej Kalous")).toBeTruthy();
            fireEvent.click(
                screen.getByRole("button", { name: /Agent proposals/ }),
            );
            expect(screen.queryByRole("checkbox")).toBeNull();
            expect(
                screen.getByText(/what it is about changed since/),
            ).toBeTruthy();
        });

        it("says what merging people moves and marks the fact that stays", async () => {
            const person = (key: string, label: string) => ({
                key,
                label,
                layer: "org" as const,
                orgFacts: 1,
            });
            vi.stubGlobal(
                "fetch",
                vi.fn(async () =>
                    Response.json({
                        facts: [
                            {
                                id: "fact-1",
                                relation: { key: "o_leads", label: "leads" },
                                subject: { kind: "literal", text: "Jan" },
                                object: { kind: "literal", text: "Atlas" },
                                origin: "manual",
                                evidence: [],
                            },
                        ],
                        total: 1,
                    }),
                ),
            );
            renderQueue([
                {
                    ...proposal,
                    openChanges: 1,
                    changes: [
                        {
                            ...reject,
                            index: 0,
                            op: "merge_records",
                            recordKind: "person",
                            subjects: [person("p2", "Honza Dvořák")],
                            into: {
                                key: "p1",
                                label: "Jan Dvořák",
                                layer: "org",
                                subjectTypes: [],
                                objectTypes: [],
                                objectKind: "entity",
                            },
                            label: "Honza Dvořák",
                            kept: [
                                {
                                    factId: "fact-1",
                                    value: "Atlas",
                                    replaced: ["Orion", null],
                                    relation: {
                                        key: "o_leads",
                                        label: "leads",
                                    },
                                },
                            ],
                        },
                    ],
                },
            ]);
            expect(
                screen.getByText(/access to tasks assigned directly/),
            ).toBeTruthy();
            expect(
                screen.getByText("It will be called Honza Dvořák."),
            ).toBeTruthy();
            expect(
                screen.getByText(
                    "leads: Atlas stays; kept as earlier: Orion, a value you cannot open.",
                ),
            ).toBeTruthy();
            fireEvent.click(
                screen.getByRole("button", {
                    name: "Show the facts of Honza Dvořák",
                }),
            );
            expect(await screen.findByText("stays")).toBeTruthy();
            expect(fetch).toHaveBeenCalledWith(
                "/api/knowledge/change-proposals/proposal-1/facts?record=p2",
                expect.anything(),
            );
        });

        it("shows what an update would write and what it replaces", () => {
            renderQueue([
                {
                    ...proposal,
                    openChanges: 1,
                    changes: [
                        {
                            ...reject,
                            index: 0,
                            op: "update_record",
                            recordKind: "entity",
                            subjects: [
                                {
                                    key: "e1",
                                    label: "Atlsa",
                                    layer: "org",
                                    orgFacts: 0,
                                    type: { key: "o_tool", label: "Tool" },
                                },
                            ],
                            update: {
                                name: { from: "Atlsa", to: "Atlas" },
                                description: { from: "A map", to: null },
                            },
                        },
                    ],
                },
            ]);
            expect(screen.getByText("Atlsa (Tool)")).toBeTruthy();
            expect(screen.getByText("New name: Atlas")).toBeTruthy();
            expect(
                screen.getByText("The description is removed."),
            ).toBeTruthy();
            expect(screen.getByText("Description now: A map")).toBeTruthy();
        });

        it("says what rejecting a thing deletes, and asks before it does", async () => {
            const fetch = decide("applied");
            renderQueue([
                {
                    ...proposal,
                    openChanges: 1,
                    changes: [
                        {
                            ...reject,
                            index: 0,
                            op: "reject_record",
                            recordKind: "entity",
                            subjects: [
                                {
                                    key: "e1",
                                    label: "Veltrix",
                                    layer: "org",
                                    orgFacts: 2,
                                    type: { key: "o_tool", label: "Tool" },
                                },
                            ],
                        },
                    ],
                },
            ]);
            expect(screen.getByText("Reject things for good")).toBeTruthy();
            expect(screen.getByText("Veltrix (Tool)")).toBeTruthy();
            expect(
                screen.getByText(/Deletes the thing and 2 facts/),
            ).toBeTruthy();
            fireEvent.click(screen.getByRole("checkbox"));
            fireEvent.click(
                screen.getByRole("button", { name: "Apply selected (1)" }),
            );
            const dialog = await screen.findByRole("alertdialog");
            expect(dialog.textContent).toContain("Rejecting a thing deletes");
            expect(dialog.textContent).not.toContain("Rejecting a relation");
            expect(fetch).not.toHaveBeenCalled();
            fireEvent.click(
                within(dialog).getByRole("button", { name: "Apply" }),
            );
            await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
        });

        it("renders a merge of types and a pair kept apart", () => {
            const type = (key: string, label: string) => ({
                key,
                label,
                layer: "org" as const,
                orgFacts: 3,
            });
            const thing = (key: string, label: string) => ({
                ...type(key, label),
                type: { key: "o_tool", label: "Tool" },
            });
            renderQueue([
                {
                    ...proposal,
                    openChanges: 2,
                    changes: [
                        {
                            ...reject,
                            index: 0,
                            op: "merge_types",
                            subjects: [type("o_tool", "Tool")],
                            into: {
                                key: "o_product",
                                label: "Product",
                                layer: "org",
                                subjectTypes: [],
                                objectTypes: [],
                                objectKind: "entity",
                            },
                            joined: 2,
                        },
                        {
                            ...reject,
                            index: 1,
                            op: "not_duplicates",
                            recordKind: "entity",
                            subjects: [
                                thing("e1", "Atlas"),
                                thing("e2", "Atlas Pro"),
                            ],
                        },
                    ],
                },
            ]);
            expect(screen.getByText(/Moves 3 things/)).toBeTruthy();
            expect(screen.getByText(/Joins 2 things/)).toBeTruthy();
            expect(screen.getByText("Not duplicates")).toBeTruthy();
            expect(screen.getByText(/Atlas Pro \(Tool\)/)).toBeTruthy();
        });

        it("speaks of the person's own Almanac in Review, and has the badge count again", async () => {
            decide("applied");
            vi.mocked(announceLearnReviewsChanged).mockClear();
            render(
                <ConfirmDialogProvider>
                    <ChangeProposalList
                        personal
                        proposals={[
                            {
                                ...proposal,
                                openChanges: 2,
                                changes: [
                                    { ...reject, index: 0 },
                                    {
                                        ...reject,
                                        index: 1,
                                        op: "reject_record",
                                        recordKind: "entity",
                                        alsoNamed: ["Veltrex"],
                                    },
                                ],
                            },
                        ]}
                    />
                </ConfirmDialogProvider>,
            );
            expect(screen.getByText("Delete things")).toBeTruthy();
            expect(screen.getByText(/name is not remembered/)).toBeTruthy();
            for (const checkbox of screen.getAllByRole("checkbox")) {
                expect(checkbox.getAttribute("aria-checked")).not.toBe("true");
            }
            fireEvent.click(
                screen.getByRole("button", { name: "Select all (2)" }),
            );
            fireEvent.click(
                screen.getByRole("button", { name: "Apply selected (2)" }),
            );
            const dialog = await screen.findByRole("alertdialog");
            expect(document.body.textContent).not.toMatch(
                /Organization|[Cc]urator|members|Care|Veltrex/,
            );
            fireEvent.click(
                within(dialog).getByRole("button", { name: "Apply" }),
            );
            await waitFor(() =>
                expect(announceLearnReviewsChanged).toHaveBeenCalledTimes(1),
            );
        });

        it("hides the section when no proposal exists", () => {
            renderQueue([]);
            expect(
                screen.queryByRole("button", { name: /Agent proposals/ }),
            ).toBeNull();
        });
    });
});
