import { and, eq, isNull } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/db";
import { loadRecordingAgendaPresence } from "@/db/queries/agenda-presence";
import { getActiveJob } from "@/db/queries/async-jobs";
import {
    aiEnhancements,
    chatterItems,
    itemProcessing,
    mailContents,
    processingProfileRevisions,
    processingProfiles,
    recordings,
} from "@/db/schema";
import { requireApiSession, requireApiSessionActor } from "@/lib/auth-server";
import { actsForOrganization } from "@/lib/authz/curator";
import { ALL_ITEM_KINDS } from "@/lib/content/item-kinds";
import { DEMO_SUMMARIES, isDemoRecordingId } from "@/lib/demo/fixtures";
import { decryptText } from "@/lib/encryption/fields";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { readEventOrigin } from "@/lib/events/origin";
import { removeRecordingSidecar } from "@/lib/export/document-sidecars";
import { appErrorFromJobFailure } from "@/lib/jobs/retryable";
import { watchJob } from "@/lib/jobs/watch";
import { llmRendering } from "@/lib/learn/llm-input";
import { effectiveProfilePinSql } from "@/lib/pipeline/effective-profile";
import { pipelineMayQueue } from "@/lib/pipeline/pending";
import { PIPELINE_ADVANCE_JOB_KIND } from "@/lib/pipeline/trigger";
import { mayUseProfile } from "@/lib/profiles/access";
import { resolveSelectedProfile } from "@/lib/profiles/resolve";
import {
    recordingJobSubject,
    requestedRecordingView,
    requireRecordingView,
} from "@/lib/sharing/access";
import { getJobVisibleTo } from "@/lib/sharing/jobs";
import { notifyItemChanged } from "@/lib/sharing/notify";
import {
    assertMayChange,
    contentWriterRefusal,
    recordingGone,
    writerRefusalError,
} from "@/lib/sharing/writer";
import { summaryCorrectionMetadata } from "@/lib/summary/correction-metadata";
import { summaryEditState } from "@/lib/summary/corrections";
import { assertSummaryOwner, editSummary } from "@/lib/summary/edits";
import type { MultiPassPhase } from "@/lib/summary/multi-pass";
import {
    encodeStreamEvent,
    type SummaryStreamEvent,
} from "@/lib/summary/progress-stream";
import {
    readStoredSummaries,
    readStoredSummary,
    type StoredSummary,
} from "@/lib/summary/read-summary";
import {
    enqueueSummaryJob,
    SUMMARY_JOB_KIND,
    SUMMARY_TIMEOUT_MS,
} from "@/lib/summary/summary-job";
import { dropTasksWithoutSummaryInTx } from "@/lib/tasks/store";
import { readPreferredTranscriptInput } from "@/lib/transcription/read-source";

type IdContext = { params: Promise<{ id: string }> };

/**
 * How long a request will follow its job before letting go.
 *
 * Slightly past the handler's own ceiling, so in practice the job always
 * settles first and this only fires if something has gone very wrong. Letting
 * go costs the caller nothing: the job keeps running on the worker, and the
 * client already has its id.
 */
const WATCH_TIMEOUT_MS = SUMMARY_TIMEOUT_MS + 60_000;

/** Keep-alive cadence for the stream, well inside a typical proxy idle timeout. */
const KEEPALIVE_MS = 15_000;

type SummarySource = "plaud" | "riffado";

function requestedSummarySource(request: Request): SummarySource {
    return new URL(request.url).searchParams.get("source") === "plaud"
        ? "plaud"
        : "riffado";
}

/** A stored progress snapshot, narrowed to what the wire format carries. */
function toStreamProgress(
    raw: Record<string, unknown>,
): { phase: MultiPassPhase; completed: number; total: number } | null {
    const phase = raw.phase;
    if (phase !== "passes" && phase !== "merging") return null;
    const completed = Number(raw.completed);
    const total = Number(raw.total);
    if (!Number.isFinite(completed) || !Number.isFinite(total)) return null;
    return { phase, completed, total };
}

