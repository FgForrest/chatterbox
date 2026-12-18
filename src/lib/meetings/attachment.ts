import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { publishAgendaEventInTx } from "@/db/queries/agenda-events";
import { notifyFolderReceiversInTx } from "@/db/queries/item-shares";
import {
    meetingAudienceWithin,
    meetingItemAudienceInTx,
} from "@/db/queries/meeting-audience";
import { restoreStandaloneAgendaInTx } from "@/db/queries/meeting-lifecycle";
import { receivedMeetingFilings } from "@/db/queries/meeting-shares";
import {
    findMeeting,
    listMeetingRows,
    type MeetingTx,
    meetingFolders,
} from "@/db/queries/meetings";
import {
    chatterItems,
    folderShares,
    itemShares,
    mailPendingShares,
    meetingAgendas,
    recordingFolderAssignments,
    recordingFolders,
    recordingSessions,
    recordings,
    users,
} from "@/db/schema";
import { retryOnDeadlock } from "@/lib/deadlock-retry";
import { decryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import {
    lockCategorizableFolderInTx,
    lockOrgTree,
    withdrawRecordingInTx,
} from "@/lib/folders/folders";
import { nudge } from "@/lib/jobs/nudge";
import { bumpScopeInTx } from "@/lib/knowledge/scope-generation";
import { meetingViewer, requireMeetingAccess } from "@/lib/meetings/access";
import { meetingAttachmentAudienceInTx } from "@/lib/meetings/attachment-audience";
import { meetingFolderNavigation } from "@/lib/meetings/folders";
import { meetingListChanged } from "@/lib/meetings/list-changed";
import { meetingPipelineMessage } from "@/lib/meetings/messages";
import { meetingOverlap } from "@/lib/meetings/model";
import {
    inviteAgendaPeopleToRecording,
    type RecordingInvitationReport,
} from "@/lib/meetings/person-sharing";
import { assertOrgScopeWritable, getOrgUserId } from "@/lib/org/config";
import { recordIntendedPlacementInTx } from "@/lib/pipeline/share-intent";
import { requestAdvanceInTx } from "@/lib/pipeline/trigger";
import { isRecordingShared } from "@/lib/sharing/shared";

async function ownedRecording(tx: MeetingTx, userId: string, itemId: string) {
    const [row] = await tx
        .select({ recording: recordings, item: chatterItems })
        .from(recordings)
        .innerJoin(chatterItems, eq(chatterItems.id, recordings.id))
        .where(
            and(
                eq(recordings.id, itemId),
                eq(recordings.userId, userId),
                eq(chatterItems.userId, userId),
                isNull(chatterItems.deletedAt),
                isNull(recordings.deletedAt),
            ),
        )
        .for("update", { of: recordings })
        .limit(1);
    if (!row)
        throw new AppError(ErrorCode.NOT_FOUND, "Recording not found", 404);
    return row;
}

async function candidatesInTx(
    tx: MeetingTx,
    userId: string,
    itemId: string,
    orgUserId: string | null,
    isCurator: boolean,
) {
    const recording = await ownedRecording(tx, userId, itemId);
    const rows = await listMeetingRows(
        userId,
        orgUserId,
        {
            includePast: true,
            includeCounts: false,
            isCurator,
            limit: 1000,
            overlapWith: {
                start: recording.item.occurredAt,
                end: recording.recording.endTime,
            },
        },
        tx,
    );
    if (!rows.length) return { candidates: [], overlappingCount: 0 };
    const assignments = await tx
        .select({
            folderId: recordingFolderAssignments.folderId,
            folderOwnerId: recordingFolders.userId,
        })
        .from(recordingFolderAssignments)
        .innerJoin(
            recordingFolders,
            eq(recordingFolders.id, recordingFolderAssignments.folderId),
        )
        .where(
            and(
                eq(recordingFolderAssignments.itemId, itemId),
                eq(recordingFolderAssignments.userId, userId),
            ),
        );
    const [intent] = await tx
        .select({ id: mailPendingShares.itemId })
        .from(mailPendingShares)
        .where(
            and(
                eq(mailPendingShares.itemId, itemId),
                eq(mailPendingShares.userId, userId),
            ),
        )
        .limit(1);
    const [personShare] = await tx
        .select({ id: itemShares.id })
        .from(itemShares)
        .where(
            and(
                eq(itemShares.itemId, itemId),
                eq(itemShares.userId, userId),
                inArray(itemShares.state, ["pending", "accepted"]),
            ),
        )
        .limit(1);
    const otherSharedFolders = await tx
        .select({ id: folderShares.folderId })
        .from(folderShares)
        .where(
            and(
                eq(folderShares.userId, userId),
                inArray(
                    folderShares.folderId,
                    assignments.map((row) => row.folderId).concat([""]),
                ),
                inArray(folderShares.state, ["pending", "accepted"]),
            ),
        );
    const recordingAudience = await meetingItemAudienceInTx(
        tx,
        itemId,
        userId,
        orgUserId,
    );
    const result = [];
    let overlappingCount = 0;
    for (const candidate of rows) {
        const locked = await findMeeting(
            userId,
            orgUserId,
            candidate.agenda.id,
            tx,
            true,
            isCurator,
        );
        if (!locked || locked.agenda.recordingItemId) continue;
        const row = { ...candidate, ...locked };
        if (
            !row.agenda.timeSet ||
            !row.agenda.plannedStart ||
            !row.agenda.meetingItemId
        )
            continue;
        const overlap = meetingOverlap(
            recording.item.occurredAt,
            recording.recording.endTime,
            row.agenda.plannedStart,
            row.agenda.plannedEnd ??
                new Date(row.agenda.plannedStart.getTime() + 2 * 3600000),
        );
        if (!overlap) continue;
        overlappingCount++;
        const folders = await meetingFolders(
            tx,
            row.agenda.meetingItemId,
            row.agenda.userId,
        );
        if (!folders.length) continue;
        const folderIds = new Set(folders.map((folder) => folder.id));
        const inFolder = folders.every((folder) =>
            assignments.some((assignment) => assignment.folderId === folder.id),
        );
        const {
            current: agendaAudience,
            intended: attachmentAudience,
            disclosure,
            sharedFolders,
        } = await meetingAttachmentAudienceInTx(tx, {
            itemId: row.agenda.meetingItemId,
            ownerUserId: row.agenda.userId,
            actorUserId: userId,
            isCurator,
            orgUserId,
            folderIds: [...folderIds],
        });
        // Keep agenda-before-item lock order and hold the invitation lock through absorption.
        await tx
            .select({ id: chatterItems.id })
            .from(chatterItems)
            .where(
                and(
                    eq(chatterItems.id, row.agenda.meetingItemId),
                    eq(chatterItems.userId, row.agenda.userId),
                ),
            )
            .for("update");
        const [agendaDirectShare] = await tx
            .select({ id: itemShares.id })
            .from(itemShares)
            .where(
                and(
                    eq(itemShares.itemId, row.agenda.meetingItemId),
                    eq(itemShares.userId, row.agenda.userId),
                    inArray(itemShares.state, ["pending", "accepted"]),
                ),
            )
            .limit(1);
        const privateFolder =
            folders.every((folder) => folder.userId === userId) &&
            !sharedFolders;
        result.push({
            ...row,
            folders,
            overlapMs: overlap,
            safe:
                row.agenda.userId === userId &&
                meetingAudienceWithin(recordingAudience, agendaAudience) &&
                meetingAudienceWithin(agendaAudience, recordingAudience) &&
                (inFolder || privateFolder) &&
                !intent &&
                !personShare &&
                !agendaDirectShare &&
                !assignments.some(
                    (assignment) =>
                        !folderIds.has(assignment.folderId) &&
                        assignment.folderOwnerId !== userId,
                ) &&
                !otherSharedFolders.some((shared) => !folderIds.has(shared.id)),
            widensSharing: !meetingAudienceWithin(
                attachmentAudience,
                recordingAudience,
            ),
            audience: disclosure,
        });
    }
    return { candidates: result, overlappingCount };
}

async function absorbInTx(
    tx: MeetingTx,
    userId: string,
    agendaId: string,
    recordingItemId: string,
    orgUserId: string | null,
    explicit: boolean,
    arriving = false,
    canCurate = false,
    organizationTreeLocked = true,
) {
    await ownedRecording(tx, userId, recordingItemId);
    const row = await findMeeting(
        userId,
        orgUserId,
        agendaId,
        tx,
        true,
        canCurate,
    );
    if (!row) throw new AppError(ErrorCode.NOT_FOUND, "Meeting not found", 404);
    const { agenda } = row;
    if (agenda.recordingItemId === recordingItemId) return;
    if (agenda.recordingItemId)
        throw new AppError(ErrorCode.CONFLICT, "Agenda already attached", 409);
    const existing = await findMeeting(
        userId,
        orgUserId,
        recordingItemId,
        tx,
        false,
        canCurate,
    );
    if (existing)
        throw new AppError(
            ErrorCode.CONFLICT,
            "Recording already has an agenda",
            409,
        );
    if (!agenda.meetingItemId)
        throw new AppError(
            ErrorCode.CONFLICT,
            "Meeting item no longer exists",
            409,
        );
    const folders = await meetingFolders(
        tx,
        agenda.meetingItemId,
        agenda.userId,
    );
    if (
        arriving &&
        explicit &&
        !organizationTreeLocked &&
        folders.some((folder) => folder.userId === orgUserId)
    )
        throw new AppError(
            ErrorCode.CONFLICT,
            "Agenda filing changed during arrival",
            409,
        );
    if (explicit && agenda.userId !== userId) {
        const recordingAudience = await meetingItemAudienceInTx(
            tx,
            recordingItemId,
            userId,
            orgUserId,
        );
        const agendaAudience = await meetingItemAudienceInTx(
            tx,
            agenda.meetingItemId,
            agenda.userId,
            orgUserId,
        );
        if (!meetingAudienceWithin(recordingAudience, agendaAudience)) {
            const [caller] = await tx
                .select({ locale: users.uiLocale })
                .from(users)
                .where(eq(users.id, userId));
            throw new AppError(
                ErrorCode.CONFLICT,
                meetingPipelineMessage(
                    caller?.locale === "cs-CZ" ? "cs-CZ" : "en",
                    "recordingAudience",
                ),
                409,
                { reason: "recording_audience_exceeds_agenda" },
            );
        }
    }
    for (const folder of explicit
        ? [...folders].sort((a, b) => a.id.localeCompare(b.id))
        : []) {
        if (folder.userId === orgUserId) {
            assertOrgScopeWritable();
            await recordIntendedPlacementInTx(tx, {
                ownerUserId: userId,
                itemId: recordingItemId,
                folderId: folder.id,
                requestPipeline: !arriving,
                canCurate,
            });
        } else {
            try {
                await lockCategorizableFolderInTx(tx, userId, folder.id);
            } catch (error) {
                if (
                    error instanceof AppError &&
                    (error.statusCode === 404 || error.statusCode === 403)
                )
                    continue;
                throw error;
            }
            await tx
                .insert(recordingFolderAssignments)
                .values({
                    userId,
                    itemId: recordingItemId,
                    folderId: folder.id,
                })
                .onConflictDoNothing();
        }
    }
    const at = new Date();
    await tx
        .update(meetingAgendas)
        .set({
            recordingItemId,
            absorbedAt: at,
            version: agenda.version + 1,
            updatedAt: at,
        })
        .where(
            and(
                eq(meetingAgendas.id, agenda.id),
                eq(meetingAgendas.userId, agenda.userId),
                isNull(meetingAgendas.recordingItemId),
            ),
        );
    await publishAgendaEventInTx(tx, agenda.id, String(agenda.version + 1));
    if (explicit)
        for (const folder of folders)
            await notifyFolderReceiversInTx(
                tx,
                userId,
                recordingItemId,
                folder.id,
            );
    await tx
        .update(recordings)
        .set({
            calendarEventId: sql`coalesce(${recordings.calendarEventId}, ${agenda.calendarEventId})`,
            calendarSeriesId: sql`coalesce(${recordings.calendarSeriesId}, ${agenda.calendarSeriesId})`,
            updatedAt: at,
        })
        .where(
            and(
                eq(recordings.id, recordingItemId),
                eq(recordings.userId, userId),
            ),
        );
    if (
        explicit &&
        folders.some((folder) => folder.userId !== orgUserId) &&
        !arriving
    ) {
        await requestAdvanceInTx(tx, {
            itemId: recordingItemId,
            userId,
            view: "private",
            reason: "placement",
        });
    }
    await tx
        .update(chatterItems)
        .set({ deletedAt: at, updatedAt: at })
        .where(
            and(
                eq(chatterItems.id, agenda.meetingItemId),
                eq(chatterItems.userId, agenda.userId),
            ),
        );
}

/** Explicit attachment requires meeting edit access and ownership of the recording. */
export async function attachAgenda(
    userId: string,
    id: string,
    recordingItemId: string,
    shareRecording = false,
    origin?: string,
) {
    const viewer = await meetingViewer(userId);
    const { agenda, shared } = await requireMeetingAccess(userId, id, "edit", {
        viewer,
    });
    await retryOnDeadlock(() =>
        db.transaction(async (tx) => {
            if (viewer.orgUserId) await lockOrgTree(tx);
            await requireMeetingAccess(userId, id, "edit", {
                viewer,
                executor: tx,
            });
            await absorbInTx(
                tx,
                userId,
                id,
                recordingItemId,
                viewer.orgUserId,
                true,
                false,
                viewer.curator,
            );
        }),
    );
    nudge();
    await meetingListChanged(shared, [agenda.userId, userId], origin);
    if (shareRecording) {
        try {
            return {
                recordingShare: await inviteAgendaPeopleToRecording(
                    userId,
                    id,
                    recordingItemId,
                ),
            };
        } catch (error) {
            console.error(
                "[meetings] recording invitations after attach failed",
                {
                    code:
                        error instanceof AppError
                            ? error.code
                            : ErrorCode.INTERNAL_ERROR,
                },
            );
            return {
                recordingShare: {
                    invited: [],
                    skipped: [{ userId: null, reason: "unavailable" }],
                } satisfies RecordingInvitationReport,
            };
        }
    }
}

/** Automatic matching never moves or shares a recording; ambiguity is left for the card. */
export async function attachArrivingRecordingInTx(
    tx: MeetingTx,
    userId: string,
    itemId: string,
    fileId: string,
    agendaId?: string,
    canCurate = false,
    organizationTreeLocked = false,
) {
    try {
        await tx.transaction((savepoint) =>
            attachArrivalInSavepoint(
                savepoint,
                userId,
                itemId,
                fileId,
                agendaId,
                canCurate,
                organizationTreeLocked,
            ),
        );
    } catch (error) {
        console.error("[meetings] arrival attachment failed", {
            code:
                error instanceof AppError
                    ? error.code
                    : ErrorCode.INTERNAL_ERROR,
        });
    }
}

async function attachArrivalInSavepoint(
    tx: MeetingTx,
    userId: string,
    itemId: string,
    fileId: string,
    agendaId?: string,
    canCurate = false,
    organizationTreeLocked = false,
) {
    const orgUserId = await getOrgUserId(tx);
    const [session] = fileId.startsWith("meeting-")
        ? await tx
              .select({ metadata: recordingSessions.metadata })
              .from(recordingSessions)
              .where(
                  and(
                      eq(recordingSessions.userId, userId),
                      eq(
                          recordingSessions.clientRecordingId,
                          fileId.slice("meeting-".length),
                      ),
                      inArray(recordingSessions.status, [
                          "completing",
                          "completed",
                      ]),
                  ),
              )
        : [];
    if (!agendaId && session?.metadata.agendaId === null) return;
    const agendaOutcome = session?.metadata.agendaOutcome;
    if (
        agendaOutcome &&
        typeof agendaOutcome === "object" &&
        "attached" in agendaOutcome &&
        agendaOutcome.attached === false
    )
        return;
    const explicitId =
        agendaId ??
        (typeof session?.metadata.agendaId === "string"
            ? session.metadata.agendaId
            : null);
    if (explicitId) {
        const attached = await findMeeting(
            userId,
            orgUserId,
            explicitId,
            tx,
            false,
            canCurate,
        );
        if (attached?.agenda.recordingItemId === itemId) return;
        await requireMeetingAccess(userId, explicitId, "edit", {
            viewer: { userId, orgUserId, curator: canCurate },
            executor: tx,
        });
        await absorbInTx(
            tx,
            userId,
            explicitId,
            itemId,
            orgUserId,
            true,
            true,
            canCurate,
            organizationTreeLocked,
        );
        return;
    }
    const { candidates, overlappingCount } = await candidatesInTx(
        tx,
        userId,
        itemId,
        orgUserId,
        canCurate,
    );
    if (
        overlappingCount === 1 &&
        candidates.length === 1 &&
        candidates[0].safe
    ) {
        await absorbInTx(
            tx,
            userId,
            candidates[0].agenda.id,
            itemId,
            orgUserId,
            false,
            true,
            canCurate,
            organizationTreeLocked,
        );
    }
}

/** Matching agendas and the audience an explicit shared-folder attachment would reach. */
export async function agendaCandidates(userId: string, itemId: string) {
    const viewer = await meetingViewer(userId);
    const [result, navigation] = await Promise.all([
        retryOnDeadlock(() =>
            db.transaction((tx) =>
                candidatesInTx(
                    tx,
                    userId,
                    itemId,
                    viewer.orgUserId,
                    viewer.curator,
                ),
            ),
        ),
        meetingFolderNavigation(userId, viewer.orgUserId),
    ]);
    const filings = await receivedMeetingFilings(
        userId,
        result.candidates.flatMap((candidate) =>
            candidate.agenda.meetingItemId
                ? [candidate.agenda.meetingItemId]
                : [],
        ),
    );
    return result.candidates.map((candidate) => ({
        id: candidate.agenda.id,
        title: decryptText(candidate.item.title),
        start: candidate.agenda.plannedStart,
        end: candidate.agenda.plannedEnd,
        folders: [
            ...new Map(
                [
                    ...candidate.folders,
                    ...filings.filter(
                        (filing) =>
                            filing.itemId === candidate.agenda.meetingItemId,
                    ),
                ].flatMap((folder) => {
                    const visible = navigation.project(folder);
                    return visible
                        ? [
                              [
                                  visible.id,
                                  { id: visible.id, name: visible.name },
                              ] as const,
                          ]
                        : [];
                }),
            ).values(),
        ],
        overlapMs: candidate.overlapMs,
        widensSharing: candidate.widensSharing,
        audience: candidate.audience,
    }));
}

/** Restore the standalone item; summaries and actual task changes remain untouched. */
export async function detachAgenda(
    userId: string,
    recordingItemId: string,
    origin?: string,
) {
    const viewer = await meetingViewer(userId);
    let shared = false;
    let authorId = userId;
    await retryOnDeadlock(() =>
        db.transaction(async (tx) => {
            if (viewer.orgUserId) await lockOrgTree(tx);
            await ownedRecording(tx, userId, recordingItemId);
            const row = await findMeeting(
                userId,
                viewer.orgUserId,
                recordingItemId,
                tx,
                true,
                viewer.curator,
            );
            if (
                !row ||
                row.agenda.recordingItemId !== recordingItemId ||
                !row.agenda.meetingItemId
            )
                throw new AppError(
                    ErrorCode.NOT_FOUND,
                    "Attached agenda not found",
                    404,
                );
            const wasShared = viewer.orgUserId
                ? await isRecordingShared(recordingItemId, viewer.orgUserId, tx)
                : false;
            await notifyFolderReceiversInTx(tx, userId, recordingItemId);
            await restoreStandaloneAgendaInTx(tx, row.agenda, userId);
            if (
                viewer.orgUserId &&
                wasShared &&
                !(await isRecordingShared(
                    recordingItemId,
                    viewer.orgUserId,
                    tx,
                ))
            ) {
                await bumpScopeInTx(
                    tx,
                    await withdrawRecordingInTx(
                        tx,
                        viewer.orgUserId,
                        recordingItemId,
                        userId,
                    ),
                );
            }
            await notifyFolderReceiversInTx(
                tx,
                row.agenda.userId,
                row.agenda.meetingItemId,
            );
            // Organization lists lose the recording, get the meeting back, or both.
            shared =
                wasShared ||
                (viewer.orgUserId !== null &&
                    (await isRecordingShared(
                        row.agenda.meetingItemId,
                        viewer.orgUserId,
                        tx,
                    )));
            authorId = row.agenda.userId;
        }),
    );
    await meetingListChanged(shared, [userId, authorId], origin);
}
