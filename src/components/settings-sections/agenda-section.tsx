"use client";

import { CalendarDays } from "lucide-react";
import { useExtracted } from "next-intl";
import { ProfilesSettingsLink } from "@/components/settings/profiles-settings-link";
import { ProviderRoleSelect } from "@/components/settings/provider-role-select";
import { SettingsSectionHeader } from "@/components/settings/section-header";

/** Settings section for the Agenda provider role. */
export function AgendaSettingsSection() {
    const i18n = useExtracted();
    return (
        <div className="space-y-6">
            <SettingsSectionHeader
                title={i18n("Agenda")}
                description={i18n(
                    "Choose the default provider for agenda drafts.",
                )}
                icon={CalendarDays}
            />
            <ProviderRoleSelect purpose="agenda" />
            <ProfilesSettingsLink />
        </div>
    );
}
