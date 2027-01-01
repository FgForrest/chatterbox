import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import {
    agendaBlockPointIds,
    agendaSuggestionInputs,
    dismissedDraftTexts,
    lockAgendaSuggestionSourcesInTx,
} from "@/db/queries/agenda-suggestions";
import { enqueueJob } from "@/db/queries/async-jobs";
import { agendaPoints, agendaSuggestions, asyncJobs, users } from "@/db/schema";
import { buildChatCompletionParams } from "@/lib/ai/chat-completion-params";
import { chatCompletionWithUsage } from "@/lib/ai/usage-attempt";
import { decryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import { type AppLocale, normalizeLocale } from "@/lib/i18n/config";
import { nudge } from "@/lib/jobs/nudge";
import { isRetryableError } from "@/lib/jobs/retryable";
import { InvalidJobPayloadError, type JobHandler } from "@/lib/jobs/types";
import { parseJsonAnswer } from "@/lib/learn/output";
import { requireMeetingAccess } from "@/lib/meetings/access";
import {
    agendaDraftOutput,
    normalizeAgendaDraft,
} from "@/lib/meetings/agenda-draft-output";
import { agendaSystemPrompt } from "@/lib/meetings/agenda-presets";
import { meetingPipelineMessage } from "@/lib/meetings/messages";
import { replaceBlockSuggestionsInTx } from "@/lib/meetings/service";
import { suggestionLanguage } from "@/lib/meetings/suggestion-language";
import { agendaSuggestionsProvider } from "@/lib/meetings/suggestions-provider";
import { resolveAgendaPrompt } from "@/lib/profiles/prompts";
import { summaryModelFor } from "@/lib/summary/summary-model";
import { taskViewerById } from "@/lib/tasks/access";

export const AGENDA_SUGGESTIONS_JOB_KIND = "agenda.suggestions";
const MAX_ATTEMPTS = 3;
/** Durable, explicitly requested suggestions; drafts never add agenda points automatically. */
export const agendaSuggestionsJobHandler: JobHandler<{
    agendaId: string;
    uiLocale?: AppLocale;
}> = {
    kind: AGENDA_SUGGESTIONS_JOB_KIND,
    concurrency: 1,
    maxAttempts: MAX_ATTEMPTS,
    timeoutMs: 10 * 60_000,
    backoff: { baseMs: 30_000, maxMs: 5 * 60_000, jitter: 0.3 },
    parsePayload(raw) {
        if (typeof raw.agendaId !== "string" || !raw.agendaId)
            throw new InvalidJobPayloadError(
                AGENDA_SUGGESTIONS_JOB_KIND,
                "agendaId is required",
            );
        return {
            agendaId: raw.agendaId,
            uiLocale:
                normalizeLocale(
                    typeof raw.uiLocale === "string" ? raw.uiLocale : null,
                ) ?? undefined,
        };
    },
    async run({ userId, payload, signal, reportProgress, jobId, claimToken }) {
        if (!claimToken) return;
        const activeClaim = and(
            eq(asyncJobs.id, jobId),
            eq(asyncJobs.userId, userId),
            eq(asyncJobs.kind, AGENDA_SUGGESTIONS_JOB_KIND),
            eq(asyncJobs.status, "processing"),
            eq(asyncJobs.claimToken, claimToken),
        );
        const {
            access,
            folders,
            pin,
            inheritedPins,
            editorial,
            outputLanguage,
        } = await agendaSuggestionsProvider(userId, payload.agendaId);
        const { agenda } = access;
        const [[owner], [job]] = await Promise.all([
            db
                .select({ locale: users.uiLocale })
                .from(users)
                .where(eq(users.id, userId)),
            db
                .select({ requestedAt: asyncJobs.createdAt })
                .from(asyncJobs)
                .where(
                    and(eq(asyncJobs.id, jobId), eq(asyncJobs.userId, userId)),
                ),
        ]);
        const locale =
            payload.uiLocale ?? normalizeLocale(owner?.locale) ?? "en";
        const input = await agendaSuggestionInputs({
            agenda,
            folderId: folders.map((folder) => folder.id),
            userId,
            orgUserId: access.viewer.orgUserId,
            requestedAt: job?.requestedAt,
            viewer: {
                ...(await taskViewerById(userId)),
                includeReceived: true,
            },
        });
        const active = await db.transaction(async (tx) => {
            await lockAgendaSuggestionSourcesInTx(tx, input.recordingVersions);
            const [updated] = await tx
                .update(asyncJobs)
                .set({
                    payload: {
                        ...payload,
                        sourceItemIds: input.recordingVersions.map(
                            (row) => row.id,
                        ),
                    },
                })
                .where(activeClaim)
                .returning({ id: asyncJobs.id });
            return Boolean(updated);
        });
        if (!active) return;
        const language = suggestionLanguage(
            outputLanguage,
            input.languages,
            locale,
        );
        const { text } = resolveAgendaPrompt({
            settings: editorial,
            outputLanguage,
            contentLanguage: language,
            uiLocale: locale,
        });
        signal.throwIfAborted();
        const model = await summaryModelFor(userId, pin, { inheritedPins });
        reportProgress({ phase: "suggesting" });
        await model.reserveCall();
        const response = await chatCompletionWithUsage(
            {
                recordingId: access.item.id,
                ownerUserId: agenda.userId,
                actorUserId: userId,
                payerUserId: model.payerUserId,
                operation: "topics",
                provider: model.credentials.provider,
                model: model.model,
                baseUrl: model.credentials.baseUrl,
                credentialId: model.credentials.id,
            },
            () =>
                model.openai.chat.completions.create(
                    buildChatCompletionParams({
                        model: model.model,
                        maxTokens: 12000,
                        maxOutputTokens: model.credentials.maxOutputTokens,
                        temperature: 0.4,
                        messages: [
                            {
                                role: "system",
                                content: agendaSystemPrompt(text, language),
                            },
                            { role: "user", content: input.prompt },
                        ],
                    }),
                    { signal },
                ),
            signal,
        );
        const choice = response.choices[0];
        const parsed = parseJsonAnswer(
            agendaDraftOutput,
            choice?.message.content ?? "",
        );
        if (choice?.finish_reason === "length" || !parsed.ok)
            throw new AppError(
                ErrorCode.AI_PROVIDER_API_ERROR,
                meetingPipelineMessage(locale, "invalidResponse"),
                502,
            );
        signal.throwIfAborted();
        return db.transaction(async (tx) => {
            await lockAgendaSuggestionSourcesInTx(tx, input.recordingVersions);
            const [claimed] = await tx
                .select({ id: asyncJobs.id })
                .from(asyncJobs)
                .where(activeClaim)
                .for("update");
            if (!claimed) return;
            const current = await requireMeetingAccess(
                userId,
                agenda.id,
                "edit",
                { viewer: access.viewer, executor: tx, lock: true },
            );
            signal.throwIfAborted();
            const [currentPoints, dismissed, blockPointIds] = await Promise.all(
                [
                    tx
                        .select()
                        .from(agendaPoints)
                        .where(
                            and(
                                eq(agendaPoints.agendaId, current.agenda.id),
                                eq(agendaPoints.userId, current.agenda.userId),
                            ),
                        ),
                    tx
                        .select()
                        .from(agendaSuggestions)
                        .where(
                            and(
                                eq(
                                    agendaSuggestions.agendaId,
                                    current.agenda.id,
                                ),
                                eq(
                                    agendaSuggestions.userId,
                                    current.agenda.userId,
                                ),
                                eq(agendaSuggestions.kind, "block"),
                                eq(agendaSuggestions.state, "dismissed"),
                            ),
                        ),
                    agendaBlockPointIds(tx, current.agenda),
                ],
            );
            const blocks = normalizeAgendaDraft(
                parsed.output,
                input.draft,
                {
                    points: currentPoints.map((point) => ({
                        ...point,
                        text: decryptText(point.text),
                        sources: input.currentPointSources.get(point.id),
                    })),
                    blockPointIds,
                    dismissed: dismissed.flatMap(dismissedDraftTexts),
                },
                {
                    since: input.draft.window.since,
                    until: input.draft.window.until,
                    predecessorItemId: input.predecessorItemId,
                    ...(input.sinceItemId &&
                    input.sinceItemId !== input.predecessorItemId
                        ? { sinceItemId: input.sinceItemId }
                        : {}),
                    ...(input.omitted.folderItems || input.omitted.tasks
                        ? { omitted: input.omitted }
                        : {}),
                },
                input.previousAgendaItemId,
                input.predecessorLineage,
            );
            await replaceBlockSuggestionsInTx(
                tx,
                current.agenda,
                blocks,
                userId,
            );
            return { count: blocks.length };
        });
    },
    isRetryable: isRetryableError,
};

/** Authorize and validate the agenda drafting provider before queueing paid work. */
export async function enqueueAgendaSuggestions(
    userId: string,
    id: string,
    uiLocale?: AppLocale,
) {
    const { access } = await agendaSuggestionsProvider(userId, id);
    const result = await enqueueJob({
        userId,
        kind: AGENDA_SUGGESTIONS_JOB_KIND,
        subjectId: access.agenda.id,
        maxAttempts: MAX_ATTEMPTS,
        payload: {
            agendaId: access.agenda.id,
            ...(uiLocale ? { uiLocale } : {}),
        },
    });
    if (result.created) nudge();
    return { jobId: result.job.id, available: true, reason: null };
}
