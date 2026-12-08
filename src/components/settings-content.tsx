"use client";

import type { SettingsSection } from "@/types/settings";
import { ApiKeysSection } from "./settings/api-keys-section";
import { RecorderSection } from "./settings/recorder-section";
import { WebhooksSection } from "./settings/webhooks-section";
import { isPersonalSettingsSection } from "./settings-nav-config";
import { AccessSection } from "./settings-sections/access-section";
import { AgendaSettingsSection } from "./settings-sections/agenda-section";
import { BillingSection } from "./settings-sections/billing-section";
import { DevSection } from "./settings-sections/dev-section";
import { DisplaySection } from "./settings-sections/display-section";
import { ExportSection } from "./settings-sections/export-section";
import { GoogleAccountSection } from "./settings-sections/google-account-section";
import { MailSection } from "./settings-sections/mail-section";
import { NotificationsSection } from "./settings-sections/notifications-section";
import { PlaudAccountSection } from "./settings-sections/plaud-account-section";
import { PlaybackSection } from "./settings-sections/playback-section";
import { ProfilesSection } from "./settings-sections/profiles-section";
import { ProvidersSection } from "./settings-sections/providers-section";
import { StorageSection } from "./settings-sections/storage-section";
import { SummarySection } from "./settings-sections/summary-section";
import { SyncSection } from "./settings-sections/sync-section";
import { TranscriptionSection } from "./settings-sections/transcription-section";

interface Provider {
    id: string;
    provider: string;
    baseUrl: string | null;
    defaultModel: string | null;
    isDefaultTranscription: boolean;
    isDefaultEnhancement: boolean;
    createdAt: Date;
}

const EMPTY_PROVIDERS: Provider[] = [];

interface SettingsContentProps {
    activeSection: SettingsSection;
    initialProviders?: Provider[];
    isHosted?: boolean;
    isOrgAccount?: boolean;
    organizationBackupView?: boolean;
    mailEnabled?: boolean;
    accessManagement?: boolean;
    /** Forwarded to `PlaudAccountSection`; see its prop doc. */
    onPlaudReconnected?: () => void;
}

export function SettingsContent({
    activeSection,
    initialProviders = EMPTY_PROVIDERS,
    isHosted = false,
    isOrgAccount = false,
    organizationBackupView = false,
    mailEnabled = false,
    accessManagement = false,
    onPlaudReconnected,
}: SettingsContentProps) {
    if (isOrgAccount && isPersonalSettingsSection(activeSection)) return null;
    switch (activeSection) {
        case "providers":
            return (
                <ProvidersSection
                    initialProviders={initialProviders}
                    isHosted={isHosted}
                />
            );
        case "api-keys":
            return <ApiKeysSection />;
        case "recorder":
            return <RecorderSection />;
        case "webhooks":
            return <WebhooksSection />;
        case "transcription":
            return <TranscriptionSection />;
        case "topics":
            return <TranscriptionSection mode="topics" />;
        case "agenda":
            return <AgendaSettingsSection />;
        case "learning":
            return <TranscriptionSection mode="learning" />;
        case "summary":
            return <SummarySection />;
        case "profiles":
            return <ProfilesSection />;
        case "sync":
            return <SyncSection />;
        case "plaud-account":
            return <PlaudAccountSection onReconnected={onPlaudReconnected} />;
        case "playback":
            return <PlaybackSection />;
        case "display":
            return <DisplaySection />;
        case "notifications":
            return <NotificationsSection />;
        case "export":
            return (
                <ExportSection
                    key={organizationBackupView ? "org" : "account"}
                    organizationBackupView={organizationBackupView}
                />
            );
        case "storage":
            return <StorageSection isHosted={isHosted} />;
        case "billing":
            if (!isHosted) return null;
            return <BillingSection />;
        case "google-account":
            if (isHosted) return null;
            return <GoogleAccountSection />;
        case "mail":
            if (!mailEnabled) return null;
            return <MailSection />;
        case "access":
            if (!accessManagement) return null;
            return <AccessSection />;
        case "dev":
            if (process.env.NODE_ENV === "production") return null;
            return <DevSection />;
        default:
            return null;
    }
}
