import { normalizeName } from "@/lib/knowledge/name-match";
import {
    labelsFromTurns,
    speakerKey,
} from "@/lib/knowledge/speaker-label-rules";
import { stemmingLanguage, stemVariants } from "@/lib/knowledge/stemming";
import { compareNamesBySurname } from "@/lib/people/name-order";

const USE_RECORDER = true;
const USE_ROSTER = true;
const USE_RECENT_SPEAKERS = true;
const USE_MENTIONS = true;
const EXCLUDE_ADDRESSEES = true;
const EXCLUDE_BY_GENDER = true;
const EXCLUDE_DISMISSED = true;
const DEMOTE_ANSWERED_PEOPLE = true;
const LIKELY_LIMIT = 8;

type Gender = "m" | "f";
type Person = { name: string; aliases?: readonly string[] };
type People = ReadonlyMap<string, Person>;
type NameIndex = Map<string, Set<string>>;
type NameMatches = ReadonlySet<string>;
type LivePeople = Pick<ReadonlySet<string>, "has">;
type AddressMatch = {
    people: NameMatches;
    requiredVocatives?: NameMatches;
};

const givenNames: Record<Gender, ReadonlySet<string>> = {
    f: new Set(
        normalizeName(
            "Alena Anna Barbora Daniela Eliška Eva Hana Helena Ivana Jana Jitka Karolína Kateřina Klára Lenka Lucie Marie Markéta Martina Michaela Monika Pavla Petra Radka Tereza Veronika Vlasta Zuzana",
        ).split(" "),
    ),
    m: new Set(
        normalizeName(
            "Adam Aleš Antonín David Filip František Honza Jakub Jan Jaroslav Jiří Josef Karel Lukáš Marek Martin Matěj Michal Miroslav Ondřej Patrik Pavel Petr Radek Roman Šimon Tomáš Václav Viktor Vojtěch Zdeněk",
        ).split(" "),
    ),
};

