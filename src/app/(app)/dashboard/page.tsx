import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";
import { unstable_rethrow } from "next/navigation";
import { Workstation } from "@/components/dashboard/workstation";
import { PersonSharingProvider } from "@/components/sharing/person-sharing";
import { db } from "@/db";
import { recordingItemJoin } from "@/db/items";
import { recordingHasAgenda } from "@/db/queries/agenda-presence";
import {
    itemTitleVersion,
    transcriptPartVersion,
    transcriptTopicsVersion,
} from "@/db/queries/item-content-versions";
import {
    listOutgoingSharedItemIds,
    receivedItemCondition,
} from "@/db/queries/item-shares";
import {
    aiEnhancements,
    chatterItems,
    recordings,
    transcriptions,
    users,
} from "@/db/schema";
import { getSessionActor, requireAuth } from "@/lib/auth-server";
import {
    actsForOrganization,
    userCuratesOrganizationNow,
} from "@/lib/authz/curator";
import {
    countTurnTextChars,
    DashboardRenderTiming,
    type TranscriptScope,
} from "@/lib/dashboard/render-timing";
import { decryptText } from "@/lib/encryption/fields";
import { env } from "@/lib/env";
import { exportProvidersAvailability } from "@/lib/folder-exports/configurations";
import { listMyRestrictedAccessInvitations } from "@/lib/folders/access-requests";
import {
    dashboardFolderOrganization,
    listDashboardReceivedShares,
} from "@/lib/folders/dashboard-organization";
import { listFolderOrganization } from "@/lib/folders/folders";
import { confirmedOverlays } from "@/lib/learn/llm-input";
import { recordingsNeedingReview } from "@/lib/learn/pending";
import { type OverlayCorrection, readTextOf } from "@/lib/learn/render";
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
import { readTranscriptTopics } from "@/lib/topics/stored-topics";
import { readTranscriptTurns } from "@/lib/transcription/read-turns";
import { serializeRecording } from "@/types/recording";

type TranscriptRow = {
    id: string;
    revision: number;
    recordingId: string;
    text: string;
    detectedLanguage: string | null;
    source: string;
    provider: string | null;
    model: string | null;
    turns: unknown;
    topics: unknown;
    topicsVersion: string | null;
};

type TranscriptVariant = {
    source: string;
    text: string;
    version: { transcriptionId: string; revision: number };
    contentVersion: string;
    language?: string;
    provider?: string;
    model?: string;
    turns: ReturnType<typeof readTranscriptTurns>;
    topics: ReturnType<typeof readTranscriptTopics>;
    /**
     * The text as people read it, its corrections applied, when any
     * change it: what the list previews and searches beside the text.
     */
    readText?: string;
};

/** Decrypt transcript rows into per-recording variants, preferred source first. */
function buildTranscriptVariants(
    rows: TranscriptRow[],
    preferredSource: string,
    /** Each transcript's confirmed corrections (`confirmedOverlays`). */
    overlays: ReadonlyMap<string, OverlayCorrection[]>,
    timing: DashboardRenderTiming,
    scope: TranscriptScope,
): Map<string, TranscriptVariant[]> {
    const variantsByRecording = new Map<string, TranscriptVariant[]>();
    for (const transcript of rows) {
        const turns = readTranscriptTurns(transcript);
        const readText = readTextOf(turns, overlays.get(transcript.id));
        const variant = {
            source: transcript.source,
            text: decryptText(transcript.text),
            version: {
                transcriptionId: transcript.id,
                revision: transcript.revision,
            },
            contentVersion: transcriptPartVersion(
                transcript.id,
                transcript.revision,
                transcript.topicsVersion,
            ),
            language: transcript.detectedLanguage || undefined,
            provider: transcript.provider ?? undefined,
            model: transcript.model ?? undefined,
            turns,
            topics: readTranscriptTopics(transcript),
            ...(readText !== null ? { readText } : {}),
        };
        timing.countVariant(
            scope,
            variant.text.length,
            countTurnTextChars(turns),
            readText?.length ?? 0,
        );
        const variants = variantsByRecording.get(transcript.recordingId) ?? [];
        variants.push(variant);
        variantsByRecording.set(transcript.recordingId, variants);
    }
    for (const variants of variantsByRecording.values()) {
        variants.sort((left, right) => {
            if (left.source === preferredSource) return -1;
            if (right.source === preferredSource) return 1;
            return left.source.localeCompare(right.source);
        });
    }
    return variantsByRecording;
}

