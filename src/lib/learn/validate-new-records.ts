/**
 * The people and things a Learn answer proposes to add (`newRecords`), as
 * the validation keeps them (`validate.ts`). Pure.
 *
 * - A name the Almanac already has (a person's name or nickname, a thing's
 *   name or nickname, the thing's own type first) is not new: the ref
 *   stands for that record, and what refers to it is checked as usual.
 *   Two people of that name name neither, and nothing refers to it.
 * - A thing takes one of the types a new thing may take; a person none.
 * - The name must be said where its evidence is (inflected as Czech says
 *   it), or be what a correction the answer proposes for it writes there:
 *   a record named only by a misheard form is still found.
 * - One record per name (and type): refs that name it again join it. A
 *   ref defined twice, differently, stands for nothing.
 * - A record a person rejected before is not proposed again, on any
 *   recording of the scope (`["new", kind, type, name]`, dismissed
 *   scope-wide), and nothing refers to it.
 */

import {
    anchorMatches,
    anchorsOverlap,
} from "@/lib/knowledge/correction-anchors";
import {
    type MatchReason,
    NameIndex,
    type WordStemmer,
} from "@/lib/knowledge/name-match";
import { stemmingLanguage, stemVariants } from "@/lib/knowledge/stemming";
import { deniedTopicOf } from "@/lib/knowledge/vocabulary-core";
import {
    acronymParts,
    heardIsFirstNameOnly,
    isNameWord,
    nameParts,
    nameWords,
} from "@/lib/learn/name-match";
import {
    classifyNewRecordName,
    cleanNewPersonName,
    hasSurname,
    isUnusualName,
    type NewRecordName,
    newRecordNameIdentity,
    personNameWords,
} from "@/lib/learn/new-record-names";
import { type RecordTarget, recordNameKey } from "@/lib/learn/new-refs";
import type {
    LearnCorrection,
    LearnNewRecord,
    SpeakerProposalContext,
} from "@/lib/learn/output";
import type { TranscriptTurn } from "@/lib/transcription/turns";

export const MAX_NEW_RECORDS = 20;
const MAX_KEY_THINGS = 3;

/** Turns either side of an evidence turn the name may be said in. */
const EVIDENCE_RADIUS = 1;
/**
 * Lookup matches that may make a new record a known one, misheard. Not a
 * known name inside a longer one ("Google" in "Google Cloud Platform"),
 * nor trigrams alone; and for a person not word forms either, which join
 * "Martina Nováková" with Martin Novák and "Pavla" with Pavel.
 */
const MAYBE_REASONS: Record<"person" | "entity", ReadonlySet<MatchReason>> = {
    person: new Set(["exact", "token", "edit"]),
    entity: new Set(["exact", "token", "edit", "stem"]),
};

export interface NewRecordPayload extends SpeakerProposalContext {
    ref: string;
    kind: "person" | "entity";
    /** The thing's type; null for a person. */
    typeKey: string | null;
    name: string;
    evidenceMs: number[];
    reason: string;
    /** The label this person speaks under, where the answer said so. */
    speakerLabel?: string;
    /** A person named by one word: a first name, most likely. */
    onlyFirstName?: true;
    /**
     * A record the Almanac has whose name is close to this one (a misheard
     * "Weltrix" for Veltrix): the reviewer is asked whether it is that one.
     */
    maybe?: RecordTarget;
}

export interface NewRecordCandidate {
    kind: "new_record";
    fingerprint: string;
    preTicked: false;
    payload: NewRecordPayload;
}

export type NewRecordDrop =
    | "conflicting"
    | "sensitive"
    | "badType"
    | "badTime"
    | "notInEvidence"
    | "invalidName"
    | "insufficientGrounds"
    | "ambiguousName"
    | "dismissed"
    | "budget";

export interface NewRecordsFrame {
    kind?: "audio" | "mail";
    turns: readonly TranscriptTurn[];
    people: ReadonlyMap<string, { name: string; aliases?: readonly string[] }>;
    entities: ReadonlyMap<
        string,
        { typeKey: string; name: string; aliases?: readonly string[] }
    >;
    /** The types a new thing may take in the run's scope. */
    entityTypes?: ReadonlySet<string>;
    /** Names of things a curator rejected in the run's scope. */
    rejectedThings?: readonly string[];
    /** The transcript's language: names are compared in their forms. */
    language?: string | null;
    newRecordMemory?: {
        itemId: string;
        sightings: readonly NewRecordSighting[];
    };
    corrected?: readonly Pick<
        LearnCorrection,
        "turnIndex" | "charStart" | "charEnd"
    >[];
}