/**
 * Queue a summary and report on it.
 *
 * Generation used to happen inside this handler. It now happens on the job
 * worker, because the request is the wrong place to own work that must not be
 * lost: a closed tab, a proxy timeout or -- the case that prompted this -- a
 * container upgrade would take the summary with it, most visibly on the
 * automatic path where nobody is watching to try again.
 *
 * Both response shapes are preserved. A caller that asks for the event stream
 * gets progress as it happens; every other caller gets the same JSON object
 * it always did, because this handler waits for the job on its behalf.
 */
export const POST = apiHandler<IdContext>(async (request, context) => {
    const { session, actor } = await requireApiSessionActor(request);
    const userId = session.user.id;

    const { id } = await (context as IdContext).params;
    const rawBody: unknown = await request.json().catch(() => ({}));
    const body =
        rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
            ? (rawBody as Record<string, unknown>)
            : {};
    if (body.preset !== undefined && typeof body.preset !== "string") {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "preset must be a string",
            400,
            { field: "preset" },
        );
    }
    if (body.profileId !== undefined && typeof body.profileId !== "string") {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "profileId must be a string",
            400,
            { field: "profileId" },
        );
    }
    const presetId = body.preset || undefined;
    const profileId = body.profileId || undefined;
    const rememberedProfile = body.rememberedProfile === true;
    if (presetId && profileId) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Choose either a preset or a profile, not both",
            400,
            { fields: ["preset", "profileId"] },
        );
    }
    const view = requestedRecordingView(request);

    // Checked here rather than left to the handler: a recording that does not
    // exist should be a 404 on the spot, not a job that is queued, claimed and
    // then fails a second later with nobody having learned anything sooner.
    const access = await requireRecordingView(userId, id, view, {
        kinds: ALL_ITEM_KINDS,
    });
    assertMayChange(access, userId, await actsForOrganization(actor));

    const reviseWithRemarks = body.reviseWithRemarks === true;
    const replaceEdited = body.replaceEdited === true;
    if (reviseWithRemarks) {
        assertSummaryOwner(access, userId);
        if (requestedSummarySource(request) !== "riffado")
            throw recordingGone();
    }
    const editState = await summaryEditState(access.ownerUserId, id);
    if (reviseWithRemarks && !editState)
        throw new AppError(
            ErrorCode.CONFLICT,
            "Generate a summary before correcting it.",
            409,
        );
    if (editState?.editedAt && !reviseWithRemarks && !replaceEdited) {
        throw new AppError(
            ErrorCode.CONFLICT,
            "Confirm replacing the hand-edited summary first.",
            409,
        );
    }
    if (
        (reviseWithRemarks || replaceEdited || editState?.editedAt) &&
        (body.revision !== editState?.revision ||
            body.summaryId !== editState?.id)
    ) {
        throw new AppError(
            ErrorCode.CONFLICT,
            "The summary changed. Reload before trying again.",
            409,
        );
    }

    const selected = profileId
        ? await resolveSelectedProfile({
              profileId,
              actorUserId: userId,
              view: access.view,
          })
        : null;
    if (profileId && !selected && !rememberedProfile) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "The selected profile is unavailable",
            400,
            { field: "profileId" },
        );
    }
    const selectedProfile =
        selected?.profile.channel === access.kind ? selected : null;
    if (selected && !selectedProfile && !rememberedProfile) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "The selected profile is for the other channel",
            400,
            { field: "profileId" },
        );
    }

    if (
        reviseWithRemarks &&
        (await getActiveJob(SUMMARY_JOB_KIND, recordingJobSubject(id, view)))
    ) {
        throw new AppError(
            ErrorCode.CONFLICT,
            "A summary is already running. Try again when it finishes.",
            409,
        );
    }
    const { job, created } = await enqueueSummaryJob({
        ...(reviseWithRemarks ? { reviseWithRemarks: true } : {}),
        ...(replaceEdited ? { replaceEdited: true } : {}),
        expectedSummaryId: editState?.id ?? null,
        ...(typeof editState?.revision === "number"
            ? { expectedSummaryRevision: editState.revision }
            : {}),
        userId,
        ownerUserId: access.ownerUserId,
        recordingId: id,
        presetId,
        ...(selectedProfile
            ? { profileRevisionId: selectedProfile.revisionId }
            : {}),
        ...(selectedProfile && rememberedProfile
            ? { rememberedProfile: true }
            : {}),
        trigger: "manual",
        view,
    });

    if (reviseWithRemarks && !created)
        throw new AppError(
            ErrorCode.CONFLICT,
            "A summary is already running. Try again when it finishes.",
            409,
        );

    // The JSON path stays the default. Only a caller that asks for the event
    // stream gets one, so the API tests and any client that predates
    // streaming keep the response they expect.
    const accept = request.headers.get("accept") ?? "";
    if (!accept.includes("text/event-stream")) {
        const { row, reason } = await watchJob(job.id, userId, {
            timeoutMs: WATCH_TIMEOUT_MS,
            readJob: getJobVisibleTo,
        });

        if (reason === "timeout" || !row) {
            // Not a failure. The work is still queued or running, and the
            // caller can follow it at /api/jobs/{id}.
            return NextResponse.json(
                { jobId: job.id, status: row?.status ?? "pending" },
                { status: 202 },
            );
        }
        if (row.status === "failed") {
            throw appErrorFromJobFailure(row.errorCode, row.lastError);
        }
        const result = (row.result ?? {}) as Record<string, unknown>;
        if (result.skipped === "outdated") {
            throw new AppError(
                ErrorCode.CONFLICT,
                "The summary inputs changed while it was being made",
                409,
            );
        }
        const stored = await readStoredSummary(
            access.contentUserId,
            id,
            "riffado",
            view,
        );
        if (!stored) {
            throw new AppError(
                ErrorCode.INTERNAL_ERROR,
                "The summary job reported success but no summary was stored",
                500,
            );
        }
        return NextResponse.json({
            ...(await summaryCorrectionMetadata(
                stored,
                view !== "received" &&
                    access.role === "owner" &&
                    access.orgUserId !== session.user.id,
            )),
            summary: stored.summary,
            keyPoints: stored.keyPoints,
            actionItems: stored.actionItems,
            source: stored.source,
            transcriptionId: stored.transcriptionId,
            provider: stored.provider ?? result.provider,
            model: stored.model ?? result.model,
            promptId: result.promptId,
            promptFallback: result.promptFallback === true,
            multiPass: stored.multiPass,
            scopeChanged: stored.scopeChanged,
        });
    }

    const encoder = new TextEncoder();
    const stream = new ReadableStream({
        async start(controller) {
            let closed = false;
            const write = (chunk: string) => {
                if (closed) return;
                try {
                    controller.enqueue(encoder.encode(chunk));
                } catch {
                    // The client hung up. Generation deliberately continues:
                    // it belongs to the job now, not to this request, and the
                    // summary is persisted either way.
                    closed = true;
                }
            };
            const send = (event: SummaryStreamEvent) =>
                write(encodeStreamEvent(event));

            // First, so a client whose connection dies a moment later still
            // knows which job to go back to.
            send({ type: "queued", jobId: job.id });

            let lastKeepalive = Date.now();
            try {
                const { row, reason } = await watchJob(job.id, userId, {
                    timeoutMs: WATCH_TIMEOUT_MS,
                    readJob: getJobVisibleTo,
                    onProgress: (progress) => {
                        const narrowed = toStreamProgress(progress);
                        if (narrowed) send({ type: "progress", ...narrowed });
                    },
                    onPoll: () => {
                        // A comment frame: it keeps proxies from closing an
                        // idle connection during a pass that reports nothing
                        // for half a minute. The client's parser ignores
                        // anything that is not a `data:` line.
                        if (Date.now() - lastKeepalive >= KEEPALIVE_MS) {
                            lastKeepalive = Date.now();
                            write(": keep-alive\n\n");
                        }
                    },
                });

                if (!row || reason === "timeout") {
                    // Deliberately silent. Nothing failed -- the job is still
                    // running, and an error event would say otherwise. The
                    // client was handed the job id in the `queued` event and
                    // treats an unsettled stream as its cue to go and poll,
                    // which is the same path a dropped connection takes.
                } else if (row.status === "failed") {
                    const mapped = appErrorFromJobFailure(
                        row.errorCode,
                        row.lastError,
                    );
                    send({
                        type: "error",
                        error: mapped.message,
                        code: mapped.code,
                    });
                } else {
                    const result = (row.result ?? {}) as Record<
                        string,
                        unknown
                    >;
                    if (result.skipped === "outdated") {
                        send({
                            type: "error",
                            error: "The summary inputs changed while it was being made",
                            code: ErrorCode.CONFLICT,
                        });
                        return;
                    }
                    const stored = await readStoredSummary(
                        access.contentUserId,
                        id,
                        "riffado",
                        view,
                    );
                    if (stored) {
                        send({
                            type: "result",
                            result: {
                                ...(await summaryCorrectionMetadata(
                                    stored,
                                    view !== "received" &&
                                        access.role === "owner" &&
                                        access.orgUserId !== session.user.id,
                                )),
                                summary: stored.summary ?? "",
                                keyPoints: stored.keyPoints,
                                actionItems: stored.actionItems,
                                source: stored.source,
                                transcriptionId: stored.transcriptionId,
                                provider:
                                    stored.provider ??
                                    (result.provider as string | undefined),
                                model:
                                    stored.model ??
                                    (result.model as string | undefined),
                                promptId: result.promptId as string | undefined,
                                promptFallback: result.promptFallback === true,
                                multiPass: stored.multiPass,
                                scopeChanged: stored.scopeChanged,
                            },
                        });
                    } else {
                        send({
                            type: "error",
                            error: "The summary job reported success but no summary was stored",
                            code: ErrorCode.INTERNAL_ERROR,
                        });
                    }
                }
            } catch (error) {
                // Status is already 200 by the time anything can fail here, so
                // the failure has to travel as an event.
                const mapped = appErrorFromJobFailure(
                    null,
                    error instanceof Error ? error.message : undefined,
                );
                send({
                    type: "error",
                    error: mapped.message,
                    code: mapped.code,
                });
            } finally {
                try {
                    controller.close();
                } catch {
                    // Already closed by a client disconnect.
                }
            }
        },
    });

    return new Response(stream, {
        headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            // `no-transform` and `X-Accel-Buffering` stop an intermediate
            // proxy from buffering the stream into one chunk at the end,
            // which would deliver every progress event at once, after the
            // work they describe had already finished.
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
        },
    });
});

