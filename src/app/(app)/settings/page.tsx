import { notFound } from "next/navigation";
import { SettingsPageContent } from "@/components/settings/settings-page-content";
import {
    getSessionActor,
    requireAuth,
    requireCompletedOnboarding,
} from "@/lib/auth-server";
import { mayUseDelegatedBackup } from "@/lib/export/delegated-access";
import { isOrgScopeVisible } from "@/lib/org/config";

export default async function SettingsPage({
    searchParams,
}: {
    searchParams: Promise<{ view?: string }>;
}) {
    const session = await requireAuth();
    await requireCompletedOnboarding(session);
    const organizationBackupView = (await searchParams).view === "org";
    if (organizationBackupView) {
        const actor = await getSessionActor();
        if (
            !actor ||
            !isOrgScopeVisible() ||
            !(await mayUseDelegatedBackup(actor))
        ) {
            notFound();
        }
    }
    return (
        <SettingsPageContent organizationBackupView={organizationBackupView} />
    );
}
