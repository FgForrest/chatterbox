import { describe, expect, it } from "vitest";
import type { LearnOutput } from "@/lib/learn/output";
import {
    prepareSpeakerCandidateRanking,
    speakerExclusions,
} from "@/lib/learn/speaker-candidates";
import { type LearnRunFrame, validateLearnOutput } from "@/lib/learn/validate";

const people = new Map([
    ["jitka", { name: "Jitka Dvořáková" }],
    ["petr", { name: "Petr Novák" }],
    ["eva", { name: "Eva Bílá" }],
    ["marek", { name: "Marek Malý" }],
    ["acme", { name: "Acme Rivera" }],
]);
const turns = (...texts: string[]) =>
    texts.map((text, index) => ({
        speaker: "speaker_1",
        text,
        startMs: 1000 * index,
        endMs: 1000 * (index + 1),
    }));

type Input = Parameters<typeof prepareSpeakerCandidateRanking>[0];
function rank({
    recent = new Map([
        ["eva", 3],
        ["acme", 1],
    ]),
    ...overrides
}: Partial<Input> & { recent?: ReadonlyMap<string, number> } = {}) {
    return (
        prepareSpeakerCandidateRanking({
            language: "cs",
            turns: [],
            people,
            recorderId: "jitka",
            rosterIds: ["petr"],
            answered: new Map(),
            dismissed: [],
            ...overrides,
        })(recent).get("speaker_1") ?? []
    );
}