// GET - Fetch existing summary
export const GET = apiHandler<IdContext>(async (request, context) => {
    const session = await requireApiSession(request);

    const { id } = await (context as IdContext).params;
    const source = requestedSummarySource(request);

    // Dev-only short-circuit for the `/dev/demo-dashboard` screenshot
    // route. Two gates -- `NODE_ENV !== production` AND a `demo-` id
    // prefix -- so this branch is literally unreachable in production
    // builds even if a caller invents a `demo-*` id. Never touches the
    // DB, never decrypts, never logs PII. See `src/lib/demo/fixtures.ts`.
    if (process.env.NODE_ENV !== "production" && isDemoRecordingId(id)) {
        const fixture = DEMO_SUMMARIES.get(id);
        if (!fixture) {
            return NextResponse.json({
                summary: null,
                source,
                availableSources: [],
                itemProfileId: null,
            });
        }
        return NextResponse.json({
            summary: fixture.summary,
            keyPoints: fixture.keyPoints,
            actionItems: fixture.actionItems,
            provider: fixture.provider,
            model: fixture.model,
            source: "riffado",
            transcriptionId: null,
            availableSources: ["riffado"],
            itemProfileId: null,
        });
    }

    const view = requestedRecordingView(request);
    const access = await requireRecordingView(session.user.id, id, view, {
        kinds: ALL_ITEM_KINDS,
    });
    const agendaPresence =
        access.kind === "audio"
            ? await loadRecordingAgendaPresence({
                  itemId: id,
                  ownerUserId: access.ownerUserId,
                  viewerUserId: session.user.id,
                  orgUserId: access.orgUserId,
                  includeCandidates:
                      view === "private" &&
                      access.ownerUserId === session.user.id,
              })
            : { hasAgenda: false, agendaCandidateCount: 0 };
    const pin = effectiveProfilePinSql(itemProcessing);
    const profileColumns = {
        profileId: pin.profileId,
        phases: itemProcessing.phases,
    };
    const itemScope = and(
        eq(itemProcessing.itemId, id),
        eq(itemProcessing.userId, access.ownerUserId),
    );
    const [sharedBinding] =
        view === "org" && access.shared && access.orgUserId
            ? await db
                  .select(profileColumns)
                  .from(itemProcessing)
                  .innerJoin(
                      processingProfiles,
                      and(
                          eq(pin.profileId, processingProfiles.id),
                          eq(processingProfiles.ownerUserId, access.orgUserId),
                          eq(processingProfiles.scope, "organization"),
                      ),
                  )
                  .where(and(itemScope, eq(itemProcessing.view, "private")))
                  .limit(1)
            : [];
    const [processing] =
        sharedBinding?.phases?.categorize?.placementProfile ||
        sharedBinding?.phases?.categorize?.profileChoice === "manual" ||
        sharedBinding?.phases?.categorize?.profileSource === "folder"
            ? [sharedBinding]
            : view === "received"
              ? []
              : await db
                    .select(profileColumns)
                    .from(itemProcessing)
                    .where(and(itemScope, eq(itemProcessing.view, view)))
                    .limit(1);
    const itemProfileId = processing?.profileId ?? null;
    const categorize = processing?.phases?.categorize;
    const itemProfileSource =
        itemProfileId && categorize?.profileChoice === "manual"
            ? "manual"
            : categorize?.profileSource;

    // Reported alongside the summary so a page opened while a summary is
    // being generated -- in another tab, by an automatic run, or by a worker
    // that picked the job back up after a restart -- can show that and
    // reattach, instead of an empty panel that gives no sign anything is
    // happening.
    const activeSummary =
        view === "received"
            ? null
            : await getActiveJob(
                  SUMMARY_JOB_KIND,
                  recordingJobSubject(id, view),
              );
    const pipelineDriver =
        !activeSummary && view === "private" && source === "riffado"
            ? await getActiveJob(
                  PIPELINE_ADVANCE_JOB_KIND,
                  recordingJobSubject(id, "private"),
              )
            : null;
    const activePipeline =
        pipelineDriver &&
        (await pipelineMayQueue(access.ownerUserId, id, "summary"))
            ? pipelineDriver
            : null;
    const active = activeSummary ?? activePipeline;
    const activeJob =
        active && (view === "org" || active.userId === access.contentUserId)
            ? {
                  jobId: active.id,
                  status: active.status,
                  progress: active.progress ?? null,
                  kind: active.kind,
              }
            : undefined;

    const summaries = await readStoredSummaries(access.contentUserId, id, view);
    const availableSources = summaries.map((summary) => summary.source);
    const stored = summaries.find((summary) => summary.source === source);

    if (!stored) {
        return NextResponse.json({
            summary: null,
            source,
            availableSources,
            activeJob: source === "riffado" ? activeJob : undefined,
            itemProfileId,
            itemProfileSource,
            ...agendaPresence,
        });
    }

    const [stale, olderContent] = await Promise.all([
        summaryIsStale(stored),
        summaryUsesOlderContent(stored, access.contentUserId, id),
    ]);

    const [summaryProfile] = await db
        .select({
            id: processingProfiles.id,
            name: processingProfiles.name,
            ownerUserId: processingProfiles.ownerUserId,
            scope: processingProfiles.scope,
        })
        .from(aiEnhancements)
        .innerJoin(
            processingProfileRevisions,
            eq(processingProfileRevisions.id, aiEnhancements.profileRevisionId),
        )
        .innerJoin(
            processingProfiles,
            eq(processingProfiles.id, processingProfileRevisions.profileId),
        )
        .where(
            and(
                eq(aiEnhancements.itemId, id),
                eq(aiEnhancements.userId, access.ownerUserId),
                eq(aiEnhancements.source, source),
            ),
        )
        .limit(1);
    const readableProfile =
        view !== "received" &&
        summaryProfile &&
        (await mayUseProfile(session.user.id, summaryProfile, {
            readOnly: true,
        }))
            ? summaryProfile
            : null;

    return NextResponse.json({
        ...(await summaryCorrectionMetadata(
            stored,
            view !== "received" &&
                access.role === "owner" &&
                access.orgUserId !== session.user.id,
        )),
        summary: stored.summary,
        profileId: readableProfile?.id ?? null,
        profileName: readableProfile ? decryptText(readableProfile.name) : null,
        profileVisibility:
            view === "received" || (summaryProfile && !readableProfile)
                ? "hidden"
                : readableProfile
                  ? "readable"
                  : "unresolved",
        keyPoints: stored.keyPoints,
        actionItems: stored.actionItems,
        source: stored.source,
        transcriptionId: stored.transcriptionId,
        provider: stored.provider,
        model: stored.model,
        multiPass: stored.multiPass,
        createdAt: stored.createdAt,
        // Made from the transcript before its corrections changed: names
        // or terms in it may be stale. Only when both fingerprints exist.
        stale,
        olderContent,
        scopeChanged: stored.scopeChanged,
        availableSources,
        activeJob: source === "riffado" ? activeJob : undefined,
        itemProfileId,
        itemProfileSource,
        canEditSummary:
            source === "riffado" &&
            view !== "received" &&
            access.role === "owner" &&
            access.orgUserId !== session.user.id,
        ...agendaPresence,
    });
});

