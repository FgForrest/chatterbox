import { DrizzleQueryError } from "drizzle-orm/errors";
import postgres from "postgres";

const STATEMENT =
    /^\s*(select|insert|update|delete|with|truncate|alter|create|drop|set|refresh)\b/i;
const WRITE_TABLE =
    /^\s*(?:insert\s+into|update|delete\s+from)\s+(?:(?:"[a-z_][\w$]*"|[a-z_][\w$]*)\.)?(?:"([a-z_][\w$]*)"|([a-z_][\w$]*))/i;
const IDENTIFIER = /^[a-z_][\w$]*$/i;
const SQLSTATE = /^[0-9A-Z]{5}$/;

function describeQuery(query: string | undefined, tableName?: string): string {
    const operation = query?.match(STATEMENT)?.[1]?.toUpperCase() ?? "query";
    const writeTable = query?.match(WRITE_TABLE);
    const table = tableName ?? writeTable?.[1] ?? writeTable?.[2];
    const operationMessage = `Database ${operation} failed`;
    return table && IDENTIFIER.test(table)
        ? `${operationMessage} table=${table}`
        : operationMessage;
}

function safeDatabaseError(
    error: Error,
    query: string | undefined,
    pg: postgres.PostgresError | undefined,
): Error {
    const parts = [describeQuery(query, pg?.table_name)];
    if (pg?.code && SQLSTATE.test(pg.code)) parts.push(`SQLSTATE=${pg.code}`);
    if (pg?.constraint_name && IDENTIFIER.test(pg.constraint_name))
        parts.push(`constraint=${pg.constraint_name}`);

    const sanitized = new Error(parts.join(" "));
    sanitized.name =
        query === undefined ? "PostgresError" : "DrizzleQueryError";
    const originalHeader = `${error.name}: ${error.message}\n`;
    if (error.stack?.startsWith(originalHeader)) {
        sanitized.stack = `${sanitized.name}: ${sanitized.message}\n${error.stack.slice(originalHeader.length)}`;
    }
    return sanitized;
}

function drizzleQuery(error: unknown): error is DrizzleQueryError {
    return (
        error instanceof DrizzleQueryError ||
        (error instanceof Error &&
            error.message.startsWith("Failed query: ") &&
            "query" in error &&
            typeof error.query === "string" &&
            "params" in error &&
            Array.isArray(error.params))
    );
}

/** Redact database errors for diagnostics while leaving the thrown error intact. */
export function sanitizeDatabaseError(error: unknown): unknown {
    if (!(error instanceof Error)) return error;
    const seen = new Set<object>();
    const pending: unknown[] = [error];
    while (pending.length > 0) {
        const cause = pending.pop();
        if (typeof cause !== "object" || cause === null || seen.has(cause))
            continue;
        seen.add(cause);
        if (drizzleQuery(cause)) {
            return safeDatabaseError(
                cause,
                cause.query,
                cause.cause instanceof postgres.PostgresError
                    ? cause.cause
                    : undefined,
            );
        }
        if (cause instanceof postgres.PostgresError)
            return safeDatabaseError(cause, undefined, cause);
        if (cause instanceof AggregateError) pending.push(...cause.errors);
        if ("cause" in cause) pending.push(cause.cause);
    }
    return error;
}

/** Redact database errors passed directly or rendered as a Drizzle error message. */
export function sanitizeDatabaseLogArgument(value: unknown): unknown {
    if (typeof value !== "string") return sanitizeDatabaseError(value);
    const start = value.indexOf("Failed query: ");
    const end = value.indexOf("\nparams:", start);
    if (start === -1 || end === -1) return value;
    return `${value.slice(0, start)}${describeQuery(value.slice(start + "Failed query: ".length, end))}`;
}