export type NewRecordSighting = NewRecordName & { itemId: string };

export interface NewRecordReferences {
    /** A known record, the original new ref, or nothing if validation dropped it. */
    resolve: (ref: string) => RecordTarget | { newRef: string } | undefined;
    /** A kept record by its ref. */
    record: (ref: string) => NewRecordPayload | undefined;
    /** How a kept record is keyed where a node's key is (`nodeKey`). */
    keyOf: (ref: string) => string;
}

export interface NewRecords extends NewRecordReferences {
    items: NewRecordCandidate[];
    seenNewRecords: NewRecordName[];
    recurrenceSightings: NewRecordSighting[];
    /** Speakers the answer said these records are, known or new. */
    speakers: {
        label: string;
        target: { personId: string } | { newRef: string };
        evidenceMs: number[];
        reason: string;
    }[];
}

/** How a new record's rejection is remembered, whatever it was proposed on. */
export function newRecordFingerprint(
    kind: "person" | "entity",
    typeKey: string | null,
    name: string,
): string {
    return JSON.stringify([
        "new",
        kind,
        kind === "person" ? null : typeKey,
        recordNameKey(name),
    ]);
}

/**
 * Whether a heard name `a` is a known name `b` (letters only, lower case)
 * misheard or shortened: they differ by an edit (two, from seven letters
 * on), or, with `shortened`, `a` starts `b` (four letters at least: "evita"
 * for "evitadb"). Never `b` starting `a`: "orbitaserver" is something
 * besides Orbita, and "holubova" someone besides Holub.
 */
export function close(a: string, b: string, shortened = true): boolean {
    if (!a || !b || a === b) return a === b && a.length > 0;
    if (shortened && a.length >= 4 && b.startsWith(a)) return true;
    const limit = Math.min(a.length, b.length) >= 7 ? 2 : 1;
    if (
        Math.min(a.length, b.length) < 4 ||
        Math.abs(a.length - b.length) > limit
    ) {
        return false;
    }
    let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
    for (let i = 1; i <= a.length; i++) {
        const current = [i];
        for (let j = 1; j <= b.length; j++) {
            current[j] = Math.min(
                (previous[j] ?? 0) + 1,
                (current[j - 1] ?? 0) + 1,
                (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
            );
        }
        previous = current;
    }
    return (previous[b.length] ?? limit + 1) <= limit;
}

/** Whether every word of `name` is said in `texts`, inflected or not. */
export function nameSaidIn(
    name: string,
    texts: readonly string[],
    kind: NewRecordName["kind"] = "person",
): boolean {
    if (kind === "entity")
        return !mentionPositions(name, texts.map(mentionText), kind).next()
            .done;
    const words = texts.flatMap((text) => nameWords(text));
    const parts = nameParts(name);
    const acronyms = acronymParts(name);
    if (parts.length === 0) {
        // One letter, or only a title: the words as they stand.
        const wanted = nameWords(name).join(" ");
        return (
            wanted.length > 0 &&
            texts.some((text) =>
                ` ${nameWords(text).join(" ")} `.includes(` ${wanted} `),
            )
        );
    }
    return parts.every((part) =>
        words.some((word) => isNameWord(word, part, acronyms.has(part))),
    );
}

function significantPart(word: string) {
    return [...word].length === 1 || /\p{N}/u.test(word);
}

function thingNameParts(name: string): string[] {
    const parts =
        name.normalize("NFC").match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*|[^\s]/gu) ??
        [];
    return parts.map((part) =>
        part.replace(/\p{L}[\p{L}\p{M}]*/gu, (letters) =>
            letters.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase(),
        ),
    );
}

function thingWordMatches(
    word: string,
    part: string,
    acronym: boolean,
    language: string | null = "cs",
): boolean {
    if (word === part) return true;
    if (!language || significantPart(word) || significantPart(part))
        return false;
    if (language === "cs") return isNameWord(word, part, acronym);
    const forms = stemVariants(part, language);
    return stemVariants(word, language).some((form) => forms.includes(form));
}

