/**
 * A member's own records that may be the Organization's under another form
 * of the name: inflected, a nickname, a typo. The same ones are merged by
 * themselves (`organization-twin-sweep.ts`); these need their owner, who
 * alone is asked: a private record is never shown to a curator.
 *
 * "Not the same" is kept in the member's own scope of
 * `almanac_duplicate_dismissals`.
 */

import { setImmediate } from "node:timers/promises";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { duplicateDismissals } from "@/db/queries/almanac-duplicates";
import { knowledgeEntities, people } from "@/db/schema";
import { AppError, ErrorCode } from "@/lib/errors";
import { locales } from "@/lib/i18n/config";
import {
    type DuplicateKind,
    type DuplicateRecord,
    type DuplicateSignal,
    duplicateNameForms,
    duplicateNameIndex,
    scoreDuplicate,
} from "@/lib/knowledge/duplicate-score";
import { dismissPairInTx, duplicatePairKey } from "@/lib/knowledge/duplicates";
import {
    type KnowledgeView,
    knowledgeView,
} from "@/lib/knowledge/knowledge-loader";
import { normalizeLabelForLookup } from "@/lib/knowledge/lookup-hash";
import { type NameIndex, normalizeName } from "@/lib/knowledge/name-match";
import { lockOrgPeople } from "@/lib/knowledge/org-people";
import { stemmingLanguage, stemVariants } from "@/lib/knowledge/stemming";
import { vocabularyVisibleTo } from "@/lib/knowledge/vocabulary";
import { sameInflectedThingName } from "@/lib/learn/validate-new-records";
import { getOrgUserId } from "@/lib/org/config";

type Executor = Pick<typeof db, "select">;
type KnownRecord = KnowledgeView["items"][number];

/** How many pairs are listed at once. */
const MAX_LISTED = 50;

/** The languages the app speaks, in which names are inflected. */
const LANGUAGES = [
    ...new Set(locales.flatMap((locale) => stemmingLanguage(locale) ?? [])),
];

/** What makes two names worth asking about; weaker likeness is not. */
const TELLING: ReadonlySet<DuplicateSignal> = new Set([
    "equal_name",
    "nickname",
    "typo",
    "adjacent_swap",
    "alias",
    "heard_as",
    "legal_form",
]);

export interface OrganizationTwin {
    kind: DuplicateKind;
    /** The viewer's own record, which merging folds into the other. */
    own: { id: string; name: string };
    organization: { id: string; name: string };
    /** The type both have; `person` for people. */
    type: { key: string; label: string };
}

function scored(item: KnownRecord): DuplicateRecord {
    const named = (kind: "alias" | "heard_as") =>
        item.names.flatMap((name) => (name.kind === kind ? [name.text] : []));
    return {
        id: item.id,
        kind: item.kind,
        name: item.name,
        typeKey: item.typeKey,
        primaryEmail: null,
        emails: [],
        aliases: named("alias"),
        heardAs: named("heard_as"),
        evidenceCount: 0,
    };
}

/** A person named by one word could be anyone of that name. */
function tooShort(item: KnownRecord): boolean {
    return item.kind === "person" && !normalizeName(item.name).includes(" ");
}

function mayBeOne(own: KnownRecord, other: KnownRecord): boolean {
    // The merge refuses two types.
    if (own.kind !== other.kind || own.typeKey !== other.typeKey) return false;
    if (tooShort(other)) return false;
    // Merged by itself.
    if (
        own.kind === "entity" &&
        normalizeLabelForLookup(own.name) ===
            normalizeLabelForLookup(other.name)
    ) {
        return false;
    }
    return (
        LANGUAGES.some((language) =>
            sameInflectedThingName(own.name, other.name, language),
        ) ||
        Boolean(
            scoreDuplicate(scored(own), scored(other))?.for.some((signal) =>
                TELLING.has(signal),
            ),
        )
    );
}

/**
 * The viewer's own people that have a primary email. One is merged by that
 * address, never by name: the Organization's record would not keep it.
 */
async function peopleWithEmail(viewerUserId: string): Promise<Set<string>> {
    const rows = await db
        .select({ id: people.id, hash: people.primaryEmailHash })
        .from(people)
        .where(
            and(eq(people.userId, viewerUserId), isNull(people.mergedIntoId)),
        );
    return new Set(rows.flatMap((row) => (row.hash ? [row.id] : [])));
}

/**
 * The viewer's own records that may be the Organization's, by name, each
 * with the nearest one. `more` counts those beyond the ones listed.
 */
