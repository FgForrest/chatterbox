import type postgres from "postgres";

/** Warns operators before migration removes the frozen recording fields. */
export async function warnPendingRecordingColumnDrop(
    client: postgres.Sql,
): Promise<void> {
    const [row] = await client<{ pending: boolean }[]>`
        SELECT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'recordings'
              AND column_name IN (
                  'filename', 'start_time', 'title_edited_at', 'summary_due_at',
                  'transcript_reaped_at', 'summary_reaped_at', 'unshared_at'
              )
        ) AS pending
    `;
    if (row?.pending) {
        console.warn(
            "WARNING: this upgrade removes seven unused recordings columns (their data lives in chatter_items since migration 0096). Images older than this release fail on the migrated database: rolling back needs the database dump taken before this upgrade, not only the old image.",
        );
    }
}

/** Warns operators before migration removes what the former hosted mode left in the database. */
export async function warnPendingHostedModeDrop(
    client: postgres.Sql,
): Promise<void> {
    const [row] = await client<{ pending: boolean }[]>`
        SELECT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'users'
              AND column_name = 'monthly_mynah_seconds_remaining'
        ) AS pending
    `;
    if (row?.pending) {
        console.warn(
            "WARNING: this upgrade deletes 11 tables and 9 columns of users left from the former hosted mode (billing, campaigns, newsletter), with any data in them. Release 2026.46 and older fail on the migrated database: rolling back needs the database dump taken before this upgrade, not only the old image.",
        );
    }
}
