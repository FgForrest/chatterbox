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
vi.mock("next/navigation", () => ({
    useRouter: () => ({ refresh, push: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { toast } from "sonner";
import { TypeCreator } from "@/components/people/type-creator";

const entityTypes = [
    { key: "person", label: "Person" },
    { key: "product", label: "Product or system" },
];
const names = [
    { kind: "entity" as const, label: "Product or system" },
    { kind: "relation" as const, label: "leads" },
];

function renderCreator(organization = false) {
    return render(
        <TypeCreator
            organization={organization}
            entityTypes={entityTypes}
            names={names}
        />,
    );
}

function open(name: string) {
    fireEvent.click(screen.getByRole("button", { name }));
}

function choose(name: string, value: string) {
    fireEvent.change(screen.getByRole("combobox", { name }), {
        target: { value },
    });
}

/** Choose what a relation relates. */
function relate(subject: string, object: string) {
    choose("Who or what it is about", subject);
    choose("What it relates to", object);
}

function nameIt(value: string) {
    fireEvent.change(screen.getByRole("textbox"), { target: { value } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
}

describe("TypeCreator", () => {
    let sent: unknown[] = [];
    let respond: () => Response = () =>
        Response.json({ key: "u_new" }, { status: 201 });

    beforeEach(() => {
        sent = [];
        respond = () => Response.json({ key: "u_new" }, { status: 201 });
        vi.stubGlobal(
            "fetch",
            vi.fn(async (url: string, init: RequestInit) => {
                expect(url).toBe("/api/knowledge/types");
                expect(init.method).toBe("POST");
                sent.push(JSON.parse(String(init.body)));
                return respond();
            }),
        );
    });

    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    it("creates a kind of thing, then closes and shows it", async () => {
        renderCreator();
        open("Add a kind of thing");
        nameIt("  Supplier ");
        await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
        expect(sent).toEqual([
            {
                organization: false,
                type: { kind: "entity", label: "Supplier" },
            },
        ]);
        expect(screen.queryByRole("textbox")).toBeNull();
        expect(document.activeElement).toBe(
            screen.getByRole("button", { name: "Add a kind of thing" }),
        );
    });

    it("creates a relation between two kinds, for the Organization on its page", async () => {
        renderCreator(true);
        open("Add a relation");
        relate("person", "product");
        choose("How many values", "one");
        nameIt("tests");
        await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
        expect(sent).toEqual([
            {
                organization: true,
                type: {
                    kind: "relation",
                    label: "tests",
                    subjectTypes: ["person"],
                    objectTypes: ["product"],
                    objectKind: "entity",
                    cardinality: "one",
                },
            },
        ]);
    });

    it("creates a relation to a text", async () => {
        renderCreator();
        open("Add a relation");
        const text = within(
            screen.getByRole("combobox", { name: "What it relates to" }),
        ).getByRole("option", { name: "a text" }) as HTMLOptionElement;
        relate("person", text.value);
        nameIt("speaks");
        await waitFor(() => expect(sent).toHaveLength(1));
        expect(sent[0]).toMatchObject({
            type: { objectTypes: [], objectKind: "literal" },
        });
    });

    it("refuses a name in use as the viewer reads it, but only of the same kind", async () => {
        renderCreator();
        open("Add a relation");
        relate("person", "product");
        nameIt("LEADS");
        expect(toast.error).toHaveBeenCalledWith(
            "A type with this name already exists",
        );
        expect(sent).toEqual([]);

        nameIt("Product or system");
        await waitFor(() => expect(sent).toHaveLength(1));
    });

    it("keeps the form open with what was typed when the server refuses", async () => {
        respond = () =>
            Response.json(
                {
                    error: "Knowledge about people's health is not kept",
                    code: "INVALID_INPUT",
                },
                { status: 400 },
            );
        renderCreator();
        open("Add a kind of thing");
        nameIt("Diagnosis");
        await waitFor(() =>
            expect(toast.error).toHaveBeenCalledWith(
                "Knowledge about people's health is not kept",
            ),
        );
        expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe(
            "Diagnosis",
        );
        expect(refresh).not.toHaveBeenCalled();
    });

    it("adds no relation before both sides are chosen, and says how it will read", () => {
        renderCreator();
        open("Add a relation");
        nameIt("tests");
        const add = screen.getByRole("button", {
            name: "Add",
        }) as HTMLButtonElement;
        expect(add.disabled).toBe(true);
        choose("Who or what it is about", "person");
        expect(add.disabled).toBe(true);
        choose("What it relates to", "product");
        expect(add.disabled).toBe(false);
        expect(
            screen.getByText("It reads: Person tests Product or system"),
        ).toBeTruthy();
        expect(sent).toEqual([]);
        // The next one starts empty.
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        open("Add a relation");
        expect(
            screen
                .getAllByRole("combobox")
                .map((select) => (select as HTMLSelectElement).value),
        ).toEqual(["", "", "many"]);
    });

    it("opens one form at a time", () => {
        renderCreator();
        open("Add a kind of thing");
        const other = screen.getByRole("button", { name: "Add a relation" });
        expect(other.getAttribute("aria-disabled")).toBe("true");
        fireEvent.click(other);
        expect(screen.queryByRole("combobox")).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(screen.queryByRole("textbox")).toBeNull();
    });
});
