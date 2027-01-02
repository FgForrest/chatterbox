import type { sanitizeDatabaseLogArgument } from "./lib/database-error";
import { usesDefaultPostgresPassword } from "./lib/postgres-password";

type WebhookWorkerModule = {
    startWebhookWorker: () => void;
};

type BackgroundSyncWorkerModule = {
    startBackgroundSyncWorker: () => void;
};

type ExportWorkerModule = {
    startExportWorker: () => void;
};

type RetentionWorkerModule = {
    startRetentionWorker: () => void;
};

type JobWorkerModule = {
    startJobWorker: () => void;
};

type JobHandlersModule = {
    registerJobHandlers: () => void;
};

type StorageReconciliationModule = {
    startStorageReconciliationSeeder: () => void;
};

type AudioEncryptionModule = { startAudioEncryptionSeeder: () => void };
type UnfinishedWritesModule = { startUnfinishedWriteSweep: () => void };

type FolderExportModule = {
    startFolderExportSeeder: () => void;
};

type OrgScopeModule = {
    startOrgScope: () => Promise<void>;
};

type SsoModule = {
    startSso: () => Promise<void>;
};

type MailModule = {
    startMail: () => void;
};

type VocabularyModule = {
    startCoreVocabularySeed: () => Promise<void>;
};

type KnowledgeLoaderModule = {
    startKnowledgeListener: () => void;
};

type KnowledgeEmbedModule = {
    startKnowledgeEmbedSeeder: () => void;
};

type RecordingSessionSweeperModule = {
    startRecordingSessionSweeper: () => void;
};

type EnvModule = {
    env: {
        RATE_LIMIT_TRUST_PROXY_HEADERS?: boolean;
        DATABASE_URL?: string;
    };
};

type MediaEncryptionModule = { mediaEncryptionNotice: () => string };

type McpConfigModule = { mcpConfigWarnings: () => string[] };

type AutoLearnModule = { startAutoLearnSweeper: () => void };
type OrganizationTwinModule = { startOrganizationTwinSweeper: () => void };
type PipelineModule = { startPipelineSweeper: () => void };

let databaseLogRedactionInstalled = false;

function installDatabaseLogRedaction(
    redact: typeof sanitizeDatabaseLogArgument,
) {
    if (databaseLogRedactionInstalled) return;
    databaseLogRedactionInstalled = true;
    for (const level of ["error", "warn"] as const) {
        const log = console[level].bind(console);
        console[level] = (...args: unknown[]) => log(...args.map(redact));
    }
}

