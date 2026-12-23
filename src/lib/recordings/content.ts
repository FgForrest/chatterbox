import { createHash } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { recordingItemJoin } from "@/db/items";
import {
    loadTranscriptCorrectionVersions,
    transcriptCorrectionVersion,
    transcriptTopicsVersion,
} from "@/db/queries/item-content-versions";
import { listRecordingScreenshots } from "@/db/queries/recording-screenshot-reads";
import {
    chatterItems,
    recordings,
    transcriptions,
    userSettings,
} from "@/db/schema";
import { demoRecordingTranscript } from "@/lib/demo/fixtures";
import { AppError, ErrorCode } from "@/lib/errors";
import {
    decodeSearchOverlays,
    loadSearchOverlayRows,
} from "@/lib/learn/llm-input";
import { recordingCorrectionScope } from "@/lib/recordings/read-identity";
import type { RecordingScreenshot } from "@/lib/recordings/screenshot-metadata";
import { buildTranscriptVariants } from "@/lib/recordings/transcript-variants";
import {
    recordingReadCondition,
    requireRecordingView,
    sharedRecordingCondition,
} from "@/lib/sharing/access";
import type { RecordingView } from "@/lib/sharing/view";

function screenshotsVersion(
    cutAt: Date | null,
    screenshots: RecordingScreenshot[],
) {
    return createHash("sha256")
        .update(JSON.stringify([cutAt, screenshots]))
        .digest("hex");
}

/** Read every authorized transcript variant and its corrections in one database snapshot. */
export async function loadRecordingContent(
    viewerId: string,
    recordingId: string,
    view: RecordingView,
) {
    const access = await requireRecordingView(viewerId, recordingId, view);
    const {
        cutAt,
        shared,
        transcriptReapedAt,
        preferredSource,
        rows,
        overlayRows,
        correctionMarkers,
        screenshots,
    } = await db.transaction(
        async (tx) => {
            const found = await tx
                .select({
                    shared: access.orgUserId
                        ? sharedRecordingCondition(access.orgUserId)
                        : sql<boolean>`false`,
                    cutAt: recordings.cutAt,
                    transcriptReapedAt: chatterItems.contentReapedAt,
                    preferredSource: userSettings.preferredTranscriptSource,
                    transcript: {
                        id: transcriptions.id,
                        revision: transcriptions.revision,
                        recordingId: transcriptions.recordingId,
                        text: transcriptions.text,
                        detectedLanguage: transcriptions.detectedLanguage,
                        source: transcriptions.source,
                        provider: transcriptions.provider,
                        model: transcriptions.model,
                        turns: transcriptions.turns,
                        topics: transcriptions.topics,
                        topicsVersion: transcriptTopicsVersion(),
                    },
                })
                .from(recordings)
                .innerJoin(
                    chatterItems,
                    and(
                        recordingItemJoin,
                        eq(chatterItems.userId, recordings.userId),
                        eq(chatterItems.kind, "audio"),
                        isNull(chatterItems.deletedAt),
                    ),
                )
                .leftJoin(userSettings, eq(userSettings.userId, viewerId))
                .leftJoin(
                    transcriptions,
                    and(
                        eq(transcriptions.recordingId, recordings.id),
                        eq(transcriptions.userId, recordings.userId),
                        isNull(chatterItems.contentReapedAt),
                    ),
                )
                .where(recordingReadCondition(viewerId, access));
            const [first] = found;
            if (!first) {
                throw new AppError(
                    ErrorCode.RECORDING_NOT_FOUND,
                    "Recording not found",
                    404,
                );
            }
            const rows = found.flatMap(({ transcript }) =>
                transcript ? [transcript] : [],
            );
            const shared = first.shared === true;
            const transcriptIds = rows.map(({ id }) => id);
            const screenshots = await listRecordingScreenshots(
                tx,
                recordingReadCondition(viewerId, access),
            );
            const [overlayRows, correctionMarkers] =
                view !== "received" && rows.length > 0
                    ? await Promise.all([
                          loadSearchOverlayRows({
                              viewerUserId: viewerId,
                              view,
                              transcriptIds,
                              executor: tx,
                          }),
                          loadTranscriptCorrectionVersions(
                              access.ownerUserId,
                              transcriptIds,
                              shared,
                              access.orgUserId,
                              tx,
                          ),
                      ])
                    : [undefined, undefined];
            return {
                cutAt: first.cutAt,
                shared,
                transcriptReapedAt: first.transcriptReapedAt,
                preferredSource: first.preferredSource,
                rows,
                overlayRows,
                correctionMarkers,
                screenshots,
            };
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    const overlays = overlayRows
        ? decodeSearchOverlays(overlayRows)
        : undefined;
    const preferred = preferredSource ?? "plaud";
    const variants =
        buildTranscriptVariants(rows, preferred, overlays).get(recordingId) ??
        [];
    const correctionVersions = correctionMarkers
        ? Object.fromEntries(
              rows.map(({ id, source, revision }) => [
                  source,
                  transcriptCorrectionVersion(
                      id,
                      revision,
                      correctionMarkers.find((row) => row.id === id),
                  ),
              ]),
          )
        : undefined;
    return {
        variants,
        cutAt,
        transcriptReapedAt,
        correctionScope: recordingCorrectionScope(view, shared),
        ...(view === "received" && {
            receivedCorrectionScope: recordingCorrectionScope(
                "private",
                shared,
            ),
        }),
        preferredSource: preferred,
        correctionVersions,
        screenshots,
        screenshotsVersion: screenshotsVersion(cutAt, screenshots),
        canDeleteScreenshots: viewerId === access.ownerUserId,
    };
}

/** Render the demo dashboard's per-recording transcript fixture. */
export function demoRecordingContent(id: string) {
    const fixture = demoRecordingTranscript(id);
    const variants = fixture
        ? (buildTranscriptVariants(
              [
                  {
                      id: `${id}-transcript`,
                      recordingId: id,
                      revision: 1,
                      source: "riffado",
                      text: fixture.text,
                      detectedLanguage: fixture.language,
                      provider: null,
                      model: null,
                      turns: null,
                      topics: null,
                      topicsVersion: null,
                  },
              ],
              "riffado",
          ).get(id) ?? [])
        : [];
    return {
        variants,
        cutAt: null,
        transcriptReapedAt: null,
        screenshots: [],
        screenshotsVersion: screenshotsVersion(null, []),
        canDeleteScreenshots: false,
    };
}
