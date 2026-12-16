import type { sanitizeDatabaseLogArgument } from "./lib/database-error";
import { usesDefaultPostgresPassword } from "./lib/postgres-password";
import type {
    captureServerException,
    captureServerExceptionImmediate,
} from "./lib/posthog-server";
import { redactAudioHandoffPaths } from "./lib/recordings/audio-handoff-path";

type WebhookWorkerModule = {
    startWebhookWorker: () => void;
};

type BillingWorkerModule = {
    startBillingWorker: () => void;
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
        IS_HOSTED: boolean;
        RATE_LIMIT_TRUST_PROXY_HEADERS?: boolean;
        DATABASE_URL?: string;
    };
};

type McpConfigModule = { mcpConfigWarnings: () => string[] };

type AutoLearnModule = { startAutoLearnSweeper: () => void };
type PipelineModule = { startPipelineSweeper: () => void };
type PosthogServerModule = {
    captureServerException: typeof captureServerException;
    captureServerExceptionImmediate: typeof captureServerExceptionImmediate;
};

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
    // Next logs request errors before calling onRequestError.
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

    if (!env.IS_HOSTED && env.RATE_LIMIT_TRUST_PROXY_HEADERS !== true) {
        console.warn(
            "[rate-limit] Per-IP auth limits are inactive. Email sign-in, password reset requests, and verification email resends still have per-email limits. To enable per-IP limits, use a trusted reverse proxy that sets the client IP header and set RATE_LIMIT_TRUST_PROXY_HEADERS=true.",
        );
    }

    const { mcpConfigWarnings } =
        require("./lib/mcp/config") as McpConfigModule;
    for (const warning of mcpConfigWarnings()) console.warn(warning);

    const { startWebhookWorker } =
        require("./lib/webhooks/worker") as WebhookWorkerModule;
    startWebhookWorker();

    const { startBillingWorker } =
        require("./lib/hosted/billing/worker") as BillingWorkerModule;
    startBillingWorker();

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

    const { startPipelineSweeper } =
        require("./lib/pipeline/sweep") as PipelineModule;
    startPipelineSweeper();

    // Sweeps recording-session chunks left behind by a tab that closed
    // mid-recording, and expired chunks of sessions whose finalize failed.
    const { startRecordingSessionSweeper } =
        require("./lib/recording-sessions/sweeper") as RecordingSessionSweeperModule;
    startRecordingSessionSweeper();

    // Catch anything that escapes a background worker's own try/catch (or
    // any other unexpected process-level throw) instead of only ever
    // hitting the container log. Both no-op on self-host (no PostHog
    // client configured).
    const { captureServerException, captureServerExceptionImmediate } =
        require("./lib/posthog-server") as PosthogServerModule;

    // `uncaughtException` means the process is in an unknown state --
    // Node's own guidance is log then exit, never swallow-and-continue.
    // Without an explicit exit here, adding this listener would silently
    // change today's behavior from "process crashes, orchestrator restarts
    // it" to "process keeps running corrupted", which is worse than not
    // capturing at all. Capture is awaited (bounded) so the exception has
    // a chance to actually reach PostHog before the process dies --
    // `captureServerException`'s normal fire-and-forget shape can't
    // guarantee that here.
    process.on("uncaughtException", (error) => {
        console.error("[process] uncaughtException:", error);
        const flush = captureServerExceptionImmediate(error, {
            source: "process:uncaughtException",
        });
        Promise.race([flush, new Promise((r) => setTimeout(r, 3000))]).finally(
            () => process.exit(1),
        );
    });
    process.on("unhandledRejection", (reason) => {
        console.error("[process] unhandledRejection:", reason);
        captureServerException(reason, {
            source: "process:unhandledRejection",
        });
    });
}

type RequestErrorRequest = Readonly<{ path: string; method: string }>;
type RequestErrorContext = Readonly<{ routerKind: string; routeType: string }>;

/**
 * What `onRequestError` reports a failed request with. The path is Next's
 * request URL with any audio handoff token redacted: a handoff stream that
 * fails after its response started reaches the hook with the bearer token
 * in that URL.
 */
export function requestErrorReport(
    request: RequestErrorRequest,
    context: RequestErrorContext,
) {
    return {
        source: "onRequestError",
        route: redactAudioHandoffPaths(request.path),
        method: request.method,
        routerKind: context.routerKind,
        routeType: context.routeType,
    };
}

/**
 * Next.js request-error hook (App Router, Node runtime). Fires for any
 * error that escapes a Server Component, Route Handler, or Server Action
 * without being caught -- this is what closes the gap `apiHandler`-based
 * capture can't: routes that don't use `apiHandler` (better-auth, health,
 * the Rybbit proxy passthroughs, etc.) and React Server Component render
 * errors. Hard-gated on IS_HOSTED inside `captureServerException` itself.
 */
export async function onRequestError(
    error: unknown,
    request: RequestErrorRequest,
    context: RequestErrorContext,
): Promise<void> {
    if (process.env.NEXT_RUNTIME !== "nodejs") return;
    const { captureServerException } =
        require("./lib/posthog-server") as PosthogServerModule;
    captureServerException(error, requestErrorReport(request, context));
}
