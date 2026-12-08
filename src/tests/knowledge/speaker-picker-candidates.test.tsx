// @vitest-environment jsdom

import {
    act,
    cleanup,
    fireEvent,
    render,
    screen,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PickablePerson } from "@/components/people/people-search-list";
import { SpeakerPicker } from "@/components/people/speaker-picker";
import type { SpeakerCandidate } from "@/lib/learn/speaker-candidates";

const people: PickablePerson[] = [
    { id: "owner", displayName: "Eva Bílá", primaryEmail: null, self: true },
    { id: "jitka", displayName: "Jitka Dvořáková", primaryEmail: null },
    { id: "petr", displayName: "Petr Novák", primaryEmail: null },
];
const candidates: SpeakerCandidate[] = [
    { personId: "petr", reasons: ["calendar", "mentioned"], score: 10 },
    { personId: "jitka", reasons: ["history"], score: 2 },
];

function picker(
    likely?: SpeakerCandidate[],
    visiblePeople = people,
    locale = "en",
) {
    let finishLoading: (value: unknown) => void = () => {};
    vi.stubGlobal(
        "fetch",
        vi.fn(
            () =>
                new Promise((resolve) => {
                    finishLoading = resolve;
                }),
        ),
    );
    const onPick = vi.fn().mockResolvedValue(true);
    render(
        <NextIntlClientProvider locale={locale} messages={{}}>
            <SpeakerPicker
                label="Speaker 1"
                candidates={likely}
                onPick={onPick}
                onClose={vi.fn()}
            />
        </NextIntlClientProvider>,
    );
    return {
        onPick,
        load: () =>
            act(async () =>
                finishLoading({
                    ok: true,
                    json: async () => ({ people: visiblePeople }),
                }),
            ),
    };
}

const order = () =>
    screen.getAllByRole("option").map((row) => row.getAttribute("data-value"));

describe("speaker picker candidates", () => {
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it("reserves the same list space on load, displays likely people first and gives one reason each", async () => {
        const { load } = picker(candidates);
        const initialSize = screen.getByRole("listbox").className;
        expect(initialSize.split(" ")).toContain("h-56");
        await load();
        expect(screen.getByRole("listbox").className).toBe(initialSize);
        expect(screen.getByRole("group", { name: "Likely" })).toBeDefined();
        expect(order()).toEqual([
            "person:petr",
            "person:jitka",
            "person:owner",
        ]);
        expect(screen.getByText("Invited or attended")).toBeDefined();
        expect(screen.getByText("Spoke in a recent recording")).toBeDefined();
        expect(screen.queryByText("Mentioned here")).toBeNull();
    });

    it.each([
        { locale: "en", expected: ["person:ch", "person:h"] },
        { locale: "cs-CZ", expected: ["person:h", "person:ch"] },
    ])("orders ties in the viewer's $locale locale", async ({
        locale,
        expected,
    }) => {
        const { load } = picker(
            [
                { personId: "ch", reasons: ["calendar"], score: 2 },
                { personId: "h", reasons: ["calendar"], score: 2 },
            ],
            [
                { id: "h", displayName: "Petr Havel", primaryEmail: null },
                { id: "ch", displayName: "Jan Chalupa", primaryEmail: null },
            ],
            locale,
        );
        await load();
        expect(order()).toEqual(expected);
    });

    it("navigates the shortlist in visual order", async () => {
        const { onPick, load } = picker(candidates);
        await load();
        const input = screen.getByRole("combobox");
        for (const id of ["petr", "jitka"]) {
            fireEvent.keyDown(input, { key: "ArrowDown" });
            const active = document.getElementById(
                input.getAttribute("aria-activedescendant") ?? "",
            );
            expect(active?.getAttribute("data-value")).toBe(`person:${id}`);
        }
        fireEvent.keyDown(input, { key: "Enter" });
        expect(onPick).toHaveBeenCalledWith({ personId: "jitka" });
    });

    it("still finds a person outside the shortlist through search", async () => {
        const { load } = picker(candidates);
        await load();
        fireEvent.change(screen.getByRole("combobox"), {
            target: { value: "Eva Bílá" },
        });
        expect(order()).toEqual(["person:owner"]);
        expect(screen.queryByRole("group", { name: "Likely" })).toBeNull();
    });

    it("keeps the existing owner-first list when there are no candidates", async () => {
        const { load } = picker();
        await load();
        expect(order()).toEqual([
            "person:owner",
            "person:jitka",
            "person:petr",
        ]);
        expect(screen.queryByRole("group", { name: "Likely" })).toBeNull();
    });
});
