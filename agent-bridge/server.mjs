#!/usr/bin/env node
/**
 * agent-bridge -- an OpenAI-compatible `chat/completions` endpoint backed
 * by the Claude Code and Codex CLIs.
 *
 * Riffado's summarization surface is generic: both
 * `generateSummaryForRecording` and `generateTitleFromTranscription` do
 * nothing more than `new OpenAI({ baseURL })` +
 * `chat.completions.create`. So anything answering
 * `POST {baseUrl}/chat/completions` is a usable enhancement provider.
 * This process is that, with two coding agents behind it, so a Claude or
 * ChatGPT *subscription* can produce summaries instead of a metered API
 * key.
 *
 * Deliberately zero-dependency. This container holds long-lived OAuth
 * credentials for two paid subscriptions, which makes it the worst place
 * in the stack to add an npm dependency tree -- the CLIs it drives are
 * already its entire trusted surface. Everything here is node: builtins.
 *
 * Never logs prompt or response bodies. The prompt is a user's decrypted
 * transcript, and `generate-summary.ts` goes out of its way to report
 * only a coarse length bucket; this must not undo that. Sizes and
 * durations only.
 *
 * Pure request/response logic lives in `lib.mjs` so it can be tested
 * without a port, a subprocess, or a subscription.
 */

import { spawn } from "node:child_process";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    BridgeError,
    buildArgs,
    buildPrompt,
    chatCompletion,
    claudeMcpConfig,
    claudePictureInput,
    CODEX_TOOL_NAMESPACE,
    collectPictures,
    hostedLookingIds,
    LOOKUP_REMINDER,
    MCP_TOKEN_ENV,
    parseClaudeEnvelope,
    parseCliError,
    parseCodexUsage,
    parseLearnRequest,
    parseModelIds,
    privateProviderArgs,
    protectedDiagnostic,
    resolveBackend,
    schemaForCodex,
    sanitizeForLog,
    splitArgs,
    splitSystem,
    withoutLoopbackProxy,
} from "./lib.mjs";
import { openResponsesAdapter } from "./responses-adapter.mjs";

const PORT = Number(process.env.PORT || 8787);
const BRIDGE_TOKEN = process.env.BRIDGE_TOKEN || "";
const TIMEOUT_MS = Number(process.env.BRIDGE_TIMEOUT_MS || 300_000);
const MAX_CONCURRENCY = Number(process.env.BRIDGE_MAX_CONCURRENCY || 1);
const MAX_BODY_BYTES = Number(process.env.BRIDGE_MAX_BODY_BYTES || 20_000_000);
const SHUTDOWN_GRACE_MS = 8_000;
const WORKDIR = process.env.BRIDGE_WORKDIR || "/work";
const CLAUDE_BIN = process.env.CLAUDE_BIN || "claude";
const CODEX_BIN = process.env.CODEX_BIN || "codex";
/**
 * The one URL of Riffado's read-only knowledge tools (MCP) a Learn request
 * may have the CLI call, e.g. `http://app:3000/api/mcp/learn`. Unset, no
 * request can use tools. Requests never supply a URL.
 */
const LEARN_MCP_URL = (process.env.BRIDGE_LEARN_MCP_URL || "").trim();

/**
 * Models of the operator's own OpenAI-compatible server, run through Codex.
 * Both come from the environment only; a request just names a model.
 */
const PRIVATE_MODELS = parseModelIds(process.env.BRIDGE_PRIVATE_MODELS);
const PRIVATE_SERVER = {
    baseUrl: (process.env.BRIDGE_PRIVATE_BASE_URL || "").trim().replace(/\/+$/, ""),
    apiKey: (process.env.BRIDGE_PRIVATE_API_KEY || "").trim(),
};
const PRIVATE_CONTEXT_TOKENS = Number(
    process.env.BRIDGE_PRIVATE_CONTEXT_TOKENS || 131_072,
);

/**
 * Extra CLI flags, space-separated, appended after the bridge's own. The
 * flags that keep tools and session persistence off are baked into
 * `buildArgs` (lib.mjs) because the bridge is unsafe without them; this
 * is for anything else, adopted with an env change instead of an image
 * rebuild. A flag the installed binary doesn't recognise fails every
 * request, so confirm it against your version (`claude --help`) first.
 * See README.
 */
const CLAUDE_EXTRA_ARGS = splitArgs(process.env.CLAUDE_EXTRA_ARGS);
const CODEX_EXTRA_ARGS = splitArgs(process.env.CODEX_EXTRA_ARGS);

