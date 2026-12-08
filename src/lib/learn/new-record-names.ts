import { MAX_ALMANAC_NAME_LENGTH } from "@/lib/knowledge/name-limits";
import { stemVariants } from "@/lib/knowledge/stemming";
import { nameParts, nameWords } from "@/lib/learn/name-match";
import { recordNameKey } from "@/lib/learn/new-refs";
import type { LearnNewRecord } from "@/lib/learn/output";

export type NewRecordName = Pick<LearnNewRecord, "kind" | "typeKey" | "name">;

type RejectedNameReason =
    | "not_a_name"
    | "role"
    | "bot"
    | "login_or_initials"
    | "everyday_word";

export type ClassifiedName =
    | { record: NewRecordName }
    | { record: null; reason: RejectedNameReason };

const LEARN_NAME_LEXICON_V2 = {
    roleModifiers:
        /^(?:(?:senior|junior|lead|principal|head of|chief|hlavni|vedouci|starsi|mladsi) )+/u,
    roles: new Set([
        "designer",
        "graphic designer",
        "developer",
        "software developer",
        "engineer",
        "manager",
        "project manager",
        "product manager",
        "content manager",
        "recruiter",
        "sales manager",
        "team lead",
        "support agent",
        "administrator",
        "ceo",
        "cto",
        "cfo",
        "grafik",
        "graficka",
        "graficky designer",
        "vyvojar",
        "vyvojarka",
        "programator",
        "projektovy manazer",
        "produktovy manazer",
        "naborovy specialista",
        "spravce",
        "reditel",
        "reditelka",
    ]),
    roleHeads: new Set([
        "manager",
        "manazer",
        "manazerka",
        "specialist",
        "specialista",
        "specialistka",
        "coordinator",
        "koordinator",
        "koordinatorka",
        "consultant",
        "konzultant",
        "konzultantka",
        "analyst",
        "analytik",
        "analyticka",
        "director",
        "reditel",
        "reditelka",
        "officer",
        "assistant",
        "asistent",
        "asistentka",
        "designer",
        "developer",
        "engineer",
        "architect",
        "architekt",
        "administrator",
        "spravce",
        "recruiter",
        "accountant",
        "ucetni",
        "intern",
        "stazista",
        "stazistka",
    ]),
    leadQualifiers: new Set(["tech", "team"]),
    bots: new Set([
        "ai",
        "assistant",
        "ai assistant",
        "virtual assistant",
        "bot",
        "chatbot",
        "ai bot",
        "meeting bot",
        "meeting assistant",
        "transcription bot",
        "asistent",
        "ai asistent",
        "virtualni asistent",
        "hlasovy asistent",
    ]),
    teams: new Set([
        "it",
        "hr",
        "sales",
        "marketing",
        "engineering",
        "customer support",
        "help desk",
        "finance",
        "human resources",
        "podpora",
        "obchodni oddeleni",
    ]),
    everyday: new Set([
        "a",
        "and",
        "agenda",
        "backlog",
        "budget",
        "call",
        "client",
        "company",
        "data",
        "document",
        "email",
        "file",
        "folder",
        "help",
        "information",
        "meeting",
        "message",
        "migration",
        "migrace",
        "note",
        "office",
        "plan",
        "price",
        "product",
        "project",
        "recording",
        "report",
        "review",
        "schedule",
        "sprint",
        "summary",
        "system",
        "task",
        "team",
        "test",
        "today",
        "tomorrow",
        "work",
        "cena",
        "dnes",
        "dokument",
        "firma",
        "informace",
        "klient",
        "porada",
        "poznamka",
        "prace",
        "projekt",
        "schuzka",
        "slozka",
        "soubor",
        "ukol",
        "zaznam",
        "zitra",
        "zprava",
    ]),
};

const EVERYDAY_FORMS = new Set(
    [...LEARN_NAME_LEXICON_V2.everyday].flatMap((word) => [
        ...stemVariants(word, "cs"),
        ...stemVariants(word, "en"),
    ]),
);

/** Removes a trailing affiliation from a person name and folds spacing. */
export function cleanNewPersonName(name: string): string {
    const normalized = name.normalize("NFC");
    let depth = 0;
    let end = 0;
    for (let index = 0; index < normalized.length; index++) {
        const char = normalized.charAt(index);
        if (char === "(") depth++;
        else if (char === ")" && depth > 0) depth--;
        else if (depth === 0 && /\S/u.test(char)) end = index + 1;
    }
    return normalized.slice(0, end).trim().replace(/\s+/gu, " ");
}

