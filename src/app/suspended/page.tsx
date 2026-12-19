import { eq } from "drizzle-orm";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getExtracted, getLocale } from "next-intl/server";
import { db } from "@/db";
import { users } from "@/db/schema";
import { getSession } from "@/lib/auth-server";
import { deploymentProductName } from "@/lib/deployment-brand";

export async function generateMetadata(): Promise<Metadata> {
    const [i18n, locale] = await Promise.all([getExtracted(), getLocale()]);
    return {
        title: i18n("Account suspended | {name}", {
            name: deploymentProductName(locale),
        }),
        robots: { index: false, follow: false },
    };
}

/**
 * Page shown to suspended users. We deliberately tell them their account is
 * suspended (rather than serve a generic maintenance page) -- silently
 * pretending the app is broken is dishonest and creates a worse support
 * experience. The reason text from `users.suspendedReason` is NOT displayed
 * because it is an internal note, not written for the user.
 */
export default async function SuspendedPage() {
    const i18n = await getExtracted();
    const session = await getSession();
    if (!session?.user) redirect("/login");

    const [u] = await db
        .select({ suspendedAt: users.suspendedAt })
        .from(users)
        .where(eq(users.id, session.user.id))
        .limit(1);

    // If they're not actually suspended (the flag was cleared mid-session),
    // bounce back to the dashboard so they're not stuck.
    if (!u?.suspendedAt) redirect("/dashboard");

    return (
        <div className="min-h-screen flex items-center justify-center p-6">
            <div className="max-w-md border rounded-xl p-6 bg-card shadow-sm">
                <h1 className="text-lg font-semibold mb-2">
                    {i18n("Your account is suspended")}
                </h1>
                <p className="text-sm text-muted-foreground mb-4">
                    {i18n(
                        "Access to recordings, sync, and transcription was paused by your instance administrator.",
                    )}
                </p>
                <p className="text-sm text-muted-foreground">
                    {i18n(
                        "Contact your instance administrator if you think this is a mistake.",
                    )}
                </p>
                <form
                    action="/api/auth/sign-out"
                    method="post"
                    className="mt-6"
                >
                    <button
                        type="submit"
                        className="text-sm border rounded px-3 py-2 hover:bg-muted"
                    >
                        {i18n("Sign out")}
                    </button>
                </form>
            </div>
        </div>
    );
}
