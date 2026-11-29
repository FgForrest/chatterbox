import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { recordingItemJoin } from "@/db/items";
import { transcriptTopicsVersion } from "@/db/queries/item-content-versions";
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
import { buildTranscriptVariants } from "@/lib/recordings/transcript-variants";
import {
    recordingReadCondition,
    requireRecordingView,
} from "@/lib/sharing/access";
import type { RecordingView } from "@/lib/sharing/view";

/** Read every authorized transcript variant and its corrections in one database snapshot. */
export async function loadRecordingContent(
    viewerId: string,
    recordingId: string,
    view: RecordingView,
) {
    const access = await requireRecordingView(viewerId, recordingId, view);
    const { cutAt, transcriptReapedAt, preferredSource, rows, overlayRows } =
        await db.transaction(
            async (tx) => {
                const found = await tx
                    .select({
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
                const overlayRows =
                    view !== "received" && rows.length > 0
                        ? await loadSearchOverlayRows({
                              viewerUserId: viewerId,
                              view,
                              transcriptIds: rows.map(({ id }) => id),
                              executor: tx,
                          })
                        : undefined;
                return {
                    cutAt: first.cutAt,
                    transcriptReapedAt: first.transcriptReapedAt,
                    preferredSource: first.preferredSource,
                    rows,
                    overlayRows,
                };
            },
            { isolationLevel: "repeatable read", accessMode: "read only" },
        );
    const overlays = overlayRows
        ? decodeSearchOverlays(overlayRows)
        : undefined;
    const variants =
        buildTranscriptVariants(rows, preferredSource ?? "plaud", overlays).get(
            recordingId,
        ) ?? [];
    return { variants, cutAt, transcriptReapedAt };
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
    return { variants, cutAt: null, transcriptReapedAt: null };
}
