/**
 * What a model reads of a transcript (Task 5.1): its turns with the
 * corrections that hold for everyone reading it in its current view, and a
 * fingerprint of that text, so a summary or topics made from an older
 * rendering can be told apart.
 *
 * The corrections: the confirmed ones (`listCorrections`: the
 * Organization's while the recording is shared, the owner's otherwise),
 * and the ticked items of a review in that view not yet finished, which is
 * the "yes unless you say no" default. Never an unticked one.
 */

import { createHmac, hkdfSync } from "node:crypto";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { db } from "@/db";
import {
    knowledgeEntities,
    learnReviewItems,
    learnRuns,
    people,
    recordings,
    transcriptions,
} from "@/db/schema";
import { decryptJsonField, decryptText } from "@/lib/encryption/fields";
import { env } from "@/lib/env";
import { AppError, ErrorCode } from "@/lib/errors";
import { wordsAt } from "@/lib/knowledge/correction-anchors";
import {
    type Correction,
    type CorrectionLibrary,
    decodeLibraryCorrection,
    listCorrections,
    listLibraryCorrectionRows,
    listLibraryCorrections,
} from "@/lib/knowledge/corrections";
import { knowledgeView } from "@/lib/knowledge/knowledge-loader";
import { readableScopes } from "@/lib/knowledge/scope";
import {
    correctedTimeline,
    flattenTurns,
    type OverlayCorrection,
    renderTurnsForLlm,
} from "@/lib/learn/render";
import { getOrgUserId } from "@/lib/org/config";
import { isRecordingShared } from "@/lib/sharing/shared";
import type { RecordingView } from "@/lib/sharing/view";
import { readTranscriptTurns } from "@/lib/transcription/read-turns";
import type { TranscriptTurn } from "@/lib/transcription/turns";

const FINGERPRINT_DOMAIN = "riffado:llm-input";

let derived: { secret: string; key: Buffer } | null = null;

function fingerprintKey(): Buffer {
    const secret = env.API_TOKEN_HASH_SECRET ?? env.BETTER_AUTH_SECRET;
    if (!secret) throw new Error("The server secret is not configured");
    if (derived?.secret !== secret) {
        derived = {
            secret,
            key: Buffer.from(
                hkdfSync("sha256", secret, "", FINGERPRINT_DOMAIN, 32),
            ),
        };
    }
    return derived.key;
}

/**
 * A keyed HMAC of what a model reads: equal exactly when the text is, and
 * telling nothing of it.
 */
export function llmInputFingerprint(turns: readonly TranscriptTurn[]): string {
    return createHmac("sha256", fingerprintKey())
        .update(flattenTurns(turns))
        .digest("hex");
}

type ItemPayload = {
    kind: "correct" | "link";
    heard: string;
    target: { personId: string } | { entityId: string };
    replacement: string | null;
    anchors: { turnIndex: number; charStart: number; charEnd: number }[];
};

/**
 * The corrections on a transcript, as an overlay: the confirmed ones, and
 * (for a model, `pending`) the ticked items of a review not yet finished.
 */
