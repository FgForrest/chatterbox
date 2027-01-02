import type { learnRuns } from "@/db/schema";
import type { ShareGateProblem } from "@/lib/sharing/share-gate";
import type { PipelineWait, StepOutcome } from "./outcome";

export type PipelineView = "private" | "org";

export type PhaseName =
    | "categorize"
    | "transcribe"
    | "trim"
    | "learn"
    | "summary"
    | "taskReview"
    | "share";

export type PhaseState =
    | "pending"
    | "waiting"
    | "running"
    | "done"
    | "skipped"
    | "failed"
    | "outdated"
    | "not_processed";

export interface ContentRevisionInput {
    contentId: string;
    contentSourceId: string;
    contentRevision: number;
}

export type SummaryStepName = "summary" | "topics" | "title";

export interface PhaseStepRecord {
    replannedAt?: string;
    replanAttempts?: number;
    at?: string;
    jobId?: string;
    outcome?: StepOutcome;
    retryable?: boolean;
    waitingFor?: PipelineWait;
    contentId: string;
    contentSourceId?: string;
    contentRevision: number;
    generation: number;
    profileRevisionId?: string;
    state?: PhaseState;
    reason?: string;
    sourceFingerprint?: string;
    sourceRevision?: string;
    inputFingerprint?: string | null;
}

export type ProfileStepName = "transcribe" | "trim" | "learn" | SummaryStepName;

export interface PlacementProfileBinding {
    profileId: string;
    profileRevisionId: string;
    manualOnly: boolean;
}

export interface PhaseRecord {
    replannedAt?: string;
    replanAttempts?: number;
    jobId?: string;
    outcome?: StepOutcome;
    retryable?: boolean;
    waitingFor?: PipelineWait;
    state: PhaseState;
    reason?: string;
    /** Identifies Transcribe failures owned by automatic pipeline processing. */
    automatic?: boolean;
    generation: number;
    inputs?: ContentRevisionInput;
    at: string;
    steps?: Partial<Record<SummaryStepName, PhaseStepRecord>>;
    profileRevisionId?: string;
    proposalId?: string;
    reviewTimeouts?: Record<string, ContentRevisionInput>;
    staleFingerprint?: string;
    arrivalGeneration?: number;
    summaryRefresh?: {
        id: string | null;
        revision: number | null;
        generation: number;
    };
    problems?: ShareGateProblem[];
    profileChoice?: "manual" | "placement";
    profileSource?: "folder" | "default";
    placementProfile?: PlacementProfileBinding;
    heldProfiles?: Partial<
        Record<ProfileStepName, { jobId: string; profileRevisionId: string }>
    >;
}

export type PipelinePhases = Partial<Record<PhaseName, PhaseRecord>>;

export interface PipelineProfileFacts {
    revisionId: string;
    tasksEnabled?: boolean;
    trim?: { automatic: boolean };
    learn?: {
        automatic: boolean;
    };
    transcribe?: {
        automatic: boolean;
        plaudTranscript: "use" | "also_transcribe";
    };
    automatic: {
        learn: boolean;
        summary: boolean;
        title: boolean;
        topics: boolean;
    };
}

export type PipelineProfileResolution =
    | "resolved"
    | "choose"
    | "waiting_for_curator";

export interface PlaudTranscriptInput extends ContentRevisionInput {
    timed: boolean;
    lacksConfirmableSpeakers: () => boolean;
}

