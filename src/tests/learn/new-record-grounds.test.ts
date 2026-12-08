import { describe, expect, it } from "vitest";
import type { LearnNewRecord, LearnOutput } from "@/lib/learn/output";
import { type LearnRunFrame, MAX_CORRECTION_ITEMS } from "@/lib/learn/validate";
import { newRecordFingerprint } from "@/lib/learn/validate-new-records";
import { validateLearnProposals } from "@/tests/helpers/learn-proposals";

type Name = Pick<LearnNewRecord, "kind" | "typeKey" | "name">;
type Sighting = Name & { itemId: string };

function thing(name: string, typeKey = "product") {
    return { kind: "entity" as const, typeKey, name };
}

function person(name: string) {
    return { kind: "person" as const, typeKey: null, name };
}

function validate(
    text: string,
    names: readonly Name[],
    {
        itemId = "current-recording",
        sightings = [],
        additions = {},
        overrides = {},
    }: {
        itemId?: string;
        sightings?: readonly Sighting[];
        additions?: Partial<LearnOutput>;
        overrides?: Partial<LearnRunFrame>;
    } = {},
) {
    const frame = {
        revision: 1,
        currentRevision: 1,
        turns: [{ speaker: "speaker_0", startMs: 0, endMs: 10_000, text }],
        language: "cs",
        provider: null,
        people: new Map(),
        entities: new Map(),
        entityTypes: new Set(["organization", "team", "product", "term"]),
        relations: new Map([
            [
                "works_for",
                {
                    subjectTypes: ["person"],
                    objectTypes: ["organization"],
                    objectKind: "entity" as const,
                },
            ],
        ]),
        answeredLabels: new Map(),
        confirmedHeardAs: new Set<string>(),
        knownFacts: new Map(),
        dismissed: new Set<string>(),
        newRecordMemory: { itemId, sightings },
        ...overrides,
    };
    const result = validateLearnProposals(
        {
            corrections: [],
            facts: [],
            speakers: [],
            newRecords: names.map((name, index) => ({
                ...name,
                ref: `n${index + 1}`,
                speakerLabel: null,
                evidence: ["0:00"],
                reason: "Named in the item",
            })),
            ...additions,
        },
        frame,
    );
    return {
        result,
        proposals: result.items.flatMap((item) =>
            item.kind === "new_record" ? [item.payload] : [],
        ),
    };
}

function correct(
    text: string,
    heard: string,
    replacement: string,
): LearnOutput["corrections"][number] {
    const charStart = text.indexOf(heard);
    return {
        kind: "correct",
        target: { newRef: "n1" },
        turnIndex: 0,
        charStart,
        charEnd: charStart + heard.length,
        heard,
        replacement,
    };
}

