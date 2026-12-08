// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type * as NextIntl from "next-intl";
import type { TranslationValues } from "use-intl/core";
import { IntlProvider } from "use-intl/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PersonDetail } from "@/components/people/person-detail";
import {
    messagesForLocale,
    translatedSourceMessage,
} from "@/lib/i18n/messages";

vi.mock("next-intl", async (importOriginal) => {
    const original = await importOriginal<typeof NextIntl>();
    return {
        ...original,
        useExtracted: () => {
            const locale = original.useLocale() === "cs-CZ" ? "cs-CZ" : "en";
            return (source: string, values?: TranslationValues) =>
                translatedSourceMessage(locale, source, values);
        },
    };
});

vi.mock("next/navigation", () => ({
    useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

const person = {
    id: "person",
    displayName: "Jitka Dvořáková",
    primaryEmail: null,
    notes: null,
};

const zero = {
    openTasks: 0,
    otherTasks: 0,
    pendingTaskUpdates: 0,
    recordings: 0,
    currentFacts: 0,
};

function mockUsage(usage: typeof zero) {
    const fetch = vi.fn().mockResolvedValue(Response.json({ usage }));
    vi.stubGlobal("fetch", fetch);
    return fetch;
}

describe("Person erasure confirmation", () => {
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it("loads usage on demand and tells the manager when all counts are zero", async () => {
        const fetch = mockUsage(zero);
        render(<PersonDetail person={person} appearances={[]} />);

        expect(fetch).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("button", { name: "Erase" }));

        expect(fetch).toHaveBeenCalledWith(
            "/api/people/person/usage",
            expect.objectContaining({ signal: expect.any(AbortSignal) }),
        );
        expect(
            screen.getByRole<HTMLButtonElement>("button", { name: "Erase" })
                .disabled,
        ).toBe(true);
        expect(
            await screen.findByText(
                "No task assignments, pending task updates, confirmed speaker names or current facts link to this person.",
            ),
        ).toBeDefined();
        expect(
            screen.getByRole<HTMLButtonElement>("button", { name: "Erase" })
                .disabled,
        ).toBe(false);
    });

    it("explains all consequences with English singular and plural forms", async () => {
        mockUsage({
            openTasks: 3,
            otherTasks: 2,
            pendingTaskUpdates: 1,
            recordings: 2,
            currentFacts: 5,
        });
        render(<PersonDetail person={person} appearances={[]} />);
        fireEvent.click(screen.getByRole("button", { name: "Erase" }));

        expect(
            await screen.findByText("Erasing unassigns 3 open tasks."),
        ).toBeDefined();
        expect(
            screen.getByText("Erasing unassigns 2 finished or dropped tasks."),
        ).toBeDefined();
        expect(
            screen.getByText(
                "Erasing clears the proposed assignee from 1 pending task update.",
            ),
        ).toBeDefined();
        expect(
            screen.getByText(
                "Erasing removes the speaker name from 2 recordings.",
            ),
        ).toBeDefined();
        expect(
            screen.getByText(
                "Erasing deletes 5 current facts that name this person.",
            ),
        ).toBeDefined();
    });

    it("uses Czech plural forms for one, a few and many uses", async () => {
        mockUsage({
            openTasks: 1,
            otherTasks: 4,
            pendingTaskUpdates: 0,
            recordings: 2,
            currentFacts: 5,
        });
        render(
            <IntlProvider locale="cs-CZ" messages={messagesForLocale("cs-CZ")}>
                <PersonDetail person={person} appearances={[]} />
            </IntlProvider>,
        );
        fireEvent.click(screen.getByRole("button", { name: "Vymazat" }));

        expect(
            await screen.findByText(
                "Smazáním se zruší přiřazení 1 otevřeného úkolu.",
            ),
        ).toBeDefined();
        expect(
            screen.getByText(
                "Smazáním se zruší přiřazení 4 hotových nebo zahozených úkolů.",
            ),
        ).toBeDefined();
        expect(
            screen.getByText("Jméno mluvčího zmizí ze 2 nahrávek."),
        ).toBeDefined();
        expect(
            screen.getByText(
                "Smaže se 5 aktuálních faktů se zmínkou o této osobě.",
            ),
        ).toBeDefined();
    });

    it("keeps erasure disabled when usage fails and lets the manager retry", async () => {
        const fetch = mockUsage(zero);
        fetch.mockResolvedValueOnce(new Response(null, { status: 500 }));
        render(<PersonDetail person={person} appearances={[]} />);
        fireEvent.click(screen.getByRole("button", { name: "Erase" }));

        expect(
            await screen.findByText(
                "Could not load what erasing this person affects.",
            ),
        ).toBeDefined();
        expect(
            screen.getByRole<HTMLButtonElement>("button", { name: "Erase" })
                .disabled,
        ).toBe(true);
        fireEvent.click(screen.getByRole("button", { name: "Retry" }));
        expect(
            await screen.findByText(
                "No task assignments, pending task updates, confirmed speaker names or current facts link to this person.",
            ),
        ).toBeDefined();
    });

    it("offers no erasure preview to a viewer who cannot manage the person", () => {
        const fetch = mockUsage(zero);
        render(
            <PersonDetail person={person} appearances={[]} canManage={false} />,
        );
        expect(screen.queryByRole("button", { name: "Erase" })).toBeNull();
        expect(fetch).not.toHaveBeenCalled();
    });
});