export async function correctionOverlay(
    transcript: {
        id: string;
        userId: string;
        recordingId: string;
        revision: number;
    },
    {
        pending = true,
        turns,
        sharedAs,
        ownerAuthoredOnly = false,
        executor = db,
        orgUserId: resolvedOrgUserId,
    }: {
        pending?: boolean;
        /**
         * The transcript's turns: a review item groups its occurrences
         * by their words in any case, and each is read at its own words,
         * as finishing the review applies them.
         */
        turns?: readonly TranscriptTurn[] | null;
        /**
         * The sharing state a reader was authorized in. Given, the
         * corrections are read under the recording held for share, and
         * only in that state (404 otherwise): a withdrawal landing
         * meanwhile must not hand the owner's private corrections to
         * whoever read the Organization's.
         */
        sharedAs?: boolean;
        /**
         * On a shared recording, only the confirmed corrections the owner
         * made (`listCorrections`): what an export of the owner's own
         * content carries.
         */
        ownerAuthoredOnly?: boolean;
        executor?: Pick<typeof db, "select">;
        orgUserId?: string | null;
    } = {},
): Promise<OverlayCorrection[]> {
    const orgUserId =
        resolvedOrgUserId === undefined
            ? await getOrgUserId(executor)
            : resolvedOrgUserId;
    const { shared, confirmed } =
        sharedAs === undefined
            ? await (async () => {
                  const sharedNow =
                      orgUserId !== null &&
                      (await isRecordingShared(
                          transcript.recordingId,
                          orgUserId,
                          executor,
                      ));
                  return {
                      shared: sharedNow,
                      confirmed: await listCorrections(
                          transcript.userId,
                          transcript.id,
                          executor,
                          { shared: sharedNow, ownerAuthoredOnly },
                      ),
                  };
              })()
            : await db.transaction(async (tx) => {
                  await tx
                      .select({ id: recordings.id })
                      .from(recordings)
                      .where(eq(recordings.id, transcript.recordingId))
                      .for("share");
                  const sharedNow =
                      orgUserId !== null &&
                      (await isRecordingShared(
                          transcript.recordingId,
                          orgUserId,
                          tx,
                      ));
                  if (sharedNow !== sharedAs) {
                      throw new AppError(
                          ErrorCode.RECORDING_NOT_FOUND,
                          "Recording not found",
                          404,
                      );
                  }
                  return {
                      shared: sharedNow,
                      confirmed: await listCorrections(
                          transcript.userId,
                          transcript.id,
                          tx,
                          { shared: sharedNow, ownerAuthoredOnly },
                      ),
                  };
              });
    const [run] = !pending
        ? []
        : await executor
              .select({ id: learnRuns.id })
              .from(learnRuns)
              .where(
                  and(
                      eq(learnRuns.transcriptionId, transcript.id),
                      eq(learnRuns.view, shared ? "org" : "private"),
                      eq(learnRuns.status, "ready"),
                      eq(learnRuns.transcriptRevision, transcript.revision),
                  ),
              )
              .orderBy(desc(learnRuns.createdAt))
              .limit(1);
    const ticked = run
        ? (
              await executor
                  .select()
                  .from(learnReviewItems)
                  .where(
                      and(
                          eq(learnReviewItems.runId, run.id),
                          eq(learnReviewItems.kind, "correction"),
                      ),
                  )
          ).filter(
              (item) =>
                  (item.decision ??
                      (item.preTicked ? "accepted" : "rejected")) ===
                  "accepted",
          )
        : [];
    if (confirmed.length === 0 && ticked.length === 0) return [];

    // A link shows its target's current name, as the view's readers see it.
    const context = {
        kind: "recording" as const,
        ownerUserId: transcript.userId,
        shared,
    };
    const scopes = readableScopes(context, orgUserId);
    const targetIds = [
        ...new Set([
            ...confirmed.flatMap(
                (correction) =>
                    correction.targetPersonId ??
                    correction.targetEntityId ??
                    [],
            ),
            ...ticked.flatMap((item) => {
                const payload = decryptJsonField<ItemPayload>(item.payload);
                if (!payload) return [];
                return "personId" in payload.target
                    ? payload.target.personId
                    : payload.target.entityId;
            }),
        ]),
    ];
    const names =
        executor === db
            ? new Map(
                  (await knowledgeView(context)).items.map((item) => [
                      item.id,
                      item.name,
                  ]),
              )
            : decodeOverlayNames(
                  await loadOverlayNameRows(
                      scopes,
                      targetIds,
                      targetIds,
                      executor,
                  ),
              );
    const overlay = confirmedOverlay(confirmed, names);
    for (const item of ticked) {
        const payload = decryptJsonField<ItemPayload>(item.payload);
        if (!payload) continue;
        const targetId =
            "personId" in payload.target
                ? payload.target.personId
                : payload.target.entityId;
        // A target the view no longer reads is no correction for it.
        const meaning = names.get(targetId);
        if (meaning === undefined) continue;
        for (const anchor of payload.anchors) {
            overlay.push({
                ...anchor,
                heard:
                    wordsAt(
                        turns?.[anchor.turnIndex]?.text,
                        anchor.charStart,
                        anchor.charEnd,
                        payload.heard,
                    ) ?? payload.heard,
                kind: payload.kind,
                replacement:
                    payload.kind === "correct" ? payload.replacement : null,
                meaning,
            });
        }
    }
    return overlay;
}

