/**
 * Importing a pasted list into the Almanac: one line per type, the names
 * after a colon, nicknames in parentheses.
 *
 *     product: Alpha, Beta (Béta, B2)
 *     organization: Acme
 *     person: Jana Nováková (Janička)
 *
 * A preview first says what each name would do (be created, add its
 * nicknames to a record that exists, or nothing, and why); applying does
 * it in one transaction. A type is never created by an import: an unknown
 * one sends the person to the vocabulary.
 */

import { createHash } from "node:crypto";
import { and, isNull } from "drizzle-orm";
import { db } from "@/db";
import { lockAlmanacImport } from "@/db/queries/almanac-import";
import { people as peopleTable } from "@/db/schema";
import { decryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import { addAliasInTx, MAX_ALIAS_LENGTH } from "@/lib/knowledge/aliases";
import {
    createEntityInTx,
    findEntityByNameInTx,
    MAX_ENTITY_NAME_LENGTH,
} from "@/lib/knowledge/entities";
import {
    type ParsedName,
    type ParseProblem,
    parseImportList,
    resolveImportType,
} from "@/lib/knowledge/import-list-parse";
import {
    domainLookupHash,
    normalizeLabelForLookup,
} from "@/lib/knowledge/lookup-hash";
import { lockOrgPeople, lockOrgPeopleShared } from "@/lib/knowledge/org-people";
import {
    createPersonInTx,
    MAX_DISPLAY_NAME_LENGTH,
    peopleVisibleTo,
} from "@/lib/knowledge/people";
import {
    checkPersonName,
    type PersonNameCheck,
} from "@/lib/knowledge/person-name-check";
import { bumpScopeInTx } from "@/lib/knowledge/scope-generation";
import { vocabularyVisibleTo } from "@/lib/knowledge/vocabulary";
import { assertOwnScopeWritable, getOrgUserId } from "@/lib/org/config";

export const MAX_IMPORT_RECORDS = 500;
export const MAX_IMPORT_NICKNAMES = 2000;
export const MAX_IMPORT_BYTES = 100 * 1024;
const MAX_NICKNAMES = 20;

export type ImportRowStatus =
    | "create"
    | "exists"
    | "unknown_type"
    | "invalid"
    /** Several people have this name: nicknames go on their own pages. */
    | "ambiguous";

export interface ImportRow {
    line: number;
    name: string;
    /** The type key, or null where the list's type is unknown. */
    typeKey: string | null;
    typeText: string;
    nicknames: string[];
    status: ImportRowStatus;
    /** Where it exists already or was created. */
    recordId?: string;
    kind?: "person" | "entity";
    personNameCheck?: PersonNameCheck;
    previewKey?: string;
}

/** The reviewer's answer to a previewed name warning, bound to that row by its preview key. */
export type ImportPersonChoice = { row: number; previewKey?: string } & (
    | { confirmedPerson: true }
    | { entityTypeKey: string }
);

export interface ImportResult {
    rows: ImportRow[];
    problems: ParseProblem[];
    created: number;
    /** Nicknames given, to new and existing records. */
    nicknamesAdded: number;
    applied: boolean;
}

function tooMany(): AppError {
    return new AppError(
        ErrorCode.INVALID_INPUT,
        `At most ${MAX_IMPORT_RECORDS} names and ${MAX_IMPORT_NICKNAMES} nicknames can be imported at once`,
        400,
        {
            field: "text",
            maxRecords: MAX_IMPORT_RECORDS,
            maxNicknames: MAX_IMPORT_NICKNAMES,
        },
    );
}

/** A name as its lookup hash compares it: case and spacing aside. */
function nameKey(name: string): string {
    return normalizeLabelForLookup(name);
}

function exactHash(value: string | readonly unknown[]): string {
    return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function rowPreviewKey(
    actorUserId: string,
    textHash: string,
    index: number,
    parsed: ParsedName,
    check: Extract<PersonNameCheck, { status: "warn" }>,
): string {
    return domainLookupHash(
        "almanac-import-preview-v1",
        exactHash([
            actorUserId,
            textHash,
            index,
            parsed.line,
            parsed.typeText,
            parsed.name,
            parsed.nicknames,
            check.reason,
            check.suggestion?.typeKey,
        ]),
    );
}

function previewChanged(): AppError {
    return new AppError(
        ErrorCode.CONFLICT,
        "Preview the list again before importing your choices",
        409,
        { field: "personChoices", reason: "import_preview_changed" },
    );
}

/**
 * Preview (`dryRun`) or apply an import into `actorUserId`'s own scope:
 * theirs, or the Organization's for its account. A name that exists among
 * the records they see (their own, then the Organization's) is not created
 * again; its new nicknames are added in their scope.
 */
export async function importList(
    actorUserId: string,
    text: string,
    {
        dryRun,
        personChoices = [],
    }: {
        dryRun: boolean;
        personChoices?: readonly ImportPersonChoice[];
    },
): Promise<ImportResult> {
    const { names, problems } = parseImportList(text);
    if (names.length > MAX_IMPORT_RECORDS) throw tooMany();
    if (personChoices.some(({ row }) => row >= names.length))
        throw previewChanged();
    const textHash = exactHash(text);
    await assertOwnScopeWritable(actorUserId);
    const vocabulary = await vocabularyVisibleTo(actorUserId);
    const types = [
        { key: "person", label: "Person" },
        ...vocabulary.entityTypes
            .filter((type) => type.key !== "person" && !type.adoptedAsKey)
            .map((type) => ({ key: type.key, label: type.label })),
    ];
    const typeKeys = new Set(types.map((type) => type.key));
    const pastedTypes = names.map(({ typeText }) =>
        resolveImportType(typeText, types),
    );
    const choicesByRow = new Map(
        personChoices.map((choice) => [choice.row, choice]),
    );
    const confirmedPersonNames = new Set(
        personChoices
            .filter(
                (choice) =>
                    "confirmedPerson" in choice &&
                    pastedTypes[choice.row] === "person",
            )
            .map(({ row }) => nameKey(names[row].name)),
    );
    const orgUserId = await getOrgUserId();

    const nicknames = names.reduce(
        (sum, name) => sum + name.nicknames.length,
        0,
    );
    if (nicknames > MAX_IMPORT_NICKNAMES) throw tooMany();

    return db.transaction(async (tx) => {
        // A preview writes nothing, so it waits for nobody. Writing the
        // Organization's takes its lock whole, as creating one thing does;
        // an account's own scope only keeps a share from running meanwhile.
        if (!dryRun) {
            if (actorUserId === orgUserId) await lockOrgPeople(tx);
            else await lockOrgPeopleShared(tx);
            // One import into a scope at a time: two at once would both
            // find a name missing, and people have no unique name.
            await lockAlmanacImport(tx, actorUserId);
        }
        // The people the actor sees, by name: names have no lookup hash,
        // so they are compared decrypted. Two of one name are ambiguous.
        const personByName = new Map<string, string[]>();
        const people = await tx
            .select({ id: peopleTable.id, name: peopleTable.displayName })
            .from(peopleTable)
            .where(
                and(
                    peopleVisibleTo(actorUserId),
                    isNull(peopleTable.mergedIntoId),
                ),
            );
        for (const person of people) {
            const key = nameKey(decryptText(person.name));
            personByName.set(key, [
                ...(personByName.get(key) ?? []),
                person.id,
            ]);
        }

        const rows: ImportRow[] = [];
        const createdPeopleByName = new Map<string, string>();
        // A name listed twice is created once.
        const listed = new Set<string>();
        let created = 0;
        let nicknamesAdded = 0;
        for (const [index, parsed] of names.entries()) {
            const choice = choicesByRow.get(index);
            const pastedType = pastedTypes[index];
            if (choice && pastedType !== "person") throw previewChanged();
            const typeKey =
                choice && "entityTypeKey" in choice
                    ? choice.entityTypeKey
                    : pastedType;
            const row: ImportRow = {
                line: parsed.line,
                name: parsed.name,
                typeKey,
                typeText: parsed.typeText,
                nicknames: parsed.nicknames,
                status: "create",
            };
            rows.push(row);
            if (!typeKey) {
                row.status = "unknown_type";
                continue;
            }
            const maxName =
                typeKey === "person"
                    ? MAX_DISPLAY_NAME_LENGTH
                    : MAX_ENTITY_NAME_LENGTH;
            if (
                parsed.name.length > maxName ||
                parsed.nicknames.length > MAX_NICKNAMES ||
                parsed.nicknames.some(
                    (nickname) => nickname.length > MAX_ALIAS_LENGTH,
                )
            ) {
                if (choice) throw previewChanged();
                row.status = "invalid";
                continue;
            }
            const key = nameKey(parsed.name);
            const kind = typeKey === "person" ? "person" : "entity";
            row.kind = kind;
            let existing: string | null = null;
            if (kind === "person") {
                const matches = personByName.get(key) ?? [];
                if (matches.length > 1) {
                    if (choice) throw previewChanged();
                    row.status = "ambiguous";
                    continue;
                }
                existing = matches[0] ?? null;
            } else {
                existing =
                    (await findEntityByNameInTx(
                        tx,
                        actorUserId,
                        typeKey,
                        parsed.name,
                    )) ??
                    (orgUserId && orgUserId !== actorUserId
                        ? await findEntityByNameInTx(
                              tx,
                              orgUserId,
                              typeKey,
                              parsed.name,
                          )
                        : null);
            }

            // An unanswered warning stays unanswered when retrying a same-name confirmation.
            if (
                pastedType === "person" &&
                (!existing || (!choice && confirmedPersonNames.has(key)))
            ) {
                const check = checkPersonName(parsed.name, typeKeys);
                row.personNameCheck = check;
                if (!choice && check.status !== "ok") {
                    if (dryRun && check.status === "warn") {
                        row.previewKey = rowPreviewKey(
                            actorUserId,
                            textHash,
                            index,
                            parsed,
                            check,
                        );
                    }
                    continue;
                }
                if (!existing && kind === "person") {
                    existing = createdPeopleByName.get(key) ?? null;
                }
                if (
                    choice &&
                    !existing &&
                    (check.status !== "warn" ||
                        ("entityTypeKey" in choice &&
                            choice.entityTypeKey !==
                                check.suggestion?.typeKey) ||
                        choice.previewKey !==
                            rowPreviewKey(
                                actorUserId,
                                textHash,
                                index,
                                parsed,
                                check,
                            ))
                ) {
                    throw previewChanged();
                }
            }
            const listedKey = `${typeKey}|${key}`;
            if (existing) {
                row.status = "exists";
                row.recordId = existing;
            } else if (dryRun && listed.has(listedKey)) {
                // Created by the line before it, once applied.
                row.status = "exists";
            }
            listed.add(listedKey);
            if (dryRun) continue;

            if (!existing) {
                if (kind === "person") {
                    const person = await createPersonInTx(tx, {
                        userId: actorUserId,
                        createdByUserId: actorUserId,
                        displayName: parsed.name,
                    });
                    existing = person.id;
                    createdPeopleByName.set(key, person.id);
                } else {
                    existing = await createEntityInTx(tx, actorUserId, {
                        typeKey,
                        name: parsed.name,
                    });
                }
                created++;
            }
            row.recordId = existing;
            const target =
                kind === "person"
                    ? { personId: existing }
                    : { entityId: existing };
            for (const nickname of parsed.nicknames) {
                if (await addAliasInTx(tx, actorUserId, target, nickname)) {
                    nicknamesAdded++;
                }
            }
        }
        if (created > 0 || nicknamesAdded > 0) {
            await bumpScopeInTx(tx, [actorUserId]);
        }
        return {
            rows,
            problems,
            created,
            nicknamesAdded,
            applied: !dryRun,
        };
    });
}