function primaryVariants(
    variants: Map<string, TranscriptVariant[]>,
): Map<string, TranscriptVariant> {
    return new Map(
        Array.from(variants, ([recordingId, list]) => [recordingId, list[0]]),
    );
}

/**
 * The Organization library: every shared recording, with its owner's rows,
 * as a shared recording is one recording.
 */
async function loadOrganizationLibrary(
    viewerId: string,
    orgUserId: string,
    preferredSource: string,
    timing: DashboardRenderTiming,
    /** Recordings whose review waits for the viewer (the organization account's). */
    reviewIds: ReadonlySet<string> = new Set(),
    received = false,
) {
    const scope = received ? "received" : "organization";
    const isCurator =
        received &&
        (await timing.measure("curatorMs", () =>
            userCuratesOrganizationNow(viewerId),
        ));
    const [rows, transcriptRows, summaryRows] = await timing.measure(
        received ? "receivedQueriesMs" : "organizationQueriesMs",
        async () => {
            const rows = await db
                .select({
                    id: recordings.id,
                    hasAgenda: recordingHasAgenda(),
                    userId: recordings.userId,
                    filename: chatterItems.title,
                    titleVersion: itemTitleVersion(),
                    duration: recordings.duration,
                    startTime: chatterItems.occurredAt,
                    filesize: recordings.filesize,
                    deviceSn: recordings.deviceSn,
                    waveformPeaks: recordings.waveformPeaks,
                    audioReapedAt: recordings.audioReapedAt,
                    cutAt: recordings.cutAt,
                    transcriptReapedAt: chatterItems.contentReapedAt,
                    summaryReapedAt: chatterItems.summaryReapedAt,
                    ownerName: users.name,
                    ownerEmail: users.email,
                })
                .from(recordings)
                .innerJoin(chatterItems, recordingItemJoin)
                .innerJoin(users, eq(users.id, recordings.userId))
                .where(
                    and(
                        isNull(recordings.deletedAt),
                        received
                            ? receivedItemCondition(
                                  viewerId,
                                  recordings.id,
                                  isCurator,
                              )
                            : sharedRecordingCondition(orgUserId),
                    ),
                )
                .orderBy(desc(chatterItems.occurredAt));
            const [transcriptRows, summaryRows] = await Promise.all([
                db
                    .select({
                        transcription: transcriptions,
                        topicsVersion: transcriptTopicsVersion(),
                    })
                    .from(transcriptions)
                    .innerJoin(
                        recordings,
                        and(
                            eq(recordings.id, transcriptions.recordingId),
                            eq(recordings.userId, transcriptions.userId),
                        ),
                    )
                    .where(
                        and(
                            isNull(recordings.deletedAt),
                            received
                                ? receivedItemCondition(
                                      viewerId,
                                      recordings.id,
                                      isCurator,
                                  )
                                : sharedRecordingCondition(orgUserId),
                        ),
                    )
                    .then((found) =>
                        found.map(({ transcription, topicsVersion }) => ({
                            ...transcription,
                            topicsVersion,
                        })),
                    ),
                db
                    .select({ recordingId: aiEnhancements.itemId })
                    .from(aiEnhancements)
                    .innerJoin(
                        recordings,
                        and(
                            eq(recordings.id, aiEnhancements.itemId),
                            eq(recordings.userId, aiEnhancements.userId),
                        ),
                    )
                    .where(
                        and(
                            isNotNull(aiEnhancements.summary),
                            isNull(recordings.deletedAt),
                            received
                                ? receivedItemCondition(
                                      viewerId,
                                      recordings.id,
                                      isCurator,
                                  )
                                : sharedRecordingCondition(orgUserId),
                        ),
                    ),
            ]);
            return [rows, transcriptRows, summaryRows] as const;
        },
    );
    timing.countRows(scope, rows.length);
    const summaryIds = new Set(summaryRows.map((row) => row.recordingId));
    const transcriptIds = new Set(transcriptRows.map((row) => row.recordingId));
    const overlays =
        transcriptRows.length > 0 && !received
            ? await timing.measure("organizationOverlaysMs", () =>
                  confirmedOverlays({ organization: true }),
              )
            : new Map<string, OverlayCorrection[]>();
    const [variants, library] = timing.measureSync(
        received ? "receivedDecryptionMs" : "organizationDecryptionMs",
        () => {
            const variants = buildTranscriptVariants(
                transcriptRows,
                preferredSource,
                overlays,
                timing,
                scope,
            );
            const library = rows.map(
                ({
                    waveformPeaks,
                    audioReapedAt,
                    cutAt,
                    transcriptReapedAt,
                    summaryReapedAt,
                    userId,
                    ownerName,
                    ownerEmail,
                    ...row
                }) =>
                    serializeRecording(
                        { ...row, filename: decryptText(row.filename) },
                        {
                            hasTranscript: transcriptIds.has(row.id),
                            hasSummary: summaryIds.has(row.id),
                            needsReview: reviewIds.has(row.id),
                            audioReaped: audioReapedAt !== null,
                            audioReapedAt,
                            cutAt,
                            transcriptReapedAt,
                            summaryReapedAt,
                            waveformPeaks: Array.isArray(waveformPeaks)
                                ? (waveformPeaks as number[])
                                : null,
                            view: received ? "received" : "org",
                            isOwn: userId === viewerId,
                            ownerName: ownerName || ownerEmail,
                        },
                    ),
            );
            return [variants, library] as const;
        },
    );
    const sharedMail = await timing.measure("mailRowsMs", () =>
        received
            ? loadReceivedMailRows(viewerId)
            : loadSharedMailRows(viewerId, orgUserId),
    );
    timing.countMail(sharedMail.length);
    return {
        recordings:
            sharedMail.length > 0
                ? [...library, ...sharedMail].sort(
                      (left, right) =>
                          Date.parse(right.startTime) -
                          Date.parse(left.startTime),
                  )
                : library,
        transcriptVariants: variants,
        transcriptions: primaryVariants(variants),
    };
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
    const [session, actor] = await timing.measure("authActorMs", async () => {
        const session = await requireAuth();
        const actor = await getSessionActor();
        return [session, actor] as const;
    });

    const [
        [userRecordings, userTranscriptions, userSummaryRows],
        [settingsRow, connectionRow],
        [folderOrganization, orgUserId, viewerIsOrgAccount, outgoingItemIds],
        meetings,
    ] = await Promise.all([
        timing.measure("ownQueriesMs", () =>
            Promise.all([
                db
                    .select({
                        id: recordings.id,
                        hasAgenda: recordingHasAgenda(),
                        filename: chatterItems.title,
                        titleVersion: itemTitleVersion(),
                        duration: recordings.duration,
                        startTime: chatterItems.occurredAt,
                        filesize: recordings.filesize,
                        deviceSn: recordings.deviceSn,
                        waveformPeaks: recordings.waveformPeaks,
                        // So the player can say "audio was removed by your
                        // retention policy" instead of rendering a dead <audio>
                        // element that fails on first play.
                        audioReapedAt: recordings.audioReapedAt,
                        cutAt: recordings.cutAt,
                        transcriptReapedAt: chatterItems.contentReapedAt,
                        summaryReapedAt: chatterItems.summaryReapedAt,
                    })
                    .from(recordings)
                    .innerJoin(chatterItems, recordingItemJoin)
                    .where(
                        and(
                            eq(recordings.userId, session.user.id),
                            isNull(recordings.deletedAt),
                        ),
                    )
                    .orderBy(desc(chatterItems.occurredAt)),
                db
                    .select({
                        // Which stored transcript each text is: speaker changes
                        // name it.
                        id: transcriptions.id,
                        revision: transcriptions.revision,
                        recordingId: transcriptions.recordingId,
                        text: transcriptions.text,
                        detectedLanguage: transcriptions.detectedLanguage,
                        // Provenance, not decoration: the transcript view needs it to
                        // decide whether this text was diarized and can be rendered
                        // as a dialog.
                        source: transcriptions.source,
                        provider: transcriptions.provider,
                        model: transcriptions.model,
                        // Provider-reported turns, preferred over re-deriving them
                        // from the text because only these carry timings.
                        turns: transcriptions.turns,
                        topics: transcriptions.topics,
                        topicsVersion: transcriptTopicsVersion(),
                    })
                    .from(transcriptions)
                    .where(eq(transcriptions.userId, session.user.id)),
                // We only need to know IF a summary exists per recording for the
                // list status chip — the full summary is still fetched on
                // selection by the existing /api/recordings/[id]/summary route.
                db
                    .select({ recordingId: aiEnhancements.itemId })
                    .from(aiEnhancements)
                    .where(
                        and(
                            eq(aiEnhancements.userId, session.user.id),
                            isNotNull(aiEnhancements.summary),
                        ),
                    ),
            ]),
        ),
        // Load user settings server-side so the Workstation, list, and
        // player render with the user's preferences on first paint — no
        // waterfall of /api/settings/user fetches from three different
        // components.
        timing.measure("settingsPlaudMs", () =>
            Promise.all([
                getUserSettings(session.user.id),
                getPlaudConnection(session.user.id),
            ]),
        ),
        timing.measure("foldersSharesMs", () =>
            Promise.all([
                listFolderOrganization(session.user.id),
                getOrgUserId(),
                isOrgAccount(session.user.id),
                listOutgoingSharedItemIds(session.user.id),
            ]),
        ),
        timing.measure("meetingsMs", () =>
            listMeetings(session.user.id, { includePast: true }),
        ),
    ]);
    // The organization account owns no recordings; anything it would read
    // as "its own" is the Organization view, loaded below.
    const ownRecordings = viewerIsOrgAccount ? [] : userRecordings;
    const ownTranscriptions = viewerIsOrgAccount ? [] : userTranscriptions;
    const summaryIds = new Set(userSummaryRows.map((r) => r.recordingId));
    const transcriptIds = new Set(ownTranscriptions.map((t) => t.recordingId));
    timing.countRows("own", ownRecordings.length);
    const reviewIds = await timing.measure("reviewIdsMs", () =>
        recordingsNeedingReview(session.user.id),
    );
    const recordingsData = timing.measureSync("propAssemblyMs", () => {
        // Content fields are encrypted at rest; decrypt server-side (this is
        // an RSC — client never sees a key) before serializing for the
        // workstation. Legacy plaintext rows pass through verbatim.
        return ownRecordings.map(
            ({
                waveformPeaks,
                audioReapedAt,
                cutAt,
                transcriptReapedAt,
                summaryReapedAt,
                ...r
            }) =>
                serializeRecording(
                    { ...r, filename: decryptText(r.filename) },
                    {
                        hasTranscript: transcriptIds.has(r.id),
                        hasSummary: summaryIds.has(r.id),
                        needsReview: reviewIds.has(r.id),
                        audioReaped: audioReapedAt !== null,
                        audioReapedAt,
                        cutAt,
                        transcriptReapedAt,
                        summaryReapedAt,
                        // jsonb comes back already-parsed; coerce to the typed shape.
                        waveformPeaks: Array.isArray(waveformPeaks)
                            ? (waveformPeaks as number[])
                            : null,
                    },
                ),
        );
    });

    // Mail sits in the same pile; the organization account has none.
    const mailRows = viewerIsOrgAccount
        ? []
        : await timing.measure("mailRowsMs", () =>
              loadMailListRows(session.user.id),
          );
    timing.countMail(mailRows.length);

    const preferredTranscriptSource =
        settingsRow?.preferredTranscriptSource ?? "plaud";
    const overlays =
        ownTranscriptions.length > 0
            ? await timing.measure("ownOverlaysMs", () =>
                  confirmedOverlays({ ownerUserId: session.user.id }),
              )
            : new Map<string, OverlayCorrection[]>();
    const [transcriptVariants, transcriptionMap] = timing.measureSync(
        "ownDecryptionMs",
        () => {
            const transcriptVariants = buildTranscriptVariants(
                ownTranscriptions,
                preferredTranscriptSource,
                overlays,
                timing,
                "own",
            );
            return [
                transcriptVariants,
                primaryVariants(transcriptVariants),
            ] as const;
        },
    );

    const organizationLibrary = orgUserId
        ? await timing.measure("organizationLibraryMs", () =>
              loadOrganizationLibrary(
                  session.user.id,
                  orgUserId,
                  preferredTranscriptSource,
                  timing,
                  viewerIsOrgAccount ? reviewIds : new Set(),
              ),
          )
        : null;

    const personSharingEnabled = isOrgScopeVisible() && !viewerIsOrgAccount;
    const [receivedLibrary, [invitations, receivedShares]] = isOrgScopeVisible()
        ? await Promise.all([
              timing.measure("receivedLibraryMs", () =>
                  loadOrganizationLibrary(
                      session.user.id,
                      orgUserId ?? "",
                      preferredTranscriptSource,
                      timing,
                      new Set(),
                      true,
                  ),
              ),
              timing.measure("foldersSharesMs", () =>
                  Promise.all([
                      personSharingEnabled
                          ? Promise.all([
                                listMyInvitations(session.user.id),
                                listMyFolderInvitations(session.user.id),
                                listMyRestrictedAccessInvitations(
                                    session.user.id,
                                ),
                            ]).then((lists) => lists.flat())
                          : Promise.resolve([]),
                      listDashboardReceivedShares(session.user.id),
                  ]),
              ),
          ])
        : ([null, [[], []]] as const);
    const workstationProps = timing.measureSync("propAssemblyMs", () => {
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
        const receivedRecordings =
            receivedLibrary?.recordings.map((recording) => ({
                ...recording,
                receivedShare: receivedByItem.get(recording.id),
                receivedFolderIds:
                    receivedFoldersByItem.get(recording.id) ?? [],
            })) ?? [];
        const allTranscriptions = new Map([
            ...transcriptionMap,
            ...(receivedLibrary?.transcriptions ?? []),
        ]);
        const allTranscriptVariants = new Map([
            ...transcriptVariants,
            ...(receivedLibrary?.transcriptVariants ?? []),
        ]);

        // One source of truth for InitialSettings + their defaults lives in
        // `src/lib/settings/initial-settings.ts`; adding a new preference
        // there is the only place callers need to touch.
        const initialSettings = initialSettingsFromRow(settingsRow);
        const mailAvailable = isMailEnabled() && !viewerIsOrgAccount;

        return {
            initialMeetings: meetings.map((meeting) => ({
                ...meeting,
                createdAt: meeting.createdAt.toISOString(),
                start: meeting.start?.toISOString() ?? null,
                end: meeting.end?.toISOString() ?? null,
                liveStartedAt: meeting.liveStartedAt?.toISOString() ?? null,
            })),
            userId: session.user.id,
            recordings: [
                ...[...recordingsData, ...mailRows].map((recording) => ({
                    ...recording,
                    sharedWithPeople: outgoingItemIds.has(recording.id),
                })),
                ...receivedRecordings,
            ],
            transcriptions: allTranscriptions,
            transcriptVariants: allTranscriptVariants,
            organizationLibrary,
            isOrgAccount: viewerIsOrgAccount,
            initialSettings,
            plaudNeedsReconnect: connectionRow?.invalidatedAt != null,
            plaudSessionExpiresAt:
                connectionRow?.sessionExpiresAt?.toISOString() ?? null,
            plaudConnectionUpdatedAt:
                connectionRow?.updatedAt?.toISOString() ?? null,
            isHosted: env.IS_HOSTED,
            mailEnabled: mailAvailable,
        };
    });

    const canCurate = actor
        ? await timing.measure("curatorMs", () => actsForOrganization(actor))
        : false;
    const props = timing.measureSync("propAssemblyMs", () => ({
        ...workstationProps,
        canCurate,
        exportProviders: exportProvidersAvailability(),
        initialInvitations: [...invitations],
        initialFolderOrganization: dashboardFolderOrganization(
            folderOrganization,
            receivedShares,
        ),
    }));

    return (
        <PersonSharingProvider value={personSharingEnabled}>
            <Workstation {...props} />
        </PersonSharingProvider>
    );
}