/** Whether the same complete thing name is written in another word form. */
export function sameInflectedThingName(
    name: string,
    previous: string,
    language: string | null,
): boolean {
    if (recordNameKey(name) === recordNameKey(previous)) return true;
    if (!language) return false;
    const words = thingNameParts(name);
    const previousWords = thingNameParts(previous);
    if (words.length === 0 || words.length !== previousWords.length)
        return false;
    const acronyms = acronymParts(name);
    const priorAcronyms = acronymParts(previous);
    return words.every((word, index) => {
        const prior = previousWords[index] ?? "";
        return (
            thingWordMatches(word, prior, priorAcronyms.has(prior), language) ||
            thingWordMatches(prior, word, acronyms.has(word), language)
        );
    });
}

function sameSeenName(
    name: string,
    previous: string,
    language: string | null,
): boolean {
    if (sameInflectedThingName(name, previous, language)) return true;
    if (!language) return false;
    const parts = thingNameParts(name);
    const previousParts = thingNameParts(previous);
    if (parts.length === 0 || parts.length !== previousParts.length)
        return false;
    return parts.every((word, index) => {
        const previousWord = previousParts[index] ?? "";
        return (
            word === previousWord ||
            (!significantPart(word) &&
                !significantPart(previousWord) &&
                close(word, previousWord, false) &&
                stemVariants(word, language).some((form) =>
                    stemVariants(previousWord, language).includes(form),
                ))
        );
    });
}

function mentionText(text: string) {
    const thingParts = thingNameParts(text);
    return {
        personWords: nameWords(text),
        thingParts,
        thingWords: thingParts.filter(isThingWord),
    };
}

function isThingWord(part: string): boolean {
    return /^[\p{L}\p{N}]/u.test(part);
}

function* mentionPositions(
    name: string,
    texts: readonly ReturnType<typeof mentionText>[],
    kind: NewRecordName["kind"],
    language: string | null = "cs",
) {
    const parts = kind === "entity" ? thingNameParts(name) : nameParts(name);
    if (!parts.length) return;
    const hasSymbols =
        kind === "entity" && parts.some((part) => !isThingWord(part));
    const acronyms = acronymParts(name);
    const matches =
        kind === "entity"
            ? (word: string, part: string, acronym: boolean) =>
                  thingWordMatches(word, part, acronym, language)
            : isNameWord;
    let start = 0;
    for (const text of texts) {
        const words =
            kind === "person"
                ? text.personWords
                : hasSymbols
                  ? text.thingParts
                  : text.thingWords;
        for (let index = 0; index < words.length; index++) {
            const said = parts.every((part, offset) =>
                matches(words[index + offset] ?? "", part, acronyms.has(part)),
            );
            if (said) yield start + index;
        }
        start += words.length;
    }
}

