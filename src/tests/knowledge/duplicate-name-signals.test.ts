import { describe, expect, it } from "vitest";
import {
    type DuplicateKind,
    type DuplicateRecord,
    MAX_DUPLICATE_NEIGHBORS,
    rankDuplicateRecords,
    scoreDuplicate,
} from "@/lib/knowledge/duplicate-score";

function record(
    id: string,
    name: string,
    kind: DuplicateKind,
    typeKey = kind === "person" ? "person" : "project",
): DuplicateRecord {
    return {
        id,
        kind,
        name,
        typeKey,
        primaryEmail: null,
        emails: [],
        aliases: [],
        heardAs: [],
        evidenceCount: 0,
    };
}

describe("exact duplicate name signals", () => {
    it.each([
        ["person", "Dvořáková", "Jitka Dvořáková", "single_name"],
        ["person", "Jitka", "Jitka Dvořáková", "single_name"],
        ["person", "Lída", "Jitka Lída Dvořáková", "single_name"],
        ["person", "Jitka", "Dvořáková Jitka", "single_name"],
        ["person", "  DVOŘÁKOVÁ  ", " Jitka\t Dvořáková ", "single_name"],
        ["person", "dvorakova", "Jitka Dvořáková", "login_surname"],
        ["person", "dvorakova", "Jitka Dvorakova", "login_surname"],
        ["person", "vel-rin", "Jitka Vel-Rin", "login_surname"],
        ["person", "vel.rin_2", "Jitka Vel.Rin_2", "login_surname"],
        ["person", "Nela", "Nela Vemira Nela", "single_name"],
        ["person", "dvorakova", "Jitka Lída Dvořáková", "single_name"],
        ["entity", "CRP", "Customer Retention Program", "acronym"],
        ["entity", "COA", "Council of Archivists", "acronym"],
        ["entity", " ČZ ", "Černá\t Zahrada", "acronym"],
        ["entity", "Acme Portal", "Acme Protal", "adjacent_swap"],
        ["entity", "Ačru 23", "Arcu 23", "adjacent_swap"],
    ] as const)("ranks %s %s / %s with %s in the queue and either picker direction", async (kind, short, full, signal) => {
        const left = record("left", short, kind);
        const right = record("right", full, kind);
        for (const source of [undefined, left.id, right.id]) {
            const { candidates } = await rankDuplicateRecords(
                [left, right],
                source,
            );
            expect(candidates).toMatchObject([
                { confidence: "medium", for: expect.arrayContaining([signal]) },
            ]);
        }
    });

    it.each([
        ["person", "Vemira", "Nelo Duspektor", "project"],
        ["person", "dvorak", "Jitka Dvořáková", "project"],
        ["person", "J.", "Jitka Dvořáková", "project"],
        ["person", "J", "Jitka Dvořáková", "project"],
        ["person", "Vel", "Jitka Vel-Rin", "project"],
        ["person", "dvorakova", "Dvořáková, Jitka", "project"],
        ["person", "dvorakova", "J. Dvořáková", "project"],
        ["person", "Lodz", "Vemira Łodz", "project"],
        ["entity", "CRP", "Customer Retention Program", "product"],
        ["entity", "CA", "Council of Archivists", "project"],
        ["entity", "RCP", "Customer Retention Program", "project"],
        ["entity", "Crp", "Customer Retention Program", "project"],
        ["entity", "C", "Customer", "project"],
        ["entity", "Acme Portal 14", "Acme Protal 41", "project"],
        ["entity", "Acme Portal", "Acme Protal", "product"],
        ["entity", "Ačru 23", "Aruč 23", "project"],
        ["entity", "A X2", "A 2X", "project"],
        ["entity", "AXYZ", "YAZX", "project"],
        ["entity", "XAB", "AXB", "project"],
        ["entity", "X YZ", "XY Z", "project"],
    ] as const)("does not add an exact signal for %s %s / %s (%s)", async (kind, left, right, type) => {
        const { candidates } = await rankDuplicateRecords([
            record("a", left, kind),
            record("b", right, kind, kind === "entity" ? type : "person"),
        ]);
        for (const candidate of candidates) {
            expect(candidate.for).not.toContain("single_name");
            expect(candidate.for).not.toContain("login_surname");
            expect(candidate.for).not.toContain("acronym");
            expect(candidate.for).not.toContain("adjacent_swap");
        }
    });

    it.each([
        ["Jitka", "Jitka Dvořáková", "Jitka Malinová"],
        ["dvorakova", "Jitka Dvořáková", "Nela Dvorakova"],
        ["dvorakova", "Jitka Dvořáková", "Dvořáková Nela"],
        ["Nela", "Vemira Nela Duspektor", "Nela Zavil"],
    ])("finds no exact person signal when %s matches two full names", async (short, full, tied) => {
        const records = [
            record("short", short, "person"),
            record("full", full, "person"),
            record("tied", tied, "person"),
        ];
        for (const source of [undefined, "short", "full"]) {
            const { candidates } = await rankDuplicateRecords(records, source);
            expect(candidates.flatMap((pair) => pair.for)).not.toContain(
                "single_name",
            );
            expect(candidates.flatMap((pair) => pair.for)).not.toContain(
                "login_surname",
            );
        }
        expect(scoreDuplicate(records[0], records[1])?.for ?? []).not.toContain(
            "login_surname",
        );
    });

    it.each([
        "lo",
        "ABCDEFGHIJKLMNOPQ",
    ])("uses a single-name reason for %s outside the login shape", async (name) => {
        const { candidates } = await rankDuplicateRecords([
            record("short", name.toLowerCase(), "person"),
            record("full", `Vemira ${name}`, "person"),
        ]);
        expect(candidates[0]?.for).toContain("single_name");
        expect(candidates[0]?.for).not.toContain("login_surname");
    });

    it.each([
        [
            "CRP",
            (index: number) => `Customer Retention Program${"a".repeat(index)}`,
            "acronym",
        ],
        ["Acme Portal", () => "Acme Protal", "adjacent_swap"],
    ] as const)("bounds a hot lookup from %s before scoring", async (name, variant, signal) => {
        const source = record("source", name, "entity");
        const { candidates, limited } = await rankDuplicateRecords(
            [
                source,
                ...Array.from({ length: 60 }, (_, index) =>
                    record(`candidate-${index}`, variant(index), "entity"),
                ),
            ],
            source.id,
        );
        expect(limited).toBe(true);
        expect(candidates).toHaveLength(MAX_DUPLICATE_NEIGHBORS);
        expect(candidates.every((pair) => pair.for.includes(signal))).toBe(
            true,
        );
    });

    it("keeps an alias as stronger corroborating evidence", async () => {
        const left = record("short", "Dvořáková", "person");
        const right = {
            ...record("full", "Jitka Dvořáková", "person"),
            aliases: [left.name],
        };
        const { candidates } = await rankDuplicateRecords([left, right]);
        expect(candidates).toMatchObject([
            {
                confidence: "high",
                for: expect.arrayContaining(["single_name", "alias"]),
            },
        ]);
    });

    it("never counts the swap of identical letters as evidence", () => {
        const left = record("a", "Acme Pool", "entity");
        const right = record("b", "Acme Pool", "entity");
        expect(scoreDuplicate(left, right)?.for).toEqual(["equal_name"]);
    });
});
