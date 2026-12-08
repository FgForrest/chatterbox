import { NextResponse } from "next/server";
import { requireApiSession } from "@/lib/auth-server";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import {
    type ImportPersonChoice,
    importList,
    MAX_IMPORT_BYTES,
    MAX_IMPORT_RECORDS,
} from "@/lib/knowledge/import-list";
import { isSuggestedEntityType } from "@/lib/knowledge/person-name-check";
import { jsonBody } from "@/lib/knowledge/route-helpers";
import { assertOwnScopeWritable } from "@/lib/org/config";

/**
 * Import a pasted list of people and things (`{text, dryRun}`) into the
 * caller's own scope. `dryRun` (the default) only says what each name
 * would do; `dryRun: false` does it, in one transaction.
 */
export const POST = apiHandler(async (request: Request) => {
    const session = await requireApiSession(request);
    const body = await jsonBody(
        request,
        MAX_IMPORT_BYTES + 1024 + MAX_IMPORT_RECORDS * 140,
    );
    if (typeof body.text !== "string" || !body.text.trim()) {
        throw new AppError(
            ErrorCode.MISSING_REQUIRED_FIELD,
            "Paste a list to import",
            400,
            { field: "text" },
        );
    }
    if (new TextEncoder().encode(body.text).byteLength > MAX_IMPORT_BYTES) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "The list is too long",
            413,
            { field: "text" },
        );
    }
    const dryRun = body.dryRun !== false;
    if (!dryRun) await assertOwnScopeWritable(session.user.id);
    return NextResponse.json(
        await importList(session.user.id, body.text, {
            dryRun,
            personChoices: dryRun ? [] : readPersonChoices(body.personChoices),
        }),
    );
});

function readPersonChoices(value: unknown): ImportPersonChoice[] {
    if (value === undefined) return [];
    const invalid = new AppError(
        ErrorCode.INVALID_INPUT,
        "Expected a choice for each selected person row",
        400,
        {
            field: "personChoices",
        },
    );
    if (!Array.isArray(value) || value.length > MAX_IMPORT_RECORDS)
        throw invalid;
    const seen = new Set<number>();
    return value.map((choice: unknown) => {
        if (typeof choice !== "object" || choice === null) throw invalid;
        const { row, previewKey, confirmedPerson, entityTypeKey } =
            choice as Record<string, unknown>;
        if (
            typeof row !== "number" ||
            !Number.isInteger(row) ||
            row < 0 ||
            row >= MAX_IMPORT_RECORDS ||
            seen.has(row)
        ) {
            throw invalid;
        }
        seen.add(row);
        const key = typeof previewKey === "string" ? { previewKey } : {};
        if (confirmedPerson === true && entityTypeKey === undefined)
            return { row, ...key, confirmedPerson };
        if (
            confirmedPerson === undefined &&
            isSuggestedEntityType(entityTypeKey)
        )
            return { row, ...key, entityTypeKey };
        throw invalid;
    });
}