/** Whether the transcript as a model reads it moved on since the summary. */
async function summaryIsStale(stored: {
    inputFingerprint: string | null;
    transcriptionId: string | null;
}): Promise<boolean> {
    if (!stored.inputFingerprint || !stored.transcriptionId) return false;
    const current = await llmRendering(stored.transcriptionId);
    return current !== null && current.fingerprint !== stored.inputFingerprint;
}

async function summaryUsesOlderContent(
    stored: StoredSummary,
    userId: string,
    itemId: string,
): Promise<boolean> {
    const inputs = stored.runInputs;
    if (
        typeof inputs?.contentId !== "string" ||
        typeof inputs.contentRevision !== "number"
    ) {
        return false;
    }
    const source = inputs.contentSourceId;
    if (source !== "mail" && source !== "riffado" && source !== "plaud") {
        return false;
    }
    const current =
        source === "mail"
            ? (
                  await db
                      .select({
                          contentId: mailContents.id,
                          contentRevision: mailContents.revision,
                      })
                      .from(mailContents)
                      .where(
                          and(
                              eq(mailContents.itemId, itemId),
                              eq(mailContents.userId, userId),
                          ),
                      )
                      .limit(1)
              )[0]
            : await readPreferredTranscriptInput(itemId, userId);
    return (
        current != null &&
        (inputs.contentId !== current.contentId ||
            inputs.contentRevision !== current.contentRevision)
    );
}

