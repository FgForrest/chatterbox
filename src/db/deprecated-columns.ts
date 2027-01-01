/**
 * A table kept in the schema after the code stopped using it, waiting for
 * its drop. Its schema export is named `deprecated<Name>`, and nothing
 * outside `src/db/` may use it.
 */
export interface DeprecatedTable {
    /** SQL table name. */
    table: string;
    /** Why it is still there, and where its data lives now. */
    why: string;
    /**
     * ISO date after which `src/tests/db/deprecated-columns.test.ts` fails
     * while it is still in the schema. Moved only by editing this
     * entry in a reviewed change.
     */
    dropAfter: string;
    /** GitHub issue tracking the drop, once opened. */
    issue: number | null;
}

/**
 * A column kept the same way. Its schema property is named
 * `deprecated<Name>`.
 */
export interface DeprecatedColumn extends DeprecatedTable {
    /** SQL column name. */
    column: string;
}

/**
 * Every deprecated column. Dropping one: remove it from `schema.ts`, run
 * `pnpm db:generate` (a pure removal, no prompt), delete its entry here and
 * close its issue.
 */
export const DEPRECATED_COLUMNS: readonly DeprecatedColumn[] = [];

/**
 * Every deprecated table. Dropped like a column, together with the enums only
 * it uses.
 */
export const DEPRECATED_TABLES: readonly DeprecatedTable[] = [];
