import { describe, expect, it } from "vitest";
import type { ChangeView } from "@/lib/knowledge/change-proposals";
import { almanacChangeEffects } from "@/lib/mcp/tools/almanac-effects";

const PROJECT = { key: "project", label: "Project" };
const PRODUCT = { key: "product", label: "Product" };

function effects(
    change: Partial<ChangeView> & Pick<ChangeView, "op">,
    personal = false,
): string {
    return almanacChangeEffects(
        {
            index: 0,
            subjects: [],
            reason: null,
            state: "open",
            staleReason: null,
            decidedAt: null,
            decidedBy: null,
            decidedVia: null,
            ...change,
        },
        personal,
    ).join("\n");
}

describe("what an agent is told a change of the Almanac does", () => {
    it("says what an update would read, and what it reads now", () => {
        expect(
            effects({
                op: "update_record",
                update: {
                    name: { from: "Atlsa", to: "Atlas" },
                    type: { from: PROJECT, to: PRODUCT },
                    description: { from: "Old", to: null },
                },
            }),
        ).toBe(
            [
                "New name: Atlas. Now: Atlsa",
                "New type: Product. Now: Project",
                "The description is removed. Now: Old",
            ].join("\n"),
        );
    });

    it("names the relation a suggestion becomes", () => {
        const suggestion = {
            members: 2,
            relation: { key: "uses", label: "uses" },
            subjectTypes: [PROJECT],
            objectTypes: [PRODUCT],
            keepsOne: true,
        };
        expect(
            effects({
                op: "decide_suggestion",
                suggestion: { ...suggestion, decision: "map" },
            }),
        ).toContain("Takes it to mean the relation uses.");
        expect(
            effects({
                op: "decide_suggestion",
                suggestion: { ...suggestion, decision: "create" },
            }),
        ).toContain(
            "Makes the relation uses: Project to Product, one value at a time.",
        );
    });

    it("does not say a person's address of now", () => {
        const told = effects({
            op: "set_email",
            email: {
                from: "old@example.test",
                to: "new@example.test",
                account: true,
            },
        });
        expect(told).toContain("new@example.test");
        expect(told).toContain("Someone signs in here");
        expect(told).not.toContain("old@example.test");
    });

    it("counts what a share brought from its words, and names only people and things", () => {
        const told = effects({
            op: "undo_share_additions",
            share: {
                removed: 5,
                sharer: "Jitka Dvořáková",
                sharedAt: "2026-12-20T10:00:00.000Z",
                item: { id: "item", title: "Private title" },
                additions: [
                    { kind: "entity", label: "Atlas", relation: null },
                    { kind: "person", label: null, relation: null },
                    { kind: "email", label: "a@example.test", relation: null },
                    { kind: "correction", label: "x → y", relation: null },
                ],
                kept: [],
            },
        });
        expect(told).toContain(
            "1 person, 1 thing (Atlas), 1 correction in a transcript, 1 e-mail, 1 more.",
        );
        for (const hidden of ["Private title", "a@example.test", "x → y"]) {
            expect(told).not.toContain(hidden);
        }
    });

    it("says a rejected name is remembered only in the Organization's Almanac", () => {
        const rejection = {
            op: "reject_record" as const,
            alsoNamed: ["Atlsa"],
        };
        expect(effects(rejection)).toContain(
            "Also remembered as rejected: Atlsa.",
        );
        expect(effects(rejection, true)).not.toContain("remembered as");
    });

    it("speaks of members only where it concerns them", () => {
        for (const op of [
            "merge_records",
            "delete_person",
            "person_to_thing",
            "reject_relation",
            "reshape_relation",
        ] as const) {
            expect(effects({ op })).toContain("embers");
            expect(effects({ op }, true)).not.toContain("embers'");
        }
    });

    it.each([
        "merge_relations",
        "reject_relation",
        "merge_types",
        "merge_records",
        "reject_record",
        "delete_person",
        "person_to_thing",
        "delete_facts",
        "replace_fact",
        "reshape_relation",
        "undo_share_additions",
    ] as const)("says that %s cannot be undone", (op) => {
        expect(effects({ op })).toContain("This cannot be undone.");
    });
});