describe("speaker picker ranking", () => {
    it("replays address and gender exclusions with the same live people as ranking", () => {
        const input = {
            people: new Map(people).set("another-eva", { name: "Eva Černá" }),
            language: "cs-CZ",
            turns: [
                {
                    speaker: " A ",
                    text: "Evo, můžeš začít? Byla jsem tam a chtěla jsem odejít.",
                },
                { speaker: "B", text: "Dobrý den." },
            ],
            recorderId: null,
            rosterIds: [...people.keys()],
            answered: new Map(),
            dismissed: [],
        };
        const all = speakerExclusions(input);
        expect(all.get("A")).toEqual({
            address: new Set(),
            gender: new Set(["petr", "marek"]),
        });
        const live = new Set(["eva", "petr", "acme"]);
        const exclusions = speakerExclusions(input, live);
        expect(exclusions).toEqual(
            new Map([
                ["A", { address: new Set(["eva"]), gender: new Set(["petr"]) }],
                ["B", { address: new Set(), gender: new Set() }],
            ]),
        );
        expect(speakerExclusions({ ...input, language: "en" }, live).size).toBe(
            0,
        );

        const candidates = prepareSpeakerCandidateRanking(input)(
            new Map(),
            live,
        );
        for (const [label, ranked] of candidates) {
            for (const { personId } of ranked) {
                expect(exclusions.get(label)?.address.has(personId)).toBe(
                    false,
                );
                expect(exclusions.get(label)?.gender.has(personId)).toBe(false);
            }
        }
        const withAddress = prepareSpeakerCandidateRanking(input, undefined, {
            excludeAddressees: false,
        })(new Map(), live);
        expect(withAddress.get("A")?.map(({ personId }) => personId)).toContain(
            "eva",
        );
    });

    it("demotes a recorder named on a legacy spelling even when the canonical label is unknown", () => {
        expect(
            rank({
                turns: turns("Tak začneme."),
                answered: new Map([
                    [" A ", "jitka"],
                    ["A", null],
                ]),
                rosterIds: ["jitka"],
                recent: new Map([["eva", 1]]),
            }),
        ).toEqual([
            { personId: "eva", reasons: ["history"], score: 2 },
            {
                personId: "jitka",
                reasons: ["calendar"],
                score: 4,
                alreadyAnswered: true,
            },
        ]);
    });

    it.each([
        {
            clue: "first name",
            text: "Petr má přijít.",
            survivor: { name: "Petr Novák" },
            removed: { name: "Petr Horák" },
            excluded: false,
        },
        {
            clue: "full name",
            text: "petr novák má přijít.",
            survivor: { name: "Petr Novák" },
            removed: { name: "Petr Novák" },
            excluded: false,
        },
        {
            clue: "inflected first name",
            text: "Mluvili jsme o Marku.",
            survivor: { name: "Marek Malý" },
            removed: { name: "Marek Horák" },
            excluded: false,
        },
        {
            clue: "phrase edge with a fallback match",
            text: "Mluvili jsme o Marku.",
            survivor: { name: "Marek Malý" },
            removed: { name: "Marku Horák" },
            excluded: false,
        },
        {
            clue: "vocative exclusion",
            text: "Petře!",
            survivor: { name: "Petr Novák" },
            removed: { name: "Petr Horák" },
            excluded: true,
        },
        {
            clue: "name with only a stale vocative",
            text: "Petře!",
            survivor: { name: "Alex Rivera", aliases: ["Petře"] },
            removed: { name: "Petr Novák" },
            excluded: false,
        },
    ])("scores a $clue identically when a person disappears before or after preparation", ({
        text,
        survivor,
        removed,
        excluded,
    }) => {
        const live = new Set(["survivor"]);
        const recent = new Map([["survivor", 1]]);
        const input = {
            language: "cs",
            turns: turns(text),
            people: new Map([["survivor", survivor]]),
            recorderId: null,
            rosterIds: [],
            answered: new Map(),
            dismissed: [],
        };
        const removedBefore = prepareSpeakerCandidateRanking(input)(
            recent,
            live,
        );
        const removedAfter = prepareSpeakerCandidateRanking({
            ...input,
            people: new Map(input.people).set("removed", removed),
        })(recent, live);
        expect(removedBefore.get("speaker_1")).toEqual(
            excluded
                ? []
                : [
                      {
                          personId: "survivor",
                          reasons: ["history", "mentioned"],
                          score: 3,
                      },
                  ],
        );
        expect(removedAfter).toEqual(removedBefore);
    });

    it("adds the replay scores and retains every contributing reason", () => {
        expect(
            rank({ turns: turns("Eva Bílá a Marek Malý přijdou zítra.") }),
        ).toEqual([
            { personId: "jitka", reasons: ["recorder"], score: 16 },
            { personId: "petr", reasons: ["calendar"], score: 8 },
            { personId: "eva", reasons: ["history", "mentioned"], score: 7 },
            { personId: "acme", reasons: ["history"], score: 2 },
            { personId: "marek", reasons: ["mentioned"], score: 1 },
        ]);
    });

    it.each([
        { text: "Jitko, můžeš začít?", excluded: "jitka" },
        { text: "Prosím, Petře.", excluded: "petr" },
        { text: "Petře, podívej se na to, prosím.", excluded: "petr" },
        { text: "Tohle předvedeš, Jitko?", excluded: "jitka" },
    ])("recognizes direct address in $text", ({ text, excluded }) => {
        expect(
            rank({ turns: turns(text) }).map((candidate) => candidate.personId),
        ).not.toContain(excluded);
    });

    it.each([
        { statements: ["Byla jsem tam."], excludesPetr: false },
        {
            statements: ["Byla jsem tam.", "Chtěla jsem přijít."],
            excludesPetr: true,
        },
        {
            statements: [
                "Byla jsem tam.",
                "Chtěla jsem přijít.",
                "Mohl jsem přijít.",
            ],
            excludesPetr: false,
        },
        {
            statements: ["Řekl: „Byla jsem tam.“", "Chtěla jsem přijít."],
            excludesPetr: false,
        },
    ])("requires two first-person gender hits and no contrary hit", ({
        statements,
        excludesPetr,
    }) => {
        const ids = rank({ turns: turns(...statements) }).map(
            (candidate) => candidate.personId,
        );
        expect(ids.includes("petr")).toBe(!excludesPetr);
        expect(ids).toContain("acme");
    });

    it.each([
        "Petře!",
        "Ahoj Petře!",
        "Petře.",
        "Petře?",
        "Petře, pojď sem.",
    ])("recognizes a standalone address in %s", (text) => {
        expect(
            rank({ turns: turns(text) }).map(({ personId }) => personId),
        ).not.toContain("petr");
    });

    it.each([
        { locale: "en", eighth: "ch" },
        { locale: "cs-CZ", eighth: "h" },
    ])("uses the review locale for shortlist membership at the cutoff ($locale)", ({
        locale,
        eighth,
    }) => {
        const names = new Map([
            ...Array.from(
                { length: 7 },
                (_, index) =>
                    [`a${index}`, { name: `Ondřej A${index}` }] as const,
            ),
            ["ch", { name: "Jan Chalupa" }],
            ["h", { name: "Petr Havel" }],
        ]);
        expect(
            rank({
                locale,
                people: names,
                recorderId: null,
                recent: new Map(),
                rosterIds: [...names.keys()],
                turns: turns("Dobrý den."),
            }).at(-1)?.personId,
        ).toBe(eighth);
    });

    it("scores a clause-internal inflected name as a mention", () => {
        expect(
            rank({
                turns: turns("Mluvili jsme o Marku."),
                recorderId: null,
                rosterIds: [],
                recent: new Map(),
            }),
        ).toEqual([{ personId: "marek", reasons: ["mentioned"], score: 1 }]);
    });

    it("finds independent addressees in each sentence without treating a case ending as address", () => {
        expect(
            rank({
                turns: turns(
                    "Petře, můžeš začít? Díky, Jitko. Mluvili jsme o Marku.",
                ),
                rosterIds: ["jitka", "petr", "marek"],
            }).map(({ personId }) => personId),
        ).toEqual(["marek", "eva", "acme"]);
    });

    it("keeps a male candidate when the mixed evidence includes a clitic", () => {
        expect(
            rank({
                turns: turns(
                    "Byla jsem tam. Chtěla jsem odejít. Já jsem se musel vrátit.",
                ),
            }).map(({ personId }) => personId),
        ).toContain("petr");
    });

    it.each([
        true,
        false,
    ])("counts a vocative mention for other speakers when the address exclusion is %s", (excludeAddressees) => {
        const ranks = prepareSpeakerCandidateRanking(
            {
                people,
                language: "cs",
                recorderId: null,
                rosterIds: ["petr"],
                dismissed: [],
                answered: new Map(),
                turns: [
                    { speaker: "A", text: "Petře, pojď sem." },
                    { speaker: "B", text: "Dobrý den." },
                ],
            },
            undefined,
            { excludeAddressees },
        )(new Map());
        expect(ranks.get("A")).toEqual(
            excludeAddressees
                ? []
                : [{ personId: "petr", reasons: ["calendar"], score: 2 }],
        );
        expect(ranks.get("B")).toEqual([
            { personId: "petr", reasons: ["calendar", "mentioned"], score: 3 },
        ]);
    });

    it("takes the strongest eight before demoting someone already named", () => {
        const names = new Map([
            ...people,
            ...Array.from(
                { length: 5 },
                (_, i) => [`guest-${i}`, { name: `Guest ${i}` }] as const,
            ),
        ]);
        const ranked = rank({
            turns: turns("Dobrý den."),
            people: names,
            recorderId: null,
            rosterIds: [...names.keys()],
            recent: new Map([["petr", 10]]),
            answered: new Map([["speaker_2", "petr"]]),
        });
        expect(ranked).toHaveLength(8);
        expect(ranked.at(-1)).toMatchObject({
            personId: "petr",
            reasons: ["calendar", "history"],
            score: 42,
        });
    });

    it("counts gendered forms separately in the same turn", () => {
        expect(
            rank({ turns: turns("Byla jsem tam a chtěla jsem odejít.") }).map(
                (candidate) => candidate.personId,
            ),
        ).not.toContain("petr");
    });

    it("recognizes an inflected first-name mention without treating it as address", () => {
        expect(
            rank({
                recorderId: null,
                rosterIds: [],
                recent: new Map(),
                turns: turns("Zeptám se Petra, zda přijde."),
            }),
        ).toEqual([{ personId: "petr", reasons: ["mentioned"], score: 1 }]);
    });

    it("uses the feminine surname ending when the given name is unknown", () => {
        const names = new Map(people).set("bela", { name: "Ari Malíková" });
        expect(
            rank({
                people: names,
                rosterIds: ["bela"],
                turns: turns("Byl jsem tam.", "Chtěl jsem přijít."),
            }).map((candidate) => candidate.personId),
        ).not.toContain("bela");
    });

    it("keeps someone answered on another label at the end and with their reason", () => {
        const candidates = rank({
            turns: turns("Dobrý den."),
            answered: new Map([["speaker_2", "petr"]]),
        });
        expect(candidates.at(-1)).toMatchObject({
            personId: "petr",
            reasons: ["calendar"],
        });
    });

    it("suppresses the recorder signal when another label already names them", () => {
        const candidates = rank({
            turns: turns("Dobrý den."),
            rosterIds: ["jitka", "petr"],
            answered: new Map([["speaker_2", "jitka"]]),
        });
        expect(candidates.at(-1)).toMatchObject({
            personId: "jitka",
            reasons: ["calendar"],
        });
    });

    it("excludes a dismissal only for its own label", () => {
        const candidates = rank({
            turns: turns("Dobrý den."),
            dismissed: [
                { label: "speaker_1", personId: "petr" },
                { label: "speaker_2", personId: "eva" },
            ],
        });
        expect(candidates.map((candidate) => candidate.personId)).toEqual([
            "jitka",
            "eva",
            "acme",
        ]);
    });

    it("skips address and gender exclusions for a non-Czech transcript", () => {
        const candidates = rank({
            language: "en",
            turns: turns(
                "Petře, pojď sem.",
                "Byla jsem tam.",
                "Chtěla jsem přijít.",
            ),
        });
        expect(candidates.map((candidate) => candidate.personId)).toContain(
            "petr",
        );
    });

    it("limits the likely group to eight and breaks ties by surname", () => {
        const names = new Map(
            Array.from(
                { length: 10 },
                (_, index) =>
                    [
                        String(index),
                        { name: `Zora ${String.fromCharCode(90 - index)}` },
                    ] as const,
            ),
        );
        expect(
            rank({
                people: names,
                rosterIds: [...names.keys()],
                turns: turns("Dobrý den."),
            }).map((candidate) => candidate.personId),
        ).toEqual(["9", "8", "7", "6", "5", "4", "3", "2"]);
    });
});