export interface PipelineFacts {
    item: {
        exists: boolean;
        deleted: boolean;
        kind: "audio" | "mail";
        ownerUserId: string;
    };
    view: PipelineView;
    generation: number;
    manualOnly?: boolean;
    legacyFallback?: boolean;
    legacyContinuation?: boolean;
    profileUnavailable?: boolean;
    content: (ContentRevisionInput & { timed: boolean }) | null;
    trimContent?: (ContentRevisionInput & { timed: boolean }) | null;
    transcription?: {
        riffado: (ContentRevisionInput & { timed: boolean }) | null;
        plaud: PlaudTranscriptInput | null;
        jobActive: boolean;
        contentReaped?: boolean;
        audioReaped?: boolean;
        cut?: boolean;
        sharedReadOnly?: boolean;
        hasPriorOutput?: boolean;
        failed?: {
            errorCode: string;
            completedAt: string;
        };
    };
    summaryDueAt: string | null;
    profile: PipelineProfileFacts | null;
    categorization: {
        placementFolderIds: string[];
        intendedFolderIds: string[];
        profileAssigned: boolean;
        resolution: PipelineProfileResolution | null;
        resolvedProfile?: {
            profileId: string;
            profileRevisionId: string;
            manualOnly: boolean;
            source?: PhaseRecord["profileSource"];
        };
    };
    hasEnhancementCredential: boolean;
    stepAvailability?: Partial<
        Record<SummaryStepName, "available" | "no_provider">
    >;
    learnAvailability?: "available" | "no_provider";
    learnRunOpen?: boolean;
    learnRunInFlight?: boolean;
    learnRunReadyForReview?: boolean;
    latestLearnRun?: {
        status: (typeof learnRuns.$inferSelect)["status"];
        input?: ContentRevisionInput;
    };
    learnCorrectionInFlight?: boolean;
    preferredLearnFinished?: boolean;
    plaudTasks?: {
        fingerprint: string;
        sourceRevision: string;
        hasUnnormalizedItems?: boolean;
    };
    storedTopics?: readonly ContentRevisionInput[];
    mail: {
        autoGenerated: boolean;
        unreadable: boolean;
        shared: boolean;
    } | null;
    summary: {
        source?: string;
        edited?: boolean;
        exists: boolean;
        /** Saved output needs changed base input or an explicit replacement request. */
        manualRefreshOnly?: boolean;
        refreshRequested?: boolean;
        stale: boolean;
        staleFingerprint?: string;
        /**
         * The saved summary against the next revision of the own transcript:
         * whether the automatic path may replace it, and whether its reading
         * fingerprint goes stale.
         */
        afterNewTranscript?: { replaceable: boolean; stale: boolean };
        current?: boolean;
        jobActive: boolean;
        phaseJobActive?: boolean;
        failed?: Partial<
            Record<SummaryStepName, { errorCode: string; completedAt: string }>
        >;
    };
    taskReview: {
        proposals: number;
        followUps: number;
    };
    share?: {
        cutJobActive?: boolean;
        problems: ShareGateProblem[];
        confirmationRequired?: boolean;
    };
    phases: PipelinePhases;
    at: string;
}

export type PipelineAction =
    | {
          type: "queueSummary";
          presetId: string | null;
          strict: boolean;
      }
    | {
          type: "queueTranscription";
      }
    | {
          type: "queueTopics";
          strict: boolean;
          source?: "riffado" | "plaud";
      }
    | {
          type: "startAutoLearn";
          source: "plaud" | "riffado" | "mail";
          input: ContentRevisionInput;
      }
    | { type: "queueTrim"; input: ContentRevisionInput }
    | { type: "resolveTrim"; reason: "timed_out" | "profile_off" }
    | { type: "releaseLearnHold" }
    | { type: "releaseLearnTimeout" }
    | { type: "executeShares" }
    | {
          type: "applyPlaudTasks";
          sourceFingerprint: string;
          keepMatchingProposals?: true;
          content: ContentRevisionInput;
          record: PhaseRecord;
          hasUnnormalizedItems?: true;
      }
    | {
          type: "completeCategorization";
          profileId: string;
          profileRevisionId: string;
          manualOnly: boolean;
          source?: PhaseRecord["profileSource"];
      }
    | { type: "markPhase"; phase: PhaseName; record: PhaseRecord };

export interface PipelinePlan {
    actions: PipelineAction[];
    reason?: "gone";
}