const CLI_ENV_KEYS = [
    "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TMPDIR",
    "TMP", "TEMP", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
    "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY",
    "https_proxy", "http_proxy", "all_proxy", "no_proxy",
    "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
    "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
    "CODEX_HOME", "CODEX_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL",
];

if (!BRIDGE_TOKEN) {
    console.error(
        "agent-bridge: BRIDGE_TOKEN is required. Without it anything on " +
            "the Docker network could spend your subscription.",
    );
    process.exit(1);
}

if (PRIVATE_MODELS.length > 0 && !/^https?:\/\//.test(PRIVATE_SERVER.baseUrl)) {
    console.error(
        "agent-bridge: BRIDGE_PRIVATE_MODELS needs BRIDGE_PRIVATE_BASE_URL, " +
            "the http(s) address of the server that runs them.",
    );
    process.exit(1);
}

if (!Number.isInteger(PRIVATE_CONTEXT_TOKENS) || PRIVATE_CONTEXT_TOKENS <= 0) {
    console.error(
        "agent-bridge: BRIDGE_PRIVATE_CONTEXT_TOKENS must be a whole number of tokens.",
    );
    process.exit(1);
}

const misnamedModels = hostedLookingIds(PRIVATE_MODELS);
if (misnamedModels.length > 0) {
    console.error(
        `agent-bridge: BRIDGE_PRIVATE_MODELS lists ${misnamedModels.join(", ")}, ` +
            "which reads as a hosted model. Serve it under a name that does " +
            'not start with "claude", "codex" or "gpt-".',
    );
    process.exit(1);
}

// ---------------------------------------------------------------------
// Backends
// ---------------------------------------------------------------------

/**
 * What a Learn request adds: a `0600` file for the MCP config (Claude) or
 * the schema (Codex), in a private temp dir removed afterwards, and the
 * run token in the child's environment only.
 */
async function learnOptions(backend, dir, learn) {
    const options = { mcp: null, schema: null };
    const env = learn.mcp ? { [MCP_TOKEN_ENV]: learn.mcp.token } : {};
    if (learn.mcp) {
        if (backend === "claude") {
            const configPath = join(dir, "mcp.json");
            await writeFile(configPath, claudeMcpConfig(learn.mcp.url), {
                mode: 0o600,
            });
            options.mcp = { tools: learn.mcp.tools, configPath };
        } else {
            options.mcp = { url: learn.mcp.url, tools: learn.mcp.tools };
        }
    }
    if (learn.schema) {
        if (backend === "claude") {
            options.schema = { json: JSON.stringify(learn.schema) };
        } else {
            const path = join(dir, "schema.json");
            await writeFile(path, JSON.stringify(schemaForCodex(learn.schema)), {
                mode: 0o600,
            });
            options.schema = { path };
        }
    }
    return { options, env };
}

/**
 * What the CLI reads: the system text in a `0600` file that replaces its own
 * system prompt (argv would show it in the process list), the rest on stdin.
 */
async function promptInput(dir, allMessages) {
    const { system, messages } = splitSystem(allMessages);
    if (!system) return { messages, systemPath: "" };
    const systemPath = join(dir, "system.txt");
    await writeFile(systemPath, system, { mode: 0o600 });
    return { messages, systemPath };
}

async function runClaude(model, { messages, prompt, learn, pictures }, signal) {
    return withRequestDir(async (dir) => {
        const { options, env } = await learnOptions("claude", dir, learn);
        const input = await promptInput(dir, messages);
        const { stdout } = await execCli(
            CLAUDE_BIN,
            buildArgs("claude", model, CLAUDE_EXTRA_ARGS, "", {
                ...options,
                pictures,
                systemPath: input.systemPath,
            }),
            prompt,
            env,
            learn.mcp ? [learn.mcp.token] : [],
            signal,
            pictures.length > 0
                ? claudePictureInput(input.messages, pictures)
                : buildPrompt(input.messages),
        );
        return parseClaudeEnvelope(stdout, CLAUDE_BIN, {
            structured: Boolean(learn.schema),
            prompt,
            secrets: learn.mcp ? [learn.mcp.token] : [],
        });
    });
}

/**
 * One request's private temp dir. Its name carries the port, so a bridge that
 * was killed mid-request finds what it left behind.
 */
const TEMP_PREFIX = `agent-bridge-${PORT}-`;
const requestDirs = new Set();