describe("grounds for a new Almanac record", () => {
    it("remembers a cold name without making a review item", () => {
        const name = thing("Pathfinder");
        const { proposals, result } = validate("Mluvíme o Pathfinderu.", [
            name,
        ]);
        expect(proposals).toEqual([]);
        expect(result).toHaveProperty("seenNewRecords", [name]);
    });

    it("remembers a shown name too and leaves its review item unticked", () => {
        const name = person("Jitka Dvořáková");
        const { result } = validate("Přišla Jitka Dvořáková.", [name]);
        expect(result).toHaveProperty("seenNewRecords", [name]);
        expect(result.items).toContainEqual(
            expect.objectContaining({ kind: "new_record", preTicked: false }),
        );
    });

    it("does not remember an unspoken, known, or permanently dismissed name", () => {
        const known = thing("Velnatrix");
        const dismissed = thing("Caldrix");
        const { result, proposals } = validate(
            "Velnatrix a Caldrix.",
            [known, dismissed, thing("Serivon")],
            {
                overrides: {
                    entities: new Map([["known-product", known]]),
                    dismissed: new Set([
                        newRecordFingerprint("entity", "product", "Caldrix"),
                    ]),
                },
            },
        );
        expect(proposals).toEqual([]);
        expect(result).toHaveProperty("seenNewRecords", []);
    });

    it("keeps a once-mentioned item when a correction for its ref fixes the name", () => {
        const text = "Mluvili jsme o Pafinderu.";
        const name = thing("Pathfinder");
        const { proposals, result } = validate(text, [name], {
            additions: {
                corrections: [correct(text, "Pafinderu", "Pathfinderu")],
            },
        });
        expect(proposals).toMatchObject([name]);
        expect(result.items.map((item) => item.kind)).toEqual([
            "new_record",
            "correction",
        ]);
    });

    it("does not use a link, an unchanged replacement or an invalid anchor as a mishearing", () => {
        const text = "Mluvili jsme o Pathfinderu.";
        const name = thing("Pathfinder");
        const unchanged = correct(text, "Pathfinderu", "Pathfinderu");
        for (const correction of [
            { ...unchanged, kind: "link" as const, replacement: null },
            unchanged,
            { ...unchanged, replacement: "Pathfinder", charStart: 0 },
        ]) {
            expect(
                validate(text, [name], {
                    additions: { corrections: [correction] },
                }).proposals,
            ).toEqual([]);
        }
    });

    it("qualifies only the mononym whose correction wins the anchor", () => {
        const text = "Luvren.";
        const { proposals, result } = validate(
            text,
            [person("Lumren"), person("Lavrin")],
            {
                additions: {
                    corrections: [
                        correct(text, "Luvren", "Lumren"),
                        {
                            ...correct(text, "Luvren", "Lavrin"),
                            target: { newRef: "n2" },
                        },
                    ],
                },
            },
        );
        expect(proposals.map(({ name }) => name)).toEqual(["Lumren"]);
        expect(result.dropped).toMatchObject({ overlapping: 1 });
    });

    it("restores a known correction displaced by a link to a rejected name", () => {
        const text = "Vellir. Luvren.";
        const { proposals, result } = validate(text, [person("Lumren")], {
            overrides: { entities: new Map([["known", thing("Velren")]]) },
            additions: {
                corrections: [
                    {
                        ...correct(text, "Luvren", "Velren"),
                        target: { entityId: "known" },
                    },
                    {
                        ...correct(text, "Vellir", ""),
                        kind: "link",
                        replacement: null,
                    },
                    {
                        ...correct(text, "Vellir", "Velren"),
                        target: { entityId: "known" },
                    },
                    correct(text, "Luvren", "Lumren"),
                ],
            },
        });
        expect(proposals).toEqual([]);
        expect(
            result.items.flatMap((item) =>
                item.kind === "correction" ? [item.payload.heard] : [],
            ),
        ).toEqual(["Luvren", "Vellir"]);
    });

    it("lets a new person qualify on a correction to an anchor freed by a rejected link", () => {
        const text = "Vellir. Luvren.";
        const { proposals, result } = validate(
            text,
            [person("Lumren"), person("Vellor")],
            {
                overrides: { entities: new Map([["known", thing("Velren")]]) },
                additions: {
                    corrections: [
                        {
                            ...correct(text, "Luvren", "Velren"),
                            target: { entityId: "known" },
                        },
                        {
                            ...correct(text, "Vellir", ""),
                            kind: "link",
                            replacement: null,
                        },
                        {
                            ...correct(text, "Vellir", "Vellor"),
                            target: { newRef: "n2" },
                        },
                        correct(text, "Luvren", "Lumren"),
                    ],
                },
            },
        );
        expect(proposals).toMatchObject([{ ref: "n2", name: "Vellor" }]);
        expect(
            result.items.flatMap((item) =>
                item.kind === "correction" ? [item.payload] : [],
            ),
        ).toMatchObject([
            { heard: "Luvren", target: { entityId: "known" } },
            {
                heard: "Vellir",
                target: { newRef: "n2" },
                replacement: "Vellor",
            },
        ]);
    });

    it("cannot qualify on a dismissed correction", () => {
        const text = "Luvren.";
        const name = person("Lumren");
        const additions = { corrections: [correct(text, "Luvren", "Lumren")] };
        const correction = validate(text, [name], {
            additions,
        }).result.items.find((item) => item.kind === "correction");
        if (!correction) throw new Error("Missing correction fixture");
        expect(
            validate(text, [name], {
                additions,
                overrides: { dismissed: new Set([correction.fingerprint]) },
            }).proposals,
        ).toEqual([]);
    });

    it("cannot qualify on a correction over the correction budget", () => {
        const heard = Array.from(
            { length: MAX_CORRECTION_ITEMS },
            (_, index) => `heard${index}`,
        );
        const text = [...heard, "Luvren"].join(" ");
        const corrections = [
            ...[...heard].reverse().map((word) => ({
                ...correct(text, word, "Velnatrix"),
                target: { entityId: "known" },
            })),
            correct(text, "Luvren", "Lumren"),
        ];
        const { proposals, result } = validate(text, [person("Lumren")], {
            additions: { corrections },
            overrides: { entities: new Map([["known", thing("Velnatrix")]]) },
        });
        expect(proposals).toEqual([]);
        expect(
            result.items.filter((item) => item.kind === "correction"),
        ).toHaveLength(MAX_CORRECTION_ITEMS);
    });

    it("counts occurrences in a single turn and caps key things at the three most mentioned", () => {
        const names = [
            thing("Velnatrix"),
            thing("Caldrix"),
            thing("Serivon"),
            thing("Talvenix"),
            thing("Molvarin"),
        ];
        const text = names
            .flatMap(({ name }, index) => Array<string>(index + 2).fill(name))
            .join(" ");
        const { proposals } = validate(text, names);
        expect(proposals.map(({ name }) => name)).toEqual([
            "Molvarin",
            "Talvenix",
            "Serivon",
        ]);
    });

    it("allows misheard and recurring names below the top three", () => {
        const text =
            "Velnatrix Velnatrix Velnatrix Caldrix Caldrix Caldrix Serivon Serivon Serivon Molvarin Pafinder.";
        const names = [
            thing("Pathfinder"),
            thing("Velnatrix"),
            thing("Caldrix"),
            thing("Serivon"),
            thing("Molvarin"),
        ];
        const { proposals } = validate(text, names, {
            sightings: [{ ...thing("Molvarin"), itemId: "previous-mail" }],
            additions: {
                corrections: [correct(text, "Pafinder", "Pathfinder")],
            },
        });
        expect(proposals.map(({ name }) => name).sort()).toEqual(
            names.map(({ name }) => name).sort(),
        );
    });

    it("ranks all candidate things before applying the frequency ground", () => {
        const names = ["Talvex", "Nimtor", "Zerpin", "Kelvum"].map((name) =>
            thing(name),
        );
        const text = names
            .flatMap(({ name }, index) => Array<string>(6 - index).fill(name))
            .join(" ");
        const { proposals } = validate(text, names, {
            sightings: [{ ...thing("Talvex"), itemId: "older" }],
        });
        expect(proposals.map(({ name }) => name)).toEqual([
            "Talvex",
            "Nimtor",
            "Zerpin",
        ]);
    });

    it("ranks inflected things together and retains every proposal and dependent ref", () => {
        const names = ["Talvex", "Talvexu", "Nimtor", "Zerpin"].map((name) =>
            thing(name, "organization"),
        );
        const text = [
            "Mira Tavel",
            ...Array<string>(6).fill("Talvexu"),
            ...Array<string>(5).fill("Nimtor"),
            ...Array<string>(4).fill("Zerpin"),
        ].join(" ");
        const { proposals, result } = validate(text, names, {
            overrides: {
                people: new Map([["person", { name: "Mira Tavel" }]]),
            },
            additions: {
                facts: [
                    {
                        subject: { personId: "person" },
                        relationKey: "works_for",
                        object: { newRef: "n2" },
                        start: "00:00",
                        end: "00:00",
                        speakerLabel: null,
                        sensitivity: "none",
                    },
                ],
            },
        });
        expect(proposals.map(({ name }) => name)).toEqual([
            "Talvex",
            "Talvexu",
            "Nimtor",
            "Zerpin",
        ]);
        expect(result.items).toContainEqual(
            expect.objectContaining({
                kind: "fact",
                payload: expect.objectContaining({ object: { newRef: "n2" } }),
            }),
        );
        expect(
            validate("Talvexu, Talvexu.", names.slice(0, 2)).proposals,
        ).toEqual([]);
    });

    it("keeps separately named English organizations and their facts distinct", () => {
        const { proposals, result } = validate(
            "Mira Tavel works for Coda. Lena Verin works for Cody. Coda, Coda, Cody, Cody.",
            [thing("Coda", "organization"), thing("Cody", "organization")],
            {
                overrides: {
                    language: "en",
                    people: new Map([
                        ["mira", { name: "Mira Tavel" }],
                        ["lena", { name: "Lena Verin" }],
                    ]),
                },
                additions: {
                    facts: [
                        ["mira", "n1"],
                        ["lena", "n2"],
                    ].map(([personId, newRef]) => ({
                        subject: { personId: personId ?? "" },
                        relationKey: "works_for",
                        object: { newRef: newRef ?? "" },
                        start: "00:00",
                        end: "00:00",
                        speakerLabel: null,
                        sensitivity: "none",
                    })),
                },
            },
        );
        expect(proposals).toMatchObject([
            { name: "Coda", ref: "n1" },
            { name: "Cody", ref: "n2" },
        ]);
        expect(
            result.items.flatMap((item) =>
                item.kind === "fact" ? [item.payload] : [],
            ),
        ).toMatchObject([
            { subject: { personId: "mira" }, object: { newRef: "n1" } },
            { subject: { personId: "lena" }, object: { newRef: "n2" } },
        ]);
    });

    it.each([
        "en",
        null,
        "de",
    ])("ranks things by mentions in the item's language (%s)", (language) => {
        const names = ["Coda", "Cody", "Nimtor", "Zerpin"];
        const text = names
            .flatMap((name, index) =>
                Array<string>(index === 0 ? 1 : 7 - index).fill(name),
            )
            .join(" ");
        const { proposals } = validate(
            text,
            names.map((name) => thing(name)),
            { overrides: { language } },
        );
        expect(proposals.map(({ name }) => name)).toEqual([
            "Cody",
            "Nimtor",
            "Zerpin",
        ]);
    });

    it.each([
        true,
        false,
    ])("keeps the grounded Vlk correction with the other form first: %s", (otherFirst) => {
        const names = otherFirst
            ? [thing("Vlci"), thing("Vlk")]
            : [thing("Vlk"), thing("Vlci")];
        const ref = otherFirst ? "n2" : "n1";
        const text = "Vlci. Vlek.";
        const { proposals, result } = validate(text, names, {
            additions: {
                corrections: [
                    {
                        ...correct(text, "Vlek", "Vlk"),
                        target: { newRef: ref },
                    },
                ],
            },
        });
        expect(proposals).toMatchObject([{ name: "Vlk", ref }]);
        expect(
            result.items.flatMap((item) =>
                item.kind === "correction" ? [item.payload] : [],
            ),
        ).toMatchObject([
            { heard: "Vlek", replacement: "Vlk", target: { newRef: ref } },
        ]);
    });

    it.each([
        ["A", "B"],
        ["2", "3"],
    ])("distinguishes thing components %s and %s", (prior, current) => {
        const name = thing(`Zevran ${current}`);
        const other = `Zevran ${prior}`;
        const { proposals } = validate(
            `${other}, ${other}, ${name.name}.`,
            [name],
            {
                sightings: [{ ...thing(other), itemId: "older" }],
            },
        );
        expect(proposals).toEqual([]);
    });

    it("matches the same unusual name across items and Czech word forms", () => {
        const name = thing("Pathfinder");
        const { proposals } = validate("Změna v Pathfinderu.", [name], {
            sightings: [{ ...thing("Pathfinderu"), itemId: "previous-item" }],
            overrides: { kind: "mail" },
        });
        expect(proposals).toMatchObject([name]);
    });

    it("does not borrow a Czech word form for an English recurrence", () => {
        const { proposals } = validate(
            "We discussed googly.",
            [thing("googly")],
            {
                sightings: [{ ...thing("google"), itemId: "previous-item" }],
                overrides: { language: "en" },
            },
        );
        expect(proposals).toEqual([]);
    });

    it.each([
        "en",
        "de",
    ])("keeps literal recurrence when the item language is %s", (language) => {
        const name = thing("Verinox");
        expect(
            validate("Verinox.", [name], {
                sightings: [{ ...name, itemId: "previous-item" }],
                overrides: { language },
            }).proposals,
        ).toMatchObject([name]);
    });

    it("keeps an English link when the names differ by a Czech ending", () => {
        const text = "We discussed googly.";
        const { result } = validate(text, [], {
            overrides: {
                language: "en",
                entities: new Map([["known", thing("google")]]),
            },
            additions: {
                corrections: [
                    {
                        ...correct(text, "googly", ""),
                        kind: "link",
                        replacement: null,
                        target: { entityId: "known" },
                    },
                ],
            },
        });
        expect(result.items).toMatchObject([
            {
                kind: "correction",
                payload: {
                    kind: "link",
                    heard: "googly",
                    target: { entityId: "known" },
                },
            },
        ]);
    });

    it("does not use memory from the same item, another type or another kind", () => {
        const name = thing("Pathfinder");
        const { proposals } = validate("Změna v Pathfinderu.", [name], {
            sightings: [
                { ...name, itemId: "current-recording" },
                { ...thing("Pathfinder", "team"), itemId: "previous-item" },
                { ...person("Pathfinder"), itemId: "previous-item" },
            ],
        });
        expect(proposals).toEqual([]);
    });

    it.each([
        "Meeting",
        "Porada",
    ])("does not promote an everyday word just because it recurs (%s)", (word) => {
        const name = thing(word, "term");
        const { proposals } = validate(`Zmínka: ${word}.`, [name], {
            sightings: [{ ...name, itemId: "previous-item" }],
        });
        expect(proposals).toEqual([]);
    });

    it("lets a recurring name back into review unless it was explicitly dismissed", () => {
        const name = thing("Pathfinder");
        const sightings = [{ ...name, itemId: "previous-item" }];
        const { proposals } = validate("Pathfinder.", [name], { sightings });
        expect(proposals).toMatchObject([name]);
        expect(
            validate("Pathfinder.", [name], {
                sightings,
                overrides: {
                    dismissed: new Set([
                        newRecordFingerprint("entity", "product", "Pathfinder"),
                    ]),
                },
            }).proposals,
        ).toEqual([]);
    });
});

