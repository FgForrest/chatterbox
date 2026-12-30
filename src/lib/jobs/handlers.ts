/**
 * Every job kind this deployment knows how to run.
 *
 * The one place a new kind gets wired in. Kept separate from the worker so
 * the worker stays testable without dragging in whatever a handler happens to
 * depend on -- a test for claiming and retrying should not need an OpenAI
 * client because summarisation is one of the kinds.
 */

import {
    exportMaterializeJobHandler,
    exportPlanJobHandler,
    exportReconcileJobHandler,
} from "@/lib/folder-exports/job-handlers";
import { restrictedFolderJobHandler } from "@/lib/folders/restriction-job";
import { knowledgeEmbedJobHandler } from "@/lib/knowledge/knowledge-embed";
import { learnReleaseJobHandler } from "@/lib/learn/auto-learn";
import { correctionPassJobHandler } from "@/lib/learn/correction-pass-job";
import { learnJobHandler } from "@/lib/learn/learn-job-handler";
import { agendaSuggestionsJobHandler } from "@/lib/meetings/suggestions-job";
import { pipelineActionJobHandler } from "@/lib/pipeline/action-job";
import { pipelineAdvanceJobHandler } from "@/lib/pipeline/advance-job";
import { recordingSessionFinalizeJobHandler } from "@/lib/recording-sessions/finalize-job-handler";
import { audioEncryptionJobHandler } from "@/lib/recordings/audio-encryption-job-handler";
import { recordingCutJobHandler } from "@/lib/recordings/cut-job-handler";
import {
    storageReconciliationJobHandler,
    storageReconciliationScanJobHandler,
} from "@/lib/recordings/storage-reconciliation-job-handler";
import { titleJobHandler } from "@/lib/recordings/title-job-handler";
import { trimJobHandler } from "@/lib/recordings/trim-job";
import { summaryJobHandler } from "@/lib/summary/summary-job-handler";
import { topicsJobHandler } from "@/lib/topics/topics-job-handler";
import { transcriptionJobHandler } from "@/lib/transcription/transcription-job-handler";
import { videoExtractionJobHandler } from "@/lib/uploads/video-extraction-job-handler";
import { registerJobHandler } from "./registry";

/** Idempotent: safe to call from more than one entry point. */
export function registerJobHandlers(): void {
    registerJobHandler(restrictedFolderJobHandler);
    registerJobHandler(agendaSuggestionsJobHandler);
    registerJobHandler(summaryJobHandler);
    registerJobHandler(recordingCutJobHandler);
    registerJobHandler(trimJobHandler);
    registerJobHandler(topicsJobHandler);
    registerJobHandler(transcriptionJobHandler);
    registerJobHandler(videoExtractionJobHandler);
    registerJobHandler(storageReconciliationScanJobHandler);
    registerJobHandler(storageReconciliationJobHandler);
    registerJobHandler(audioEncryptionJobHandler);
    registerJobHandler(exportPlanJobHandler);
    registerJobHandler(exportMaterializeJobHandler);
    registerJobHandler(exportReconcileJobHandler);
    registerJobHandler(knowledgeEmbedJobHandler);
    registerJobHandler(learnJobHandler);
    registerJobHandler(titleJobHandler);
    registerJobHandler(learnReleaseJobHandler);
    registerJobHandler(pipelineAdvanceJobHandler);
    registerJobHandler(pipelineActionJobHandler);
    registerJobHandler(correctionPassJobHandler);
    registerJobHandler(recordingSessionFinalizeJobHandler);
}