async function withRequestDir(run) {
    const dir = await mkdtemp(join(tmpdir(), TEMP_PREFIX));
    requestDirs.add(dir);
    try {
        return await run(dir);
    } finally {
        await rm(dir, { recursive: true, force: true });
        requestDirs.delete(dir);
    }
}

function removeStaleDirs() {
    for (const name of readdirSync(tmpdir())) {
        if (name.startsWith(TEMP_PREFIX)) {
            rmSync(join(tmpdir(), name), { recursive: true, force: true });
        }
    }
}

/** Write the pictures as `0600` files into the request's private temp dir. */
async function pictureFiles(dir, pictures) {
    const paths = [];
    for (const [index, { extension, bytes }] of pictures.entries()) {
        const path = join(dir, `image-${index + 1}.${extension}`);
        await writeFile(path, bytes, { mode: 0o600 });
        paths.push(path);
    }
    return paths;
}

async function runCodex(model, { messages, prompt, learn, pictures }, signal) {
    return withRequestDir(async (dir) => {
        const outPath = join(dir, "last-message.txt");
        const { options, env } = await learnOptions("codex", dir, learn);
        const input = await promptInput(dir, messages);
        const picturePaths = await pictureFiles(dir, pictures);
        const run = (modelArgs, stdinText, extraEnv = {}) =>
            execCli(
                CODEX_BIN,
                buildArgs(
                    "codex",
                    model,
                    [...CODEX_EXTRA_ARGS, ...modelArgs],
                    outPath,
                    {
                        ...options,
                        pictures: picturePaths,
                        systemPath: input.systemPath,
                    },
                ),
                prompt,
                { ...env, ...extraEnv },
                learn.mcp ? [learn.mcp.token] : [],
                signal,
                stdinText,
            );
        const stdinText = buildPrompt(input.messages);
        const { stdout } = PRIVATE_MODELS.includes(model)
            ? await runOnPrivateServer(run, stdinText, learn)
            : await run([], stdinText);

        const text = (await readFile(outPath, "utf8")).trim();
        if (!text) {
            throw new BridgeError(
                502,
                `${CODEX_BIN} finished without producing a final message`,
            );
        }
        return { content: text, usage: parseCodexUsage(stdout, model) };
    });
}

/** One Codex run against the operator's server, through its own adapter. */
async function runOnPrivateServer(run, stdinText, learn) {
    const adapter = await openResponsesAdapter({
        upstream: PRIVATE_SERVER,
        namespace: CODEX_TOOL_NAMESPACE,
        tools: learn.mcp?.tools,
    });
    try {
        return await run(
            privateProviderArgs(adapter.baseUrl, PRIVATE_CONTEXT_TOKENS),
            learn.mcp ? `${stdinText}\n\n${LOOKUP_REMINDER}` : stdinText,
            withoutLoopbackProxy(process.env),
        );
    } finally {
        adapter.close();
    }
}

const RUNNERS = { claude: runClaude, codex: runCodex };

/**
 * Run a CLI with the prompt on stdin. See `buildArgs` in lib.mjs for why
 * it must never go in argv. `prompt` is what error text is cleaned of;
 * `stdinText` is what the CLI reads when that is more than the prompt.
 */
