import { cleanup, render } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, vi } from "vitest";
import { ConfirmDialogProvider } from "@/components/confirm-dialog";
import type { RecordingList } from "@/components/dashboard/recording-list";
import { Workstation } from "@/components/dashboard/workstation";
import { RestrictedFolderProvider } from "@/components/sharing/restricted-folder-context";
import type { OrgClientEvent } from "@/lib/events/types";
import { INITIAL_SETTINGS_DEFAULTS } from "@/lib/settings/initial-settings";
import type { RecordingFolder } from "@/types/folder";

const mock = vi.hoisted(() => ({
    list: vi.fn(),
    detail: vi.fn(),
    mail: vi.fn(),
    tree: vi.fn(),
    tasks: vi.fn(),
    knowledge: vi.fn(),
    observe: vi.fn(),
    refresh: vi.fn(),
    setOrganizationBackupView: vi.fn(),
    actions: new Map(),
    event: null as ((event: OrgClientEvent) => void) | null,
}));
vi.mock("next/navigation", () => ({
    useRouter: () => ({ refresh: mock.refresh }),
    useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock("posthog-js", () => ({ default: { __loaded: false } }));
vi.mock("@/hooks/use-dashboard-refresh", () => ({
    useDashboardRefresh: () => mock.refresh,
    noteDashboardUrlChange: vi.fn(),
}));
vi.mock("@/hooks/use-mail-refresh", () => ({ useMailRefresh: vi.fn() }));
vi.mock("@/hooks/use-org-events", () => ({
    useOrgEvents: (
        _enabled: boolean,
        listener: (event: OrgClientEvent) => void,
    ) => {
        mock.event = listener;
    },
}));
vi.mock("@/hooks/use-transcribe-queue", () => ({
    useTranscribeQueue: () => ({
        inFlightActions: mock.actions,
        observeTranscriptionById: mock.observe,
        transcribeById: vi.fn(),
    }),
}));
vi.mock("@/hooks/use-upload-queue", () => ({
    useUploadQueue: () => ({
        isUploading: false,
        pendingUploads: [],
        uploadInputRef: { current: null },
        selectedFile: null,
        handleUpload: vi.fn(),
        confirmUpload: vi.fn(),
        cancelUpload: vi.fn(),
        triggerUpload: vi.fn(),
    }),
}));
vi.mock("@/components/app-chrome-provider", () => ({
    useAppChrome: () => ({
        settingsOpen: false,
        setOrganizationBackupView: mock.setOrganizationBackupView,
        onboardingOpen: false,
        paletteOpen: false,
        shortcutsOpen: false,
        theme: "light",
        isAutoSyncing: false,
        lastSyncResult: null,
        manualSync: vi.fn(),
    }),
}));
vi.mock("@/components/app-header", () => ({ AppHeader: () => null }));
vi.mock("@/components/dashboard/trial-banner", () => ({
    TrialBanner: () => null,
}));
vi.mock("@/components/dashboard/plaud-reconnect-banner", () => ({
    PlaudReconnectBanner: () => null,
}));
vi.mock("@/components/dashboard/recording-list", () => ({
    RecordingList: (props: ComponentProps<typeof RecordingList>) => {
        mock.list(props);
        return (
            <div>
                {props.recordings.map((item) => (
                    <button
                        type="button"
                        key={item.id}
                        onClick={() => props.onSelect(item)}
                    >
                        {item.filename}
                    </button>
                ))}
            </div>
        );
    },
}));
vi.mock("@/components/dashboard/workstation-detail-pane", () => ({
    WorkstationDetailPane: (props: unknown) => {
        mock.detail(props);
        return <p>Item details</p>;
    },
}));
vi.mock("@/components/mail/mail-detail-pane", () => ({
    MailDetailPane: (props: unknown) => {
        mock.mail(props);
        return <p>Mail details</p>;
    },
}));
vi.mock("@/components/tasks/folder-tasks-panel", () => ({
    FolderTasksPanel: () => {
        mock.tasks();
        return null;
    },
}));
vi.mock("@/components/dashboard/folder-knowledge-panel", () => ({
    FolderKnowledgePanel: () => {
        mock.knowledge();
        return null;
    },
}));
vi.mock("@/components/dashboard/command-palette", () => ({
    CommandPalette: () => null,
}));
vi.mock("@/components/dashboard/folder-tree", () => ({
    FolderTree: (props: unknown) => {
        mock.tree(props);
        return null;
    },
}));
const root: RecordingFolder = {
    id: "org",
    parentId: null,
    name: "Organization",
    kind: "public",
    scope: "org",
    version: 1,
    sortOrder: 0,
};
const folder: RecordingFolder = {
    ...root,
    id: "locked",
    parentId: "org",
    kind: "custom",
    name: "Acme pilot",
    restricted: true,
    access: false,
    managers: [],
    accessRequest: "none",
};
const props: ComponentProps<typeof Workstation> = {
    userId: "outsider",
    recordings: [
        {
            id: "elsewhere",
            filename: "Available elsewhere",
            isOwn: true,
            duration: 100,
            filesize: 10,
            deviceSn: "local",
            startTime: "2026-11-01T12:00:00Z",
        },
    ],
    initialSettings: {
        ...INITIAL_SETTINGS_DEFAULTS,
        onboardingCompleted: true,
    },
    plaudNeedsReconnect: false,
    isHosted: false,
    exportProviders: { filesystem: false, googleDrive: false, mail: false },
    initialFolderOrganization: { folders: [root, folder], assignments: [] },
    organizationLibrary: {
        recordings: [],
    },
};
beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({})));
});
afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    window.history.replaceState({}, "", "/dashboard");
});

const openA: RecordingFolder = {
    ...root,
    id: "a",
    parentId: "org",
    kind: "custom",
    name: "Open A",
};
const openB: RecordingFolder = { ...openA, id: "b", name: "Open B" };
const own = { ...props.recordings[0], id: "item", view: "private" as const };
const assignments = [{ recordingId: own.id, folderId: folder.id }];
function mount(extra: Partial<ComponentProps<typeof Workstation>> = {}) {
    return render(
        <RestrictedFolderProvider writable userId="owner">
            <ConfirmDialogProvider>
                <Workstation
                    {...props}
                    recordings={[own]}
                    initialFolderOrganization={{
                        folders: [
                            root,
                            { ...folder, access: true },
                            openA,
                            openB,
                        ],
                        assignments,
                    }}
                    {...extra}
                />
            </ConfirmDialogProvider>
        </RestrictedFolderProvider>,
    );
}

export { assignments, folder, mock, mount, openA, openB, own, root };