const editBody = z.object({
    summary: z.string().trim().min(1).max(200_000),
    keyPoints: z.array(z.string().max(20_000)).max(500),
    revision: z.number().int().nonnegative(),
    summaryId: z.string().min(1),
});

export const PUT = apiHandler<IdContext>(async (request, context) => {
    const session = await requireApiSession(request);
    const { id } = await (context as IdContext).params;
    const access = await requireRecordingView(
        session.user.id,
        id,
        requestedRecordingView(request),
        { kinds: ALL_ITEM_KINDS },
    );
    assertSummaryOwner(access, session.user.id);
    if (requestedSummarySource(request) !== "riffado") throw recordingGone();
    const parsed = editBody.safeParse(await request.json().catch(() => null));
    if (!parsed.success)
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Invalid summary edit",
            400,
        );
    const stored = await editSummary({
        access,
        actorUserId: session.user.id,
        itemId: id,
        ...parsed.data,
        origin: readEventOrigin(request.headers),
    });
    return NextResponse.json({
        success: true,
        ...(await summaryCorrectionMetadata(stored, true)),
    });
});

// DELETE - Remove summary
export const DELETE = apiHandler<IdContext>(async (request, context) => {
    const { session, actor } = await requireApiSessionActor(request);

    const { id } = await (context as IdContext).params;
    const source = requestedSummarySource(request);
    const view = requestedRecordingView(request);
    const access = await requireRecordingView(session.user.id, id, view, {
        kinds: ALL_ITEM_KINDS,
    });

    const curates = view === "org" && (await actsForOrganization(actor));
    assertMayChange(access, session.user.id, curates);
    const ownerUserId = access.ownerUserId;
    const isMail = access.kind === "mail";

    await db.transaction(async (tx) => {
        // Under the lock sharing and withdrawal take, so the check below
        // holds until this commits.
        const [locked] = isMail
            ? await tx
                  .select({ deletedAt: chatterItems.deletedAt })
                  .from(chatterItems)
                  .where(
                      and(
                          eq(chatterItems.id, id),
                          eq(chatterItems.userId, ownerUserId),
                      ),
                  )
                  .for("update")
                  .limit(1)
            : await tx
                  .select({ deletedAt: recordings.deletedAt })
                  .from(recordings)
                  .where(
                      and(
                          eq(recordings.id, id),
                          eq(recordings.userId, ownerUserId),
                      ),
                  )
                  .for("update")
                  .limit(1);
        if (!locked || locked.deletedAt) throw recordingGone();
        const refusal = await contentWriterRefusal(tx, {
            recordingId: id,
            ownerUserId,
            actorUserId: session.user.id,
            orgUserId: access.orgUserId,
            actsForOrganization: curates,
        });
        if (refusal) throw writerRefusalError(refusal);

        const deleted = await tx
            .delete(aiEnhancements)
            .where(
                and(
                    eq(aiEnhancements.itemId, id),
                    eq(aiEnhancements.userId, ownerUserId),
                    eq(aiEnhancements.source, source),
                ),
            )
            .returning({ id: aiEnhancements.id });

        await dropTasksWithoutSummaryInTx(tx, {
            recordingId: id,
            ownerUserId,
        });
        if (deleted.length > 0 && !isMail) {
            await tx
                .update(recordings)
                .set({ updatedAt: new Date() })
                .where(
                    and(
                        eq(recordings.id, id),
                        eq(recordings.userId, ownerUserId),
                        isNull(recordings.deletedAt),
                    ),
                );
        }
    });

    await removeRecordingSidecar(ownerUserId, id, "summary", source);
    await notifyItemChanged(id, readEventOrigin(request.headers));

    return NextResponse.json({ success: true });
});