function execCli(
    bin,
    args,
    prompt,
    extraEnv = {},
    secrets = [],
    signal = undefined,
    stdinText = prompt,
) {
    return new Promise((resolve, reject) => {
        // The caller went away: nobody reads the answer, and a Learn run's
        // token would keep spending its lookups for nothing.
        if (signal?.aborted) {
            reject(new BridgeError(499, "the client closed the request"));
            return;
        }
        // Its own process group: npm's `codex` is a Node wrapper around the
        // real binary and cannot pass a SIGKILL on, so killing the wrapper
        // alone would leave the binary running, holding the slot and
        // spending the subscription. Killing the group stops both.
        const child = spawn(bin, args, {
            cwd: WORKDIR,
            env: {
                ...Object.fromEntries(
                    CLI_ENV_KEYS.map((key) => [key, process.env[key]]),
                ),
                ...extraEnv,
            },
            stdio: ["pipe", "pipe", "pipe"],
            detached: true,
        });
        const killAll = () => {
            try {
                process.kill(-child.pid, "SIGKILL");
            } catch {
                // Already gone, or never started (the "error" event says so).
                child.kill("SIGKILL");
            }
        };
        let abandoned = false;
        const onAbort = () => {
            abandoned = true;
            killAll();
        };
        signal?.addEventListener("abort", onAbort, { once: true });

        let stdout = "";
        let stderr = "";
        let timedOut = false;

        const timer = setTimeout(() => {
            timedOut = true;
            killAll();
            reject(
                new BridgeError(
                    504,
                    `${bin} exceeded BRIDGE_TIMEOUT_MS (${TIMEOUT_MS}ms)`,
                ),
            );
        }, TIMEOUT_MS);

        // Decoded as a stream: a character can be split between two chunks.
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
            stdout += chunk;
        });
        child.stderr.on("data", (chunk) => {
            stderr += chunk;
        });

        child.on("error", (err) => {
            clearTimeout(timer);
            if (!timedOut) {
                reject(
                    new BridgeError(
                        502,
                        `could not run ${bin}: ${err.message}. Is it installed in this image?`,
                    ),
                );
            }
        });

        child.on("close", (code) => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            if (timedOut) return;
            if (abandoned) {
                reject(new BridgeError(499, "the client closed the request"));
                return;
            }
            if (code !== 0) {
                const extracted =
                    parseCliError(stdout, prompt, secrets) ??
                    parseCliError(stderr, prompt, secrets);
                const tail =
                    extracted?.message ||
                    protectedDiagnostic(stderr, prompt, secrets);
                reject(
                    new BridgeError(
                        extracted?.status ?? 502,
                        `${bin} exited with code ${code}${tail ? `: ${tail}` : ""}`,
                        {
                            retryAfter: extracted?.retryAfter ?? null,
                            report: true,
                        },
                    ),
                );
                return;
            }
            resolve({ stdout, stderr });
        });

        // The CLI can exit before draining stdin (bad flag, auth
        // failure), which surfaces here as EPIPE. The non-zero exit above
        // is the real diagnosis; swallow this so it doesn't mask it.
        child.stdin.on("error", () => {});
        child.stdin.end(stdinText);
    });
}

// ---------------------------------------------------------------------
// Concurrency
// ---------------------------------------------------------------------

/**
 * Each request spawns a CLI, which spawns a model session. Running those
 * in parallel burns the subscription's rolling window faster than it
 * accomplishes anything, so the default is a queue of one -- Riffado's
 * auto-summarize path can fire several recordings at once after a sync.
 */
let active = 0;
const waiting = [];

async function withSlot(fn, signal) {
    if (active >= MAX_CONCURRENCY) {
        await new Promise((resolve) => waiting.push(resolve));
    }
    // Abandoned while it queued: the slot goes to the next one.
    if (signal?.aborted) {
        const next = waiting.shift();
        if (next) next();
        throw new BridgeError(499, "the client closed the request");
    }
    active += 1;
    try {
        return await fn();
    } finally {
        active -= 1;
        const next = waiting.shift();
        if (next) next();
    }
}

// ---------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------

function authorized(req) {
    const header = req.headers.authorization || "";
    const presented = header.startsWith("Bearer ") ? header.slice(7) : "";
    const a = Buffer.from(presented);
    const b = Buffer.from(BRIDGE_TOKEN);
    // Length is compared first because timingSafeEqual throws on a length
    // mismatch. Token length is not the secret.
    return a.length === b.length && timingSafeEqual(a, b);
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on("data", (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                reject(
                    new BridgeError(
                        413,
                        `request body exceeds BRIDGE_MAX_BODY_BYTES (${MAX_BODY_BYTES})`,
                    ),
                );
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        req.on("error", reject);
    });
}

function sendJson(res, status, payload, headers = {}) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
        ...headers,
    });
    res.end(body);
}

/** OpenAI-shaped error, so the `openai` SDK surfaces a usable message. */
function sendError(res, status, message, retryAfter = null) {
    sendJson(
        res,
        status,
        { error: { message, type: "agent_bridge_error", code: status } },
        retryAfter ? { "Retry-After": retryAfter } : {},
    );
}

