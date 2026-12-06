import { ProfilesSettingsLink } from "@/components/settings/profiles-settings-link";
import { ProviderRoleSelect } from "@/components/settings/provider-role-select";

/** Settings section for the Agenda provider role. */
export function AgendaSettingsSection() {
    return (
        <div className="space-y-4">
            <ProviderRoleSelect purpose="agenda" />
            <ProfilesSettingsLink />
        </div>
    );
}
