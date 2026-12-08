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

function uniqueName(ids: ReadonlySet<string> | undefined): string | undefined {
    return ids?.size === 1 ? ids.values().next().value : undefined;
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
    const addressed = new Set<string>();
    function consider(phrase: string, explicit: boolean) {
        const name = phrase.trim();
        const key = normalizeName(name);
        const vocative = names.addressForms.get(key);
        if (!vocative && (!explicit || !capitalized.test(name))) return;
        const id = uniqueName(
            new Set([
                ...(names.firstNames.get(key) ?? []),
                ...(names.fullNames.get(key) ?? []),
                ...(vocative ?? []),
            ]),
        );
        if (id) addressed.add(id);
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
        readonly { parts: string[][]; personId: string }[]
    >,
    wordForms: (word: string) => string[],
    mentioned: Set<string>,
) {
    const tokens = (text.match(/[\p{L}\p{M}]+/gu) ?? []).map((raw) => ({
        raw,
        key: normalizeName(raw),
    }));
    for (const [index, { raw, key }] of tokens.entries()) {
        const first = capitalized.test(raw)
            ? uniqueName(names.firstNames.get(key))
            : undefined;
        if (first) mentioned.add(first);
        const matched = new Set<string>();
        const forms = wordForms(key);
        for (const form of forms) {
            for (const { parts, personId } of fullNamePrefixes.get(form) ??
                []) {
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
                    matched.add(personId);
            }
        }
        const full = uniqueName(matched);
        if (full) mentioned.add(full);
    }
}

function mentionAtEdge(
    phrase: string,
    side: "first" | "last",
    names: ReturnType<typeof nameIndexes>,
    inflected?: (word: string) => string | undefined,
): string | undefined {
    const words = phrase.match(wordPattern) ?? [];
    for (let count = Math.min(4, words.length); count > 0; count--) {
        const edge =
            side === "first" ? words.slice(0, count) : words.slice(-count);
        if (!capitalized.test(edge[0] ?? "")) continue;
        const key = normalizeName(edge.join(" "));
        const ids =
            count === 1 ? names.firstNames.get(key) : names.fullNames.get(key);
        if (ids) return uniqueName(ids);
        if (count === 1) return inflected?.(key);
    }
}

function transcriptClues(
    input: Pick<SpeakerRankingInput, "people" | "turns">,
    language: string | null,
    scanAddresses: boolean,
) {
    const useCzech = language === "cs";
    const names = nameIndexes(input.people, useCzech && scanAddresses);
    const mentioned = new Set<string>();
    const addressees = new Map<string, Set<string>>();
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
        { parts: string[][]; personId: string }[]
    >();
    if (USE_MENTIONS) {
        for (const [name, ids] of names.fullNames) {
            const personId = uniqueName(ids);
            if (!personId) continue;
            const [first, ...rest] = name.split(" ");
            if (!first) continue;
            const parts = rest.map(wordForms);
            for (const form of wordForms(first)) {
                const matches = prefixes.get(form) ?? [];
                matches.push({ parts, personId });
                prefixes.set(form, matches);
            }
        }
    }
    const firstNameStems: NameIndex = new Map();
    if (useCzech && USE_MENTIONS) {
        for (const [name, ids] of names.firstNames) {
            for (const stem of wordForms(name)) {
                for (const id of ids) addName(firstNameStems, stem, id);
            }
        }
    }
    const inflected = (word: string) =>
        uniqueName(
            new Set(
                wordForms(word).flatMap((stem) => [
                    ...(firstNameStems.get(stem) ?? []),
                ]),
            ),
        );
    for (const turn of input.turns) {
        const label = speakerKey(turn.speaker);
        if (USE_MENTIONS)
            mentions(turn.text, names, prefixes, wordForms, mentioned);
        if (!useCzech) continue;
        const text = turn.text.replace(quote, " ");
        if (USE_MENTIONS) {
            for (const match of text.matchAll(introductions)) {
                const id = mentionAtEdge(match[1] ?? "", "first", names);
                if (id) mentioned.add(id);
            }
            for (const [pattern, side] of [
                [beforeMention, "first"],
                [afterMention, "last"],
            ] as const) {
                for (const match of text.matchAll(pattern)) {
                    const id = mentionAtEdge(
                        match[1] ?? "",
                        side,
                        names,
                        inflected,
                    );
                    if (id) mentioned.add(id);
                }
            }
        }
        if (scanAddresses) {
            const ids = addressees.get(label) ?? new Set<string>();
            for (const id of addressedPeople(text, names)) {
                ids.add(id);
                if (USE_MENTIONS) mentioned.add(id);
            }
            if (ids.size) addressees.set(label, ids);
        }
        if (EXCLUDE_BY_GENDER) {
            const counts = genderForms.get(label) ?? { m: 0, f: 0 };
            countGenderForms(text, counts);
            genderForms.set(label, counts);
        }
    }
    return { mentioned, addressees, genderForms };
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

/** Prepare speaker signals and tie order before reading publication-sensitive history. */
export function prepareSpeakerCandidateRanking(
    input: Omit<SpeakerRankingInput, "recent">,
    wasDismissed?: (label: string, personId: string) => boolean,
    { excludeAddressees = EXCLUDE_ADDRESSEES } = {},
): (
    recent: ReadonlyMap<string, number>,
    livePeople?: ReadonlySet<string>,
) => Map<string, SpeakerCandidate[]> {
    const answered = new Map(
        [...input.answered].map(([label, id]) => [speakerKey(label), id]),
    );
    const labels = labelsFromTurns(input.turns).filter(
        (label) => !answered.has(label),
    );
    if (labels.length === 0 || input.people.size === 0) return () => new Map();

    const alreadyNamed = new Set(answered.values());
    const recorder =
        USE_RECORDER && !alreadyNamed.has(input.recorderId)
            ? input.recorderId
            : null;
    const language = stemmingLanguage(input.language);
    const { mentioned, addressees, genderForms } = transcriptClues(
        input,
        language,
        excludeAddressees || USE_MENTIONS,
    );
    const roster = new Set(input.rosterIds);
    const comparisons = compareNamesBySurname(input.locale ?? "cs-CZ");
    const people = [...input.people]
        .map(([personId, { name }]) => ({
            personId,
            name,
            gender:
                language === "cs" && EXCLUDE_BY_GENDER
                    ? nameGender(name)
                    : null,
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
        const counts = genderForms.get(label);
        const gender =
            counts &&
            genders.find(
                (value) =>
                    counts[value] >= 2 &&
                    counts[value === "m" ? "f" : "m"] === 0,
            );
        const dismissed = new Set(
            input.dismissed
                .filter((entry) => speakerKey(entry.label) === label)
                .map((entry) => entry.personId),
        );
        const addressed = addressees.get(label);
        const eligible = people.flatMap((person) => {
            const { personId, recorder, invited, alreadyAnswered } = person;
            const isAddressed = addressed?.has(personId);
            if (excludeAddressees && isAddressed) return [];
            if (gender && person.gender && person.gender !== gender) return [];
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
                    mentioned: mentioned.has(personId) && !isAddressed,
                    alreadyAnswered,
                },
            ];
        });
        return [label, eligible] as const;
    });

    return (recent, livePeople) => {
        const history = new Map<string, number>();
        let highest = 0;
        if (USE_RECENT_SPEAKERS) {
            for (const [id, count] of recent) {
                if (
                    id === input.recorderId ||
                    !input.people.has(id) ||
                    (livePeople && !livePeople.has(id))
                )
                    continue;
                history.set(id, 2 * count);
                highest = Math.max(highest, count);
            }
        }
        return new Map(
            eligibleByLabel.map(([label, people]) => {
                const likely: SpeakerCandidate[] = [];
                for (const person of people) {
                    if (livePeople && !livePeople.has(person.personId))
                        continue;
                    const signals = [
                        ["recorder", person.recorder ? 4 * (highest + 1) : 0],
                        ["calendar", person.invited ? 2 * (highest + 1) : 0],
                        ["history", history.get(person.personId) ?? 0],
                        ["mentioned", Number(person.mentioned)],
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
