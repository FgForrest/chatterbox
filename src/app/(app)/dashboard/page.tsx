import { eq, type SQL } from "drizzle-orm";
import { unstable_rethrow } from "next/navigation";
import { Workstation } from "@/components/dashboard/workstation";
import { PersonSharingProvider } from "@/components/sharing/person-sharing";
import { listDashboardRecordingRows } from "@/db/queries/dashboard-recordings";
import {
    listOutgoingSharedItemIds,
    receivedItemCondition,
} from "@/db/queries/item-shares";
import { recordings } from "@/db/schema";
import { getSessionActor, requireAuth } from "@/lib/auth-server";
import {
    actsForOrganization,
    userCuratesOrganizationNow,
} from "@/lib/authz/curator";
import { DashboardRenderTiming } from "@/lib/dashboard/render-timing";
import { decryptText } from "@/lib/encryption/fields";
import { env } from "@/lib/env";
import { exportProvidersAvailability } from "@/lib/folder-exports/configurations";
import { listMyRestrictedAccessInvitations } from "@/lib/folders/access-requests";
import {
    dashboardFolderOrganization,
    listDashboardReceivedShares,
} from "@/lib/folders/dashboard-organization";
import { listFolderOrganization } from "@/lib/folders/folders";
import { recordingsNeedingReview } from "@/lib/learn/pending";
import { isMailEnabled } from "@/lib/mail/config";
import {
    loadMailListRows,
    loadReceivedMailRows,
    loadSharedMailRows,
} from "@/lib/mail/list";
import { listMeetings } from "@/lib/meetings/service";
import {
    getOrgUserId,
    isOrgAccount,
    isOrgScopeVisible,
} from "@/lib/org/config";
import { initialSettingsFromRow } from "@/lib/settings/initial-settings";
import { getPlaudConnection } from "@/lib/settings/plaud-connection";
import { getUserSettings } from "@/lib/settings/user-settings";
import { sharedRecordingCondition } from "@/lib/sharing/access";
import { listMyFolderInvitations } from "@/lib/sharing/folder-shares";
import { listMyInvitations } from "@/lib/sharing/person-shares";
import { type Recording, serializeRecording } from "@/types/recording";

const scopeByView = {
    private: "own",
    org: "organization",
    received: "received",
} as const;

async function loadLibrary(
    viewerId: string,
    timing: DashboardRenderTiming,
    library:
        | { view: "private"; orgUserId: string | null }
        | { view: "org"; orgUserId: string }
        | { view: "received"; orgUserId: null; isCurator: boolean },
) {
    const { view, orgUserId } = library;
    const scope = scopeByView[view];
    let visibility: SQL;
    let loadMail: () => Promise<Recording[]>;
    switch (library.view) {
        case "private":
            visibility = eq(recordings.userId, viewerId);
            loadMail = () => loadMailListRows(viewerId);
            break;
        case "org":
            visibility = sharedRecordingCondition(library.orgUserId);
            loadMail = () => loadSharedMailRows(viewerId, library.orgUserId);
            break;
        case "received":
            visibility = receivedItemCondition(
                viewerId,
                recordings.id,
                library.isCurator,
            );
            loadMail = () => loadReceivedMailRows(viewerId, library.isCurator);
            break;
    }
    const [audio, mail] = await Promise.all([
        timing.measure(`${scope}QueriesMs`, () =>
            listDashboardRecordingRows(visibility, view, orgUserId),
        ),
        timing.measure("mailRowsMs", loadMail),
    ]);
    timing.countRows(scope, audio.length);
    timing.countMail(mail.length);
    return { view, audio, mail };
}

function serializeLibrary(
    { view, audio, mail }: Awaited<ReturnType<typeof loadLibrary>>,
    viewerId: string,
    reviewIds?: ReadonlySet<string>,
): Recording[] {
    const rows = audio.map(
        ({
            userId,
            ownerName,
            ownerEmail,
            hasTranscript,
            hasSummary,
            audioDownloadedAt,
            audioReapedAt,
            cutAt,
            transcriptReapedAt,
            summaryReapedAt,
            searchContentVersion,
            ...row
        }) => ({
            ...serializeRecording(
                { ...row, filename: decryptText(row.filename) },
                {
                    hasTranscript,
                    hasSummary,
                    needsReview: reviewIds?.has(row.id),
                    audioReaped: audioReapedAt !== null,
                    audioDownloadedAt,
                    audioReapedAt,
                    cutAt,
                    transcriptReapedAt,
                    summaryReapedAt,
                    view,
                    isOwn: userId === viewerId,
                    ownerName: ownerName || ownerEmail,
                },
            ),
            searchContentVersion,
        }),
    );
    const items = [...rows, ...mail];
    if (view !== "private" && mail.length > 0) {
        items.sort(
            (left, right) =>
                Date.parse(right.startTime) - Date.parse(left.startTime),
        );
    }
    return items;
}

export default async function DashboardPage() {
    const timing = new DashboardRenderTiming();
    const page = await renderDashboard(timing).catch((error: unknown) => {
        unstable_rethrow(error);
        timing.log(true);
        throw error;
    });
    timing.log(false);
    return page;
}