const pastForms: Record<Gender, ReadonlySet<string>> = {
    m: new Set(
        "byl nebyl dělal chtěl říkal měl viděl šel musel mohl dostal začal psal".split(
            " ",
        ),
    ),
    f: new Set(
        "byla nebyla dělala chtěla říkala měla viděla šla musela mohla dostala začala psala".split(
            " ",
        ),
    ),
};
const adjectives: Record<Gender, ReadonlySet<string>> = {
    m: new Set(["rád", "sám"]),
    f: new Set(["ráda", "sama"]),
};
const genders = ["m", "f"] as const;
const clitics = new Set(
    "se si ho ji je mu jí mi ti mě tě nám vám jim".split(" "),
);
const wordPattern = /[\p{L}\p{M}]+(?:[-'’][\p{L}\p{M}]+)*/gu;
const capitalized = /^\p{Lu}/u;
const greeting = /^(?:ahoj|čau|prosím|hele|díky|děkuji|děkuju)\s+/iu;
const quote = /„[^“]*“|“[^”]*”|"[^"]*"/gu;
const introductions =
    /(?<![\p{L}\p{M}])(?:jmenuj[ui]\s+se|jsem|tady(?:\s+je)?|u\s+telefonu(?:\s+je)?)\s+([^.!?,;:\n]{1,80})/giu;
const beforeMention =
    /(?<![\p{L}\p{M}])(?:zeptám\s+se|zeptal[ai]?\s+jsem\s+se|řekl[ai]?\s+jsem\s+to|napíšu|zavolám|mluvil[aiy]?\s+(?:jsem|jsme)\s+(?:s|o))\s+([^.!?,;:\n]{1,70})/giu;
const afterMention =
    /([\p{L}\p{M}'’ -]{1,64})\s+(?:to\s+)?(?:říkal[ai]?|říká|řekl[ai]?|psal[ai]?|napsal[ai]?|tady\s+není|tu\s+není|nepřišel|nepřišla)(?![\p{L}\p{M}])/giu;

/** Why a person appears in the Learn speaker picker's likely group, strongest first. */
export type SpeakerCandidateReason =
    | "recorder"
    | "calendar"
    | "history"
    | "mentioned";

/** A person and the positive signals behind their place in the shortlist. */
export interface SpeakerCandidate {
    personId: string;
    reasons: SpeakerCandidateReason[];
    score: number;
    alreadyAnswered?: true;
}

/** Run-local data available to the speaker picker, with history grouped by person. */
export interface SpeakerRankingInput {
    language: string | null;
    locale?: string;
    turns: readonly { speaker: string; text: string }[];
    people: People;
    recorderId: string | null;
    rosterIds: readonly string[];
    recent: ReadonlyMap<string, number>;
    answered: ReadonlyMap<string, string | null>;
    dismissed: readonly { label: string; personId: string }[];
}

function nameGender(name: string): Gender | null {
    const words = name.normalize("NFC").match(wordPattern) ?? [];
    const given = normalizeName(words[0] ?? "");
    const feminineSurname =
        words.length > 1 && /ová$/iu.test(words.at(-1) ?? "");
    if (feminineSurname && givenNames.m.has(given)) return null;
    if (feminineSurname || givenNames.f.has(given)) return "f";
    return givenNames.m.has(given) ? "m" : null;
}

function countGenderForms(text: string, counts: Record<Gender, number>) {
    for (const clause of text
        .normalize("NFC")
        .toLowerCase()
        .split(/[^\p{L}\p{M}\p{Zs}\t]+/u)) {
        const words = clause.match(wordPattern) ?? [];
        for (const [index, word] of words.entries()) {
            const previous = words[index - 1];
            const next = words[index + 1];
            let auxiliary = index - 1;
            while (clitics.has(words[auxiliary] ?? "")) auxiliary--;
            for (const gender of genders) {
                if (
                    (pastForms[gender].has(word) &&
                        (words[auxiliary] === "jsem" || next === "jsem")) ||
                    (adjectives[gender].has(word) &&
                        (previous === "já" ||
                            previous === "jsem" ||
                            next === "bych"))
                ) {
                    counts[gender]++;
                }
            }
        }
    }
}

function vocatives(first: string): string[] {
    const forms = first.endsWith("a")
        ? [`${first.slice(0, -1)}o`]
        : [`${first}e`, `${first}i`, `${first}u`];
    if (first.endsWith("ek")) forms.push(`${first.slice(0, -2)}ku`);
    if (first.endsWith("r")) forms.push(`${first.slice(0, -1)}re`);
    if (first.endsWith("el")) forms.push(`${first.slice(0, -2)}le`);
    if (first.endsWith("er")) forms.push(`${first.slice(0, -2)}re`);
    if (first.endsWith("k")) forms.push(`${first.slice(0, -1)}ku`);
    return forms;
}

function addName(index: NameIndex, name: string, id: string) {
    if (name.length < 3) return;
    const ids = index.get(name) ?? new Set<string>();
    ids.add(id);
    index.set(name, ids);
}

function uniqueLiveName(
    ids: NameMatches,
    live: LivePeople,
): string | undefined {
    let match: string | undefined;
    for (const id of ids) {
        if (!live.has(id)) continue;
        if (match !== undefined) return undefined;
        match = id;
    }
    return match;
}

function hasLiveName(ids: NameMatches, live: LivePeople): boolean {
    for (const id of ids) if (live.has(id)) return true;
    return false;
}

function nameIndexes(people: People, includeVocatives: boolean) {
    const firstNames: NameIndex = new Map();
    const fullNames: NameIndex = new Map();
    const addressForms: NameIndex = new Map();
    for (const [id, person] of people) {
        for (const name of [person.name, ...(person.aliases ?? [])]) {
            const full = normalizeName(name);
            const [first, ...rest] = full.split(" ");
            if (!first) continue;
            addName(firstNames, first, id);
            if (rest.length) addName(fullNames, full, id);
            if (!includeVocatives) continue;
            for (const form of vocatives(first)) {
                if (form === first) continue;
                addName(addressForms, form, id);
                if (rest.length)
                    addName(addressForms, [form, ...rest].join(" "), id);
            }
        }
    }
    return { firstNames, fullNames, addressForms };
}

function addressedPeople(text: string, names: ReturnType<typeof nameIndexes>) {
    const addressed: AddressMatch[] = [];
    function consider(phrase: string, explicit: boolean) {
        const name = phrase.trim();
        const key = normalizeName(name);
        const vocative = names.addressForms.get(key);
        const explicitName = explicit && capitalized.test(name);
        if (!vocative && !explicitName) return;
        const people = new Set([
            ...(names.firstNames.get(key) ?? []),
            ...(names.fullNames.get(key) ?? []),
            ...(vocative ?? []),
        ]);
        if (people.size > 0) {
            addressed.push({
                people,
                ...(!explicitName ? { requiredVocatives: vocative } : {}),
            });
        }
    }

    for (const sentence of text.match(/[^.!?;:\n]+[.!?]?/gu) ?? []) {
        const question = sentence.endsWith("?");
        const clauses = sentence.replace(/[.!?]$/u, "").split(",");
        const first = clauses[0]?.trim() ?? "";
        consider(first.replace(greeting, ""), clauses.length > 1 || question);
        for (const clause of clauses.slice(1, -1)) consider(clause, false);
        if (clauses.length > 1) consider(clauses.at(-1) ?? "", true);
    }
    return addressed;
}

function mentions(
    text: string,
    names: ReturnType<typeof nameIndexes>,
    fullNamePrefixes: ReadonlyMap<
        string,
        readonly { parts: string[][]; ids: NameMatches }[]
    >,
    wordForms: (word: string) => string[],
    firstMentions: Set<NameMatches>,
    fullMentions: Set<NameMatches>[],
) {
    const tokens = (text.match(/[\p{L}\p{M}]+/gu) ?? []).map((raw) => ({
        raw,
        key: normalizeName(raw),
    }));
    for (const [index, { raw, key }] of tokens.entries()) {
        const first = capitalized.test(raw)
            ? names.firstNames.get(key)
            : undefined;
        if (first) firstMentions.add(first);
        const matched = new Set<NameMatches>();
        const forms = wordForms(key);
        for (const form of forms) {
            for (const { parts, ids } of fullNamePrefixes.get(form) ?? []) {
                if (
                    parts.every((options, offset) => {
                        const word = tokens[index + offset + 1]?.key;
                        return (
                            word !== undefined &&
                            wordForms(word).some((variant) =>
                                options.includes(variant),
                            )
                        );
                    })
                )
                    matched.add(ids);
            }
        }
        if (matched.size > 0) fullMentions.push(matched);
    }
}

function mentionAtEdge(
    phrase: string,
    side: "first" | "last",
    names: ReturnType<typeof nameIndexes>,
    inflected?: (word: string) => NameMatches,
): NameMatches[] {
    const matches: NameMatches[] = [];
    const words = phrase.match(wordPattern) ?? [];
    for (let count = Math.min(4, words.length); count > 0; count--) {
        const edge =
            side === "first" ? words.slice(0, count) : words.slice(-count);
        if (!capitalized.test(edge[0] ?? "")) continue;
        const key = normalizeName(edge.join(" "));
        const ids =
            count === 1 ? names.firstNames.get(key) : names.fullNames.get(key);
        if (ids) matches.push(ids);
        if (count === 1 && inflected) {
            const stems = inflected(key);
            if (stems.size > 0) matches.push(stems);
        }
    }
    return matches;
}

function transcriptClues(
    input: Pick<SpeakerRankingInput, "people" | "turns">,
    language: string | null,
    scanMentions: boolean,
) {
    const useCzech = language === "cs";
    const names = nameIndexes(input.people, useCzech);
    const firstMentions = new Set<NameMatches>();
    const fullMentions: Set<NameMatches>[] = [];
    const edgeMentions: NameMatches[][] = [];
    const addresses = new Map<string, AddressMatch[]>();
    const genderForms = new Map<string, Record<Gender, number>>();
    const cachedForms = new Map<string, string[]>();
    const wordForms = (word: string) => {
        const cached = cachedForms.get(word);
        if (cached) return cached;
        const forms = language
            ? [
                  ...new Set([
                      word,
                      ...stemVariants(word, language).filter(
                          (stem) => stem.length >= 3,
                      ),
                  ]),
              ]
            : [word];
        cachedForms.set(word, forms);
        return forms;
    };
    const prefixes = new Map<
        string,
        { parts: string[][]; ids: NameMatches }[]
    >();
    if (scanMentions) {
        for (const [name, ids] of names.fullNames) {
            const [first, ...rest] = name.split(" ");
            if (!first) continue;
            const parts = rest.map(wordForms);
            for (const form of wordForms(first)) {
                const matches = prefixes.get(form) ?? [];
                matches.push({ parts, ids });
                prefixes.set(form, matches);
            }
        }
    }
    const firstNameStems: NameIndex = new Map();
    if (useCzech && scanMentions) {
        for (const [name, ids] of names.firstNames) {
            for (const stem of wordForms(name)) {
                for (const id of ids) addName(firstNameStems, stem, id);
            }
        }
    }
    const inflected = (word: string) =>
        new Set(
            wordForms(word).flatMap((stem) => [
                ...(firstNameStems.get(stem) ?? []),
            ]),
        );
    for (const turn of input.turns) {
        const label = speakerKey(turn.speaker);
        if (scanMentions)
            mentions(
                turn.text,
                names,
                prefixes,
                wordForms,
                firstMentions,
                fullMentions,
            );
        if (!useCzech) continue;
        const text = turn.text.replace(quote, " ");
        if (scanMentions) {
            for (const match of text.matchAll(introductions)) {
                const matches = mentionAtEdge(match[1] ?? "", "first", names);
                if (matches.length > 0) edgeMentions.push(matches);
            }
            for (const [pattern, side] of [
                [beforeMention, "first"],
                [afterMention, "last"],
            ] as const) {
                for (const match of text.matchAll(pattern)) {
                    const matches = mentionAtEdge(
                        match[1] ?? "",
                        side,
                        names,
                        inflected,
                    );
                    if (matches.length > 0) edgeMentions.push(matches);
                }
            }
        }
        const matches = addressedPeople(text, names);
        if (matches.length > 0) {
            const held = addresses.get(label) ?? [];
            held.push(...matches);
            addresses.set(label, held);
        }
        const counts = genderForms.get(label) ?? { m: 0, f: 0 };
        countGenderForms(text, counts);
        genderForms.set(label, counts);
    }
    return {
        firstMentions,
        fullMentions,
        edgeMentions,
        addresses,
        genderForms,
    };
}

function resolveTranscriptNames(
    {
        firstMentions,
        fullMentions,
        edgeMentions,
    }: ReturnType<typeof transcriptClues>,
    live: LivePeople,
) {
    const mentioned = new Set<string>();
    for (const ids of firstMentions) {
        const id = uniqueLiveName(ids, live);
        if (id) mentioned.add(id);
    }
    for (const matches of fullMentions) {
        const found = new Set<string>();
        for (const ids of matches) {
            const id = uniqueLiveName(ids, live);
            if (id) found.add(id);
        }
        if (found.size === 1) {
            const [id] = found;
            mentioned.add(id);
        }
    }
    for (const matches of edgeMentions) {
        const best = matches.find((ids) => hasLiveName(ids, live));
        const id = best && uniqueLiveName(best, live);
        if (id) mentioned.add(id);
    }
    return mentioned;
}

function resolveAddressees(
    addresses: ReadonlyMap<string, AddressMatch[]>,
    live: LivePeople,
) {
    const addressees = new Map<string, Set<string>>();
    for (const [label, matches] of addresses) {
        const ids = new Set<string>();
        for (const match of matches) {
            if (
                match.requiredVocatives &&
                !hasLiveName(match.requiredVocatives, live)
            )
                continue;
            const id = uniqueLiveName(match.people, live);
            if (id) ids.add(id);
        }
        if (ids.size > 0) addressees.set(label, ids);
    }
    return addressees;
}

function genderExclusions(
    people: People,
    forms: ReadonlyMap<string, Record<Gender, number>>,
    live: LivePeople,
) {
    const exclusions = new Map<string, ReadonlySet<string>>();
    if (forms.size === 0) return exclusions;
    const byGender = { m: new Set<string>(), f: new Set<string>() };
    for (const [id, { name }] of people) {
        if (!live.has(id)) continue;
        const gender = nameGender(name);
        if (gender) byGender[gender].add(id);
    }
    for (const [label, { m, f }] of forms) {
        if (m >= 2 && f === 0) exclusions.set(label, byGender.f);
        if (f >= 2 && m === 0) exclusions.set(label, byGender.m);
    }
    return exclusions;
}

/** Return per-label exclusions for offline measurement, ignoring both ranking switches. */
export function speakerExclusions(
    input: Pick<SpeakerRankingInput, "language" | "turns" | "people">,
    livePeople?: ReadonlySet<string>,
): Map<string, { address: ReadonlySet<string>; gender: ReadonlySet<string> }> {
    if (stemmingLanguage(input.language) !== "cs") return new Map();
    const live = livePeople ?? input.people;
    const clues = transcriptClues(input, "cs", false);
    const address = resolveAddressees(clues.addresses, live);
    const gender = genderExclusions(input.people, clues.genderForms, live);
    const empty = new Set<string>();
    return new Map(
        labelsFromTurns(input.turns).map((label) => [
            label,
            {
                address: address.get(label) ?? empty,
                gender: gender.get(label) ?? empty,
            },
        ]),
    );
}

/**
 * Rank up to eight people for every unanswered label. The run's review
 * locale, the Organization account's for Organization runs, decides membership
 * at a tied cutoff. The picker reorders the stored people in the viewer's locale.
 * Scores are available for offline replay.
 */
export function rankSpeakerCandidates(
    input: SpeakerRankingInput,
    wasDismissed?: (label: string, personId: string) => boolean,
    { excludeAddressees = EXCLUDE_ADDRESSEES } = {},
): Map<string, SpeakerCandidate[]> {
    return prepareSpeakerCandidateRanking(input, wasDismissed, {
        excludeAddressees,
    })(input.recent);
}

/** Prepare speaker signals and tie order, resolving name ambiguity against the live set at scoring. */
export function prepareSpeakerCandidateRanking(
    input: Omit<SpeakerRankingInput, "recent">,
    wasDismissed?: (label: string, personId: string) => boolean,
    { excludeAddressees = EXCLUDE_ADDRESSEES } = {},
): (
    recent: ReadonlyMap<string, number>,
    livePeople?: ReadonlySet<string>,
) => Map<string, SpeakerCandidate[]> {
    const answeredLabels = new Set([...input.answered.keys()].map(speakerKey));
    const labels = labelsFromTurns(input.turns).filter(
        (label) => !answeredLabels.has(label),
    );
    if (labels.length === 0 || input.people.size === 0) return () => new Map();

    const alreadyNamed = new Set(input.answered.values());
    const recorder =
        USE_RECORDER && !alreadyNamed.has(input.recorderId)
            ? input.recorderId
            : null;
    const language = stemmingLanguage(input.language);
    const clues = transcriptClues(input, language, USE_MENTIONS);
    const excludedByGender = genderExclusions(
        input.people,
        clues.genderForms,
        input.people,
    );
    const roster = new Set(input.rosterIds);
    const comparisons = compareNamesBySurname(input.locale ?? "cs-CZ");
    const people = [...input.people]
        .map(([personId, { name }]) => ({
            personId,
            name,
            recorder: personId === recorder,
            invited: USE_ROSTER && roster.has(personId),
            alreadyAnswered:
                DEMOTE_ANSWERED_PEOPLE && alreadyNamed.has(personId),
        }))
        .sort(
            (a, b) =>
                comparisons(a.name, b.name) ||
                (a.personId < b.personId
                    ? -1
                    : Number(a.personId > b.personId)),
        );
    const eligibleByLabel = labels.map((label) => {
        const excluded = excludedByGender.get(label);
        const dismissed = new Set(
            input.dismissed
                .filter((entry) => speakerKey(entry.label) === label)
                .map((entry) => entry.personId),
        );
        const eligible = people.flatMap((person) => {
            const { personId, recorder, invited, alreadyAnswered } = person;
            if (EXCLUDE_BY_GENDER && excluded?.has(personId)) return [];
            if (
                EXCLUDE_DISMISSED &&
                (dismissed.has(personId) || wasDismissed?.(label, personId))
            )
                return [];
            return [
                {
                    personId,
                    recorder,
                    invited,
                    alreadyAnswered,
                },
            ];
        });
        return [label, eligible] as const;
    });

    return (recent, livePeople) => {
        const live = livePeople ?? input.people;
        const mentioned = resolveTranscriptNames(clues, live);
        const addressees = resolveAddressees(clues.addresses, live);
        if (USE_MENTIONS)
            for (const addressed of addressees.values())
                for (const id of addressed) mentioned.add(id);
        const history = new Map<string, number>();
        let highest = 0;
        if (USE_RECENT_SPEAKERS) {
            for (const [id, count] of recent) {
                if (
                    id === input.recorderId ||
                    !input.people.has(id) ||
                    !live.has(id)
                )
                    continue;
                history.set(id, 2 * count);
                highest = Math.max(highest, count);
            }
        }
        return new Map(
            eligibleByLabel.map(([label, people]) => {
                const likely: SpeakerCandidate[] = [];
                const addressed = addressees.get(label);
                for (const person of people) {
                    const isAddressed = addressed?.has(person.personId);
                    if (
                        !live.has(person.personId) ||
                        (excludeAddressees && isAddressed)
                    )
                        continue;
                    const signals = [
                        ["recorder", person.recorder ? 4 * (highest + 1) : 0],
                        ["calendar", person.invited ? 2 * (highest + 1) : 0],
                        ["history", history.get(person.personId) ?? 0],
                        [
                            "mentioned",
                            Number(
                                mentioned.has(person.personId) && !isAddressed,
                            ),
                        ],
                    ] as const;
                    const score = signals.reduce(
                        (sum, [, weight]) => sum + weight,
                        0,
                    );
                    if (score <= 0) continue;
                    likely.push({
                        personId: person.personId,
                        reasons: signals.flatMap(([reason, weight]) =>
                            weight ? [reason] : [],
                        ),
                        score,
                        ...(person.alreadyAnswered
                            ? { alreadyAnswered: true }
                            : {}),
                    });
                }
                return [
                    label,
                    likely
                        .sort((a, b) => b.score - a.score)
                        .slice(0, LIKELY_LIMIT)
                        .sort(
                            (a, b) =>
                                Number(Boolean(a.alreadyAnswered)) -
                                Number(Boolean(b.alreadyAnswered)),
                        ),
                ];
            }),
        );
    };
}
