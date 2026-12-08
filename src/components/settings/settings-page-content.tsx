"use client";

import { useEffect } from "react";
import { useAppChrome } from "@/components/app-chrome-provider";

export function SettingsPageContent({
    organizationBackupView = false,
}: {
    organizationBackupView?: boolean;
} = {}) {
    const { setOrganizationBackupView, setSettingsOpen } = useAppChrome();
    useEffect(() => {
        setOrganizationBackupView(organizationBackupView);
        setSettingsOpen(true);
        return () => {
            setSettingsOpen(false);
            setOrganizationBackupView(false);
        };
    }, [organizationBackupView, setOrganizationBackupView, setSettingsOpen]);
    return null;
}