export function validateNewRecords(
    records: readonly LearnNewRecord[],
    corrections: readonly LearnCorrection[],
    frame: NewRecordsFrame,
    {
        startOf,
        dismissed,
        drop,
        settleCorrections,
    }: {
        /** The start of the turn a clock names, or null. */
        startOf: (clock: string) => number | null;
        /** Whether a person dismissed this fingerprint (counted if so). */
        dismissed: (fingerprint: string) => boolean;
        drop: (reason: NewRecordDrop) => void;
        settleCorrections: (refs: NewRecordReferences) => {
            correctedRefs: ReadonlySet<string>;
            claimedRefs: ReadonlySet<string>;
        };
    },
): NewRecords {
    const turns = frame.turns;
    const peopleByName = new Map<string, string[]>();
    for (const [id, person] of frame.people) {
        for (const name of [person.name, ...(person.aliases ?? [])]) {
            const key = recordNameKey(name);
            const ids = peopleByName.get(key) ?? [];
            if (!ids.includes(id)) ids.push(id);
            peopleByName.set(key, ids);
        }
    }
    const entitiesByName = new Map<string, { id: string; typeKey: string }[]>();
    for (const [id, entity] of frame.entities) {
        for (const name of [entity.name, ...(entity.aliases ?? [])]) {
            const key = recordNameKey(name);
            const found = entitiesByName.get(key) ?? [];
            if (!found.some((one) => one.id === id)) {
                found.push({ id, typeKey: entity.typeKey });
            }
            entitiesByName.set(key, found);
        }
    }
    const turnAt = (ms: number) => {
        let best = 0;
        turns.forEach((turn, index) => {
            const held = turns[best] as TranscriptTurn;
            if (Math.abs(turn.startMs - ms) < Math.abs(held.startMs - ms)) {
                best = index;
            }
        });
        return best;
    };
    /**
     * The evidence that names a speaker: where that label speaks (an
     * introduction) or answers next (addressed by name). A name said
     * elsewhere is about someone, not proof of who speaks; and whether
     * more than a first name backs the speaker is judged on these alone.
     * The turn itself must say the name (any word of it, or of `names`):
     * the label speaking near the name proves nothing.
     */
    const speakingAs = (
        label: string,
        names: readonly string[],
        evidenceMs: readonly number[],
    ) =>
        evidenceMs.filter((ms) => {
            const at = turnAt(ms);
            const text = turns[at]?.text ?? "";
            return (
                (turns[at]?.speaker === label ||
                    turns[at + 1]?.speaker === label) &&
                names.some((name) => {
                    const parts = nameParts(name);
                    return parts.length === 0
                        ? nameSaidIn(name, [text])
                        : parts.some((part) => nameSaidIn(part, [text]));
                })
            );
        });
    // Known names, matched as the lookups match them: by word forms in the
    // transcript's language, a letter off, or inside a longer name.
    const index = new NameIndex([
        ...[...frame.people].map(([id, person]) => ({
            id,
            names: [person.name, ...(person.aliases ?? [])],
        })),
        ...[...frame.entities].map(([id, entity]) => ({
            id,
            names: [entity.name, ...(entity.aliases ?? [])],
        })),
    ]);
    const language = stemmingLanguage(frame.language);
    const stemmer: WordStemmer | undefined = language
        ? { key: language, stem: (word) => stemVariants(word, language) }
        : undefined;
    /**
     * The one known record of that kind whose name is close to `name` (of
     * the same type, for a thing, when one is): none when several are.
     * Close is a match the lookups make (`MAYBE_REASONS`: a first name
     * only one person has, a letter off, a thing's word forms: "Summitu"
     * for North Summit), a surname or a thing's name a letter or two off, or
     * one starting the other ("Evita" for evitaDB).
     */
    const maybeOf = (
        kind: "person" | "entity",
        typeKey: string | null,
        name: string,
    ): { maybe?: RecordTarget } => {
        const found = new Set(
            index
                .match(name, stemmer)
                .filter((match) => MAYBE_REASONS[kind].has(match.reason))
                .map((match) => match.id),
        );
        if (kind === "person") {
            const surname = nameWords(name).at(-1) ?? "";
            for (const [id, person] of frame.people) {
                if (
                    nameParts(name).length >= 2 &&
                    nameParts(person.name).length >= 2 &&
                    close(surname, nameWords(person.name).at(-1) ?? "", false)
                ) {
                    found.add(id);
                }
            }
            const people = [...found].filter((id) => frame.people.has(id));
            const [only] = people;
            return people.length === 1 && only
                ? { maybe: { personId: only } }
                : {};
        }
        const mine = nameWords(name).join("");
        for (const [id, entity] of frame.entities) {
            if (
                [entity.name, ...(entity.aliases ?? [])].some((theirs) =>
                    close(mine, nameWords(theirs).join("")),
                )
            ) {
                found.add(id);
            }
        }
        const things = [...found].filter((id) => frame.entities.has(id));
        const sameType = things.filter(
            (id) => frame.entities.get(id)?.typeKey === typeKey,
        );
        const match = sameType.length > 0 ? sameType : things;
        const [only] = match;
        return match.length === 1 && only ? { maybe: { entityId: only } } : {};
    };
    const known = new Map<string, RecordTarget>();
    const payloads = new Map<string, NewRecordPayload>();
    type Stage = {
        identity: string;
        candidate: NewRecordCandidate;
        mentioned: boolean;
        possibleCorrection: boolean;
        mentions: Set<number>;
        surname: boolean;
        sighting: NewRecordSighting | undefined;
    };
    const stages: Stage[] = [];
    const discarded = new Set<string>();
    const speakers: NewRecords["speakers"] = [];
    const texts = turns.map((turn) => mentionText(turn.text));
    const possibleCorrects = new Map<string, LearnCorrection[]>();
    if (frame.kind !== "mail") {
        for (const correction of corrections) {
            if (
                correction.kind !== "correct" ||
                !("newRef" in correction.target)
            )
                continue;
            const ref = correction.target.newRef;
            const held = possibleCorrects.get(ref) ?? [];
            held.push(correction);
            possibleCorrects.set(ref, held);
        }
    }

    const normalized = records.map((record) => ({
        ...record,
        name:
            record.kind === "person"
                ? cleanNewPersonName(record.name)
                : record.name,
    }));
    const definitions = new Map<string, Set<string>>();
    const originalFingerprints = new Map<string, Set<string>>();
    for (const [index, record] of normalized.entries()) {
        const held = definitions.get(record.ref) ?? new Set<string>();
        held.add(
            newRecordFingerprint(record.kind, record.typeKey, record.name),
        );
        definitions.set(record.ref, held);
        const original = records[index] ?? record;
        const fingerprints =
            originalFingerprints.get(record.ref) ?? new Set<string>();
        fingerprints.add(
            newRecordFingerprint(
                original.kind,
                original.typeKey,
                original.name,
            ),
        );
        originalFingerprints.set(record.ref, fingerprints);
    }

    function bindKnownThing(record: LearnNewRecord): boolean {
        const exact = entitiesByName.get(recordNameKey(record.name)) ?? [];
        const found = exact.length
            ? exact
            : [...frame.entities].flatMap(([id, entity]) =>
                  [entity.name, ...(entity.aliases ?? [])].some((name) =>
                      sameInflectedThingName(record.name, name, language),
                  )
                      ? [{ id, typeKey: entity.typeKey }]
                      : [],
              );
        const sameType = found.filter((one) => one.typeKey === record.typeKey);
        const match = sameType.length > 0 ? sameType : found;
        if (match.length > 1) {
            drop("ambiguousName");
            return true;
        }
        if (match[0]) {
            known.set(record.ref, { entityId: match[0].id });
            return true;
        }
        return false;
    }

    const seenRefs = new Set<string>();
    for (const original of normalized) {
        if (seenRefs.has(original.ref)) continue;
        seenRefs.add(original.ref);
        if ((definitions.get(original.ref)?.size ?? 0) > 1) {
            drop("conflicting");
            continue;
        }
        if (original.kind === "entity" && bindKnownThing(original)) continue;
        if (original.kind === "person") {
            const nameKey = recordNameKey(original.name);
            const ids = new Set(peopleByName.get(nameKey) ?? []);
            if (
                personNameWords(original.name).length === 1 &&
                nameKey ===
                    recordNameKey(personNameWords(original.name)[0] ?? "")
            ) {
                for (const [id, person] of frame.people) {
                    const parts = personNameWords(person.name);
                    if (
                        [parts[0], parts.at(-1)].some(
                            (part) => part && recordNameKey(part) === nameKey,
                        )
                    ) {
                        ids.add(id);
                    }
                }
            }
            if (ids.size > 1) {
                drop("ambiguousName");
                continue;
            }
            const [personId] = ids;
            if (personId) {
                known.set(original.ref, { personId });
                if (original.speakerLabel) {
                    const evidenceMs = original.evidence
                        .map(startOf)
                        .filter((ms): ms is number => ms !== null);
                    const person = frame.people.get(personId);
                    const heard = speakingAs(
                        original.speakerLabel,
                        [
                            original.name,
                            ...(person
                                ? [person.name, ...(person.aliases ?? [])]
                                : []),
                        ],
                        evidenceMs,
                    );
                    if (heard.length > 0) {
                        speakers.push({
                            label: original.speakerLabel,
                            target: { personId },
                            evidenceMs: heard,
                            reason: original.reason,
                        });
                    }
                }
                continue;
            }
        }
        const classified = classifyNewRecordName(original);
        if (!classified) {
            drop("invalidName");
            continue;
        }
        const record = {
            ...original,
            ...classified,
            speakerLabel:
                classified.kind === "person" ? original.speakerLabel : null,
        };
        if (
            original.kind === "person" &&
            record.kind === "entity" &&
            bindKnownThing(record)
        )
            continue;
        if (deniedTopicOf(record.name)) {
            drop("sensitive");
            continue;
        }
        const { typeKey } = record;
        if (
            record.kind === "entity" &&
            (typeKey === null || !frame.entityTypes?.has(typeKey))
        ) {
            drop("badType");
            continue;
        }
        const evidenceMs = [
            ...new Set(
                record.evidence
                    .map(startOf)
                    .filter((ms): ms is number => ms !== null),
            ),
        ].sort((a, b) => a - b);
        if (evidenceMs.length === 0) {
            drop("badTime");
            continue;
        }
        const near = new Set<number>();
        for (const ms of evidenceMs) {
            const at = turnAt(ms);
            for (
                let index = Math.max(0, at - EVIDENCE_RADIUS);
                index <= Math.min(turns.length - 1, at + EVIDENCE_RADIUS);
                index++
            ) {
                near.add(index);
            }
        }
        const mentioned = nameSaidIn(
            record.name,
            [...near].map((index) => turns[index]?.text ?? ""),
            record.kind,
        );
        const possibleCorrection = (
            possibleCorrects.get(record.ref) ?? []
        ).some(
            (correction) =>
                !!correction.replacement?.trim() &&
                correction.heard.trim() !== correction.replacement.trim() &&
                !deniedTopicOf(correction.replacement) &&
                (record.kind !== "person" ||
                    !heardIsFirstNameOnly(correction.heard, record)) &&
                nameSaidIn(
                    record.name,
                    [correction.replacement],
                    record.kind,
                ) &&
                anchorMatches(correction, turns) &&
                !frame.corrected?.some((other) =>
                    anchorsOverlap(other, correction),
                ),
        );
        if (!mentioned && !possibleCorrection) {
            drop("notInEvidence");
            continue;
        }
        const identity = newRecordNameIdentity(classified);
        if (discarded.has(identity)) continue;
        if (
            record.kind === "entity" &&
            frame.rejectedThings?.some((name) =>
                sameInflectedThingName(record.name, name, language),
            )
        ) {
            drop("dismissed");
            discarded.add(identity);
            continue;
        }
        const fingerprint = newRecordFingerprint(
            record.kind,
            typeKey,
            record.name,
        );
        const fingerprints = new Set([
            fingerprint,
            newRecordFingerprint(
                original.kind,
                original.typeKey,
                original.name,
            ),
            ...(originalFingerprints.get(original.ref) ?? []),
        ]);
        if ([...fingerprints].some(dismissed)) {
            discarded.add(identity);
            continue;
        }
        const surname = record.kind === "person" && hasSurname(record.name);
        const memory = frame.newRecordMemory;
        const sighting =
            record.kind === "entity" &&
            isUnusualName(record.name, frame.language ?? null)
                ? memory?.sightings.find(
                      (hit) =>
                          hit.itemId !== memory.itemId &&
                          hit.kind === record.kind &&
                          hit.typeKey === typeKey &&
                          sameSeenName(record.name, hit.name, language),
                  )
                : undefined;
        const payload: NewRecordPayload = {
            ref: record.ref,
            kind: record.kind,
            typeKey,
            name: record.name,
            evidenceMs,
            reason: record.reason,
            ...(record.speakerLabel
                ? { speakerLabel: record.speakerLabel }
                : {}),
            ...(record.kind === "person" && !surname
                ? { onlyFirstName: true as const }
                : {}),
        };
        stages.push({
            identity,
            candidate: {
                kind: "new_record",
                fingerprint,
                preTicked: false,
                payload,
            },
            mentioned,
            possibleCorrection,
            surname,
            sighting,
            mentions: new Set(
                mentionPositions(record.name, texts, record.kind, language),
            ),
        });
    }

    const candidates = stages.filter(
        ({ identity }) => !discarded.has(identity),
    );
    const frequencyGroups: {
        name: string;
        typeKey: string | null;
        refs: string[];
        mentions: Set<number>;
    }[] = [];
    for (const stage of candidates) {
        const { kind, typeKey, name } = stage.candidate.payload;
        if (kind !== "entity") continue;
        let group = frequencyGroups.find(
            (group) =>
                group.typeKey === typeKey &&
                sameInflectedThingName(group.name, name, language),
        );
        if (!group) {
            group = { name, typeKey, refs: [], mentions: new Set() };
            frequencyGroups.push(group);
        }
        group.refs.push(stage.candidate.payload.ref);
        for (const mention of stage.mentions) group.mentions.add(mention);
    }
    const keyThings = new Set(
        frequencyGroups
            .filter(({ mentions }) => mentions.size >= 3)
            .sort((a, b) => b.mentions.size - a.mentions.size)
            .slice(0, MAX_KEY_THINGS)
            .flatMap(({ refs }) => refs),
    );
    for (const {
        candidate,
        possibleCorrection,
        surname,
        sighting,
    } of candidates) {
        const { ref } = candidate.payload;
        if (possibleCorrection || surname || sighting || keyThings.has(ref)) {
            payloads.set(ref, candidate.payload);
        }
    }
    const references: NewRecordReferences = {
        resolve: (ref) =>
            known.get(ref) ?? (payloads.has(ref) ? { newRef: ref } : undefined),
        record: (ref) => payloads.get(ref),
        keyOf: (ref) => {
            const record = payloads.get(ref);
            return `new:${record ? newRecordNameIdentity(record) : ref}`;
        },
    };
    const rejected = new Map<string, NewRecordDrop>();
    let settlement = settleCorrections(references);
    while (true) {
        const { correctedRefs, claimedRefs } = settlement;
        candidates.sort(
            (a, b) =>
                Number(correctedRefs.has(b.candidate.payload.ref)) -
                    Number(correctedRefs.has(a.candidate.payload.ref)) ||
                b.mentions.size - a.mentions.size,
        );
        let kept = 0;
        const provisionalRejections = new Map<string, NewRecordDrop>();
        for (const { candidate, mentioned, surname, sighting } of candidates) {
            const { ref } = candidate.payload;
            if (rejected.has(ref)) continue;
            const misheard = correctedRefs.has(ref);
            const refusal =
                !mentioned && !misheard
                    ? "notInEvidence"
                    : !misheard && !surname && !keyThings.has(ref) && !sighting
                      ? "insufficientGrounds"
                      : kept >= MAX_NEW_RECORDS
                        ? "budget"
                        : null;
            if (!refusal) {
                kept++;
                continue;
            }
            provisionalRejections.set(ref, refusal);
        }
        const blocking = [...provisionalRejections].filter(([ref]) =>
            claimedRefs.has(ref),
        );
        for (const [ref, refusal] of blocking.length
            ? blocking
            : provisionalRejections) {
            rejected.set(ref, refusal);
            payloads.delete(ref);
        }
        if (!blocking.length) break;
        settlement = settleCorrections(references);
    }

    const { correctedRefs } = settlement;
    const items: NewRecordCandidate[] = [];
    const seenNewRecords: NewRecordName[] = [];
    const recurrenceSightings: NewRecordSighting[] = [];
    for (const { candidate, mentioned, surname, sighting } of candidates) {
        const { ref, name, kind, typeKey } = candidate.payload;
        const misheard = correctedRefs.has(ref);
        const independent = misheard || surname || keyThings.has(ref);
        if (mentioned || misheard) seenNewRecords.push({ name, kind, typeKey });
        const refusal = rejected.get(ref);
        if (refusal) {
            drop(refusal);
            continue;
        }
        if (!independent && sighting) recurrenceSightings.push(sighting);
        Object.assign(candidate.payload, maybeOf(kind, typeKey, name));
        items.push(candidate);
    }

    for (const { payload } of items) {
        if (payload.kind !== "person" || !payload.speakerLabel) continue;
        const heard = speakingAs(
            payload.speakerLabel,
            [payload.name],
            payload.evidenceMs,
        );
        if (heard.length === 0) {
            // Named, but never where that speaker speaks or answers.
            delete payload.speakerLabel;
            continue;
        }
        speakers.push({
            label: payload.speakerLabel,
            target: { newRef: payload.ref },
            evidenceMs: heard,
            reason: payload.reason,
        });
    }

    return {
        ...references,
        items,
        seenNewRecords,
        recurrenceSightings,
        speakers,
    };
}
