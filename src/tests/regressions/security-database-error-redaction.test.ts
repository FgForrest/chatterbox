import { inspect } from "node:util";
import { DrizzleQueryError } from "drizzle-orm/errors";
import postgres from "postgres";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    sanitizeDatabaseError,
    sanitizeDatabaseLogArgument,
} from "@/lib/database-error";
import { apiHandler, ErrorCode, errorResponse } from "@/lib/errors";

const secret = "private-bound-value";
const literal = "private-inline-value";

function queryError(code = "23514") {
    const cause = Reflect.construct(postgres.PostgresError, [
        {
            message: `Postgres rejected ${secret}`,
            code,
            table_name: "recordings",
            constraint_name: "recordings_size_check",
            detail: `Row contains ${secret}`,
            parameters: [secret],
        },
    ]) as Error;
    return new DrizzleQueryError(
        `update "recordings" set "title" = $1 where "source" = '${literal}'`,
        [secret],
        cause,
    );
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe("database error diagnostics", () => {
    it("keeps diagnostic identifiers and a stack without query text or driver fields", () => {
        const error = queryError();
        const wrapped = new Error(`Unexpected failure: ${error.message}`, {
            cause: error,
        });
        const sanitized = sanitizeDatabaseError(wrapped);
        const diagnostic = inspect(sanitized);

        expect(diagnostic).toContain(
            "Database UPDATE failed table=recordings SQLSTATE=23514 constraint=recordings_size_check",
        );
        expect(diagnostic).toContain("at queryError");
        expect(diagnostic).not.toContain(secret);
        expect(diagnostic).not.toContain(literal);
        expect(sanitized).not.toHaveProperty("cause");
        expect(sanitized).not.toHaveProperty("params");
        expect(error.message).toContain(secret);
    });

    it("sanitizes direct driver errors and preserves other errors", () => {
        const plain = new Error("An ordinary failure");
        expect(sanitizeDatabaseError(plain)).toBe(plain);
        expect(
            inspect(sanitizeDatabaseError(queryError().cause)),
        ).not.toContain(secret);
    });

    it("sanitizes a Drizzle message even after it was interpolated into a log line", () => {
        expect(
            sanitizeDatabaseLogArgument(
                `[worker] retrying: ${queryError().message}`,
            ),
        ).toBe("[worker] retrying: Database UPDATE failed table=recordings");
        expect(
            sanitizeDatabaseLogArgument("[worker] ordinary diagnostic"),
        ).toBe("[worker] ordinary diagnostic");
    });

    it.each([
        "handler",
        "response",
    ])("keeps the normal API envelope and sanitizes %s logs", async (path) => {
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        const error = queryError();
        const response =
            path === "response"
                ? errorResponse(error)
                : await apiHandler(() => {
                      throw error;
                  })(new Request("https://example.com/api/items"));

        expect(response.status).toBe(500);
        expect(await response.json()).toMatchObject({
            code: ErrorCode.INTERNAL_ERROR,
            error: "An unexpected error occurred",
            details: { errorId: expect.stringMatching(/^err_/) },
        });
        const diagnostic = inspect(log.mock.calls);
        expect(diagnostic).toContain("SQLSTATE=23514");
        expect(diagnostic).not.toContain(secret);
        expect(diagnostic).not.toContain(literal);
    });

    it("preserves unique violation responses", async () => {
        const response = errorResponse(queryError("23505"));

        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({
            code: ErrorCode.UNIQUE_CONSTRAINT_VIOLATION,
            error: "This resource already exists",
        });
    });

    it("finds the database error inside an aggregate of failures", () => {
        const sanitized = sanitizeDatabaseLogArgument(
            new AggregateError([queryError()], "batch failed"),
        );
        expect(inspect(sanitized)).toContain(
            "constraint=recordings_size_check",
        );
        expect(inspect(sanitized)).not.toContain(secret);
    });
});