describe("prevention of spurious person records", () => {
    it.each([
        "Alena@example.com",
        "zelenak",
        "QVZ",
        "AI Assistant",
        "Graphic Designer",
        "Content Manager",
        "Náborový Specialista",
    ])("does not propose %s as a person, even with three mentions", (name) => {
        const { proposals } = validate(`${name}, ${name}, ${name}.`, [
            person(name),
        ]);
        expect(proposals).toEqual([]);
    });

    it("keeps explicitly typed products that end in a role word", () => {
        const product = thing("Acme File Manager");
        const { proposals } = validate(
            "Acme File Manager, Acme File Manager, Acme File Manager.",
            [product],
        );
        expect(proposals).toMatchObject([product]);
    });

    it("suppresses a new person whose surname is a role head noun", () => {
        const { proposals, result } = validate("Mira Engineer.", [
            person("Mira Engineer"),
        ]);
        expect(proposals).toEqual([]);
        expect(result).toHaveProperty("seenNewRecords", []);
    });

    it.each([
        "Account manager",
        "Key account manager",
        "Office manager",
        "Marketing specialist",
        "Obchodní ředitelka",
        "HR specialistka",
        "Tech lead",
        "Product owner",
        "Junior analytik",
        "Senior Product Owner",
    ])("recognizes the role %s by its last word", (name) => {
        const { proposals, result } = validate(`${name}, ${name}, ${name}.`, [
            person(name),
        ]);
        expect(proposals).toEqual([]);
        expect(result).toHaveProperty("seenNewRecords", []);
    });

    it.each([
        "Jitka Dvořáková",
        "Petr Novák",
        "Jan Kovář",
        "Anna Baker",
        "Tom Archer",
        "Eva Hlavní",
        "Nera Owner",
        "Nera Lead",
    ])("proposes the person %s", (name) => {
        expect(validate(`${name}.`, [person(name)]).proposals).toMatchObject([
            person(name),
        ]);
    });

    it("recognizes departments as things and applies the same grounds", () => {
        const name = person("IT 2");
        expect(validate("IT 2 is here.", [name]).proposals).toEqual([]);
        expect(validate("IT 2, IT 2, IT 2.", [name]).proposals).toMatchObject([
            thing("IT 2", "team"),
        ]);
    });

    it.each([
        "senior graphic designer",
        "chief designer",
        "hlavní grafik",
        "starší náborový specialista",
    ])("blocks the modified role %s", (name) => {
        expect(validate(`${name}.`, [person(name)]).proposals).toEqual([]);
    });

    it.each([
        ["Tavrina", new Map([["other", { name: "Tavrin Velor" }]])],
        [
            "Tavrin",
            new Map([
                ["a", { name: "Tavrin Velor" }],
                ["b", { name: "Levin Tavrin" }],
            ]),
        ],
    ])("does not silently bind the short name %s to a different person", (name, people) => {
        const { result } = validate(`${name} works for Acme.`, [person(name)], {
            overrides: {
                people,
                entities: new Map([["company", thing("Acme", "organization")]]),
            },
            additions: {
                facts: [
                    {
                        subject: { newRef: "n1" },
                        relationKey: "works_for",
                        object: { entityId: "company" },
                        start: "0:00",
                        end: "0:00",
                        speakerLabel: null,
                        sensitivity: "none",
                    },
                ],
            },
        });
        expect(result.items).toEqual([]);
    });

    it("resolves an established product that would fail the new-name checks", () => {
        const name = thing("Meeting Assistant", "organization");
        const { result } = validate(
            "Mira Tavel works for Meeting Assistant.",
            [name],
            {
                overrides: {
                    people: new Map([["person", { name: "Mira Tavel" }]]),
                    entities: new Map([["product", name]]),
                },
                additions: {
                    facts: [
                        {
                            subject: { personId: "person" },
                            relationKey: "works_for",
                            object: { newRef: "n1" },
                            start: "0:00",
                            end: "0:00",
                            speakerLabel: null,
                            sensitivity: "none",
                        },
                    ],
                },
            },
        );
        expect(result.items).toMatchObject([
            { kind: "fact", payload: { object: { entityId: "product" } } },
        ]);
    });

    it.each([
        ["C++", "C#"],
        ["Vela+", "Vela"],
        ["Vela²", "Vela2"],
        ["Zevran A", "Zevran B"],
    ])("keeps a fact about %s separate from known %s", (proposed, known) => {
        const { proposals, result } = validate(
            `Mira Tavel uses ${proposed}. ${proposed} works. ${proposed} fits.`,
            [thing(proposed, "organization")],
            {
                overrides: {
                    people: new Map([["person", { name: "Mira Tavel" }]]),
                    entities: new Map([
                        ["known", thing(known, "organization")],
                    ]),
                },
                additions: {
                    facts: [
                        {
                            subject: { personId: "person" },
                            relationKey: "works_for",
                            object: { newRef: "n1" },
                            start: "00:00",
                            end: "00:00",
                            speakerLabel: null,
                            sensitivity: "none",
                        },
                    ],
                },
            },
        );
        expect(proposals).toMatchObject([{ name: proposed }]);
        expect(result.items).toContainEqual(
            expect.objectContaining({
                kind: "fact",
                payload: expect.objectContaining({ object: { newRef: "n1" } }),
            }),
        );
    });

    it("does not bind an English proposal to a known thing using Czech endings", () => {
        const name = thing("googly", "organization");
        const { proposals, result } = validate(
            "Mira Tavel works for googly. googly, googly.",
            [name],
            {
                overrides: {
                    language: "en",
                    people: new Map([["person", { name: "Mira Tavel" }]]),
                    entities: new Map([
                        ["known", thing("google", "organization")],
                    ]),
                },
                additions: {
                    facts: [
                        {
                            subject: { personId: "person" },
                            relationKey: "works_for",
                            object: { newRef: "n1" },
                            start: "00:00",
                            end: "00:00",
                            speakerLabel: null,
                            sensitivity: "none",
                        },
                    ],
                },
            },
        );
        expect(proposals).toMatchObject([name]);
        expect(result.items).toContainEqual(
            expect.objectContaining({
                kind: "fact",
                payload: expect.objectContaining({ object: { newRef: "n1" } }),
            }),
        );
    });

    it("keeps roles out even when typed as terms", () => {
        const role = "Graphic Designer";
        const { proposals } = validate(`${role}, ${role}, ${role}.`, [
            thing(role, "term"),
        ]);
        expect(proposals).toEqual([]);
    });

    it.each([
        "(Acme)",
        "(Acme (Czech))",
        "(Acme",
    ])("keeps the clean name before an affiliation %s", (affiliation) => {
        const { proposals } = validate("Přišel Jan Novák.", [
            person(`Jan Novák ${affiliation}`),
        ]);
        expect(proposals).toMatchObject([person("Jan Novák")]);
    });

    it.each([
        "Tým Velora",
        "Velora Team",
    ])("recognizes the department %s by its prefix or suffix", (name) => {
        expect(
            validate(`${name}. ${name}. ${name}.`, [person(name)]).proposals,
        ).toMatchObject([thing(name, "team")]);
    });

    it.each([
        "Mira Tavel (Acme)",
        "Mira Tavel",
    ])("honors the dismissal of %s when cleaning an affiliation", (name) => {
        expect(
            validate("Mira Tavel.", [person("Mira Tavel (Acme)")], {
                overrides: {
                    dismissed: new Set([
                        newRecordFingerprint("person", null, name),
                    ]),
                },
            }).proposals,
        ).toEqual([]);
    });

    it("counts a hyphenated compound as one name word", () => {
        const name = person("Jana Nováková-Dvořáková");
        expect(
            validate("Mira-Lena and Jana Nováková-Dvořáková.", [
                person("Mira-Lena"),
                name,
            ]).proposals,
        ).toMatchObject([name]);
    });

    it.each([
        "Head of Sales",
        "Head of IT",
        "Vedoucí IT",
        "Vedoucí obchodní oddělení",
    ])("keeps the department-head title %s out of new people", (name) => {
        expect(validate(`${name}.`, [person(name)]).proposals).toEqual([]);
    });

    it("keeps combining marks inside a single given name", () => {
        const full = person("अर्जुनदेव नवल");
        expect(
            validate(`अर्जुनदेव and ${full.name}.`, [person("अर्जुनदेव"), full])
                .proposals,
        ).toMatchObject([full]);
    });

    it("allows a foreign full name and counts name words rather than initials", () => {
        const foreign = person("Lívia van Dalen");
        const single = person("M. Verin");
        const { proposals } = validate("Lívia van Dalen and M. Verin.", [
            foreign,
            single,
        ]);
        expect(proposals).toMatchObject([foreign]);
    });

    it("allows a misheard mononym that is the only name of this speaker", () => {
        const text = "Hello, my name is Luvren.";
        const name = person("Lumren");
        const { proposals, result } = validate(text, [name], {
            additions: {
                newRecords: [
                    {
                        ...name,
                        ref: "n1",
                        speakerLabel: "speaker_0",
                        evidence: ["0:00"],
                        reason: "Introduces themself",
                    },
                ],
                corrections: [correct(text, "Luvren", "Lumren")],
            },
        });
        expect(proposals).toMatchObject([name]);
        expect(result.items).toContainEqual(
            expect.objectContaining({ kind: "correction" }),
        );
    });

    it.each([
        "Jitka",
        "Dvořáková",
        "QVZ",
    ])("uses the unique known person for %s, including an initials nickname", (name) => {
        const { proposals, result } = validate(
            `${name} works for Acme.`,
            [person(name)],
            {
                overrides: {
                    people: new Map([
                        [
                            "known-person",
                            { name: "Jitka Dvořáková", aliases: ["QVZ"] },
                        ],
                    ]),
                    entities: new Map([
                        ["known-company", thing("Acme", "organization")],
                    ]),
                },
                additions: {
                    facts: [
                        {
                            subject: { newRef: "n1" },
                            relationKey: "works_for",
                            object: { entityId: "known-company" },
                            start: "0:00",
                            end: "0:00",
                            speakerLabel: null,
                            sensitivity: "none",
                        },
                    ],
                },
            },
        );
        expect(proposals).toEqual([]);
        expect(result.items).toContainEqual(
            expect.objectContaining({
                kind: "fact",
                payload: expect.objectContaining({
                    subject: { personId: "known-person" },
                }),
            }),
        );
    });
});
