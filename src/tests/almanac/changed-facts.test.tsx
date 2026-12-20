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

import { ChangedFacts } from "@/components/almanac/changed-facts";
import { onLearnReviewsChanged } from "@/components/learn/review-events";
import type { ChangedFact } from "@/lib/knowledge/evidence-review";

const FACT: ChangedFact = {
    evidenceId: "e-1",
    revision: 4,
    subject: { kind: "person", id: "p-1", text: "Jan Dvořák" },
    relation: { key: "leads", label: "leads" },
    object: { kind: "entity", id: "t-1", text: "Orion" },
    scope: "org",
    recording: {
        id: "rec-1",
        title: "Weekly",
        recordedAt: "2026-03-03T12:04:00.000Z",
        audioAvailable: true,
        view: "org",
    },
    startMs: 65_000,
    change: "words",
    speaker: null,
    before: "Vedu projekt Orion.",
    now: "Vezmu si deštník.",
    keepable: true,
};

function show(facts: ChangedFact[], { more = 0, locale = "en" } = {}) {
    return render(
        <IntlProvider
            locale={locale}
            timeZone="UTC"
            messages={messagesForLocale(locale === "en" ? "en" : "cs-CZ")}
        >
            <ChangedFacts facts={facts} more={more} />
        </IntlProvider>,
    );
}

const button = (name: string) => screen.getByRole("button", { name });

describe("ChangedFacts", () => {
    const announced = vi.fn();
    let stop = () => {};

    beforeEach(() => {
        stop = onLearnReviewsChanged(announced);
    });

    afterEach(() => {
        stop();
        cleanup();
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    function answer(status: number, body: unknown = {}) {
        const fetch = vi.fn(async (_url: string, _init?: RequestInit) =>
            Response.json(body, { status }),
        );
        vi.stubGlobal("fetch", fetch);
        return fetch;
    }

    it("shows the fact, where it was said, and the words before and now", () => {
        show([FACT], { more: 2 });
        expect(
            screen
                .getByRole("link", { name: "Jan Dvořák" })
                .getAttribute("href"),
        ).toBe("/almanac/p-1");
        expect(
            screen.getByRole("link", { name: "Orion" }).getAttribute("href"),
        ).toBe("/almanac/things/t-1");
        expect(screen.getByText("leads")).toBeTruthy();
        expect(screen.getByText("Organization")).toBeTruthy();
        expect(
            screen
                .getByRole("link", { name: /Weekly 01:05/ })
                .getAttribute("href"),
        ).toBe("/dashboard?recording=rec-1&view=org&playFrom=65000");
        expect(screen.getByText("“Vedu projekt Orion.”")).toBeTruthy();
        expect(screen.getByText("“Vezmu si deštník.”")).toBeTruthy();
        expect(
            screen.getByText("2 more follow once you decide these."),
        ).toBeTruthy();
    });

    it("links a recording without its audio to the recording alone", () => {
        show([
            {
                ...FACT,
                scope: "personal",
                recording: {
                    ...FACT.recording,
                    audioAvailable: false,
                    view: "private",
                },
            },
        ]);
        expect(
            screen.getByRole("link", { name: /Weekly/ }).getAttribute("href"),
        ).toBe("/dashboard?recording=rec-1");
        expect(screen.queryByText("Organization")).toBeNull();
    });

    it.each([
        ["words", null, true, /something else there now/],
        ["speaker", null, true, /someone from this fact again/],
        ["unnamed", null, false, /Nobody is confirmed/],
        ["other_speaker", "Pavel Malý", false, /^Pavel Malý speaks there/],
        ["other_speaker", null, false, /^Someone else speaks there/],
        ["silent", null, false, /Nothing is said there/],
    ] as const)("explains %s (%s) and offers to keep only what can be", (change, speaker, keepable, reason) => {
        show([
            {
                ...FACT,
                change,
                speaker,
                keepable,
                now: change === "silent" ? null : FACT.before,
            },
        ]);
        expect(screen.getByText(reason)).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Keep" }) !== null).toBe(
            keepable,
        );
        expect(button("Drop")).toBeTruthy();
        // Words that did not change are shown once.
        expect(screen.getAllByText("“Vedu projekt Orion.”")).toHaveLength(1);
    });

    it("keeps on the revision read, hides the fact at once and counts again", async () => {
        const fetch = answer(200, { kept: true });
        show([FACT, { ...FACT, evidenceId: "e-2", relation: FACT.relation }]);
        fireEvent.click(screen.getAllByRole("button", { name: "Keep" })[0]);
        expect(screen.getAllByRole("button", { name: "Keep" })).toHaveLength(1);
        await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
        expect(fetch).toHaveBeenCalledExactlyOnceWith(
            "/api/knowledge/evidence/e-1",
            expect.objectContaining({
                method: "PUT",
                body: JSON.stringify({ revision: 4 }),
            }),
        );
        expect(announced).toHaveBeenCalledOnce();
        expect(toastError).not.toHaveBeenCalled();
    });

    it("drops", async () => {
        const fetch = answer(200, { dropped: true });
        show([FACT]);
        fireEvent.click(button("Drop"));
        await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
        expect(fetch).toHaveBeenCalledExactlyOnceWith(
            "/api/knowledge/evidence/e-1",
            { method: "DELETE" },
        );
        expect(screen.queryByRole("button")).toBeNull();
    });

    it.each([
        [404, "This was decided meanwhile."],
        [409, "This recording changed meanwhile. Here it is as it is now."],
        [400, "This recording changed meanwhile. Here it is as it is now."],
        [403, "The Organization is read-only"],
    ])("brings the fact back and the list up to date on %i", async (status, message) => {
        answer(status, {
            error: "The Organization is read-only",
            code: "ANY",
        });
        show([FACT]);
        fireEvent.click(button("Keep"));
        await waitFor(() => expect(toastError).toHaveBeenCalledWith(message));
        expect(button("Keep")).toBeTruthy();
        expect(refresh).toHaveBeenCalledOnce();
        expect(announced).toHaveBeenCalledOnce();
    });

    it("brings the fact back when the server cannot be reached", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new TypeError("offline");
            }),
        );
        show([FACT]);
        await act(async () => {
            fireEvent.click(button("Drop"));
        });
        expect(toastError).toHaveBeenCalledWith("Could not reach the server");
        expect(button("Drop")).toBeTruthy();
        expect(refresh).not.toHaveBeenCalled();
    });

    it("speaks Czech", () => {
        show(
            [
                {
                    ...FACT,
                    change: "other_speaker",
                    speaker: "Pavel Malý",
                    keepable: false,
                },
            ],
            { more: 5, locale: "cs-CZ" },
        );
        expect(screen.getByText(/^Teď tam mluví Pavel Malý/)).toBeTruthy();
        expect(button("Zahodit")).toBeTruthy();
        expect(
            screen.getByText(
                "Až rozhodnete o těchto, objeví se ještě 5 dalších.",
            ),
        ).toBeTruthy();
    });
});