describe("speaker candidates on validated rows", () => {
    const frame: LearnRunFrame = {
        revision: 1,
        currentRevision: 1,
        turns: [
            ...turns("Dobrý den."),
            {
                speaker: "speaker_2",
                text: "Dobré ráno.",
                startMs: 1000,
                endMs: 2000,
            },
        ],
        language: "cs",
        provider: null,
        people,
        entities: new Map(),
        relations: new Map(),
        answeredLabels: new Map(),
        recorderPersonId: "jitka",
        confirmedHeardAs: new Set(),
        knownFacts: new Map(),
        dismissed: new Set(),
    };
    const recorder = {
        label: "speaker_1",
        personId: "jitka",
        reason: "Opens the meeting.",
        evidence: ["00:00"],
    };
    const guess = {
        label: "speaker_2",
        personId: "petr",
        reason: "Possible speaker.",
        evidence: [],
        guess: { confidence: 0.9, clues: ["leadership" as const] },
    };
    function validate(speakers: LearnOutput["speakers"]) {
        return validateLearnOutput(
            { speakers, facts: [], corrections: [], newRecords: [] },
            frame,
            { rankSpeakers: true },
        );
    }
    it("uses the same label for padded proposals, turns and existing human answers", () => {
        const input = {
            speakers: [{ ...recorder, label: " A " }],
            facts: [],
            corrections: [],
            newRecords: [],
        };
        const padded = {
            ...frame,
            turns: turns("Dobrý den.").map((turn) => ({
                ...turn,
                speaker: " A ",
            })),
        };
        expect(validateLearnOutput(input, padded).items).toMatchObject([
            { kind: "speaker", preTicked: true, payload: { label: "A" } },
        ]);
        expect(
            validateLearnOutput(input, {
                ...padded,
                answeredLabels: new Map([["A", "petr"]]),
            }).items,
        ).toEqual([]);
    });

    it.each([
        "A",
        " A ",
    ])("recognizes a dismissed speaker-bound fact stored with label %j", (storedLabel) => {
        const input: LearnOutput = {
            speakers: [],
            corrections: [],
            newRecords: [],
            facts: [
                {
                    subject: { speakerLabel: " A " },
                    speakerLabel: " A ",
                    relationKey: "leads",
                    object: { entityId: "project" },
                    start: "00:00",
                    end: "00:00",
                    sensitivity: "none",
                },
            ],
        };
        const padded = {
            ...frame,
            transcriptKey: "transcript",
            turns: turns("Vedu projekt.").map((turn) => ({
                ...turn,
                speaker: " A ",
            })),
            entities: new Map([
                ["project", { typeKey: "project", name: "Orion" }],
            ]),
            relations: new Map([
                [
                    "leads",
                    {
                        subjectTypes: ["person"],
                        objectTypes: ["project"],
                        objectKind: "entity" as const,
                    },
                ],
            ]),
        };
        expect(
            validateLearnOutput(input, padded).items.some(
                (item) => item.kind === "fact",
            ),
        ).toBe(true);
        const result = validateLearnOutput(input, {
            ...padded,
            dismissed: new Set([
                JSON.stringify([
                    "fact",
                    `s:transcript:${storedLabel}`,
                    "leads",
                    "e:project",
                ]),
            ]),
        });
        expect(result.items.some((item) => item.kind === "fact")).toBe(false);
        expect(result.dropped).toMatchObject({ dismissed: 1 });
    });

    it("pre-ticks only a validated recorder proposal and gives both pickers candidates", () => {
        expect(validate([recorder, guess]).items).toMatchObject([
            {
                kind: "speaker",
                preTicked: true,
                payload: {
                    recorder: true,
                    candidates: [
                        { personId: "jitka", reasons: ["recorder"], score: 4 },
                    ],
                },
            },
            {
                kind: "speaker",
                preTicked: false,
                payload: {
                    label: "speaker_2",
                    candidates: [
                        { personId: "jitka", reasons: ["recorder"], score: 4 },
                    ],
                },
            },
        ]);
    });
    it("keeps a dismissed model proposal out of likely results for the same diarized label", () => {
        const result = validateLearnOutput(
            {
                speakers: [{ ...recorder, label: " speaker_1 " }],
                facts: [],
                corrections: [],
                newRecords: [],
            },
            {
                ...frame,
                turns: turns("Dobrý den.").map((turn) => ({
                    ...turn,
                    speaker: " speaker_1 ",
                })),
                dismissed: new Set([
                    JSON.stringify(["speaker", "", " speaker_1 ", "jitka"]),
                ]),
            },
            { rankSpeakers: true },
        );
        expect(result.dropped).toEqual({ dismissed: 1 });
        expect(result.items).toMatchObject([
            { payload: { label: "speaker_1" } },
        ]);
        expect(result.items[0]?.payload).not.toHaveProperty("candidates");
    });

    it("drops conflicting recorder proposals and leaves their labels unticked", () => {
        const result = validate([
            recorder,
            { ...recorder, label: "speaker_2", evidence: ["00:01"] },
        ]);
        expect(result.dropped).toMatchObject({ conflicting: 2 });
        expect(result.items).toMatchObject([
            { preTicked: false, payload: { personId: null } },
            { preTicked: false, payload: { personId: null } },
        ]);
    });
});