export async function organizationTwins(
    viewerUserId: string,
): Promise<{ twins: OrganizationTwin[]; more: number }> {
    const orgUserId = await getOrgUserId();
    if (!orgUserId || orgUserId === viewerUserId) return { twins: [], more: 0 };
    const [view, withEmail, ofPeople, ofThings] = await Promise.all([
        knowledgeView({ kind: "pages", viewerUserId }),
        peopleWithEmail(viewerUserId),
        duplicateDismissals(viewerUserId, "person"),
        duplicateDismissals(viewerUserId, "entity"),
    ]);
    const dismissed = new Set(
        [...ofPeople, ...ofThings].map((pair) =>
            duplicatePairKey(pair.left, pair.right),
        ),
    );
    const mine = view.items.filter(
        (item) =>
            item.scope === "personal" &&
            !withEmail.has(item.id) &&
            !tooShort(item),
    );
    if (mine.length === 0) return { twins: [], more: 0 };
    const organization = new NearRecords(
        view.items.filter((item) => item.scope === "org"),
    );
    const twins: OrganizationTwin[] = [];
    for (const [index, own] of mine.entries()) {
        // Other requests get their turn in between.
        if (index % 25 === 24) await setImmediate();
        for (const other of organization.of(own)) {
            if (
                dismissed.has(duplicatePairKey(own.id, other.id)) ||
                !mayBeOne(own, other)
            ) {
                continue;
            }
            twins.push({
                kind: own.kind,
                own: { id: own.id, name: own.name },
                organization: { id: other.id, name: other.name },
                type: { key: own.typeKey, label: own.typeKey },
            });
            break;
        }
    }
    const listed = twins.slice(0, MAX_LISTED);
    if (listed.length > 0) {
        const { entityTypes } = await vocabularyVisibleTo(viewerUserId);
        const labels = new Map(
            entityTypes.map(({ key, label }) => [key, label]),
        );
        for (const { type } of listed) {
            type.label = labels.get(type.key) ?? type.key;
        }
    }
    return { twins: listed, more: twins.length - listed.length };
}

/**
 * The Organization's records a name may mean: those alike by letters, as
 * Care looks for duplicates, and those sharing the stem of the name's rarest
 * word, for the inflected forms letters do not reach.
 */
class NearRecords {
    private readonly byLetters: NameIndex;
    private readonly byStem = new Map<string, KnownRecord[]>();
    private readonly byId: ReadonlyMap<string, KnownRecord>;

    constructor(records: readonly KnownRecord[]) {
        this.byId = new Map(records.map((record) => [record.id, record]));
        this.byLetters = duplicateNameIndex(records.map(scored));
        for (const record of records) {
            for (const stem of new Set(stemsByWord(record.name).flat())) {
                const held = this.byStem.get(stem);
                if (held) held.push(record);
                else this.byStem.set(stem, [record]);
            }
        }
    }

    /** Nearest first. */
    of(own: KnownRecord): Set<KnownRecord> {
        const found = new Set<KnownRecord>();
        const matches = duplicateNameForms(scored(own))
            .flatMap((form) => this.byLetters.match(form))
            .sort((a, b) => b.score - a.score);
        for (const { id } of matches) {
            const record = this.byId.get(id);
            if (record) found.add(record);
        }
        const [rarest = []] = stemsByWord(own.name)
            .map((stems) =>
                stems.flatMap((stem) => this.byStem.get(stem) ?? []),
            )
            .sort((a, b) => a.length - b.length);
        for (const record of rarest) found.add(record);
        return found;
    }
}

/** The stems of each word of a name, in every language the app speaks. */
function stemsByWord(name: string): string[][] {
    return name
        .normalize("NFC")
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean)
        .map((word) =>
            LANGUAGES.flatMap((language) => stemVariants(word, language)),
        );
}

/**
 * Remember that the viewer's record and the Organization's are not the same,
 * for the viewer only. 404 unless one is theirs and the other the
 * Organization's, both live.
 */
export async function dismissOrganizationTwin(
    viewerUserId: string,
    kind: DuplicateKind,
    ownId: string,
    organizationId: string,
): Promise<void> {
    const orgUserId = await getOrgUserId();
    if (!orgUserId || orgUserId === viewerUserId) throw twinNotFound();
    await db.transaction(async (tx) => {
        await lockOrgPeople(tx);
        const own = await liveRecordOf(tx, kind, ownId, viewerUserId);
        const other = await liveRecordOf(tx, kind, organizationId, orgUserId);
        if (!own || !other) throw twinNotFound();
        await dismissPairInTx(tx, {
            scope: viewerUserId,
            actorId: viewerUserId,
            kind,
            left: ownId,
            right: organizationId,
        });
    });
}

async function liveRecordOf(
    executor: Executor,
    kind: DuplicateKind,
    id: string,
    ownerUserId: string,
): Promise<boolean> {
    const table = kind === "person" ? people : knowledgeEntities;
    const [row] = await executor
        .select({ id: table.id })
        .from(table)
        .where(
            and(
                eq(table.id, id),
                eq(table.userId, ownerUserId),
                isNull(table.mergedIntoId),
            ),
        )
        .limit(1);
    return Boolean(row);
}

function twinNotFound(): AppError {
    return new AppError(
        ErrorCode.NOT_FOUND,
        "These two records are no longer there",
        404,
    );
}
