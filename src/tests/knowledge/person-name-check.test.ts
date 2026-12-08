import { describe, expect, it } from "vitest";
import { checkPersonName } from "@/lib/knowledge/person-name-check";

describe("checking a manually entered person name", () => {
    it.each([
        "Jitka Dvořáková",
        "Petr Novák",
        "Jan Kovář",
        "Anna Baker",
        "Tom Archer",
        "Eva Hlavní",
        "Nera Owner",
        "Nera Lead",
        "Anna-Marie Dvorakova",
        "Lina van der Meer",
        "jItKa dVoRaKoVa",
        "  Jitka   Dvořáková  ",
        "Jitka Dvořáková (Acme)",
    ])("accepts %s", (name) => {
        expect(checkPersonName(name)).toEqual({ status: "ok" });
    });

    it.each([
        ["Jitka", "single_name"],
        ["Senior Project Manager", "role"],
        ["Account manager", "role"],
        ["Key account manager", "role"],
        ["Office manager", "role"],
        ["Marketing specialist", "role"],
        ["Obchodní ředitelka", "role"],
        ["HR specialistka", "role"],
        ["Tech lead", "role"],
        ["Product owner", "role"],
        ["Junior analytik", "role"],
        ["Senior Product Owner", "role"],
        ["Meeting Assistant", "bot"],
        ["jdvorakova", "login_or_initials"],
        ["JD", "login_or_initials"],
        ["Project Plan", "everyday_word"],
        ["Jitka Dvořáková 2", "not_a_name"],
        ["Jitka_Dvořáková", "not_a_name"],
    ])("warns about %s", (name, reason) => {
        expect(checkPersonName(name)).toEqual({ status: "warn", reason });
    });

    it.each([
        ["Marketing Team 2", "team"],
        ["Acme s.r.o.", "organization"],
        ["Acme Platform", "product"],
    ] as const)("suggests an available thing type for %s", (name, typeKey) => {
        expect(checkPersonName(name, new Set([typeKey]))).toEqual({
            status: "warn",
            reason: typeKey,
            suggestion: { kind: "entity", typeKey },
        });
        expect(checkPersonName(name, new Set())).toEqual({
            status: "warn",
            reason: typeKey,
        });
    });

    it.each([
        "jitka@example.test",
        "Jitka Dvořáková (jitka@example.test)",
    ])("rejects an address in %s", (name) => {
        expect(checkPersonName(name)).toEqual({
            status: "reject",
            reason: "email",
        });
    });
});