/** Name tokens with compounds intact and titles and initials omitted. */
export function personNameWords(name: string): string[] {
    return (
        name
            .normalize("NFC")
            .match(/\p{L}[\p{L}\p{M}]*(?:[\p{Pd}'’]\p{L}[\p{L}\p{M}]*)*/gu) ??
        []
    ).filter((token) => nameParts(token).length > 0);
}

/** Counts name words of at least two letters, apart from titles and initials. */
export function hasSurname(name: string): boolean {
    return personNameWords(name).length >= 2;
}

function isDepartment(label: string): boolean {
    const unnumbered = label.replace(/ \d+$/u, "");
    return (
        LEARN_NAME_LEXICON_V2.teams.has(unnumbered) ||
        /^(?:(?:tym|oddeleni) .+|.+ (?:team|department|oddeleni|tym))$/u.test(
            unnumbered,
        )
    );
}

/** Identifies names appropriate for a new person or converts a clear thing. */
export function classifyNewRecordName(
    record: NewRecordName,
): NewRecordName | null {
    return classifyNewRecordNameWithReason(record).record;
}

/** Classifies names using the Learn lexicon and explains rejected candidates. */
export function classifyNewRecordNameWithReason(
    record: NewRecordName,
): ClassifiedName {
    const name = record.name.normalize("NFC").trim().replace(/\s+/gu, " ");
    const words = nameWords(name);
    const folded = words.join(" ");
    const { roles, roleModifiers, roleHeads, leadQualifiers, bots, everyday } =
        LEARN_NAME_LEXICON_V2;
    const unmodified = folded.replace(roleModifiers, "");
    if (!folded || name.length > MAX_ALMANAC_NAME_LENGTH || /@/u.test(name)) {
        return { record: null, reason: "not_a_name" };
    }
    if (
        roles.has(folded) ||
        roles.has(unmodified) ||
        (unmodified !== folded && isDepartment(unmodified))
    ) {
        return { record: null, reason: "role" };
    }
    if (
        bots.has(folded) ||
        / (?:bot|chatbot|robot)$/u.test(folded) ||
        /^(?:ai|virtual|virtualni|automated|automaticky) .*(?:assistant|asistent)$/u.test(
            folded,
        )
    ) {
        return { record: null, reason: "bot" };
    }
    if (record.kind === "entity")
        return { record: { kind: "entity", typeKey: record.typeKey, name } };
    const head = words.at(-1) ?? "";
    const qualifier = words.at(-2) ?? "";
    if (
        roleHeads.has(head) ||
        (head === "owner" && qualifier === "product") ||
        (head === "lead" &&
            (roleHeads.has(qualifier) ||
                roles.has(qualifier) ||
                leadQualifiers.has(qualifier)))
    ) {
        return { record: null, reason: "role" };
    }
    if (isDepartment(folded)) {
        return { record: { name, kind: "entity", typeKey: "team" } };
    }
    if (/.+ (?:s r o|a s|ltd|llc|inc|gmbh)$/u.test(folded)) {
        return { record: { name, kind: "entity", typeKey: "organization" } };
    }
    if (/.+ (?:app|platform)$/u.test(folded)) {
        return { record: { name, kind: "entity", typeKey: "product" } };
    }
    if (/^(?:\p{Ll}[\p{Ll}\p{N}_.-]*|\p{Lu}{2,4})$/u.test(name)) {
        return { record: null, reason: "login_or_initials" };
    }
    if (!/^[\p{L}\p{M}\p{Pd} .’']+$/u.test(name)) {
        return { record: null, reason: "not_a_name" };
    }
    if (words.every((word) => everyday.has(word))) {
        return { record: null, reason: "everyday_word" };
    }
    return { record: { name, kind: "person", typeKey: null } };
}

/** Tests whether the recurrence rule can use this name. */
export function isUnusualName(name: string, language: string | null): boolean {
    const words = nameWords(name);
    return words.some(
        (word) =>
            /\p{L}/u.test(word) &&
            !stemVariants(word, language ?? "cs").some((form) =>
                EVERYDAY_FORMS.has(form),
            ),
    );
}

/** Index tokens for narrowing a lookup before checking the actual word forms. */
export function newRecordLookupForms(name: string): string[] {
    return [
        ...new Set(
            nameWords(name).flatMap((word) =>
                stemVariants(word, "cs").map((form) => form.slice(0, 3)),
            ),
        ),
    ];
}

/** Unhashed identity within one run. */
export function newRecordNameIdentity(record: NewRecordName): string {
    return JSON.stringify([
        record.kind,
        record.typeKey,
        recordNameKey(record.name),
    ]);
}