export async function register() {
    if (process.env.NEXT_RUNTIME !== "nodejs") return;

    const databaseErrors = require("./lib/database-error") as {
        sanitizeDatabaseLogArgument: typeof sanitizeDatabaseLogArgument;
    };
    // Next logs request errors itself.
    installDatabaseLogRedaction(databaseErrors.sanitizeDatabaseLogArgument);

    // Deferred require (matches the worker import below): a top-level
    // `import { env }` would run full env validation at module load in every
    // runtime -- including edge, where this hook must no-op -- before the
    // guard above. Loading it here keeps validation inside the nodejs branch.
    const { env } = require("./lib/env") as EnvModule;

    if (usesDefaultPostgresPassword(env.DATABASE_URL)) {
        console.warn(
            "[db] WARNING: DATABASE_URL uses the default Postgres password. Rotate the database role password in place and update the app's connection settings. For the bundled database, set POSTGRES_PASSWORD in .env and recreate the app container.",
        );
    }

    if (env.RATE_LIMIT_TRUST_PROXY_HEADERS !== true) {
        console.warn(
            "[rate-limit] Per-IP auth limits are inactive. Email sign-in and password reset requests still have per-email limits. To enable per-IP limits, use a trusted reverse proxy that sets the client IP header and set RATE_LIMIT_TRUST_PROXY_HEADERS=true.",
        );
    }

    const { mcpConfigWarnings } =
        require("./lib/mcp/config") as McpConfigModule;
    for (const warning of mcpConfigWarnings()) console.warn(warning);

    const { mediaEncryptionNotice } =
        require("./lib/storage/media-encryption-notice") as MediaEncryptionModule;
    console.info(mediaEncryptionNotice());

    const { startWebhookWorker } =
        require("./lib/webhooks/worker") as WebhookWorkerModule;
    startWebhookWorker();

    const { startBackgroundSyncWorker } =
        require("./lib/sync/worker") as BackgroundSyncWorkerModule;
    startBackgroundSyncWorker();

    const { startExportWorker } =
        require("./lib/export/worker") as ExportWorkerModule;
    startExportWorker();

    // Deletes data, so it is armed by nothing but an explicit choice:
    // it sweeps only for users who switched auto-delete on, set a period,
    // AND ticked at least one kind of data to remove.
    const { startRetentionWorker } =
        require("./lib/retention/worker") as RetentionWorkerModule;
    startRetentionWorker();

    // The generic durable-job worker. Handlers are registered BEFORE the
    // worker starts: its first sweep runs immediately, and a kind that is not
    // registered yet is a kind whose queued rows are silently skipped --
    // which, for work left behind by the restart that just happened, is
    // exactly the case this worker exists to handle.
    const { registerJobHandlers } =
        require("./lib/jobs/handlers") as JobHandlersModule;
    registerJobHandlers();

    const { startJobWorker } = require("./lib/jobs/worker") as JobWorkerModule;
    startJobWorker();

    const { startStorageReconciliationSeeder } =
        require("./lib/recordings/storage-reconciliation-job") as StorageReconciliationModule;
    startStorageReconciliationSeeder();

    // Encrypts the audio stored before encryption, in the background.
    const { startAudioEncryptionSeeder } =
        require("./lib/recordings/audio-encryption-job") as AudioEncryptionModule;
    startAudioEncryptionSeeder();

    const { startUnfinishedWriteSweep } =
        require("./lib/storage/unfinished-writes") as UnfinishedWritesModule;
    startUnfinishedWriteSweep();

    const { startFolderExportSeeder } =
        require("./lib/folder-exports/jobs") as FolderExportModule;
    startFolderExportSeeder();

    // Before the first request: the folder tree a user sees depends on both
    // the legacy Public migration and the organization account existing.
    const { startOrgScope } = require("./lib/org/account") as OrgScopeModule;
    await startOrgScope();

    // Before the first request: a password session must not slip through
    // after single sign-on is switched on.
    const { startSso } = require("./lib/sso/startup") as SsoModule;
    await startSso();

    // Mailboxes and folder addresses that are missing, in the background.
    const { startMail } = require("./lib/mail/startup") as MailModule;
    startMail();

    // Before the first request too: a person's vocabulary, and a Learn run's
    // prompt, are built on the core types.
    const { startCoreVocabularySeed } =
        require("./lib/knowledge/vocabulary") as VocabularyModule;
    await startCoreVocabularySeed();

    // Only hears of knowledge changes sooner; every read checks the scope
    // generations itself.
    const { startKnowledgeListener } =
        require("./lib/knowledge/knowledge-loader") as KnowledgeLoaderModule;
    startKnowledgeListener();

    // Keeps vectors up to date where an embedding service is configured.
    const { startKnowledgeEmbedSeeder } =
        require("./lib/knowledge/knowledge-embed") as KnowledgeEmbedModule;
    startKnowledgeEmbedSeeder();

    // Releases what automatic Learn held back once its 72 hours are up.
    const { startAutoLearnSweeper } =
        require("./lib/learn/auto-learn") as AutoLearnModule;
    startAutoLearnSweeper();

    // Folds members' own records into the Organization's of the same thing.
    const { startOrganizationTwinSweeper } =
        require("./lib/knowledge/organization-twin-sweep") as OrganizationTwinModule;
    startOrganizationTwinSweeper();

    const { startPipelineSweeper } =
        require("./lib/pipeline/sweep") as PipelineModule;
    startPipelineSweeper();

    // Sweeps recording-session chunks left behind by a tab that closed
    // mid-recording, and expired chunks of sessions whose finalize failed.
    const { startRecordingSessionSweeper } =
        require("./lib/recording-sessions/sweeper") as RecordingSessionSweeperModule;
    startRecordingSessionSweeper();

    // After an uncaught exception the process is in an unknown state. Having a
    // listener keeps it running, so it has to exit itself: the container restarts it.
    process.on("uncaughtException", (error) => {
        console.error("[process] uncaughtException:", error);
        process.exit(1);
    });
    // Without a listener an unhandled rejection would end the process.
    process.on("unhandledRejection", (reason) => {
        console.error("[process] unhandledRejection:", reason);
    });
}
