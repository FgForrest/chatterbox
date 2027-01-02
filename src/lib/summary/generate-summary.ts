import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { audioItemColumns, recordingItemJoin } from "@/db/items";
import { chatterItems, recordings, userSettings, users } from "@/db/schema";
import { imagesReachModel } from "@/lib/ai/bridge-images";
import { CONTENT_IS_DATA_DIRECTIVE } from "@/lib/ai/content-directive";
import { isPresetId, resolveTemplate } from "@/lib/ai/prompt-templates";
import {
    getAiOutputLanguageDirective,
    localizedSummaryPrompt,
    normalizeSummaryPromptConfig,
    SUMMARY_MARKDOWN_DIRECTIVE,
    SUMMARY_SPEAKER_DIRECTIVE,
    SUMMARY_TEMPLATE_KIND,
} from "@/lib/ai/summary-presets";
import { audioContentFrom } from "@/lib/content/audio-content";
import { decryptJsonField, decryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import { exportRecordingSidecarsIfEnabled } from "@/lib/export/document-sidecars";
import { JobDeferredError } from "@/lib/jobs/retryable";
import { speakerLabelsForTranscript } from "@/lib/knowledge/speaker-label-rules";
import { inferSummarySpeakerNumberOffset } from "@/lib/knowledge/speaker-references";
import { modelInput } from "@/lib/learn/llm-input";
import {
    agendaPlanBlock,
    loadRecordingAgenda,
} from "@/lib/meetings/pipeline-context";
import {
    SUMMARY_AGENDA_DIRECTIVE,
    SUMMARY_AGENDA_MERGE_DIRECTIVE,
} from "@/lib/meetings/summary-directive";
import { pipelineDriver } from "@/lib/pipeline/driver";
import { itemScopeFingerprint } from "@/lib/pipeline/scope-fingerprint";
import { readProcessing } from "@/lib/pipeline/state";
import {
    BUILTIN_PROMPTS_VERSION,
    resolveSummaryPrompt,
} from "@/lib/profiles/prompts";
import {
    loadSelectedProfileRevision,
    resolveItemProfile,
} from "@/lib/profiles/resolve";
import { resolveManualItemProfile } from "@/lib/profiles/resolve-manual";
import type { AudioProfileSettings } from "@/lib/profiles/settings";
import { promptContentLanguage } from "@/lib/recordings/content-language";
import {
    normalizeDetectedLanguage,
    recordingOutputLanguage,
} from "@/lib/recordings/language";
import type { TitleInputFence } from "@/lib/recordings/title-input";
import type { RecordingView } from "@/lib/sharing/access";
import { notifyItemChanged } from "@/lib/sharing/notify";
import { resolveRunContext } from "@/lib/sharing/run-context";
import {
    contentWriterRefusalNow,
    writerRefusalError,
} from "@/lib/sharing/writer";
import { taskViewerById } from "@/lib/tasks/access";
import {
    buildPlaudActionItemHints,
    SUMMARY_TASKS_DIRECTIVE,
    SUMMARY_TASKS_MERGE_DIRECTIVE,
} from "@/lib/tasks/directive";
import {
    loadTasksPromptContext,
    resolveTaskProposals,
} from "@/lib/tasks/proposals";
import { upsertEnhancement } from "@/lib/transcription/persist";
import { readPreferredTranscript } from "@/lib/transcription/read-source";
import { readTranscriptTurns } from "@/lib/transcription/read-turns";
import { summaryCorrectionsContext, summaryEditState } from "./corrections";
import { generateMailSummary } from "./generate-mail-summary";
import type { MultiPassProgress } from "./multi-pass";
import { resolveMultiPass } from "./multi-pass-resolution";
import { readPlaudActionItems } from "./read-summary";
import {
    keepAllowedScreenshots,
    markScreenshots,
    SCREENSHOT_REVISION_DIRECTIVE,
    unmarkQuotes,
} from "./screenshot-prompt";
import { runSummary, summaryModelFor } from "./summary-model";
import {
    listSummaryScreenshots,
    readSummaryPictures,
} from "./summary-screenshots";

export interface SummaryTranscriptReading {
    transcript: NonNullable<
        Awaited<ReturnType<typeof readPreferredTranscript>>
    >;
    input: Awaited<ReturnType<typeof modelInput>>;
    correctionScopeUserId: string;
    summaryRefreshGeneration: number;
}

export interface GenerateSummaryOptions {
    /** Reading captured under the automatic worker's recording lock. */
    reading?: SummaryTranscriptReading | null;
    /** Admit the attempt after validating its scope, before calling the provider. */
    admit?: () => Promise<void>;
    reviseWithRemarks?: boolean;
    replaceEdited?: boolean;
    expectedSummaryRevision?: number;
    expectedSummaryId?: string | null;
    /**
     * Preset id to use for this run. Overrides the user's default
     * `summaryPrompt.selectedPrompt`. When omitted, falls back to the
     * user's saved preset (which itself falls back to "general").
     */
    presetId?: string;
    /** Exact immutable profile revision selected for this manual run. */
    profileRevisionId?: string;
    /** Who asked for the summary. Defaults to a person. */
    trigger?: "manual" | "auto";
    /**
     * Called as multi-pass work advances. Never called on the single-pass
     * path, which has nothing to report between "started" and "finished".
     *
     * Exists so a caller that can stream -- the route, and later the job
     * worker -- can show which pass is in flight. `generateSummaryForRecording`
     * itself stays a plain awaitable; progress is a side channel, never a
     * requirement.
     */
    onProgress?: (progress: MultiPassProgress) => void;
    /**
     * `org` summarizes the Organization view of a shared recording: the
     * caller is the actor whose provider runs, with the organization's
     * prompts and language.
     */
    view?: RecordingView;
    /** The job this run finishes; cancelled meanwhile, it writes nothing. */
    jobId?: string;
}

export interface GenerateSummaryResult {
    readingChanged?: boolean;
    /** The recording's owner, whose summary this is in either view. */
    ownerUserId: string;
    summary: string;
    keyPoints: string[];
    actionItems: string[];
    provider: string;
    model: string;
    /** False when commit fencing discarded output made from old inputs. */
    committed?: boolean;
    summaryVersion?: { id: string; revision: number };
    /** Inputs captured before the title model may run after this summary. */
    titleFence?: TitleInputFence;
    /** Prompt id actually used. Can differ from the requested preset. */
    promptId: string;
    /**
     * True when the requested/saved prompt id couldn't be resolved (e.g. a
     * custom prompt deleted from another tab) and generation fell back to
     * the default prompt instead.
     */
    promptFallback: boolean;
    /**
     * Present only when this run used multi-pass. Lets the caller say what
     * actually happened -- "3 passes, merged" versus "2 of 3 passes, merge
     * failed" -- instead of silently presenting a degraded result as if it
     * were the full one.
     */
    multiPass?: {
        roundsRequested: number;
        passesUsed: number;
        merged: boolean;
        /**
         * How the run went, in one line. Counts and outcomes only -- safe for
         * the unencrypted job row, unlike anything derived from the replies.
         */
        detail: string;
    };
}

/**
 * Generate (or regenerate) a summary for a recording and persist it via
 * the shared `upsertEnhancement` tombstone-aware upsert. Shared by the
 * manual `/api/recordings/[id]/summary` POST handler and the auto-summarize
 * path that runs after a successful transcription.
 *
 * Throws `AppError` on user-facing failures (no transcript, no provider,
 * tombstoned recording). Provider errors propagate verbatim so callers
 * can decide whether to retry or surface them.
 */
export async function generateSummaryForRecording(
    actorUserId: string,
    recordingId: string,
    opts: GenerateSummaryOptions = {},
): Promise<GenerateSummaryResult> {
    const ctx = await resolveRunContext(
        actorUserId,
        recordingId,
        opts.view ?? "private",
        { kinds: ["audio", "mail"] },
    );
    if (!ctx) {
        throw new AppError(
            ErrorCode.RECORDING_NOT_FOUND,
            "Recording not found",
            404,
        );
    }
    // Before the provider is paid; the write checks again under the lock.
    const refusal = await contentWriterRefusalNow({
        recordingId,
        ownerUserId: ctx.ownerUserId,
        actorUserId: ctx.actorUserId,
        actsForOrganization: ctx.actsForOrganization,
    });
    if (refusal) throw writerRefusalError(refusal);
    const editState = await summaryEditState(ctx.ownerUserId, recordingId);
    if (
        editState?.editedAt &&
        (opts.trigger === "auto" ||
            (!opts.reviseWithRemarks && !opts.replaceEdited))
    ) {
        return {
            ownerUserId: ctx.ownerUserId,
            summary: "",
            keyPoints: [],
            actionItems: [],
            provider: "",
            model: "",
            promptId: "",
            promptFallback: false,
            committed: false,
        };
    }
    opts = {
        ...opts,
        ...(opts.expectedSummaryId === undefined
            ? {
                  expectedSummaryId: editState?.id ?? null,
                  expectedSummaryRevision: editState?.revision,
              }
            : {}),
    };
    const [item] = await db
        .select({ kind: chatterItems.kind })
        .from(chatterItems)
        .where(
            and(
                eq(chatterItems.id, recordingId),
                eq(chatterItems.userId, ctx.ownerUserId),
                isNull(chatterItems.deletedAt),
            ),
        )
        .limit(1);
    if (item?.kind === "mail") {
        return generateMailSummary(ctx, recordingId, opts);
    }
    const orgView =
        ctx.view === "org" || ctx.settingsUserId !== ctx.ownerUserId;
    // The owner's rows in either view: a shared recording is one recording.
    const userId = ctx.contentUserId;

    const processing = await readProcessing(
        recordingId,
        pipelineDriver(ctx.ownerUserId).view,
        ctx.ownerUserId,
    );
    const itemProfileRevisionId = processing?.profileRevisionId ?? null;
    const summaryRefreshGeneration =
        opts.reading?.summaryRefreshGeneration ??
        processing?.phases?.categorize?.summaryRefresh?.generation ??
        0;
    if (
        opts.reading &&
        opts.reading.correctionScopeUserId !== ctx.settingsUserId
    )
        throw new JobDeferredError(
            1000,
            "The transcript's sharing scope changed",
        );

    const [recording] = await db
        .select(audioItemColumns)
        .from(recordings)
        .innerJoin(chatterItems, recordingItemJoin)
        .where(
            and(
                eq(recordings.id, recordingId),
                eq(recordings.userId, ctx.ownerUserId),
                isNull(recordings.deletedAt),
            ),
        )
        .limit(1);

    if (!recording) {
        throw new AppError(
            ErrorCode.RECORDING_NOT_FOUND,
            "Recording not found",
            404,
        );
    }

    const transcription =
        opts.reading === undefined
            ? await readPreferredTranscript(recordingId, userId)
            : opts.reading?.transcript;

    if (!transcription) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "No custom transcription available. Transcribe the recording with your provider first.",
            400,
        );
    }

    const input = opts.reading?.input ?? (await modelInput(transcription));
    const transcriptLanguage = promptContentLanguage({
        confirmed: recording.confirmedLanguage,
        detected: transcription.detectedLanguage,
        text: input.turns?.map((turn) => turn.text).join("\n") ?? input.text,
    });
    const screenshots = await listSummaryScreenshots(
        recordingId,
        ctx.ownerUserId,
    );
    const transcriptText = markScreenshots(
        input.text,
        input.turns,
        screenshots,
        input.toHeard,
    );
    const agenda = await loadRecordingAgenda(ctx.actorUserId, recordingId, {
        organizationOnly: orgView,
    });

    const profile = opts.presetId
        ? null
        : opts.profileRevisionId
          ? await loadSelectedProfileRevision({
                revisionId: opts.profileRevisionId,
                actorUserId: ctx.actorUserId,
                channel: "audio",
                view: ctx.view,
            })
          : await ((opts.trigger ?? "manual") === "manual"
                ? resolveManualItemProfile
                : resolveItemProfile)(
                recordingId,
                ctx.view,
                ctx.ownerUserId,
                ctx.actorUserId,
                opts.trigger === "auto" ? "summary" : undefined,
                opts.trigger === "auto" ? opts.jobId : undefined,
            );
    const profileSettings = profile?.settings as
        | AudioProfileSettings
        | undefined;
    const tasksEnabled = profileSettings?.steps.tasks.enabled !== false;
    const titleFence: TitleInputFence = {
        contentId: transcription.id,
        contentSourceId: transcription.source,
        contentRevision: transcription.revision,
        profileRevisionId: itemProfileRevisionId,
    };

    // What the summary is told about tasks: the recording's date, the tasks
    // already decided on it, and open tasks its reviewer may close. Tasks
    // never cost the summary: without them it is made as before.
    const tasksContext =
        tasksEnabled || Boolean(agenda?.tasks.length)
            ? await loadTasksPromptContext({
                  recording,
                  transcriptionId: transcription.id,
                  language: transcriptLanguage,
                  orgView,
                  reviewer: await taskViewerById(
                      orgView ? ctx.settingsUserId : ctx.ownerUserId,
                  ),
                  rankingContent: tasksEnabled
                      ? { content: audioContentFrom(transcription) }
                      : undefined,
                  agendaTasks: agenda?.tasks,
              }).catch(async (error: unknown) => {
                  console.error("[summary] task context unavailable:", error);
                  return {
                      agendaTasks: [],
                      text: "",
                      refs: new Map<string, string>(),
                      scopeFingerprint: await itemScopeFingerprint(
                          recordingId,
                          orgView ? "org" : ctx.view,
                          ctx.ownerUserId,
                      ),
                  };
              })
            : {
                  agendaTasks: [],
                  text: "",
                  refs: new Map<string, string>(),
                  scopeFingerprint: null,
              };
    const [userSettingsRow] = await db
        .select()
        .from(userSettings)
        .where(eq(userSettings.userId, ctx.settingsUserId))
        .limit(1);
    const [actorSettingsRow] =
        ctx.actorUserId === ctx.settingsUserId
            ? [userSettingsRow]
            : await db
                  .select()
                  .from(userSettings)
                  .where(eq(userSettings.userId, ctx.actorUserId))
                  .limit(1);
    const [owner] = await db
        .select({ uiLocale: users.uiLocale })
        .from(users)
        .where(eq(users.id, ctx.ownerUserId))
        .limit(1);

    const promptConfig = normalizeSummaryPromptConfig(
        userSettingsRow?.summaryPrompt
            ? decryptJsonField(userSettingsRow.summaryPrompt)
            : null,
    );
    const requestedPromptId = opts.presetId || promptConfig.selectedPrompt;
    const legacyPrompt = profile
        ? null
        : resolveTemplate(
              promptConfig,
              requestedPromptId,
              SUMMARY_TEMPLATE_KIND,
          );
    const usedPromptId =
        profileSettings?.steps.summary.preset ?? legacyPrompt?.id;
    if (!usedPromptId) throw new Error("Summary prompt resolution failed");

    const contentLanguage =
        transcriptLanguage ?? userSettingsRow?.defaultTranscriptionLanguage;
    const outputLanguage = profileSettings
        ? recordingOutputLanguage(
              profileSettings.steps.summary.outputLanguage,
              recording.confirmedLanguage,
          )
        : recordingOutputLanguage(
              userSettingsRow?.aiOutputLanguage,
              recording.confirmedLanguage,
          );
    const profilePrompt = profileSettings
        ? resolveSummaryPrompt({
              settings: profileSettings.steps.summary,
              outputLanguage: outputLanguage ?? "auto",
              contentLanguage,
              uiLocale: owner?.uiLocale === "cs-CZ" ? "cs-CZ" : "en",
          })
        : null;
    const promptTemplate = profilePrompt?.text ?? legacyPrompt?.prompt;
    if (!promptTemplate) throw new Error("Summary prompt resolution failed");
    const selectedTemplate = profile
        ? undefined
        : promptConfig.templates.find(
              (template) => template.id === usedPromptId,
          );
    const builtinPromptsVersion = profilePrompt
        ? profilePrompt.builtinVersion
        : isPresetId(SUMMARY_TEMPLATE_KIND, usedPromptId) &&
            selectedTemplate?.prompt === null
          ? BUILTIN_PROMPTS_VERSION
          : null;

    const summaryModel = await summaryModelFor(
        ctx.actorUserId,
        profileSettings?.steps.summary.provider ?? null,
    );
    const { credentials, model } = summaryModel;

    // Apply the AI output language directive via the system message rather
    // than the user prompt. This separates concerns: the user prompt carries
    // the JSON-shape contract (English keys), the system message carries the
    // output language. Smaller models tend to honor this split more reliably
    // than a combined prompt where language and JSON-shape rules compete.
    const languageDirective = getAiOutputLanguageDirective(outputLanguage);
    // The merge never sees the transcript, so under `auto` it has to take
    // the language from the passes instead.
    const mergeLanguageDirective = getAiOutputLanguageDirective(
        outputLanguage,
        "extractions",
    );

    // `replaceAll` with a function replacer so (a) a custom prompt that
    // references `{transcription}` more than once gets every occurrence
    // expanded, and (b) `$` sequences in the transcript (e.g. `$1`, `$&`)
    // are inserted verbatim instead of being interpreted as
    // `String.prototype.replace` special patterns.
    // The task lists are data the user's recordings hold, so they go with
    // the user's message rather than the instructions.
    const localizedTemplate = profile
        ? promptTemplate
        : localizedSummaryPrompt(
              usedPromptId,
              promptTemplate,
              outputLanguage ?? normalizeDetectedLanguage(contentLanguage),
              selectedTemplate?.prompt === null,
          );
    const plaudActionItems = tasksEnabled
        ? await readPlaudActionItems(ctx.ownerUserId, recordingId).catch(
              (error: unknown) => {
                  console.error(
                      "[summary] Plaud task hints unavailable:",
                      error,
                  );
                  return [];
              },
          )
        : [];
    const plaudHints = buildPlaudActionItemHints(plaudActionItems);
    const corrections =
        ctx.actorUserId === ctx.ownerUserId
            ? await summaryCorrectionsContext(
                  ctx.ownerUserId,
                  recordingId,
                  opts.reviseWithRemarks === true,
                  true,
              )
            : {
                  text: "",
                  count: 0,
                  fingerprint: undefined,
                  screenshots: new Set<number>(),
              };
    const prompt = [
        corrections.text,
        localizedTemplate.replaceAll("{transcription}", () => transcriptText),
        tasksEnabled ? tasksContext.text : "",
        plaudHints,
        agendaPlanBlock(
            agenda
                ? { ...agenda, tasks: [...(tasksContext.agendaTasks ?? [])] }
                : null,
        ),
    ]
        .filter(Boolean)
        .join("\n\n");

    const baseSystem =
        "You are a helpful assistant that summarizes audio transcriptions. Always respond with one raw JSON object and nothing else: no code fences, and no text before or after it. Markdown inside the JSON string values is expected.";
    const systemContent = [
        baseSystem,
        CONTENT_IS_DATA_DIRECTIVE,
        SUMMARY_MARKDOWN_DIRECTIVE,
        SUMMARY_SPEAKER_DIRECTIVE,
        tasksEnabled ? SUMMARY_TASKS_DIRECTIVE : "",
        agenda ? SUMMARY_AGENDA_DIRECTIVE : "",
        corrections.screenshots.size > 0 ? SCREENSHOT_REVISION_DIRECTIVE : "",
        languageDirective,
    ]
        .filter(Boolean)
        .join(" ");

    // Multi-pass applies to the auto path only if separately enabled: a manual
    // summary is one recording the user is waiting on, while a sync can fire a
    // dozen, and each one multiplies by `rounds`.
    const multiPassResolution = resolveMultiPass({
        profileSummary: profileSettings?.steps.summary ?? null,
        hasProfile: profile !== null,
        actorSettings: actorSettingsRow,
        settings: userSettingsRow,
        trigger: opts.trigger,
    });
    await opts.admit?.();
    const pictures =
        screenshots.length > 0 &&
        credentials.readsImages &&
        (await imagesReachModel(credentials))
            ? await readSummaryPictures(ctx.ownerUserId, screenshots)
            : [];
    const {
        payload: reply,
        multiPass,
        picturesRead,
    } = await runSummary({
        model: summaryModel,
        usage: {
            itemId: recordingId,
            ownerUserId: ctx.ownerUserId,
            actorUserId: ctx.actorUserId,
            payerUserId: summaryModel.payerUserId,
        },
        systemContent,
        prompt,
        ...(screenshots.length > 0 ? { screenshots: { pictures } } : {}),
        mergeContext: corrections.text,
        mergeSystem: (mergePrompt) =>
            [
                mergePrompt,
                CONTENT_IS_DATA_DIRECTIVE,
                SUMMARY_MARKDOWN_DIRECTIVE,
                SUMMARY_SPEAKER_DIRECTIVE,
                tasksEnabled ? SUMMARY_TASKS_MERGE_DIRECTIVE : "",
                agenda ? SUMMARY_AGENDA_MERGE_DIRECTIVE : "",
                mergeLanguageDirective,
            ]
                .filter(Boolean)
                .join("\n\n"),
        multiPass: opts.reviseWithRemarks ? null : multiPassResolution.config,
        onProgress: opts.onProgress,
        tasksEnabled,
        agendaPointIds: agenda?.points.map((point) => point.id),
    });

    const payload = keepAllowedScreenshots(unmarkQuotes(reply), {
        offered: new Set(
            picturesRead ? pictures.map(({ ordinal }) => ordinal) : [],
        ),
        existing: corrections.screenshots,
    });
    const { summary, keyPoints, actionItems } = payload;
    const speakerNumberOffset = inferSummarySpeakerNumberOffset(
        [summary, ...keyPoints, ...actionItems].join("\n"),
        speakerLabelsForTranscript({
            ...transcription,
            text: decryptText(transcription.text) ?? "",
            turns: readTranscriptTurns(transcription),
        }),
    );
    const tasks = tasksEnabled
        ? await resolveTaskProposals({
              source: "riffado",
              items: payload.taskItems,
              updates: payload.taskUpdates,
              refs: tasksContext.refs,
              ownerUserId: ctx.ownerUserId,
              transcriptionId: transcription.id,
              turns: input.turns,
              language: transcriptLanguage,
              orgView,
              reviewer: await taskViewerById(
                  orgView ? ctx.settingsUserId : ctx.ownerUserId,
              ),
              summaryText: summary,
          }).catch((error: unknown) => {
              console.error("[summary] task proposals unavailable:", error);
              return undefined;
          })
        : null;

    const { committed, reason, summaryVersion, readingChanged } =
        await upsertEnhancement({
            userId,
            recordingId,
            transcriptionId: transcription.id,
            summary,
            keyPoints,
            actionItems,
            source: "riffado",
            provider: credentials.provider,
            model,
            multiPass,
            inputFingerprint: input.fingerprint,
            readCurrentInputFingerprint: opts.reading
                ? async (tx, orgUserId) => {
                      const current = await readPreferredTranscript(
                          recordingId,
                          userId,
                          tx,
                      );
                      return current
                          ? (await modelInput(current, tx, orgUserId))
                                .fingerprint
                          : null;
                  }
                : undefined,
            profileRevisionId: profile?.revisionId ?? null,
            builtinPromptsVersion,
            outputLanguage,
            outputFormatLocale: profilePrompt?.formatLocale ?? null,
            payerUserId: summaryModel.payerUserId,
            inputs: {
                speakerNumberOffset,
                contentId: transcription.id,
                contentSourceId: transcription.source,
                contentRevision: transcription.revision,
                itemProfileRevisionId,
                summaryRefreshGeneration,
                ...(opts.reading
                    ? {
                          correctionScopeUserId:
                              opts.reading.correctionScopeUserId,
                      }
                    : {}),
                ...(tasksContext.scopeFingerprint
                    ? { scopeFingerprint: tasksContext.scopeFingerprint }
                    : {}),
                multiPass: opts.reviseWithRemarks
                    ? "off"
                    : multiPassResolution.source,
            },
            summaryWriteMode: opts.reviseWithRemarks
                ? "remarks"
                : opts.trigger !== "auto"
                  ? "regenerate"
                  : undefined,
            expectedSummaryRevision: opts.expectedSummaryRevision,
            expectedSummaryId: opts.expectedSummaryId,
            remarksAppliedCount: corrections.count,
            remarksFingerprint: corrections.fingerprint,
            allowReaped: (opts.trigger ?? "manual") === "manual",
            actorUserId: ctx.actorUserId,
            actsForOrganization: ctx.actsForOrganization,
            jobId: opts.jobId,
            view: ctx.view,
            tasks,
            agenda: agenda
                ? {
                      id: agenda.id,
                      userId: agenda.userId,
                      version: agenda.version,
                      outcome: payload.agendaOutcome ?? null,
                  }
                : undefined,
        });

    if (!committed) {
        if (reason === "outdated") {
            return {
                ownerUserId: ctx.ownerUserId,
                summary,
                keyPoints,
                actionItems,
                provider: credentials.provider,
                model,
                promptId: usedPromptId,
                promptFallback: profile
                    ? false
                    : usedPromptId !== requestedPromptId,
                multiPass,
                committed: false,
                ...(readingChanged ? { readingChanged: true } : {}),
                titleFence,
            };
        }
        if (reason === "cancelled") {
            throw new AppError(
                ErrorCode.NOT_FOUND,
                "The run was cancelled before it finished",
                410,
            );
        }
        if (reason) throw writerRefusalError(reason);
        throw new AppError(ErrorCode.NOT_FOUND, "Recording was deleted", 410);
    }

    await exportRecordingSidecarsIfEnabled(
        userId,
        recordingId,
        "summary",
        "riffado",
    );
    await notifyItemChanged(recordingId);

    return {
        ownerUserId: ctx.ownerUserId,
        summary,
        keyPoints,
        actionItems,
        provider: credentials.provider,
        model,
        promptId: usedPromptId,
        promptFallback: profile ? false : usedPromptId !== requestedPromptId,
        multiPass,
        committed: true,
        summaryVersion,
        titleFence,
    };
}
