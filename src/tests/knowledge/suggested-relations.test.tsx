// @vitest-environment jsdom

import {
    cleanup,
    fireEvent,
    render,
    screen,
    waitFor,
    within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { SuggestedRelations } from "@/components/people/suggested-relations";

function choose(name: string, option: string) {
    const select = screen.getByRole("combobox", { name });
    const { value } = within(select).getByRole("option", {
        name: option,
    }) as HTMLOptionElement;
    fireEvent.change(select, { target: { value } });
}

describe("SuggestedRelations", () => {
    const request = vi.fn(async (_url: string, _init: RequestInit) =>
        Response.json({}),
    );

    beforeEach(() => {
        vi.stubGlobal("fetch", request);
        render(
            <SuggestedRelations
                phrases={[
                    { id: "p1", phrase: "tests", count: 2, status: "open" },
                    { id: "p2", phrase: "checks", count: 1, status: "adopted" },
                    { id: "p3", phrase: "likes", count: 1, status: "rejected" },
                ]}
                groups={[["p1", "p2"], ["p3"]]}
                entityTypes={[
                    { key: "person", label: "Person" },
                    { key: "o_device", label: "Device" },
                ]}
                relationTypes={[{ key: "o_reviews", label: "reviews" }]}
            />,
        );
    });

    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    it.each([
        ["a text", { objectTypes: [], objectKind: "literal" }],
        ["Device", { objectTypes: ["o_device"], objectKind: "entity" }],
    ])("creates a relation to %s once both sides are chosen", async (object, expected) => {
        const create = screen.getByRole("button", {
            name: "Create as an Organization relation",
        }) as HTMLButtonElement;
        expect(create.disabled).toBe(true);
        choose("What it relates to", object);
        expect(create.disabled).toBe(true);
        choose("Who or what it is about", "Device");
        expect(create.disabled).toBe(false);
        fireEvent.click(create);
        await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
        expect(JSON.parse(String(request.mock.calls[0][1].body))).toEqual({
            action: "create",
            spec: {
                label: "tests",
                subjectTypes: ["o_device"],
                cardinality: "many",
                ...expected,
            },
        });
    });

    it("maps to no relation until one is chosen", () => {
        const map = screen.getByRole("button", {
            name: "Means this relation",
        }) as HTMLButtonElement;
        expect(map.disabled).toBe(true);
        choose("Relation it means", "reviews");
        expect(map.disabled).toBe(false);
    });

    it("folds decided suggestions away from those waiting", () => {
        expect(screen.queryByText("Alike: decide them together")).toBeNull();
        const folded = screen
            .getByText("Decided earlier (2)")
            .closest("details") as HTMLDetailsElement;
        expect(folded.open).toBe(false);
        expect(within(folded).getByText("checks")).toBeTruthy();
        expect(within(folded).getByText("likes")).toBeTruthy();
    });
});