function toOverlayCorrection(
    correction: Correction,
    names: ReadonlyMap<string, string> | undefined,
): OverlayCorrection | null {
    const meaning =
        names?.get(
            correction.targetPersonId ?? correction.targetEntityId ?? "",
        ) ?? correction.replacement;
    if (meaning == null) return null;
    return {
        id: correction.id,
        turnIndex: correction.turnIndex,
        charStart: correction.charStart,
        charEnd: correction.charEnd,
        heard: correction.heard,
        kind: correction.kind,
        replacement: correction.replacement,
        meaning,
    };
}

function confirmedOverlay(
    confirmed: readonly Correction[],
    names: ReadonlyMap<string, string>,
): OverlayCorrection[] {
    return confirmed.flatMap(
        (correction) => toOverlayCorrection(correction, names) ?? [],
    );
}

/**
 * The confirmed corrections of every transcript in a library (an owner's
 * live recordings, or the Organization's), as overlays keyed by transcript
 * (`correctionOverlay` with `pending: false`, for all of them at once): an
 * export of everything, or the recording list, reads them in one query,
 * and each view's names once.
 */
export async function confirmedOverlays(
    library: CorrectionLibrary,
): Promise<Map<string, OverlayCorrection[]>> {
    const corrections = await listLibraryCorrections(library);
    if (corrections.size === 0) return new Map();
    const orgUserId = await getOrgUserId();
    const ownerUserId =
        "ownerUserId" in library ? library.ownerUserId : (orgUserId ?? "");
    const namesBySharing = new Map<boolean, Map<string, string>>();
    const overlays = new Map<string, OverlayCorrection[]>();
    for (const [transcriptionId, entry] of corrections) {
        const { shared } = entry;
        let names = namesBySharing.get(shared);
        if (!names) {
            const view = await knowledgeView({
                kind: "recording",
                ownerUserId,
                shared,
            });
            names = new Map(view.items.map((item) => [item.id, item.name]));
            namesBySharing.set(shared, names);
        }
        overlays.set(
            transcriptionId,
            confirmedOverlay(entry.corrections, names),
        );
    }
    return overlays;
}

async function loadOverlayNameRows(
    scopes: string[],
    personIds: readonly string[],
    entityIds: readonly string[],
    executor: Pick<typeof db, "select">,
) {
    const [persons, entities] = await Promise.all([
        personIds.length > 0
            ? executor
                  .select({ id: people.id, name: people.displayName })
                  .from(people)
                  .where(
                      and(
                          inArray(people.userId, scopes),
                          inArray(people.id, personIds),
                          isNull(people.mergedIntoId),
                      ),
                  )
            : [],
        entityIds.length > 0
            ? executor
                  .select({
                      id: knowledgeEntities.id,
                      name: knowledgeEntities.name,
                  })
                  .from(knowledgeEntities)
                  .where(
                      and(
                          inArray(knowledgeEntities.userId, scopes),
                          inArray(knowledgeEntities.id, entityIds),
                          isNull(knowledgeEntities.mergedIntoId),
                      ),
                  )
            : [],
    ]);
    return [...persons, ...entities];
}

function decodeOverlayNames(
    rows: readonly { id: string; name: string }[],
): Map<string, string> {
    return new Map(rows.map((row) => [row.id, decryptText(row.name)]));
}

