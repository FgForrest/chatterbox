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
                ]}
                groups={[["p1"]]}
                entityTypes={[
                    { key: "person", label: "Person" },
                    { key: "o_device", label: "Device" },
                ]}
                relationTypes={[]}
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
});
