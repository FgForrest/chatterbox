import { eq, sql } from "drizzle-orm";
import { cache } from "react";
import { db } from "@/db";
import { users } from "@/db/schema";
import { env } from "@/lib/env";
import { AppError, ErrorCode } from "@/lib/errors";
import { captureServerException } from "@/lib/posthog-server";
import { isSsoEnabled } from "@/lib/sso/config";

/**
 * Whether this deployment shows the Organization scope at all: self-host in
 * `shared` mode. `local` keeps every account strictly private.
 */
export function isOrgScopeVisible(): boolean {
    return !env.IS_HOSTED && env.SELF_HOST_MODE === "shared";
}

/**
 * Whether the Organization scope accepts changes: visible, and configured
 * with its account. With the account's env vars removed, what was shared
 * stays readable and nothing is deleted, but nothing changes either. Under
 * single sign-on the account needs no password: nobody signs in with one.
 */
export function isOrgScopeEnabled(): boolean {
    return (
        isOrgScopeVisible() &&
        Boolean(
            env.ORG_ACCOUNT_EMAIL &&
                (env.ORG_ACCOUNT_PASSWORD || isSsoEnabled()),
        )
    );
}

async function selectOrgAccountId(
    executor: Pick<typeof db, "select"> = db,
): Promise<string | null> {
    const [row] = await executor
        .select({ id: users.id })
        .from(users)
        .where(sql`${users.role} = 'org'`)
        .limit(1);
    return row?.id ?? null;
}

/**
 * Id of the organization account, or null when the scope is not visible or
 * no account was ever created. Resolved by role, so it outlives its env vars.
 */
export const getOrgUserId = cache(
    async (
        executor: Pick<typeof db, "select"> = db,
    ): Promise<string | null> => {
        if (!isOrgScopeVisible()) return null;
        return selectOrgAccountId(executor);
    },
);

/**
 * Id of the organization account whatever the deployment mode.
 *
 * For protections that must outlive a mode switch: audio a recording's
 * colleagues relied on stays protected even if the instance is switched to
 * `local` later.
 */
export async function findOrgAccountId(): Promise<string | null> {
    if (env.IS_HOSTED) return null;
    return selectOrgAccountId();
}

/** Reject a change to the Organization scope while it is read-only. */
export function assertOrgScopeWritable(): void {
    if (!isOrgScopeEnabled()) {
        throw new AppError(
            ErrorCode.FORBIDDEN,
            "The Organization is read-only on this instance",
            403,
        );
    }
}

/**
 * Whether `userId` is the organization account.
 *
 * Checked by role, not by whether the scope is enabled: an org account left
 * behind by removed env vars must still never gain a private scope.
 */
export const isOrgAccount = cache(
    async (
        userId: string,
        executor: Pick<typeof db, "select"> = db,
    ): Promise<boolean> => {
        const [row] = await executor
            .select({ role: users.role })
            .from(users)
            .where(eq(users.id, userId))
            .limit(1);
        return row?.role === "org";
    },
);

/** How long a refusal stays unreported after one for the same account and surface. */
export const RECORDER_REFUSAL_REPORT_WINDOW_MS = 10 * 60 * 1000;
const reportedRefusals = new Map<string, number>();

function firstRefusalInWindow(userId: string, surface: string): boolean {
    const key = `${userId}\u0000${surface}`;
    const now = Date.now();
    const last = reportedRefusals.get(key);
    if (last !== undefined && now - last < RECORDER_REFUSAL_REPORT_WINDOW_MS)
        return false;
    if (reportedRefusals.size >= 1000) reportedRefusals.clear();
    reportedRefusals.set(key, now);
    return true;
}

/** Reject actions that would give the organization account recordings of its own. */
export async function assertNotOrgAccount(
    userId: string,
    recorder?: { surface: string; sessionId?: string },
): Promise<void> {
    if (await isOrgAccount(userId)) {
        const error = new AppError(
            ErrorCode.FORBIDDEN,
            "The organization account cannot own recordings",
            403,
        );
        if (recorder && firstRefusalInWindow(userId, recorder.surface)) {
            const context = { userId, ...recorder };
            console.warn("[recorder] Organization account refused", context);
            captureServerException(error, {
                source: "recorder",
                distinctId: userId,
                reason: "organization_account_refused",
                ...context,
            });
        }
        throw error;
    }
}

/**
 * Reject a change to `userId`'s own knowledge while it cannot be made: the
 * organization account's own is the Organization's, read-only when the
 * scope is switched off.
 */
export async function assertOwnScopeWritable(
    userId: string,
    executor: Pick<typeof db, "select"> = db,
): Promise<void> {
    if (await isOrgAccount(userId, executor)) assertOrgScopeWritable();
}
