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

// Kept for one release, so that an installation can go back to the previous one.
const HOSTED_MODE = { dropAfter: "2027-01-31", issue: null } as const;

/**
 * Every deprecated column. Dropping one: remove it from `schema.ts`, run
 * `pnpm db:generate` (a pure removal, no prompt), delete its entry here and
 * close its issue.
 */
export const DEPRECATED_COLUMNS: readonly DeprecatedColumn[] = [
    {
        table: "users",
        column: "marketing_email_consent",
        why: "Consent to the marketing mail of the former hosted mode; not read or written any more.",
        ...HOSTED_MODE,
    },
    {
        table: "users",
        column: "plan",
        why: "Plan of the former hosted billing; not read or written any more.",
        ...HOSTED_MODE,
    },
    {
        table: "users",
        column: "plan_transition_until",
        why: "End of a trial or transition period of the former hosted billing; not read or written any more.",
        ...HOSTED_MODE,
    },
    {
        table: "users",
        column: "monthly_mynah_seconds_remaining",
        why: "Included transcription (Mynah) left in the billing cycle; not read or written any more.",
        ...HOSTED_MODE,
    },
    {
        table: "users",
        column: "monthly_mynah_grant_reset_at",
        why: "Next reset of the included transcription (Mynah); not read or written any more.",
        ...HOSTED_MODE,
    },
    {
        table: "users",
        column: "founding_member",
        why: "Founding price of the former hosted billing; not read or written any more.",
        ...HOSTED_MODE,
    },
    {
        table: "users",
        column: "founding_member_claimed_at",
        why: "When the founding price was claimed; not read or written any more.",
        ...HOSTED_MODE,
    },
    {
        table: "users",
        column: "ever_paid_at",
        why: "First payment of the former hosted billing; not read or written any more.",
        ...HOSTED_MODE,
    },
    {
        table: "users",
        column: "account_deletion_scheduled_at",
        why: "Account deletion the former hosted billing scheduled after a lapse; not read or written any more.",
        ...HOSTED_MODE,
    },
];

/**
 * Every deprecated table. Dropped like a column, together with the enums only
 * it uses.
 */
export const DEPRECATED_TABLES: readonly DeprecatedTable[] = [
    {
        table: "admin_audit_log",
        why: "Read-access log of the former hosted administration; not read or written any more.",
        ...HOSTED_MODE,
    },
    {
        table: "install_script_hits",
        why: "Hit counter of the former install.sh routes; not read or written any more.",
        ...HOSTED_MODE,
    },
    {
        table: "email_suppressions",
        why: "Addresses the former hosted campaigns had to skip; not read or written any more.",
        ...HOSTED_MODE,
    },
    {
        table: "email_campaigns",
        why: "Campaigns of the former hosted administration; not read or written any more.",
        ...HOSTED_MODE,
    },
    {
        table: "email_deliveries",
        why: "Campaign mails sent, one row per address; not read or written any more.",
        ...HOSTED_MODE,
    },
    {
        table: "email_validations",
        why: "Address checks made before a campaign; not read or written any more.",
        ...HOSTED_MODE,
    },
    {
        table: "newsletter_subscriptions",
        why: "Newsletter subscribers of the former hosted mode; not read or written any more.",
        ...HOSTED_MODE,
    },
    {
        table: "billing_customers",
        why: "Stripe customer of each user; not read or written any more.",
        ...HOSTED_MODE,
    },
    {
        table: "founding_member_reservations",
        why: "Founding prices reserved and claimed; not read or written any more.",
        ...HOSTED_MODE,
    },
    {
        table: "subscriptions",
        why: "Stripe subscriptions, one row each; not read or written any more.",
        ...HOSTED_MODE,
    },
    {
        table: "stripe_webhook_events",
        why: "Inbox of the former Stripe webhook; not read or written any more.",
        ...HOSTED_MODE,
    },
];
