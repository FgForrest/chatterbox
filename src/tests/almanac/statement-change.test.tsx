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
import type { RelationPageFact } from "@/lib/knowledge/fact-page";

const role = { key: "o_role", label: "acts as" };

function fact(id: string, text: string): RelationPageFact {
    return {
        id,
        relation: role,
        subject: { kind: "person", id: "p1", text: "Jitka Dvořáková" },
        object: { kind: "literal", text },
        origin: "manual",
        evidence: [],
    };
}

function show(
    change: Partial<ChangeView> & Pick<ChangeView, "op">,
    {
        personal = false,
        picked = false,
    }: { personal?: boolean; picked?: boolean } = {},
) {
    render(
        <ConfirmDialogProvider>
            <ChangeProposalList
                personal={personal}
                proposals={[
                    {
                        id: "proposal",
                        title: "Tidy the facts",
                        authorUserId: "curator",
                        authorName: null,
                        clientId: null,
                        createdAt: "2026-12-23T10:00:00.000Z",
                        openChanges: 1,
                        changes: [
                            {
                                index: 0,
                                subjects: [
                                    {
                                        key: "p1",
                                        label: "Jitka Dvořáková",
                                        layer: "org",
                                        orgFacts: 1,
                                    },
                                ],
                                reason: "Out of date",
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
    // Nothing an agent says of anyone is applied without being picked.
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(
        picked,
    );
}

describe("proposed changes to facts", () => {
    afterEach(cleanup);

    it("says a new fact is not backed by a recording and which value it replaces", () => {
        show({
            op: "add_fact",
            fact: { relation: role, object: { kind: "literal", text: "lead" } },
            affected: [fact("f1", "tester")],
        });
        expect(screen.getByText("lead")).toBeTruthy();
        expect(screen.getByText(/Counts as entered by hand/)).toBeTruthy();
        expect(screen.getByText(/becomes an earlier value/)).toBeTruthy();
        expect(screen.getByText("tester")).toBeTruthy();
    });

    it("shows what a deletion takes, what becomes current again, and what cannot be opened", () => {
        show({
            op: "delete_facts",
            subjects: [{ ...role, layer: "org", orgFacts: 2 }],
            affected: [fact("f1", "tester"), null],
            restored: [fact("f0", "intern")],
        });
        expect(screen.getByText("acts as: 2 facts")).toBeTruthy();
        expect(screen.getByText("tester")).toBeTruthy();
        expect(
            screen.getByText("1 fact from recordings or mail you cannot open"),
        ).toBeTruthy();
        expect(
            screen.getByText("An earlier value becomes current again:"),
        ).toBeTruthy();
        expect(screen.getByText("intern")).toBeTruthy();
    });

    it("marks the option of a conflict that stays, and says corrections are deleted", () => {
        show({
            op: "settle_conflict",
            conflict: {
                heard: "yitka",
                options: [
                    { id: "person:p1", label: "Jitka Dvořáková", stays: true },
                    { id: "person:p2", label: "Jitka Malá", stays: false },
                ],
            },
        });
        expect(screen.getByText("stays").closest("li")?.textContent).toContain(
            "Jitka Dvořáková",
        );
        expect(
            screen.getByText("Corrections pointing at the others are deleted."),
        ).toBeTruthy();
    });

    it.each<[string, Partial<ChangeView> & Pick<ChangeView, "op">, RegExp]>([
        [
            "a deletion",
            { op: "delete_facts", affected: [fact("f1", "tester")] },
            /go with the quotes that supported them/,
        ],
        [
            "corrections in conflict",
            {
                op: "settle_conflict",
                conflict: { heard: "yitka", options: [] },
            },
            /pointing at someone or something else are deleted/,
        ],
        [
            "a suggested relation",
            {
                op: "decide_suggestion",
                suggestion: {
                    decision: "map",
                    members: 1,
                    relation: role,
                    subjectTypes: [],
                    objectTypes: [],
                    keepsOne: false,
                },
            },
            /turn into the Organization's/,
        ],
    ])("asks before applying %s", async (_name, change, warning) => {
        const fetch = vi.fn(async () =>
            Response.json({
                decided: [
                    {
                        index: 0,
                        outcome: {
                            state: "applied",
                            at: "2026-12-23T11:00:00.000Z",
                            by: "curator",
                        },
                    },
                ],
            }),
        );
        vi.stubGlobal("fetch", fetch);
        show(change);
        fireEvent.click(screen.getByRole("checkbox"));
        fireEvent.click(
            screen.getByRole("button", { name: "Apply selected (1)" }),
        );
        expect(await screen.findByText(warning)).toBeTruthy();
        expect(fetch).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("button", { name: "Apply" }));
        await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
        vi.unstubAllGlobals();
    });

    it.each<[string, Partial<ChangeView> & Pick<ChangeView, "op">, RegExp[]]>([
        [
            "a deleted person",
            {
                op: "delete_person",
                usage: { names: 1, corrections: 2, recordings: 3, tasks: 4 },
            },
            [
                /Deletes the person and 1 fact about them/,
                /No longer the speaker in 3 recordings/,
                /4 tasks stay, assigned to nobody/,
                /Members' own facts, notes and nicknames about this person/,
            ],
        ],
        [
            "a record that is no person",
            {
                op: "person_to_thing",
                into: {
                    key: null,
                    label: "Acme",
                    layer: "new",
                    subjectTypes: [],
                    objectTypes: [],
                    objectKind: "entity",
                    type: { key: "o_client", label: "Client" },
                },
                affected: [fact("f1", "tester")],
            },
            [
                /a thing: Client/,
                /Its facts, nicknames, notes and corrections move along/,
                /Deletes the facts such a thing cannot have/,
                /their facts that do not fit are deleted/,
            ],
        ],
        [
            "an e-mail of a member",
            {
                op: "set_email",
                email: {
                    from: "old@example.test",
                    to: "new@example.test",
                    account: true,
                },
            },
            [
                /^new@example.test$/,
                /E-mail now: old@example.test/,
                /tasks assigned to this person become theirs/,
            ],
        ],
        [
            "a misheard form",
            { op: "remove_name", name: { text: "yitka", misheard: true } },
            [/yitka/, /A form transcription misheard/],
        ],
        [
            "a correction taken back",
            {
                op: "revert_correction",
                correction: {
                    heard: "yitka",
                    replacement: "Jitka",
                    recording: { id: "r1", title: "Weekly", view: "org" },
                },
            },
            [/"yitka"/, /reads as it was heard there again/, /^Weekly$/],
        ],
        [
            "a correction nobody can open",
            { op: "revert_correction" },
            [/you cannot open its recording/],
        ],
    ])("says what applying does to %s, picking none", (_name, change, texts) => {
        show(change);
        for (const text of texts) expect(screen.getByText(text)).toBeTruthy();
    });

    it("picks a new nickname at first, being nothing anyone loses", () => {
        show({ op: "add_name", name: { text: "Jituš" } }, { picked: true });
        expect(screen.getByText(/Jituš/)).toBeTruthy();
    });

    it.each<[string, Partial<ChangeView> & Pick<ChangeView, "op">, RegExp]>([
        [
            "a deleted person",
            { op: "delete_person" },
            /^Deletes the person and 1 fact about them/,
        ],
        [
            "a record that is no person",
            { op: "person_to_thing" },
            /^The record was never a person/,
        ],
        [
            "an e-mail",
            {
                op: "set_email",
                email: { from: null, to: "new@example.test", account: true },
            },
            /^Someone signs in here with this e-mail\.$/,
        ],
    ])("leaves members out of what it says to a member of %s", (_name, change, text) => {
        show(change, { personal: true });
        expect(screen.getByText(text)).toBeTruthy();
        expect(screen.queryByText(/Members'|become theirs/)).toBeNull();
    });

    it.each([
        [false, /corrections about them, members' included\./],
        [true, /corrections about them\./],
    ])("asks before deleting a person (own Almanac: %s)", async (personal, warning) => {
        show({ op: "delete_person" }, { personal });
        fireEvent.click(screen.getByRole("checkbox"));
        fireEvent.click(
            screen.getByRole("button", { name: "Apply selected (1)" }),
        );
        expect(await screen.findByText(warning)).toBeTruthy();
    });

    it("says when the conflict is gone", () => {
        show({
            op: "settle_conflict",
            conflict: { relation: role, options: [] },
        });
        expect(screen.getByText(/no longer there or has changed/)).toBeTruthy();
    });

    it("says what a suggested relation becomes and who it reaches", () => {
        show({
            op: "decide_suggestion",
            subjects: [
                { key: "s1", label: "tests", layer: "org", orgFacts: 0 },
            ],
            suggestion: {
                decision: "create",
                members: 2,
                relation: { key: "", label: "checks" },
                subjectTypes: [{ key: "o_tester", label: "Tester" }],
                objectTypes: [],
                keepsOne: false,
            },
        });
        expect(screen.getByText("new relation checks")).toBeTruthy();
        expect(screen.getByText("Suggested by 2 members.")).toBeTruthy();
        expect(screen.getByText(/new relation: Tester to text/)).toBeTruthy();
        expect(screen.getByText(/Members' own relations/)).toBeTruthy();
    });
});