async function renderDashboard(timing: DashboardRenderTiming) {
    const [session, actor] = await timing.measure("authActorMs", () =>
        Promise.all([requireAuth(), getSessionActor()]),
    );
    const viewerId = session.user.id;
    const orgScopeVisible = isOrgScopeVisible();
    const orgUserIdPromise = timing.measure("foldersSharesMs", getOrgUserId);
    const isOrgAccountPromise = timing.measure("foldersSharesMs", () =>
        isOrgAccount(viewerId),
    );
    const [
        viewerIsOrgAccount,
        canCurate,
        reviewIds,
        [settingsRow, connectionRow],
        [folderOrganization, outgoingItemIds],
        meetings,
        ownLibrary,
        orgLibrary,
        receivedLibrary,
        [invitations, receivedShares],
    ] = await Promise.all([
        isOrgAccountPromise,
        actor
            ? timing.measure("curatorMs", () => actsForOrganization(actor))
            : false,
        timing.measure("reviewIdsMs", () => recordingsNeedingReview(viewerId)),
        timing.measure("settingsPlaudMs", () =>
            Promise.all([
                getUserSettings(viewerId),
                getPlaudConnection(viewerId),
            ]),
        ),
        timing.measure("foldersSharesMs", () =>
            Promise.all([
                listFolderOrganization(viewerId),
                listOutgoingSharedItemIds(viewerId),
            ]),
        ),
        timing.measure("meetingsMs", () =>
            listMeetings(viewerId, {
                includePast: true,
                includeCalendarIds: false,
            }),
        ),
        Promise.all([isOrgAccountPromise, orgUserIdPromise]).then(
            ([isOrg, orgUserId]) =>
                isOrg
                    ? null
                    : loadLibrary(viewerId, timing, {
                          view: "private",
                          orgUserId,
                      }),
        ),
        orgUserIdPromise.then((orgUserId) =>
            orgUserId
                ? timing.measure("organizationLibraryMs", () =>
                      loadLibrary(viewerId, timing, {
                          view: "org",
                          orgUserId,
                      }),
                  )
                : null,
        ),
        orgScopeVisible
            ? timing.measure("receivedLibraryMs", async () =>
                  loadLibrary(viewerId, timing, {
                      view: "received",
                      orgUserId: null,
                      isCurator: await timing.measure("curatorMs", () =>
                          userCuratesOrganizationNow(viewerId),
                      ),
                  }),
              )
            : null,
        orgScopeVisible
            ? timing.measure("foldersSharesMs", () =>
                  Promise.all([
                      isOrgAccountPromise.then((isOrg) =>
                          isOrg
                              ? []
                              : Promise.all([
                                    listMyInvitations(viewerId),
                                    listMyFolderInvitations(viewerId),
                                    listMyRestrictedAccessInvitations(viewerId),
                                ]).then((lists) => lists.flat()),
                      ),
                      listDashboardReceivedShares(viewerId),
                  ]),
              )
            : ([[], []] as const),
    ]);

    const props = timing.measureSync("propAssemblyMs", () => {
        const receivedByItem = new Map(
            receivedShares.map((share) => [share.itemId, share]),
        );
        const personalFolderIds = new Set(
            folderOrganization.folders
                .filter(
                    (folder) =>
                        folder.scope === "personal" && folder.kind === "custom",
                )
                .map((folder) => folder.id),
        );
        const receivedFoldersByItem = new Map<string, string[]>();
        for (const assignment of folderOrganization.assignments) {
            if (!personalFolderIds.has(assignment.folderId)) continue;
            const ids = receivedFoldersByItem.get(assignment.recordingId) ?? [];
            ids.push(assignment.folderId);
            receivedFoldersByItem.set(assignment.recordingId, ids);
        }
        const ownRows = ownLibrary
            ? serializeLibrary(ownLibrary, viewerId, reviewIds)
            : [];
        const receivedRows = receivedLibrary
            ? serializeLibrary(receivedLibrary, viewerId)
            : [];

        return {
            initialMeetings: meetings.map(
                ({
                    calendarEventId: _eventId,
                    calendarSeriesId: _seriesId,
                    ...meeting
                }) => ({
                    ...meeting,
                    createdAt: meeting.createdAt.toISOString(),
                    start: meeting.start?.toISOString() ?? null,
                    end: meeting.end?.toISOString() ?? null,
                    liveStartedAt: meeting.liveStartedAt?.toISOString() ?? null,
                }),
            ),
            userId: viewerId,
            recordings: [
                ...ownRows.map((recording) => ({
                    ...recording,
                    sharedWithPeople: outgoingItemIds.has(recording.id),
                })),
                ...receivedRows.map((recording) => ({
                    ...recording,
                    receivedShare: receivedByItem.get(recording.id),
                    receivedFolderIds:
                        receivedFoldersByItem.get(recording.id) ?? [],
                })),
            ],
            organizationLibrary: orgLibrary
                ? {
                      recordings: serializeLibrary(
                          orgLibrary,
                          viewerId,
                          viewerIsOrgAccount ? reviewIds : undefined,
                      ),
                  }
                : null,
            isOrgAccount: viewerIsOrgAccount,
            initialSettings: initialSettingsFromRow(settingsRow),
            plaudNeedsReconnect: connectionRow?.invalidatedAt != null,
            plaudSessionExpiresAt:
                connectionRow?.sessionExpiresAt?.toISOString() ?? null,
            plaudConnectionUpdatedAt:
                connectionRow?.updatedAt?.toISOString() ?? null,
            isHosted: env.IS_HOSTED,
            mailEnabled: isMailEnabled() && !viewerIsOrgAccount,
            canCurate,
            exportProviders: exportProvidersAvailability(),
            initialInvitations: [...invitations],
            initialFolderOrganization: dashboardFolderOrganization(
                folderOrganization,
                receivedShares,
            ),
        };
    });
    timing.countProps(props);

    return (
        <PersonSharingProvider value={orgScopeVisible && !viewerIsOrgAccount}>
            <Workstation {...props} />
        </PersonSharingProvider>
    );
}
