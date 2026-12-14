import { and, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { hasUntouchedPlaudProposals } from "@/db/queries/task-review";
import {
    aiEnhancements,
    asyncJobs,
    chatterItems,
    learnRuns,
    mailContents,
    mailMessages,
    mailPendingShares,
    recordingFolderAssignments,
    recordingFolders,
    recordings,
    transcriptions,
} from "@/db/schema";
import { isLearnDeploymentAvailable } from "@/lib/knowledge/availability";
import { recordingSharedCondition } from "@/lib/knowledge/org-people";
import { correctionBlocksSummary } from "@/lib/learn/correction-liveness";
import { learnRunCurrentScope, learnRunOpen } from "@/lib/learn/learn-open";
import { staleReadingFingerprint } from "@/lib/learn/summary-refresh";
import { mailShareProblems } from "@/lib/mail/share-gate";
import { getOrgUserId } from "@/lib/org/config";
import {
    effectiveManualOnly,
    itemProfileFenceMatches,
} from "@/lib/pipeline/effective-profile";
import { legacyPhases } from "@/lib/pipeline/legacy";
import { readProcessing } from "@/lib/pipeline/state";
import {
    audioHasPriorOutput,
    plaudTranscriptInput,
    readFailedAutomaticTranscription,
    sharedTranscriptionReadOnly,
} from "@/lib/pipeline/transcript-facts";
import { PIPELINE_ADVANCE_JOB_KIND } from "@/lib/pipeline/trigger";
import type { PipelineFacts, PipelineView } from "@/lib/pipeline/types";
import {
    type ProcessingStep,
    resolveStepProviderSelection,
} from "@/lib/profiles/providers";
import {
    AssignedProfileUnavailableError,
    resolveItemProfile,
} from "@/lib/profiles/resolve";
import { resolveProfileForPlacements } from "@/lib/profiles/resolve-for-placement";
import type { ProviderPin } from "@/lib/profiles/settings";
import { RECORDING_CUT_KIND } from "@/lib/recordings/cut";
import { loadShareGate } from "@/lib/sharing/load-share-gate";
import { isRecordingShared } from "@/lib/sharing/shared";
import { recordingJobSubject } from "@/lib/sharing/view";
import { readPlaudTaskSource } from "@/lib/summary/read-summary";
import {
    automaticSummaryReplacementAllowed,
    initialCustomSummaryPending,
} from "@/lib/summary/replacement";
import { SUMMARY_JOB_KIND } from "@/lib/summary/summary-job";
import { plaudActionItemsFingerprint } from "@/lib/tasks/plaud-proposals";
import { waitingTaskDecisions } from "@/lib/tasks/waiting-review";
import { TOPICS_JOB_KIND } from "@/lib/topics/topics-job";
import { readPreferredTranscript } from "@/lib/transcription/read-source";
import { TRANSCRIPTION_JOB_KIND } from "@/lib/transcription/transcription-job";

async function providerAvailable(
    userId: string,
    step: ProcessingStep,
    pin: ProviderPin | null,
): Promise<boolean> {
    try {
        await resolveStepProviderSelection({ step, pin, actorUserId: userId });
        return true;
    } catch {
        return false;
    }
}

async function readShared(itemId: string, userId: string): Promise<boolean> {
    const [row] = await db
        .select({ id: chatterItems.id })
        .from(chatterItems)
        .where(
            and(
                eq(chatterItems.id, itemId),
                eq(chatterItems.userId, userId),
                recordingSharedCondition(chatterItems.id),
            ),
        )
        .limit(1);
    return !!row;
}

async function readPlaudTasks(
    itemId: string,
    userId: string,
): Promise<PipelineFacts["plaudTasks"]> {
    const source = await readPlaudTaskSource(userId, itemId);
    if (
        !source ||
        (source.actionItems.length === 0 &&
            !(await hasUntouchedPlaudProposals(itemId, userId)))
    ) {
        return undefined;
    }
    return {
        fingerprint: plaudActionItemsFingerprint(source.actionItems),
        sourceRevision: source.sourceRevision,
        hasUnnormalizedItems: source.hasUnnormalizedItems,
    };
}

/** Read the durable, owner-scoped facts consumed by the Stage 1 planner. */
export async function gatherFacts(
    itemId: string,
    view: PipelineView,
    userId: string,
    options: { legacyIfEmpty?: boolean } = {},
): Promise<PipelineFacts> {
    const orgUserId = await getOrgUserId();
    const contentView =
        orgUserId && (await isRecordingShared(itemId, orgUserId))
            ? "org"
            : view;
    const [processing, [item]] = await Promise.all([
        readProcessing(itemId, view, userId),
        db
            .select({
                kind: chatterItems.kind,
                deletedAt: chatterItems.deletedAt,
                contentReapedAt: chatterItems.contentReapedAt,
                summaryDueAt: chatterItems.summaryDueAt,
                hasPriorOutput: audioHasPriorOutput(db, userId, itemId),
            })
            .from(chatterItems)
            .where(
                and(
                    eq(chatterItems.id, itemId),
                    eq(chatterItems.userId, userId),
                ),
            )
            .limit(1),
    ]);

    if (!item || item.kind === "meeting") {
        return {
            item: {
                exists: false,
                deleted: false,
                kind: "audio",
                ownerUserId: userId,
            },
            view,
            generation: processing?.requestedGeneration ?? 0,
            manualOnly: processing?.manualOnly ?? false,
            content: null,
            transcription: undefined,
            summaryDueAt: null,
            profile: null,
            categorization: {
                placementFolderIds: [],
                intendedFolderIds: [],
                profileAssigned: false,
                resolution: null,
            },
            hasEnhancementCredential: await providerAvailable(
                userId,
                "summary",
                null,
            ),
            learnAvailability: isLearnDeploymentAvailable()
                ? "no_provider"
                : "hosted",
            learnRunOpen: false,
            mail: null,
            summary: { exists: false, stale: false, jobActive: false },
            taskReview: { proposals: 0, followUps: 0 },
            share: { problems: [] },
            phases: processing?.phases ?? {},
            at: new Date().toISOString(),
        };
    }

    const contentPromise: Promise<{
        id: string;
        revision: number;
        timed: boolean;
    } | null> =
        item.kind === "audio"
            ? db
                  .select({
                      id: transcriptions.id,
                      revision: transcriptions.revision,
                      turns: transcriptions.turns,
                  })
                  .from(transcriptions)
                  .where(
                      and(
                          eq(transcriptions.recordingId, itemId),
                          eq(transcriptions.userId, userId),
                          eq(transcriptions.source, "riffado"),
                      ),
                  )
                  .limit(1)
                  .then(([row]) =>
                      row
                          ? {
                                id: row.id,
                                revision: row.revision,
                                timed: row.turns !== null,
                            }
                          : null,
                  )
            : db
                  .select({
                      id: mailContents.id,
                      revision: mailContents.revision,
                  })
                  .from(mailContents)
                  .where(
                      and(
                          eq(mailContents.itemId, itemId),
                          eq(mailContents.userId, userId),
                      ),
                  )
                  .limit(1)
                  .then(([row]) =>
                      row
                          ? {
                                id: row.id,
                                revision: row.revision,
                                timed: false,
                            }
                          : null,
                  );
    const mailPromise =
        item.kind === "mail"
            ? db
                  .select({
                      autoGenerated: mailMessages.autoGenerated,
                      unreadable: mailMessages.unreadable,
                  })
                  .from(mailMessages)
                  .where(
                      and(
                          eq(mailMessages.id, itemId),
                          eq(mailMessages.userId, userId),
                      ),
                  )
                  .limit(1)
            : Promise.resolve([]);
    const plaudTranscriptPromise =
        item.kind === "audio"
            ? db
                  .select({
                      id: transcriptions.id,
                      revision: transcriptions.revision,
                      turns: transcriptions.turns,
                      hasTopics: sql<boolean>`${transcriptions.topics} is not null`,
                  })
                  .from(transcriptions)
                  .where(
                      and(
                          eq(transcriptions.recordingId, itemId),
                          eq(transcriptions.userId, userId),
                          eq(transcriptions.source, "plaud"),
                      ),
                  )
                  .limit(1)
                  .then(([row]) =>
                      row
                          ? {
                                id: row.id,
                                revision: row.revision,
                                source: "plaud",
                                input: plaudTranscriptInput(row),
                                hasTopics: row.hasTopics,
                            }
                          : null,
                  )
            : Promise.resolve(null);
    const plaudTasksPromise =
        item.kind === "audio"
            ? readPlaudTasks(itemId, userId)
            : Promise.resolve(undefined);
    const [
        content,
        [mail],
        [summary],
        activeSummaryJobs,
        failedSummaryJobs,
        shared,
        placements,
        intents,
        taskDecisions,
        plaudTranscript,
        [transcriptionJob],
        failedTranscription,
        [recording],
        [openLearnRun],
        recentLearnRuns,
        [completedTranscriptionJob],
        plaudTasks,
    ] = await Promise.all([
        contentPromise,
        mailPromise,
        db
            .select({
                source: aiEnhancements.source,
                id: aiEnhancements.id,
                revision: aiEnhancements.revision,
                editedAt: aiEnhancements.editedAt,
                inputs: aiEnhancements.inputs,
                transcriptionId: aiEnhancements.transcriptionId,
                inputFingerprint: aiEnhancements.inputFingerprint,
            })
            .from(aiEnhancements)
            .where(
                and(
                    eq(aiEnhancements.itemId, itemId),
                    eq(aiEnhancements.userId, userId),
                    isNotNull(aiEnhancements.summary),
                ),
            )
            .orderBy(desc(aiEnhancements.source))
            .limit(1),
        db
            .select({ kind: asyncJobs.kind })
            .from(asyncJobs)
            .where(
                and(
                    eq(asyncJobs.userId, userId),
                    or(
                        and(
                            inArray(asyncJobs.kind, [
                                SUMMARY_JOB_KIND,
                                TOPICS_JOB_KIND,
                            ]),
                            eq(
                                asyncJobs.subjectId,
                                recordingJobSubject(itemId, view),
                            ),
                        ),
                        and(
                            eq(asyncJobs.kind, RECORDING_CUT_KIND),
                            eq(asyncJobs.subjectId, itemId),
                        ),
                    ),
                    inArray(asyncJobs.status, ["pending", "processing"]),
                ),
            ),
        db
            .select({
                kind: asyncJobs.kind,
                errorCode: asyncJobs.errorCode,
                completedAt: asyncJobs.completedAt,
            })
            .from(asyncJobs)
            .where(
                and(
                    eq(asyncJobs.userId, userId),
                    inArray(asyncJobs.kind, [
                        SUMMARY_JOB_KIND,
                        TOPICS_JOB_KIND,
                    ]),
                    eq(asyncJobs.subjectId, recordingJobSubject(itemId, view)),
                    eq(asyncJobs.status, "failed"),
                    sql`${asyncJobs.payload} ->> 'trigger' <> 'manual'`,
                ),
            )
            .orderBy(desc(asyncJobs.completedAt), desc(asyncJobs.createdAt)),
        item.kind === "mail" ? readShared(itemId, userId) : false,
        db
            .select({ folderId: recordingFolderAssignments.folderId })
            .from(recordingFolderAssignments)
            .innerJoin(
                recordingFolders,
                eq(recordingFolders.id, recordingFolderAssignments.folderId),
            )
            .where(
                and(
                    eq(recordingFolderAssignments.itemId, itemId),
                    eq(recordingFolderAssignments.userId, userId),
                    isNotNull(recordingFolders.parentId),
                ),
            ),
        db
            .select({
                folderId: mailPendingShares.folderId,
                confirmedAt: mailPendingShares.confirmedAt,
            })
            .from(mailPendingShares)
            .where(
                and(
                    eq(mailPendingShares.itemId, itemId),
                    eq(mailPendingShares.userId, userId),
                ),
            ),
        waitingTaskDecisions(db, itemId, userId, view, false, contentView),
        plaudTranscriptPromise,
        item.kind === "audio"
            ? db
                  .select({ id: asyncJobs.id })
                  .from(asyncJobs)
                  .where(
                      and(
                          eq(asyncJobs.userId, userId),
                          eq(asyncJobs.kind, TRANSCRIPTION_JOB_KIND),
                          eq(
                              asyncJobs.subjectId,
                              recordingJobSubject(itemId, view),
                          ),
                          inArray(asyncJobs.status, ["pending", "processing"]),
                      ),
                  )
                  .limit(1)
            : Promise.resolve([]),
        item.kind === "audio"
            ? readFailedAutomaticTranscription(db, itemId, view, userId)
            : Promise.resolve(undefined),
        item.kind === "audio"
            ? db
                  .select({
                      audioReapedAt: recordings.audioReapedAt,
                      cutAt: recordings.cutAt,
                  })
                  .from(recordings)
                  .where(
                      and(
                          eq(recordings.id, itemId),
                          eq(recordings.userId, userId),
                      ),
                  )
                  .limit(1)
            : Promise.resolve([]),
        db
            .select({ status: learnRuns.status })
            .from(learnRuns)
            .where(
                and(
                    eq(learnRuns.itemId, itemId),
                    eq(learnRuns.userId, userId),
                    learnRunCurrentScope(orgUserId),
                    learnRunOpen(),
                ),
            )
            .limit(1),
        db
            .select({
                transcriptionId: learnRuns.transcriptionId,
                transcriptRevision: learnRuns.transcriptRevision,
                createdAt: learnRuns.createdAt,
                status: learnRuns.status,
                contentId: sql<
                    string | null
                >`${learnRuns.inputs}->>'contentId'`,
            })
            .from(learnRuns)
            .where(
                and(
                    eq(learnRuns.itemId, itemId),
                    eq(learnRuns.userId, userId),
                    learnRunCurrentScope(orgUserId),
                ),
            )
            .orderBy(desc(learnRuns.createdAt)),
        item.kind === "audio"
            ? db
                  .select({ createdAt: asyncJobs.createdAt })
                  .from(asyncJobs)
                  .where(
                      and(
                          eq(asyncJobs.userId, userId),
                          eq(asyncJobs.kind, TRANSCRIPTION_JOB_KIND),
                          eq(
                              asyncJobs.subjectId,
                              recordingJobSubject(itemId, view),
                          ),
                          eq(asyncJobs.status, "completed"),
                      ),
                  )
                  .orderBy(desc(asyncJobs.createdAt))
                  .limit(1)
            : Promise.resolve([]),
        plaudTasksPromise,
    ]);
    const placementFolderIds = placements.map((row) => row.folderId);
    const intendedFolderIds = intents.map((row) => row.folderId);
    const storedPhases = processing?.phases ?? {};
    const placementOnly =
        storedPhases.categorize?.arrivalGeneration === undefined &&
        Object.keys(storedPhases).length === 1 &&
        (storedPhases.categorize?.reason === "placement" ||
            (storedPhases.categorize?.reason === "legacy" &&
                storedPhases.categorize.summaryRefresh !== undefined));
    const [arrival] =
        options.legacyIfEmpty !== false && placementOnly && content
            ? await db
                  .select({ id: asyncJobs.id })
                  .from(asyncJobs)
                  .where(
                      and(
                          eq(asyncJobs.userId, userId),
                          eq(
                              asyncJobs.subjectId,
                              recordingJobSubject(itemId, view),
                          ),
                          eq(asyncJobs.kind, PIPELINE_ADVANCE_JOB_KIND),
                          inArray(asyncJobs.status, ["pending", "processing"]),
                          sql`${asyncJobs.payload}->>'reason' = ${"arrival"}`,
                      ),
                  )
                  .limit(1)
            : [];
    const legacyFallback =
        options.legacyIfEmpty !== false &&
        (Object.keys(storedPhases).length === 0 ||
            (placementOnly && content !== null && !arrival));
    const synthesized = legacyFallback
        ? legacyPhases({
              kind: item.kind,
              hasPlacement:
                  placementFolderIds.length > 0 || intendedFolderIds.length > 0,
              content: content
                  ? { id: content.id, revision: content.revision }
                  : null,
          })
        : {};
    const phases = legacyFallback
        ? {
              ...synthesized,
              ...(synthesized.categorize
                  ? {
                        categorize: {
                            ...synthesized.categorize,
                            profileChoice:
                                storedPhases.categorize?.profileChoice,
                            placementProfile:
                                storedPhases.categorize?.placementProfile,
                            heldProfiles: storedPhases.categorize?.heldProfiles,
                            summaryRefresh:
                                storedPhases.categorize?.summaryRefresh,
                        },
                    }
                  : {}),
          }
        : storedPhases;
    const categorizedAsLegacy =
        phases.categorize?.state === "done" &&
        phases.categorize.reason === "legacy";
    const profileAssigned = Boolean(
        (processing?.profileId && processing.profileRevisionId) ||
            phases.categorize?.placementProfile,
    );
    const legacyCutoverAt =
        phases.categorize?.reason === "legacy"
            ? Date.parse(phases.categorize.at)
            : Number.NaN;
    const matchingPreCutoverLearn = recentLearnRuns.some(
        (run) =>
            run.createdAt.getTime() < legacyCutoverAt &&
            run.transcriptRevision === content?.revision &&
            (item.kind === "mail" || run.transcriptionId === content?.id),
    );
    const legacyContinuation =
        Number.isFinite(legacyCutoverAt) &&
        Boolean(content) &&
        (matchingPreCutoverLearn ||
            (item.kind === "audio" &&
                completedTranscriptionJob !== undefined &&
                completedTranscriptionJob.createdAt.getTime() <
                    legacyCutoverAt));
    const folderIds = [...placementFolderIds, ...intendedFolderIds];
    const resolution =
        view === "private" && folderIds.length > 0 && !profileAssigned
            ? await resolveProfileForPlacements({
                  ownerUserId: userId,
                  itemId,
                  channel: item.kind,
                  folderIds,
                  view,
              })
            : null;
    let profileUnavailable = false;
    let resolvedProfile = null;
    if (
        view === "private" &&
        (profileAssigned ||
            categorizedAsLegacy ||
            legacyContinuation ||
            processing?.profileId)
    ) {
        try {
            resolvedProfile = await resolveItemProfile(
                itemId,
                "private",
                userId,
            );
        } catch (error) {
            if (!(error instanceof AssignedProfileUnavailableError))
                throw error;
            profileUnavailable = true;
        }
    }
    const manualOnly = effectiveManualOnly(processing);
    const profile = resolvedProfile
        ? {
              revisionId: resolvedProfile.revisionId,
              trim:
                  "trim" in resolvedProfile.settings.steps
                      ? {
                            automatic:
                                !manualOnly &&
                                resolvedProfile.settings.steps.trim.automatic,
                        }
                      : undefined,
              tasksEnabled: resolvedProfile.settings.steps.tasks.enabled,
              transcribe:
                  "transcribe" in resolvedProfile.settings.steps
                      ? {
                            automatic:
                                !manualOnly &&
                                resolvedProfile.settings.steps.transcribe
                                    .automatic,
                            plaudTranscript:
                                resolvedProfile.settings.steps.transcribe
                                    .plaudTranscript,
                        }
                      : undefined,
              automatic: {
                  learn:
                      !manualOnly &&
                      resolvedProfile.settings.steps.learn.automatic,
                  summary:
                      !manualOnly &&
                      resolvedProfile.settings.steps.summary.automatic,
                  title:
                      !manualOnly &&
                      resolvedProfile.settings.steps.title.automatic,
                  topics:
                      "topics" in resolvedProfile.settings.steps &&
                      !manualOnly &&
                      resolvedProfile.settings.steps.topics.automatic,
              },
              learn: {
                  automatic:
                      !manualOnly &&
                      resolvedProfile.settings.steps.learn.automatic,
              },
          }
        : null;
    let learnAvailability: PipelineFacts["learnAvailability"] = "no_provider";
    if (!isLearnDeploymentAvailable()) {
        learnAvailability = "hosted";
    } else if (
        !manualOnly &&
        resolvedProfile &&
        resolvedProfile.settings.steps.learn.automatic
    ) {
        try {
            await resolveStepProviderSelection({
                step: "learn",
                pin: resolvedProfile.settings.steps.learn.provider,
                actorUserId: userId,
            });
            learnAvailability = "available";
        } catch {
            learnAvailability = "no_provider";
        }
    }
    const stepAvailability: NonNullable<PipelineFacts["stepAvailability"]> = {};
    if (!manualOnly && resolvedProfile) {
        const checks = [
            ["summary", resolvedProfile.settings.steps.summary.provider],
            ["title", resolvedProfile.settings.steps.title.provider],
            ...(item.kind === "audio" &&
            "topics" in resolvedProfile.settings.steps
                ? [
                      [
                          "topics",
                          resolvedProfile.settings.steps.topics.provider,
                      ] as const,
                  ]
                : []),
        ] as const;
        await Promise.all(
            checks.map(async ([step, pin]) => {
                try {
                    await resolveStepProviderSelection({
                        step,
                        pin,
                        actorUserId: userId,
                    });
                    stepAvailability[step] = "available";
                } catch {
                    stepAvailability[step] = "no_provider";
                }
            }),
        );
    }
    const shareProblems =
        intendedFolderIds.length === 0
            ? []
            : item.kind === "mail"
              ? await db.transaction((tx) =>
                    mailShareProblems(tx, itemId, userId),
                )
              : await loadShareGate(db, itemId, userId);
    const trimTranscript =
        item.kind === "audio"
            ? await readPreferredTranscript(itemId, userId)
            : null;
    const preferredContent = trimTranscript
        ? {
              id: trimTranscript.id,
              revision: trimTranscript.revision,
              source: trimTranscript.source,
              timed: trimTranscript.turns !== null,
          }
        : content
          ? { ...content, source: "mail" }
          : null;
    const storedTopics = [
        trimTranscript?.source !== "plaud" && trimTranscript?.topics != null
            ? trimTranscript
            : null,
        plaudTranscript?.hasTopics ? plaudTranscript : null,
    ].flatMap((transcript) =>
        transcript
            ? [
                  {
                      contentId: transcript.id,
                      contentSourceId: transcript.source,
                      contentRevision: transcript.revision,
                  },
              ]
            : [],
    );
    const summaryExists = summary !== undefined;
    const staleFingerprint = summary
        ? await staleReadingFingerprint(summary)
        : null;
    const summaryStale = staleFingerprint !== null;
    const summaryInputsCurrent = Boolean(
        preferredContent &&
            summary?.inputs &&
            summary.inputs.contentId === preferredContent.id &&
            summary.inputs.contentRevision === preferredContent.revision &&
            summary.inputs.contentSourceId === preferredContent.source &&
            itemProfileFenceMatches(
                summary.inputs.itemProfileRevisionId,
                processing,
            ),
    );
    const manualRefreshOnly = !automaticSummaryReplacementAllowed(
        summary,
        preferredContent
            ? {
                  contentId: preferredContent.id,
                  contentSourceId: preferredContent.source,
                  contentRevision: preferredContent.revision,
              }
            : null,
        processing ?? undefined,
    );
    const nextOwnTranscript = {
        contentId: content?.id ?? "",
        contentSourceId: "riffado",
        contentRevision: (content?.revision ?? -1) + 1,
    };
    const summaryAfterNewTranscript =
        item.kind === "audio" && summary
            ? {
                  replaceable: automaticSummaryReplacementAllowed(
                      summary,
                      nextOwnTranscript,
                      processing ?? undefined,
                  ),
                  stale: Boolean(
                      summary.inputFingerprint &&
                          content &&
                          summary.transcriptionId === content.id,
                  ),
              }
            : undefined;
    const [latestLearnRun] = recentLearnRuns;
    const latestLearnContent = [
        content && {
            ...content,
            source: item.kind === "audio" ? "riffado" : "mail",
        },
        plaudTranscript,
    ].find(
        (candidate) =>
            candidate &&
            latestLearnRun &&
            candidate.revision === latestLearnRun.transcriptRevision &&
            (candidate.source === "mail"
                ? latestLearnRun.transcriptionId === null &&
                  // One content row per mail item: runs saved before inputs.contentId match by revision.
                  candidate.id === (latestLearnRun.contentId ?? candidate.id)
                : candidate.id === latestLearnRun.transcriptionId),
    );
    return {
        trimContent: trimTranscript
            ? {
                  contentId: trimTranscript.id,
                  contentSourceId: trimTranscript.source,
                  contentRevision: trimTranscript.revision,
                  timed: trimTranscript.turns !== null,
              }
            : null,
        item: {
            exists: true,
            deleted: item.deletedAt !== null,
            kind: item.kind,
            ownerUserId: userId,
        },
        view,
        generation: processing?.requestedGeneration ?? 0,
        manualOnly,
        legacyFallback,
        legacyContinuation,
        profileUnavailable,
        content: content
            ? {
                  contentId: content.id,
                  contentSourceId: item.kind === "audio" ? "riffado" : "mail",
                  contentRevision: content.revision,
                  timed: content.timed,
              }
            : null,
        transcription:
            item.kind === "audio"
                ? {
                      riffado: content
                          ? {
                                contentId: content.id,
                                contentSourceId: "riffado",
                                contentRevision: content.revision,
                                timed: content.timed,
                            }
                          : null,
                      plaud: plaudTranscript?.input ?? null,
                      jobActive: transcriptionJob !== undefined,
                      contentReaped: item.contentReapedAt !== null,
                      audioReaped: recording?.audioReapedAt != null,
                      cut: recording?.cutAt != null,
                      sharedReadOnly: sharedTranscriptionReadOnly(
                          contentView === "org",
                      ),
                      hasPriorOutput: item.hasPriorOutput,
                      failed: failedTranscription,
                  }
                : undefined,
        summaryDueAt: item.summaryDueAt?.toISOString() ?? null,
        profile,
        categorization: {
            placementFolderIds,
            intendedFolderIds,
            profileAssigned,
            resolution: resolution?.status ?? null,
            ...(resolution?.status === "resolved" &&
            resolution.profile.currentRevisionId
                ? {
                      resolvedProfile: {
                          profileId: resolution.profile.id,
                          profileRevisionId:
                              resolution.profile.currentRevisionId,
                          manualOnly: resolution.manualOnly,
                      },
                  }
                : {}),
        },
        hasEnhancementCredential: await providerAvailable(
            userId,
            "summary",
            resolvedProfile?.settings.steps.summary.provider ?? null,
        ),
        stepAvailability,
        learnAvailability,
        learnRunOpen: openLearnRun !== undefined,
        learnRunInFlight:
            openLearnRun?.status === "queued" ||
            openLearnRun?.status === "running",
        learnRunReadyForReview: openLearnRun?.status === "ready",
        latestLearnRun: latestLearnRun && {
            status: latestLearnRun.status,
            input: latestLearnContent
                ? {
                      contentId: latestLearnContent.id,
                      contentSourceId: latestLearnContent.source,
                      contentRevision: latestLearnContent.revision,
                  }
                : undefined,
        },
        preferredLearnFinished: Boolean(
            trimTranscript &&
                recentLearnRuns.find(
                    (run) =>
                        run.transcriptionId === trimTranscript.id &&
                        run.transcriptRevision === trimTranscript.revision,
                )?.status === "finished",
        ),
        learnCorrectionInFlight: trimTranscript
            ? await correctionBlocksSummary(
                  db,
                  itemId,
                  userId,
                  orgUserId,
                  {
                      contentId: trimTranscript.id,
                      contentSourceId: trimTranscript.source,
                      contentRevision: trimTranscript.revision,
                  },
                  phases.learn,
              )
            : false,
        plaudTasks,
        storedTopics,
        mail: item.kind === "mail" && mail ? { ...mail, shared } : null,
        summary: {
            source: summary?.source,
            edited: summary?.editedAt != null,
            exists: summaryExists,
            manualRefreshOnly,
            refreshRequested:
                initialCustomSummaryPending(summary, processing ?? undefined) ||
                (summary !== undefined &&
                    phases.categorize?.summaryRefresh?.id === summary.id &&
                    phases.categorize.summaryRefresh.revision ===
                        summary.revision),
            stale: summaryStale,
            staleFingerprint: staleFingerprint ?? undefined,
            ...(summaryAfterNewTranscript
                ? { afterNewTranscript: summaryAfterNewTranscript }
                : {}),
            current: !summaryStale && summaryInputsCurrent,
            jobActive: activeSummaryJobs.some(
                (job) => job.kind === SUMMARY_JOB_KIND,
            ),
            phaseJobActive: activeSummaryJobs.some(
                (job) => job.kind !== RECORDING_CUT_KIND,
            ),
            failed: Object.fromEntries(
                [...failedSummaryJobs].reverse().flatMap((job) => {
                    const step =
                        job.kind === SUMMARY_JOB_KIND
                            ? "summary"
                            : job.kind === TOPICS_JOB_KIND
                              ? "topics"
                              : null;
                    if (!step || !job.completedAt) return [];
                    return [
                        [
                            step,
                            {
                                errorCode:
                                    job.errorCode ?? "JOB_TERMINAL_FAILURE",
                                completedAt: job.completedAt.toISOString(),
                            },
                        ],
                    ];
                }),
            ),
        },
        taskReview: {
            proposals: taskDecisions.proposals,
            followUps: taskDecisions.followUps,
        },
        share: {
            cutJobActive: activeSummaryJobs.some(
                (job) => job.kind === RECORDING_CUT_KIND,
            ),
            problems: shareProblems,
            confirmationRequired:
                manualOnly &&
                intents.some((intent) => intent.confirmedAt === null),
        },
        phases,
        at: new Date().toISOString(),
    };
}
