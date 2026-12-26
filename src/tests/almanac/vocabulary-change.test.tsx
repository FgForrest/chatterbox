// @vitest-environment jsdom

import {
    cleanup,
    fireEvent,
    render,
    screen,
    waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
    useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("sonner", () => ({
    toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

import { ChangeProposalList } from "@/components/almanac/change-proposal-list";
import { ConfirmDialogProvider } from "@/components/confirm-dialog";
import type { ChangeView } from "@/lib/knowledge/change-proposals";

const PERSON = { key: "person", label: "person" };
const PRODUCT = { key: "product", label: "product" };

function show(
    change: Partial<ChangeView> & Pick<ChangeView, "op">,
    personal = false,
) {
    render(
        <ConfirmDialogProvider>
            <ChangeProposalList
                personal={personal}
                proposals={[
                    {
                        id: "proposal",
                        title: "Put the vocabulary right",
                        authorUserId: "curator",
                        authorName: null,
                        clientId: null,
                        createdAt: "2026-12-23T10:00:00.000Z",
                        openChanges: 1,
                        changes: [
                            {
                                index: 0,
                                subjects: [],
                                reason: "Missing",
                                state: "open",
                                staleReason: null,
                                decidedAt: null,
                                decidedBy: null,
                                decidedVia: null,
                                ...change,
                            },
                        ],
                    },
                ]}
            />
        </ConfirmDialogProvider>,
    );
}

const box = () => screen.getByRole("checkbox") as HTMLInputElement;

/** Pick the change if it is not, apply, and return what the dialog asks. */
async function asked(): Promise<string> {
    if (!box().checked) fireEvent.click(box());
    fireEvent.click(screen.getByRole("button", { name: /^Apply selected/ }));
    const dialog = await waitFor(() => screen.getByRole("alertdialog"));
    return dialog.textContent ?? "";
}

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

it("says when a decision came through an agent", () => {
    show({
        op: "create_type",
        state: "applied",
        decidedAt: "2026-12-26T11:00:00.000Z",
        decidedVia: "claude",
    });
    expect(screen.getByText(/Through an agent \(claude\)/)).toBeTruthy();
});

describe("something new", () => {
    const into = {
        key: null,
        label: "is certified for",
        layer: "new" as const,
        subjectTypes: [PERSON],
        objectTypes: [],
        objectKind: "literal" as const,
    };

    it("starts selected and says what a relation relates", () => {
        show({ op: "create_relation", into, cardinality: "one" });
        expect(box().checked).toBe(true);
        expect(screen.getByText("is certified for")).toBeTruthy();
        expect(screen.getByText(/to text, one value at a time/)).toBeTruthy();
    });

    it("shows a thing's type and description", () => {
        show({
            op: "create_thing",
            into: { ...into, label: "Lumen", type: PRODUCT },
            description: "An invented product",
        });
        expect(screen.getByText("Lumen (Product or system)")).toBeTruthy();
        expect(screen.getByText("An invented product")).toBeTruthy();
    });
});

describe("a relation of another shape", () => {
    const change = {
        op: "reshape_relation" as const,
        subjects: [
            {
                key: "o_known",
                label: "known for",
                layer: "org" as const,
                orgFacts: 2,
            },
        ],
        reshape: {
            from: {
                subjectTypes: [PERSON, PRODUCT],
                objectTypes: [],
                cardinality: "many" as const,
            },
            to: {
                subjectTypes: [PERSON],
                objectTypes: [],
                cardinality: "many" as const,
            },
        },
        affected: [null],
        restored: [],
    };

    it("waits to be picked, lists what goes and warns of members' facts", async () => {
        show(change);
        expect(box().checked).toBe(false);
        expect(
            screen.getByText("Deletes the facts it has no place for:"),
        ).toBeTruthy();
        expect(screen.getByText(/Members' own facts/)).toBeTruthy();
        expect(
            screen.getByRole("button", { name: "Show the facts" }),
        ).toBeTruthy();
        expect(await asked()).toMatch(/members' included/);
    });

    it("says nothing of members in a person's own Almanac", async () => {
        show(change, true);
        expect(screen.queryByText(/Members' own facts/)).toBeNull();
        expect(await asked()).not.toMatch(/members/);
    });
});

describe("what only the Organization has", () => {
    it("allows a rejected name only when picked", () => {
        show({
            op: "allow_rejected",
            subjects: [
                { key: "r1", label: "Velnaro", layer: "org", orgFacts: 0 },
            ],
        });
        expect(box().checked).toBe(false);
        expect(screen.getByText("Velnaro")).toBeTruthy();
        expect(screen.getByText(/does not come back/)).toBeTruthy();
    });

    it("lists what a share's undo removes and keeps, and asks first", async () => {
        show({
            op: "undo_share_additions",
            share: {
                removed: 4,
                item: { id: "audio", title: "Weekly" },
                sharer: "Dana Nováková",
                sharedAt: "2026-12-20T10:00:00.000Z",
                additions: [
                    {
                        kind: "person",
                        label: "Nela Starling",
                        relation: null,
                    },
                    {
                        kind: "fact",
                        label: "Nela Starling · Acme",
                        relation: { key: "works_for", label: "works for" },
                    },
                    { kind: "alias", label: null, relation: null },
                ],
                kept: [{ reason: "changed", count: 2 }],
            },
        });
        expect(box().checked).toBe(false);
        expect(screen.getByText("Weekly")).toBeTruthy();
        expect(screen.getByText("Person: Nela Starling")).toBeTruthy();
        expect(
            screen.getByText("Fact: Nela Starling · Acme (works for)"),
        ).toBeTruthy();
        expect(screen.getByText("and 1 more")).toBeTruthy();
        expect(
            screen.getByText("Kept: edited or confirmed since sharing (2)"),
        ).toBeTruthy();
        expect(await asked()).toMatch(/item stays shared/);
    });

    it("reads as a count once decided", () => {
        show({
            op: "undo_share_additions",
            state: "applied",
            share: { removed: 3 },
        });
        expect(screen.getByText("3 additions from a share")).toBeTruthy();
    });
});
