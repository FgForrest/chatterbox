// @vitest-environment jsdom

import {
    act,
    cleanup,
    fireEvent,
    render,
    screen,
    waitFor,
} from "@testing-library/react";
import type * as NextIntl from "next-intl";
import type { TranslationValues } from "use-intl/core";
import { IntlProvider, useTranslations } from "use-intl/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messagesForLocale } from "@/lib/i18n/messages";

const { refresh, toastError } = vi.hoisted(() => ({
    refresh: vi.fn(),
    toastError: vi.fn(),
}));

vi.mock("next-intl", async (importOriginal) => {
    const original = await importOriginal<typeof NextIntl>();
    const ids = new Map(
        Object.entries(messagesForLocale("en")).map(([id, source]) => [
            source,
            id,
        ]),
    );
    return {
        ...original,
        useExtracted: () => {
            const translate = useTranslations();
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
    useRouter: () => ({ push: vi.fn(), refresh }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: toastError } }));

import { OrganizationTwins } from "@/components/almanac/organization-twins";
import { onLearnReviewsChanged } from "@/components/learn/review-events";
import type { OrganizationTwin } from "@/lib/knowledge/organization-twins";

const THING: OrganizationTwin = {
    kind: "entity",
    own: { id: "e-own", name: "Kestrel" },
    organization: { id: "e-org", name: "Kestrel" },
    email: null,
    type: { key: "product", label: "Product" },
};
const PERSON: OrganizationTwin = {
    kind: "person",
    own: { id: "p-own", name: "Jitka" },
    organization: { id: "p-org", name: "Jitka Dvořáková" },
    email: "jitka@kestrel.example",
    type: null,
};

function show(twins: OrganizationTwin[], more = 0) {
    return render(
        <IntlProvider
            locale="en"
            timeZone="UTC"
            messages={messagesForLocale("en")}
        >
            <OrganizationTwins twins={twins} more={more} />
        </IntlProvider>,
    );
}

const press = (name: string) =>
    act(async () => {
        fireEvent.click(screen.getByRole("button", { name }));
    });

describe("OrganizationTwins", () => {
    const fetchMock = vi.fn<typeof fetch>();
    const changed = vi.fn();
    let stop = () => {};

    beforeEach(() => {
        fetchMock.mockResolvedValue(Response.json({}));
        vi.stubGlobal("fetch", fetchMock);
        stop = onLearnReviewsChanged(changed);
    });
    afterEach(() => {
        stop();
        cleanup();
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    const sent = () => {
        const [url, init] = fetchMock.mock.calls[0] ?? [];
        return [url, init?.method, JSON.parse(String(init?.body))];
    };

    it("links to both records and names the Organization's", () => {
        show([PERSON], 3);
        expect(
            screen.getByRole("link", { name: "Jitka" }).getAttribute("href"),
        ).toBe("/almanac/p-own");
        expect(
            screen
                .getByRole("link", { name: "Jitka Dvořáková" })
                .getAttribute("href"),
        ).toBe("/almanac/p-org");
        expect(screen.getByText("jitka@kestrel.example")).toBeTruthy();
        expect(screen.getByText(/3 more follow/)).toBeTruthy();
    });

    it.each([
        [THING, "/api/knowledge/entities/e-own", "e-org"],
        [PERSON, "/api/people/p-own", "p-org"],
    ] as const)("merges the viewer's record into the Organization's", async (twin, url, mergeIntoId) => {
        show([twin]);
        await press("Merge");
        expect(sent()).toEqual([url, "POST", { mergeIntoId }]);
        expect(screen.queryByRole("listitem")).toBeNull();
        expect(changed).toHaveBeenCalledOnce();
        expect(refresh).toHaveBeenCalledOnce();
    });

    it("keeps a pair apart", async () => {
        show([THING]);
        await press("Not the same");
        expect(sent()).toEqual([
            "/api/knowledge/organization-twins",
            "POST",
            { kind: "entity", ownId: "e-own", organizationId: "e-org" },
        ]);
        expect(screen.queryByRole("listitem")).toBeNull();
    });

    it("brings a pair back when the server refuses, and reads the list again", async () => {
        fetchMock.mockResolvedValue(
            Response.json({ error: "Gone" }, { status: 404 }),
        );
        show([THING]);
        await press("Merge");
        await waitFor(() => expect(toastError).toHaveBeenCalledOnce());
        expect(screen.getByRole("listitem")).toBeTruthy();
        expect(refresh).toHaveBeenCalledOnce();
    });

    it("brings a pair back when the server cannot be reached", async () => {
        fetchMock.mockRejectedValue(new Error("offline"));
        show([THING]);
        await press("Merge");
        await waitFor(() =>
            expect(toastError).toHaveBeenCalledWith(
                "Could not reach the server",
            ),
        );
        expect(screen.getByRole("listitem")).toBeTruthy();
        expect(refresh).not.toHaveBeenCalled();
    });
});
