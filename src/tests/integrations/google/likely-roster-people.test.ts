import { expect, it, vi } from "vitest";
import { matchRosterPeople } from "@/lib/integrations/google/match-roster-people";

const { findByEmail } = vi.hoisted(() => ({ findByEmail: vi.fn() }));
vi.mock("@/lib/knowledge/people", () => ({ findPersonByEmail: findByEmail }));

it("resolves accepted or attending people by known email or unique name for the shortlist", async () => {
    findByEmail
        .mockResolvedValueOnce({ id: "eva" })
        .mockResolvedValueOnce({ id: "eva" });
    const result = await matchRosterPeople({
        ownerUserId: "owner",
        scopeUserId: "owner",
        people: new Map([
            ["petr", { name: "Petr Novák" }],
            ["jitka", { name: "Jitka Dvořáková", aliases: ["Jitka Bílá"] }],
            ["eva", { name: "Eva Veselá" }],
            ["marek", { name: "Marek Malý" }],
            ["namesake", { name: "Marek Malý" }],
        ]),
        attendees: [
            { name: "Petr Novák", source: "calendar", accepted: true },
            { name: "Jitka Bila", source: "meet" },
            {
                name: "Eva",
                source: "calendar",
                emails: ["eva@example.com"],
                accepted: true,
            },
            { name: "Marek Malý", source: "meet" },
            {
                name: "Marek Malý",
                source: "calendar",
                emails: ["eva@example.com"],
                accepted: true,
            },
            { name: "Marek Malý", source: "calendar" },
        ],
    });
    expect(result.likelyPersonIds).toEqual(["petr", "jitka", "eva"]);
    expect(result.dropped).toEqual({ conflicting: 1 });
    expect(result.attendees).toContainEqual({
        name: "Marek Malý",
        source: "calendar",
    });
    expect(result.attendees).toContainEqual({
        name: "Petr Novák",
        source: "calendar",
    });
    expect(result.attendees).toContainEqual({
        name: "Eva Veselá",
        source: "calendar",
        personId: "eva",
        matchedByEmail: true,
    });
});

it("leaves an invitation without acceptance in the proposal roster only", async () => {
    const result = await matchRosterPeople({
        ownerUserId: "owner",
        scopeUserId: "owner",
        people: new Map([["petr", { name: "Petr Novák" }]]),
        attendees: [{ name: "Petr Novák", source: "calendar" }],
    });
    expect(result.likelyPersonIds).toBeUndefined();
    expect(result.attendees).toEqual([
        { name: "Petr Novák", source: "calendar" },
    ]);
});