async function handleChatCompletions(req, res) {
    const raw = await readBody(req);

    let payload;
    try {
        payload = JSON.parse(raw);
    } catch {
        throw new BridgeError(400, "request body is not valid JSON");
    }

    const model =
        typeof payload?.model === "string" ? payload.model.trim() : "";
    if (!model) throw new BridgeError(400, "`model` is required");

    const backend = resolveBackend(model, PRIVATE_MODELS);
    if (!backend) {
        // Echo the rejected id back sanitized: this is the one place an
        // unvalidated model reaches a response body.
        throw new BridgeError(
            400,
            `unknown model "${sanitizeForLog(model, 64)}". This bridge routes ` +
                `ids starting with "claude" to the Claude Code CLI and ` +
                `ids starting with "codex" or "gpt-" (any GPT model id, ` +
                `for example "gpt-6.2-sol") ` +
                `to the Codex CLI. Set a Default Model on the provider in Chatterbox.`,
        );
    }

    if (!Array.isArray(payload.messages) || payload.messages.length === 0) {
        throw new BridgeError(400, "`messages` must be a non-empty array");
    }

    const pictures = collectPictures(payload.messages);
    const prompt = buildPrompt(payload.messages);
    if (!prompt.trim()) {
        throw new BridgeError(400, "`messages` contained no usable content");
    }

    // `temperature` and `max_tokens` arrive from Riffado and are dropped:
    // neither CLI exposes them. Worth stating rather than pretending --
    // replies come out at the agent's own defaults.
    const learn = parseLearnRequest(payload, LEARN_MCP_URL);

    // A caller that gives up (its own timeout) takes its CLI with it.
    const abandon = new AbortController();
    res.on("close", () => {
        if (!res.writableFinished) abandon.abort();
    });

    const startedAt = Date.now();
    const request = { messages: payload.messages, prompt, learn, pictures };
    const { content, usage } = await withSlot(
        () => RUNNERS[backend](model, request, abandon.signal),
        abandon.signal,
    );
    const elapsedMs = Date.now() - startedAt;

    // `model` came off the request body. `resolveBackend` already
    // rejected anything outside MODEL_ID_PATTERN, but the sanitizer stays
    // on the path to the log sink so the guarantee is visible here rather
    // than three calls away -- a newline would otherwise let a caller
    // forge log lines.
    console.log(
        `[agent-bridge] ${backend} model=${sanitizeForLog(model)} ` +
            `prompt_bytes=${Buffer.byteLength(prompt)} ` +
            `reply_bytes=${Buffer.byteLength(content)} ms=${elapsedMs}` +
            (learn.mcp ? ` tools=${learn.mcp.tools.length}` : "") +
            (learn.schema ? " schema=1" : "") +
            (pictures.length > 0 ? ` pictures=${pictures.length}` : ""),
    );

    sendJson(res, 200, chatCompletion(model, content, randomUUID(), Date.now(), usage));
}

const server = createServer(async (req, res) => {
    try {
        const url = new URL(req.url, "http://localhost");

        // Unauthenticated on purpose: it is the compose healthcheck, and
        // it reveals nothing beyond liveness. `images` tells Chatterbox that
        // this build passes pictures on; older ones dropped them silently.
        if (req.method === "GET" && url.pathname === "/health") {
            sendJson(res, 200, {
                ok: true,
                active,
                queued: waiting.length,
                images: true,
            });
            return;
        }

        if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
            throw new BridgeError(
                404,
                `no route for ${req.method} ${url.pathname}`,
            );
        }

        if (!authorized(req)) {
            throw new BridgeError(401, "missing or invalid bearer token");
        }

        await handleChatCompletions(req, res);
    } catch (err) {
        const status = err instanceof BridgeError ? err.status : 500;
        const message =
            err instanceof BridgeError ? err.message : "internal bridge error";
        if (err instanceof BridgeError && err.report) {
            console.error(`[agent-bridge] ${message}`);
        } else if (status >= 500) {
            console.error("[agent-bridge]", err);
        }
        if (!res.headersSent) {
            sendError(
                res,
                status,
                message,
                err instanceof BridgeError ? err.retryAfter : null,
            );
        } else res.end();
    }
});

removeStaleDirs();
server.listen(PORT, "0.0.0.0", () => {
    console.log(
        `[agent-bridge] listening on :${PORT} ` +
            `(max_concurrency=${MAX_CONCURRENCY}, ` +
            `timeout_ms=${TIMEOUT_MS}, workdir=${WORKDIR})`,
    );
});

for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
        server.close(() => process.exit(0));
        // `docker compose stop` kills after ten seconds; pictures must not
        // stay behind.
        setTimeout(() => {
            for (const dir of requestDirs) {
                rmSync(dir, { recursive: true, force: true });
            }
            process.exit(0);
        }, SHUTDOWN_GRACE_MS).unref();
    });
}