/** Read encrypted confirmed overlays for already authorized transcript IDs. */
export async function loadSearchOverlayRows({
    viewerUserId,
    view,
    transcriptIds,
    signal,
    executor,
}: {
    viewerUserId: string;
    view: Extract<RecordingView, "private" | "org">;
    transcriptIds: readonly string[];
    signal?: AbortSignal;
    executor: Pick<typeof db, "select">;
}) {
    const library =
        view === "org"
            ? ({ organization: true } as const)
            : { ownerUserId: viewerUserId };
    const corrections = await listLibraryCorrectionRows(
        library,
        transcriptIds,
        executor,
    );
    signal?.throwIfAborted();
    const names = new Map<boolean, { id: string; name: string }[]>();
    if (corrections.length > 0) {
        const orgUserId = await getOrgUserId(executor);
        for (const shared of new Set(corrections.map((row) => row.shared))) {
            signal?.throwIfAborted();
            const targets = corrections.filter((row) => row.shared === shared);
            names.set(
                shared,
                await loadOverlayNameRows(
                    readableScopes(
                        {
                            kind: "recording",
                            ownerUserId:
                                view === "org"
                                    ? (orgUserId ?? "")
                                    : viewerUserId,
                            shared,
                        },
                        orgUserId,
                    ),
                    [
                        ...new Set(
                            targets.flatMap((row) => row.targetPersonId ?? []),
                        ),
                    ],
                    [
                        ...new Set(
                            targets.flatMap((row) => row.targetEntityId ?? []),
                        ),
                    ],
                    executor,
                ),
            );
        }
    }
    return { view, corrections, names };
}

/** Decode the already authorized overlay rows without borrowing a connection. */
export function decodeSearchOverlays({
    corrections,
    names,
}: Awaited<ReturnType<typeof loadSearchOverlayRows>>) {
    const decodedNames = new Map(
        [...names].map(([shared, rows]) => [shared, decodeOverlayNames(rows)]),
    );
    const byTranscript = new Map<string, OverlayCorrection[]>();
    for (const { transcriptionId, shared, ...row } of corrections) {
        const correction = toOverlayCorrection(
            decodeLibraryCorrection(row),
            decodedNames.get(shared),
        );
        if (!correction) continue;
        const held = byTranscript.get(transcriptionId) ?? [];
        held.push(correction);
        byTranscript.set(transcriptionId, held);
    }
    return byTranscript;
}

/**
 * A transcript as a model reads it: its turns corrected, as one text, and
 * the fingerprint of that text. Null for a transcript without turns.
 */
export async function llmRendering(
    transcriptionId: string,
    executor: Pick<typeof db, "select"> = db,
): Promise<{
    turns: TranscriptTurn[];
    text: string;
    fingerprint: string;
} | null> {
    const [transcript] = await executor
        .select()
        .from(transcriptions)
        .where(eq(transcriptions.id, transcriptionId))
        .limit(1);
    if (!transcript) return null;
    const stored = readTranscriptTurns(transcript);
    if (!stored?.length) return null;
    const turns = renderTurnsForLlm(
        stored,
        await correctionOverlay(transcript, { turns: stored, executor }),
    );
    return {
        turns,
        text: flattenTurns(turns),
        fingerprint: llmInputFingerprint(turns),
    };
}

/**
 * What a model is given of a transcript (summaries, topics, titles): the
 * stored text as it is while no correction changes it, so a transcript
 * without corrections reads exactly as before; the corrected rendering
 * once one does. With the fingerprint of the corrected turns, null for a
 * transcript without turns (nothing can correct it).
 */
export async function modelInput(
    transcript: {
        id: string;
        userId: string;
        recordingId: string;
        revision: number;
        text: string;
        turns: unknown;
    },
    executor: Pick<typeof db, "select"> = db,
    orgUserId?: string | null,
): Promise<{
    text: string;
    turns: TranscriptTurn[] | null;
    fingerprint: string | null;
    /** Where a place in a corrected turn was as heard (`correctedTimeline`). */
    toHeard?: (turnIndex: number, fraction: number) => number;
}> {
    const stored = decryptText(transcript.text) ?? "";
    const turns = readTranscriptTurns(transcript);
    if (!turns?.length) return { text: stored, turns: null, fingerprint: null };
    const overlay = await correctionOverlay(transcript, {
        turns,
        executor,
        orgUserId,
    });
    const rendered = renderTurnsForLlm(turns, overlay);
    const corrected = rendered.some(
        (turn, index) => turn.text !== turns[index]?.text,
    );
    return {
        text: corrected ? flattenTurns(rendered) : stored,
        turns: rendered,
        fingerprint: llmInputFingerprint(rendered),
        toHeard: correctedTimeline(turns, overlay),
    };
}
