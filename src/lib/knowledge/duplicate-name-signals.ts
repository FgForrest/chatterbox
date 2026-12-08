import type { DuplicateRecord } from "@/lib/knowledge/duplicate-score";

type PersonNameSignal = "single_name" | "login_surname";
type ThingNameSignal = "acronym" | "adjacent_swap";

interface PersonName {
    kind: "person";
    single: string | null;
    tokens: string[];
    surname: string | null;
    isLogin: boolean;
}

interface ThingName {
    kind: "entity";
    folded: string;
    characters: string[];
    acronym: string | null;
    initials: string | null;
}

interface NamedRecord {
    record: DuplicateRecord;
    exactName: PersonName | ThingName;
}

const PERSON_TOKEN =
    /^\p{L}[\p{L}\p{M}\p{N}]*(?:[.'’_-][\p{L}\p{N}][\p{L}\p{M}\p{N}]*)*$/u;
const LOGIN = /^[a-z][a-z0-9._-]{2,15}$/;
const ACRONYM = /^(?:\p{Lu}\p{M}*){2,}$/u;
const LETTER = /^\p{L}$/u;

/** Prepare primary-name keys using canonical Unicode forms, case and accents. */
export function prepareDuplicateName(
    record: DuplicateRecord,
): PersonName | ThingName {
    const name = record.name.normalize("NFC").trim().replace(/\s+/gu, " ");
    const folded = name
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .replaceAll("ς", "σ")
        .normalize("NFC");
    const words = folded.split(" ");
    if (record.kind === "person") {
        const isLogin = LOGIN.test(name);
        const tokens =
            words.length > 1 && words.every((word) => PERSON_TOKEN.test(word))
                ? words
                : [];
        return {
            kind: "person",
            single: isLogin || PERSON_TOKEN.test(folded) ? folded : null,
            tokens,
            surname: tokens.length === 2 ? tokens[1] : null,
            isLogin,
        };
    }

    const initials = words.map((word) => /^\p{L}/u.exec(word)?.[0] ?? "");
    return {
        kind: "entity",
        folded,
        characters: [...folded],
        acronym: ACRONYM.test(name) ? folded : null,
        initials:
            initials.length > 1 && initials.every(Boolean)
                ? initials.join("")
                : null,
    };
}

function swappable(first: string, second: string): boolean {
    return first !== second && LETTER.test(first) && LETTER.test(second);
}

function hasAdjacentSwap(left: string[], right: string[]): boolean {
    if (left.length < 4 || left.length !== right.length) return false;
    const index = left.findIndex(
        (letter, position) => letter !== right[position],
    );
    return (
        index >= 0 &&
        index + 1 < left.length &&
        swappable(left[index], left[index + 1]) &&
        left[index] === right[index + 1] &&
        left[index + 1] === right[index] &&
        left
            .slice(index + 2)
            .every((letter, offset) => letter === right[index + 2 + offset])
    );
}

/** Verify the exact primary-name predicates for a pair of things. */
export function thingNameSignal(
    left: NamedRecord,
    right: NamedRecord,
): ThingNameSignal | undefined {
    const { exactName: a } = left;
    const { exactName: b } = right;
    if (
        a.kind !== "entity" ||
        b.kind !== "entity" ||
        left.record.typeKey !== right.record.typeKey
    )
        return undefined;
    if (
        (a.acronym && a.acronym === b.initials) ||
        (b.acronym && b.acronym === a.initials)
    )
        return "acronym";
    if (hasAdjacentSwap(a.characters, b.characters)) return "adjacent_swap";
}

interface Bucket {
    ids: string[];
    limited: boolean;
}

/** Exact primary-name lookups for the live records of a single scan scope. */
export class DuplicateNameSignals {
    private readonly fullPeople = new Map<string, string | null>();
    private readonly singlePeople = new Map<string, Bucket>();
    private readonly thingsByType = new Map<string, Map<string, Bucket>>();

    constructor(
        records: Iterable<NamedRecord>,
        private readonly capacity: number,
    ) {
        const ordered = [...records].sort((a, b) =>
            a.record.id.localeCompare(b.record.id),
        );
        for (const { record, exactName } of ordered) {
            if (exactName.kind === "person") {
                if (exactName.single)
                    this.add(this.singlePeople, exactName.single, record.id);
                for (const token of new Set(exactName.tokens)) {
                    this.fullPeople.set(
                        token,
                        this.fullPeople.has(token) ? null : record.id,
                    );
                }
                continue;
            }
            const type =
                this.thingsByType.get(record.typeKey) ??
                new Map<string, Bucket>();
            this.thingsByType.set(record.typeKey, type);
            if (exactName.acronym)
                this.add(type, `acronym:${exactName.acronym}`, record.id);
            if (exactName.initials)
                this.add(type, `initials:${exactName.initials}`, record.id);
            if (exactName.characters.length >= 4)
                this.add(type, `name:${exactName.folded}`, record.id);
        }
    }

    private add(map: Map<string, Bucket>, key: string, id: string) {
        const bucket = map.get(key);
        if (!bucket) map.set(key, { ids: [id], limited: false });
        else if (bucket.ids.length < this.capacity) bucket.ids.push(id);
        else bucket.limited = true;
    }

    /** Find bounded candidate IDs in either lookup direction. */
    neighbours({ record, exactName }: NamedRecord): {
        ids: Set<string>;
        limited: boolean;
    } {
        const ids = new Set<string>();
        let limited = false;
        const collect = (bucket: Bucket | undefined) => {
            if (!bucket) return;
            for (const id of bucket.ids) ids.add(id);
            limited ||= bucket.limited;
        };

        if (exactName.kind === "person") {
            if (exactName.single) {
                const full = this.fullPeople.get(exactName.single);
                if (full) ids.add(full);
            }
            for (const token of exactName.tokens) {
                if (this.fullPeople.get(token) === record.id)
                    collect(this.singlePeople.get(token));
            }
        } else {
            const type = this.thingsByType.get(record.typeKey);
            if (type) {
                if (exactName.acronym)
                    collect(type.get(`initials:${exactName.acronym}`));
                if (exactName.initials)
                    collect(type.get(`acronym:${exactName.initials}`));
                const chars = exactName.characters;
                let offset = 0;
                for (
                    let index = 0;
                    chars.length >= 4 && index + 1 < chars.length;
                    index++
                ) {
                    const first = chars[index];
                    const second = chars[index + 1];
                    if (swappable(first, second)) {
                        const swapped =
                            exactName.folded.slice(0, offset) +
                            second +
                            first +
                            exactName.folded.slice(
                                offset + first.length + second.length,
                            );
                        collect(type.get(`name:${swapped}`));
                    }
                    offset += first.length;
                }
            }
        }
        return { ids, limited };
    }

    /** Verify the exact person predicate against the full scope's token counts. */
    personSignal(
        left: NamedRecord,
        right: NamedRecord,
    ): PersonNameSignal | undefined {
        if (
            left.exactName.kind !== "person" ||
            right.exactName.kind !== "person"
        )
            return undefined;
        const [short, full, fullId] = left.exactName.single
            ? [left.exactName, right.exactName, right.record.id]
            : [right.exactName, left.exactName, left.record.id];
        const token = short.single;
        if (
            !token ||
            this.fullPeople.get(token) !== fullId ||
            !full.tokens.includes(token)
        )
            return undefined;
        return short.isLogin && token === full.surname
            ? "login_surname"
            : "single_name";
    }
}
