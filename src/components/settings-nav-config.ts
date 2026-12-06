import {
    Bell,
    Bot,
    CalendarDays,
    Cloud,
    CreditCard,
    Download,
    FileText,
    GraduationCap,
    HardDrive,
    KeyRound,
    ListChecks,
    ListTree,
    Mail,
    Mic,
    Monitor,
    Play,
    RefreshCw,
    ShieldCheck,
    SlidersHorizontal,
    Video,
    Webhook,
    Wrench,
} from "lucide-react";
import type { SettingsSection } from "@/types/settings";

export type NavItem = {
    name: string;
    id: SettingsSection;
    icon: typeof Bot;
};

/**
 * Grouped navigation. The grouping is presentational only; iteration
 * code flattens via `settingsNav` so keyboard nav, hash routing, and
 * localStorage continue to operate on a flat indexed list.
 *
 * Lives at module scope so the array reference is stable across
 * renders (would otherwise bust memoization on every dialog mount).
 */
const baseSettingsNavGroups: { label: string; items: NavItem[] }[] = [
    {
        label: "AI",
        items: [
            { name: "Providers", id: "providers", icon: Bot },
            { name: "Transcription", id: "transcription", icon: FileText },
            { name: "Topics", id: "topics", icon: ListTree },
            { name: "Agenda", id: "agenda", icon: CalendarDays },
            { name: "Learning", id: "learning", icon: GraduationCap },
            { name: "Summary", id: "summary", icon: ListChecks },
            { name: "Profiles", id: "profiles", icon: SlidersHorizontal },
        ],
    },
    {
        label: "Plaud",
        items: [
            { name: "Plaud Account", id: "plaud-account", icon: Mic },
            { name: "Sync", id: "sync", icon: RefreshCw },
        ],
    },
    {
        label: "Personalize",
        items: [
            { name: "Playback", id: "playback", icon: Play },
            { name: "Display", id: "display", icon: Monitor },
            { name: "Notifications", id: "notifications", icon: Bell },
        ],
    },
    {
        label: "Data",
        items: [
            { name: "Storage", id: "storage", icon: HardDrive },
            { name: "Export/Backup", id: "export", icon: Download },
        ],
    },
    {
        label: "Integrations",
        items: [
            { name: "Meeting Recorder", id: "recorder", icon: Video },
            { name: "API Keys", id: "api-keys", icon: KeyRound },
            { name: "Webhooks", id: "webhooks", icon: Webhook },
        ],
    },
    ...(process.env.NODE_ENV !== "production"
        ? [
              {
                  label: "Advanced",
                  items: [
                      {
                          name: "Developer Tools",
                          id: "dev" as SettingsSection,
                          icon: Wrench,
                      },
                  ],
              },
          ]
        : []),
];

/** What the deployment offers the viewer, deciding which sections exist. */
export interface SettingsNavOptions {
    isHosted: boolean;
    isOrgAccount?: boolean;
    /** The instance receives mail and the viewer may have addresses. */
    mailEnabled?: boolean;
    /** The viewer manages access at the identity provider (`access.manage`). */
    accessManagement?: boolean;
}

/** Whether a settings section configures a personal recording source. */
export function isPersonalSettingsSection(section: SettingsSection): boolean {
    return ["plaud-account", "google-account", "recorder", "mail"].includes(
        section,
    );
}

/**
 * Build the settings nav. `isHosted` toggles the Billing group, which
 * is meaningless on self-host, and the Google account, which exists
 * only there; `mailEnabled` adds Mail; `accessManagement` adds Access.
 */
export function buildSettingsNavGroups(
    opts: SettingsNavOptions,
): { label: string; items: NavItem[] }[] {
    const groups = baseSettingsNavGroups.map((group) =>
        group.label === "Integrations"
            ? {
                  ...group,
                  items: [
                      ...(opts.mailEnabled
                          ? [
                                {
                                    name: "Mail",
                                    id: "mail" as SettingsSection,
                                    icon: Mail,
                                },
                            ]
                          : []),
                      ...group.items,
                      ...(opts.isHosted
                          ? []
                          : [
                                {
                                    name: "Google Account",
                                    id: "google-account" as SettingsSection,
                                    icon: Cloud,
                                },
                            ]),
                  ],
              }
            : group,
    );
    return [
        ...(opts.accessManagement
            ? [
                  {
                      label: "Administration",
                      items: [
                          {
                              name: "Access",
                              id: "access" as SettingsSection,
                              icon: ShieldCheck,
                          },
                      ],
                  },
              ]
            : []),
        ...(opts.isHosted
            ? [
                  {
                      label: "Account",
                      items: [
                          {
                              name: "Billing",
                              id: "billing" as SettingsSection,
                              icon: CreditCard,
                          },
                      ],
                  },
              ]
            : []),
        ...groups
            .map((group) => ({
                ...group,
                items: group.items.filter(
                    (item) =>
                        !opts.isOrgAccount ||
                        !isPersonalSettingsSection(item.id),
                ),
            }))
            .filter((group) => group.items.length > 0),
    ];
}

/**
 * Flat list keyed by `isHosted`. Keep this the single source of truth
 * for keyboard nav / hash routing / localStorage. Changing the group
 * structure must not break index-based iteration.
 */
export function buildSettingsNav(opts: SettingsNavOptions): NavItem[] {
    return buildSettingsNavGroups(opts).flatMap((g) => g.items);
}

export const SETTINGS_STORAGE_KEY = "settings-last-section";
