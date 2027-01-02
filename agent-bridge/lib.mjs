/**
 * Pure request/response logic for the agent-bridge sidecar.
 *
 * Split from `server.mjs` so it can be imported and tested without
 * binding a port, spawning a CLI, or needing a subscription. Nothing here
 * touches I/O.
 */

import { randomUUID } from "node:crypto";

export class BridgeError extends Error {
    constructor(status, message, { retryAfter = null, report = false } = {}) {
        super(message);
        this.name = "BridgeError";
        this.status = status;
        this.retryAfter = retryAfter;
        this.report = report;
    }
}

/** Split a space-separated env var into argv entries. */
export function splitArgs(value) {
    return (value || "").trim().split(/\s+/).filter(Boolean);
}

/**
 * Model ids reach two places that care about their shape: the CLI's argv,
 * and the request log. Anything outside this set is rejected before
 * either -- a real model id has never needed whitespace, a control
 * character, or a shell metacharacter, and allowing one would let a
 * caller forge log lines (CodeQL: js/log-injection) or pad argv.
 */
const MODEL_ID_PATTERN = /^[A-Za-z0-9._:+/-]{1,128}$/;
const CODEX_MODELS = {
    "gpt-5.6-luna": { input: 0.2, cachedInput: 0.02, cacheWriteInput: 0.25, output: 1.2 },
    "gpt-5.6-terra": { input: 2, cachedInput: 0.2, cacheWriteInput: 2.5, output: 12 },
    "gpt-5.6-sol": { input: 4, cachedInput: 0.4, cacheWriteInput: 5, output: 20 },
    "gpt-6-luna": { input: 0.1, cachedInput: 0.01, cacheWriteInput: 0.125, output: 0.5 },
    "gpt-6-sol": { input: 2, cachedInput: 0.2, cacheWriteInput: 2.5, output: 10 },
    "gpt-6-astra": { input: 10, cachedInput: 1, cacheWriteInput: 12.5, output: 50 },
    "gpt-6.1-sol": { input: 2, cachedInput: 0.1, cacheWriteInput: 2.5, output: 10 },
    "gpt-6.2-sol": { input: 2, cachedInput: 0.1, cacheWriteInput: 2.5, output: 10 },
    "gpt-6.2-astra": { input: 8, cachedInput: 0.4, cacheWriteInput: 10, output: 40 },
};

/**
 * Strip anything that could break out of a single log line.
 *
 * Redundant with `MODEL_ID_PATTERN` for values that reached here through
 * `resolveBackend`, and deliberately so: it is the sanitizer on the path
 * from request body to log sink, and it keeps that guarantee local to
 * the log statement rather than resting on a validation three calls
 * away.
 */
export function sanitizeForLog(value, maxLength = 128) {
    return (
        String(value)
            // CR and LF are spelled out rather than folded into the
            // range below because they are the whole point -- they are
            // what ends a log line -- and because a character-class
            // range is opaque to static analysis (CodeQL alert 15 on
            // PR #12 kept firing until these were explicit).
            .replace(/\n/g, "")
            .replace(/\r/g, "")
            // Remaining C0 controls, DEL, and the C1 range. Written as
            // escapes so the intent survives a copy/paste that would
            // otherwise embed raw control bytes.
            .replace(/[\u0000-\u001F\u007F-\u009F]/g, "")
            .slice(0, maxLength)
    );
}

/** The ids in a comma-separated setting. */
export function parseModelIds(value) {
    return (value || "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
}

/**
 * One sidecar serves both CLIs, so the `model` field is what picks the
 * backend. Returns "claude", "codex", or null.
 *
 * Valid ids starting with `claude` route to Claude Code. Valid ids
 * starting with `codex` or `gpt-` route to Codex, and so does an id the
 * operator named as a model of their own server. Any other id is a hard
 * error upstream.
 */
export function resolveBackend(model, privateModels = []) {
    if (typeof model !== "string") return null;
    const id = model.trim();
    if (!MODEL_ID_PATTERN.test(id)) return null;
    if (privateModels.includes(id)) return "codex";
    if (id.startsWith("claude")) return "claude";
    if (id.startsWith("codex") || id.startsWith("gpt-")) return "codex";
    return null;
}

/** Most pictures one request may carry. */
const MAX_PICTURES = 20;

/**
 * Each type by its first bytes and its end: both CLIs replace a damaged
 * picture with a note to the model and report success, so a cut-off file has
 * to be caught here.
 */
const PICTURE_TYPES = {
    "image/jpeg": {
        extension: "jpg",
        matches: (bytes) =>
            bytes.subarray(0, 3).toString("hex") === "ffd8ff" &&
            bytes.subarray(-64).includes(Buffer.from("ffd9", "hex")),
    },
    "image/png": {
        extension: "png",
        matches: (bytes) =>
            bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" &&
            bytes.subarray(-64).includes("IEND"),
    },
    "image/webp": {
        extension: "webp",
        matches: (bytes) =>
            bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
            bytes.subarray(8, 12).toString("latin1") === "WEBP" &&
            bytes.readUInt32LE(4) + 8 <= bytes.length,
    },
};

/** Names the pictures in the order they come, as Codex labels them itself. */
function pictureLabels() {
    let number = 0;
    return () => {
        number += 1;
        return `[Image #${number}]`;
    };
}

function decodePicture(url) {
    // Never an address: fetching one would make the bridge a way to reach
    // whatever its network can.
    const header =
        typeof url === "string"
            ? /^data:([a-z]+\/[a-z]+);base64,/.exec(url.slice(0, 64))
            : null;
    const mediaType = header?.[1];
    const type =
        mediaType && Object.hasOwn(PICTURE_TYPES, mediaType)
            ? PICTURE_TYPES[mediaType]
            : null;
    if (!type) {
        throw new BridgeError(
            400,
            "`image_url.url` must be a data: URL with a JPEG, PNG or WebP picture in base64",
        );
    }
    const bytes = Buffer.from(url.slice(header[0].length), "base64");
    if (!type.matches(bytes)) {
        throw new BridgeError(400, `a picture is not valid ${mediaType}`);
    }
    return { mediaType, extension: type.extension, bytes };
}

/**
 * The pictures of the user's messages, in the order `buildPrompt` numbers
 * them. What cannot be passed on is a 400: answering as if it had been seen
 * would make the model's reply a guess.
 */
export function collectPictures(messages) {
    const pictures = [];
    for (const message of messages) {
        if (!Array.isArray(message?.content)) continue;
        for (const part of message.content) {
            if (!String(part?.type).includes("image")) continue;
            if (part.type !== "image_url") {
                throw new BridgeError(
                    400,
                    "a picture must be an `image_url` part",
                );
            }
            if (message.role !== "user") {
                throw new BridgeError(
                    400,
                    "only a user message can carry pictures",
                );
            }
            if (pictures.length === MAX_PICTURES) {
                throw new BridgeError(
                    400,
                    `a request can carry at most ${MAX_PICTURES} pictures`,
                );
            }
            pictures.push(decodePicture(part.image_url?.url));
        }
    }
    return pictures;
}

/**
 * Claude's stdin for a prompt with pictures: one `stream-json` user message
 * (print mode has no flag that attaches a file), each picture right where the
 * request has it. Behind the whole text, a small model mixed up which caption
 * belongs to which picture.
 */
export function claudePictureInput(messages, pictures) {
    const boundary = randomUUID();
    const texts = buildPrompt(messages, () => boundary).split(boundary);
    const content = texts.flatMap((text, index) => [
        ...(text.trim() ? [{ type: "text", text: text.trim() }] : []),
        ...pictures.slice(index, index + 1).map(({ mediaType, bytes }) => ({
            type: "image",
            source: {
                type: "base64",
                media_type: mediaType,
                data: bytes.toString("base64"),
            },
        })),
    ]);
    return `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`;
}

/**
 * OpenAI message content is a string or an array of typed parts. A picture
 * becomes what `placePicture` returns.
 */
export function contentToText(content, placePicture = () => "") {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .map((part) => {
            if (typeof part === "string") return part;
            if (part?.type === "image_url") return placePicture();
            return typeof part?.text === "string" ? part.text : "";
        })
        .filter(Boolean)
        .join("\n");
}

/**
 * Flatten `messages` into the single prompt a CLI turn accepts.
 *
 * System content is prepended as plain text. What the CLIs run on is split
 * first (`splitSystem`); this whole form is what error text is cleaned of.
 *
 * A lone user message is emitted verbatim: a "user:" label would put a
 * token in front of the text that the prompt never asked for.
 *
 * A picture leaves the text `placePicture` returns, by default Codex's own
 * label for the attached file.
 */
export function buildPrompt(messages, placePicture = pictureLabels()) {
    if (!Array.isArray(messages)) return "";

    const system = messages
        .filter((m) => m?.role === "system")
        .map((m) => contentToText(m.content))
        .filter(Boolean)
        .join("\n\n");

    const rest = messages.filter((m) => m?.role && m.role !== "system");

    const body =
        rest.length === 1 && rest[0].role === "user"
            ? contentToText(rest[0].content, placePicture)
            : rest
                  .map((m) => `${m.role}: ${contentToText(m.content, placePicture)}`)
                  .filter((line) => !line.endsWith(": "))
                  .join("\n\n");

    if (!body) return system;
    return system ? `${system}\n\n${body}` : body;
}

/**
 * The system text apart from the messages, for the CLIs to take in place of
 * their own coding-agent prompt. Without a system message, or with nothing
 * else, `system` is empty and the messages stay as they are.
 */
export function splitSystem(messages) {
    const isSystem = (m) => m?.role === "system";
    const system = buildPrompt(messages.filter(isSystem));
    const rest = messages.filter((m) => !isSystem(m));
    return system.trim() && buildPrompt(rest).trim()
        ? { system, messages: rest }
        : { system: "", messages };
}

function isJson(value) {
    try {
        JSON.parse(value);
        return true;
    } catch {
        return false;
    }
}

/**
 * Pull a JSON payload out of an agent's reply.
 *
 * Both CLIs front a coding agent, not a completions endpoint, so a reply
 * sometimes arrives wrapped in prose ("Here's the result:") or a fenced
 * block, which a caller that parses the whole reply as JSON cannot read.
 *
 * Strictly a narrowing step. Anything not recognisably JSON comes back
 * untouched, which is what keeps callers that want plain text working.
 */
export function extractJson(text) {
    if (typeof text !== "string") return text;
    const trimmed = text.trim();
    if (!trimmed) return text;

    // Already bare JSON.
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) return trimmed;

    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (fenced && isJson(fenced[1].trim())) return fenced[1].trim();

    // Prose around a bare object, no fence.
    const first = trimmed.indexOf("{");
    const last = trimmed.lastIndexOf("}");
    if (first !== -1 && last > first) {
        const candidate = trimmed.slice(first, last + 1);
        if (isJson(candidate)) return candidate;
    }

    return text;
}

/**
 * Claude Code flags that leave the agent with text in and text out, and
 * nothing on disk afterwards.
 *
 * The prompt may quote text from anyone, so it is untrusted: a sentence in
 * it can be an instruction. With tools available, that instruction could
 * have the agent read the credentials volume and write what it found into
 * the reply, which the requesting user then reads. The bridge turns a
 * prompt into text and needs no tool for it.
 *
 * Verified against Claude Code 2.1.270 and 2.1.281 -- see the README.
 */
const CLAUDE_LOCKDOWN_ARGS = [
    // `--tools` covers built-in tools only: an MCP server in the volume's
    // user config was still offered to the model with it set. With no
    // `--mcp-config` next to it, this loads no MCP server at all; with
    // one, only that one (the request's `mcp`).
    "--strict-mcp-config",
    // No user, project or local settings file: a user `advisorModel`
    // keeps a server-side advisor that forwards the whole conversation to
    // another model, and neither `--disallowedTools` nor `--settings`
    // removes it. OAuth still works without them.
    "--setting-sources",
    "",
    // Otherwise every request leaves its full prompt under `projects/`,
    // in the credentials volume, out of reach of the calling
    // application's retention rules.
    "--no-session-persistence",
    // Auto-memory keeps a MEMORY.md per working directory and loads it
    // into every session. Every request runs in the same /work, so that
    // file would carry one user's text into another user's completion.
    // claude.ai connectors are the subscription account's own MCP
    // servers (Drive, Gmail, ...), fetched from the account
    // rather than a config file; this is the setting documented to keep
    // them from loading.
    "--settings",
    JSON.stringify({ autoMemoryEnabled: false, disableClaudeAiConnectors: true }),
];

/**
 * Codex flags with the same aim as CLAUDE_LOCKDOWN_ARGS.
 *
 * Codex has no single "no tools" switch, so each tool that can reach
 * outside the prompt is turned off by its feature flag. `--disable`
 * rejects a name the installed version does not know, which is on
 * purpose: a renamed feature fails the request loudly instead of quietly
 * handing the shell back. `-c features.<name>=false` would accept the
 * unknown name and do nothing.
 *
 * Verified against Codex 0.153.3 and 0.155.1 -- see the README.
 */
const CODEX_LOCKDOWN_ARGS = [
    // No rollout under `sessions/`, no thread history. Without it every
    // request leaves its prompt in the credentials volume.
    "--ephemeral",
    // Skip `$CODEX_HOME/config.toml`, so nothing in the volume can add an
    // MCP server or turn a feature below back on. Auth still comes from
    // CODEX_HOME. `-c mcp_servers={}` does not do this: the override is
    // merged into the table rather than replacing it.
    "--ignore-user-config",
    // Shell commands. `--sandbox read-only` still lets them read any
    // file, credentials included.
    "--disable",
    "shell_tool",
    // Reads a local file into the conversation.
    "--disable",
    "view_image",
    // The ChatGPT account's connectors, and plugins that bring their own
    // tools and MCP servers.
    "--disable",
    "apps",
    "--disable",
    "plugins",
    // Sub-agents, browser and desktop control, image generation: nothing
    // a text reply needs, and each one reaches further than the prompt.
    "--disable",
    "multi_agent",
    "--disable",
    "browser_use",
    "--disable",
    "computer_use",
    "--disable",
    "image_generation",
    // State that outlives the request: cross-session memories and goals.
    "--disable",
    "memories",
    "--disable",
    "goals",
    // A search query is a way out for anything the model has read.
    "-c",
    'web_search="disabled"',
    // `~/.codex/history.jsonl`. `exec` did not write it in testing; this
    // keeps that true if it ever starts to.
    "-c",
    'history.persistence="none"',
];

/**
 * Leaves out what Codex adds to every request about its sandbox, working
 * directory, collaboration modes and skills: none of it applies to a prompt
 * that only asks for text. The bundled skills go altogether: a text that
 * says `$openai-docs` would pull that skill's instructions in.
 */
const CODEX_LEAN_ARGS = [
    "include_permissions_instructions",
    "include_environment_context",
    "include_collaboration_mode_instructions",
    "skills.include_instructions",
    "skills.bundled.enabled",
].flatMap((key) => ["-c", `${key}=false`]);

/** The MCP server name the request's tools are offered under. */
const MCP_SERVER = "tools";

/**
 * The listed ids that would look like a hosted model. They are refused: with
 * the setting lost, such a request would go to the vendor unnoticed.
 */
export function hostedLookingIds(privateModels) {
    return privateModels.filter((id) => resolveBackend(id) !== null);
}

/** The child's environment with the adapter's address kept off any proxy. */
export function withoutLoopbackProxy(env) {
    const hosts = [env.NO_PROXY || env.no_proxy, "127.0.0.1"]
        .filter(Boolean)
        .join(",");
    return { NO_PROXY: hosts, no_proxy: hosts };
}

/** How Codex names that server's tools as a group. */
export const CODEX_TOOL_NAMESPACE = `mcp__${MCP_SERVER}`;

/** Codex flags that send a run to the operator's own model server. */
export function privateProviderArgs(baseUrl, contextTokens) {
    return [
        'model_provider="private"',
        `model_providers.private={name="Private",base_url=${JSON.stringify(baseUrl)},wire_api="responses",supports_websockets=false,request_max_retries=0,stream_max_retries=0}`,
        `model_context_window=${contextTokens}`,
    ].flatMap((value) => ["-c", value]);
}

/**
 * Said again after the input: a small model that read the instruction only
 * before a long text answered without calling a tool.
 */
export const TOOL_REMINDER =
    "END OF INPUT. Do not answer yet: first make the tool calls the instructions ask for, several at a time. Never make up an id or another value a tool should give you.";

/**
 * The environment variable a request's MCP token reaches the CLI through:
 * never argv, never a file (both CLIs expand it themselves).
 */
export const MCP_TOKEN_ENV = "BRIDGE_MCP_TOKEN";

/**
 * Names the `mcp` field and `BRIDGE_MCP_URL` had before. Still accepted, so
 * that a caller and a bridge can be upgraded in either order.
 */
export const LEGACY_MCP_FIELD = "riffado_mcp";
export const LEGACY_MCP_URL_ENV = "BRIDGE_LEARN_MCP_URL";

const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9._~+/-]+=*$/;
const MAX_TOKEN_CHARS = 4096;
const MAX_TOOLS = 16;
const MAX_SCHEMA_BYTES = 64 * 1024;

/**
 * What a request asks beyond a plain completion:
 * - `response_format: {type: "json_schema", json_schema: {schema}}`: the
 *   answer's JSON Schema;
 * - `mcp: {token, tools}`: let the model call these tools of the one MCP
 *   server the operator allows, with this token. The server's URL is this
 *   bridge's own setting (`mcpUrl`, from `BRIDGE_MCP_URL`), never the
 *   request's, so a request cannot point the CLI anywhere else.
 */
export function parseExtensions(payload, mcpUrl) {
    let schema = null;
    const format = payload?.response_format;
    if (format?.type === "json_schema") {
        const candidate = format.json_schema?.schema;
        if (
            !candidate ||
            typeof candidate !== "object" ||
            Array.isArray(candidate) ||
            Buffer.byteLength(JSON.stringify(candidate)) > MAX_SCHEMA_BYTES
        ) {
            throw new BridgeError(
                400,
                "`response_format.json_schema.schema` must be a JSON Schema object",
            );
        }
        // Claude's validator knows JSON Schema draft-07 only and refuses a
        // schema declaring another (`"$schema": ".../2020-12/schema"`);
        // the declaration adds nothing either CLI uses.
        const { $schema: _declared, ...rest } = candidate;
        schema = rest;
    }
    let mcp = null;
    const extension = payload?.mcp ?? payload?.[LEGACY_MCP_FIELD];
    if (extension !== undefined) {
        if (!mcpUrl) {
            throw new BridgeError(
                400,
                "this bridge has no BRIDGE_MCP_URL, so it cannot offer tools",
            );
        }
        const token = extension?.token;
        const tools = extension?.tools;
        if (
            typeof token !== "string" ||
            token.length > MAX_TOKEN_CHARS ||
            !TOKEN_PATTERN.test(token)
        ) {
            throw new BridgeError(400, "`mcp.token` is not a bearer token");
        }
        if (
            !Array.isArray(tools) ||
            tools.length === 0 ||
            tools.length > MAX_TOOLS ||
            !tools.every(
                (name) => typeof name === "string" && TOOL_NAME_PATTERN.test(name),
            )
        ) {
            throw new BridgeError(
                400,
                "`mcp.tools` must name 1-16 tools",
            );
        }
        mcp = { url: mcpUrl, token, tools: [...new Set(tools)] };
    }
    return { schema, mcp };
}

/**
 * The schema as Codex gets it: without `pattern`, on which its constrained
 * decoding stalls until the request times out (Codex 0.159, a 4.5 kB
 * schema whose times carry a regex: 13 s without it, no answer in 5 min
 * with it). The caller validates the answer against the full schema.
 */
export function schemaForCodex(schema) {
    if (Array.isArray(schema)) return schema.map(schemaForCodex);
    if (!schema || typeof schema !== "object") return schema;
    return Object.fromEntries(
        Object.entries(schema)
            .filter(([key]) => key !== "pattern")
            .map(([key, value]) => [key, schemaForCodex(value)]),
    );
}

/**
 * Claude's `--mcp-config`: the one HTTP server, whose bearer token
 * the CLI expands from its own environment, so the file holds no secret.
 */
export function claudeMcpConfig(url) {
    return JSON.stringify({
        mcpServers: {
            [MCP_SERVER]: {
                type: "http",
                url,
                headers: { Authorization: `Bearer \${${MCP_TOKEN_ENV}}` },
            },
        },
    });
}

/** Replace every secret in `text`, for anything a log or error could show. */
export function redact(text, secrets) {
    let out = String(text);
    for (const secret of secrets) {
        if (secret) out = out.split(secret).join("[redacted]");
    }
    return out;
}

/**
 * Build the argv for a backend. The prompt is NOT included: it goes in on
 * stdin, because Linux caps a single argv element at MAX_ARG_STRLEN
 * (128 KiB) and rejects anything longer with E2BIG, so a long prompt
 * would fail to spawn at all. It also keeps the prompt out of `ps` output.
 *
 * Both backends run without tools and without session persistence (see
 * CLAUDE_LOCKDOWN_ARGS and CODEX_LOCKDOWN_ARGS). `extraArgs` come after
 * those flags, so an operator can still override them -- and should not.
 */
/**
 * @param {string} backend
 * @param {string} model
 * @param {string[]} [extraArgs]
 * @param {string} [codexOutPath]
 * @param {{
 *   mcp?: { tools: string[]; configPath?: string; url?: string } | null;
 *   schema?: { json?: string; path?: string } | null;
 *   pictures?: string[];
 *   systemPath?: string;
 * }} [options] The request's tools and answer schema (see `parseExtensions`), and
 *   the files of the attached pictures. Claude gets those on stdin instead
 *   (`claudePictureInput`), so only their presence matters to it. `systemPath`
 *   is a file whose text replaces the CLI's own system prompt.
 */
export function buildArgs(
    backend,
    model,
    extraArgs = [],
    codexOutPath = "",
    { mcp = null, schema = null, pictures = [], systemPath = "" } = {},
) {
    // A bare backend id -- "claude", "codex" -- means "whatever this
    // account would pick", and omits --model entirely. That is not a
    // nicety: vendor slugs are gated by plan, and `gpt-5-codex` is
    // refused outright on a ChatGPT subscription ("not supported when
    // using Codex with a ChatGPT account"), which is how this surfaced on
    // the first real deployment. Omitting the flag lets the CLI resolve
    // whatever the plan actually grants.
    const modelArgs = model === backend ? [] : ["--model", model];

    if (backend === "claude") {
        // `--print`, never `--bare`: --bare disables OAuth and demands
        // ANTHROPIC_API_KEY, which is the one thing this bridge exists to
        // avoid.
        // Empties the built-in tool set, or narrows it to the request's MCP
        // tools by exact name. `--allowedTools` only pre-approves (print
        // mode refuses what is not); `--tools` is what removes the rest.
        // Both are variadic, so what follows them must be a flag.
        const names = mcp
            ? mcp.tools.map((tool) => `mcp__${MCP_SERVER}__${tool}`)
            : [];
        const toolArgs = mcp
            ? [
                  "--tools",
                  ...names,
                  "--allowedTools",
                  ...names,
                  "--mcp-config",
                  String(mcp.configPath),
              ]
            : ["--tools", ""];
        return [
            "--print",
            // Pictures go in as `stream-json`, which the CLI accepts only
            // with the same output and `--verbose`.
            ...(pictures.length > 0
                ? [
                      "--input-format",
                      "stream-json",
                      "--output-format",
                      "stream-json",
                      "--verbose",
                  ]
                : ["--output-format", "json"]),
            ...toolArgs,
            ...CLAUDE_LOCKDOWN_ARGS,
            ...(systemPath ? ["--system-prompt-file", systemPath] : []),
            ...(schema?.json ? ["--json-schema", schema.json] : []),
            ...modelArgs,
            ...extraArgs,
        ];
    }
    if (backend === "codex") {
        // Keep the final answer in a file and read usage from JSONL events.
        //
        // `--sandbox read-only` stays even with the shell gone: Codex
        // still offers `apply_patch`, which no flag in these versions
        // removes, and the sandbox is what refuses its writes.
        return [
            "exec",
            "--json",
            "--skip-git-repo-check",
            "--sandbox",
            "read-only",
            ...CODEX_LOCKDOWN_ARGS,
            ...CODEX_LEAN_ARGS,
            ...(systemPath
                ? [
                      "-c",
                      `model_instructions_file=${JSON.stringify(systemPath)}`,
                  ]
                : []),
            // `--image` is variadic, so each has its own and a flag follows.
            // `view_image` above stays off: the model cannot open a file.
            ...pictures.flatMap((path) => ["--image", path]),
            // The request's tools: one server, its token from the environment.
            // `--ignore-user-config` above keeps any other server out.
            ...(mcp
                ? [
                      "-c",
                      `mcp_servers.${MCP_SERVER}.url=${JSON.stringify(String(mcp.url))}`,
                      "-c",
                      `mcp_servers.${MCP_SERVER}.bearer_token_env_var="${MCP_TOKEN_ENV}"`,
                      "-c",
                      `mcp_servers.${MCP_SERVER}.enabled_tools=${JSON.stringify(mcp.tools)}`,
                  ]
                : []),
            ...(schema?.path ? ["--output-schema", schema.path] : []),
            "--output-last-message",
            codexOutPath,
            ...modelArgs,
            ...extraArgs,
            "-",
        ];
    }
    throw new BridgeError(400, `unknown backend "${backend}"`);
}

const MIN_QUOTED_PROMPT_LINE = 12;

/**
 * Build the operator-facing tail of a failed CLI's stderr.
 *
 * Codex echoes the prompt to stderr before failing, so a naive tail puts
 * the user's text into the HTTP error body and from there into the
 * caller's logs. Observed on the first real deployment: a 502 for an
 * unsupported model led with the last line of the prompt.
 *
 * Any line appearing verbatim in the prompt is dropped, and so is any line
 * that quotes a prompt line of MIN_QUOTED_PROMPT_LINE characters or more.
 * Shorter prompt lines are not looked for inside a diagnostic: a prompt
 * can carry lines such as `{` and `}`, which would drop every JSON
 * error. Diagnostics the CLI generates itself -- warnings, API errors --
 * are not substrings of the prompt, so they survive, which is what makes
 * the error useful.
 */
export function diagnosticTail(stderr, prompt = "", maxLines = 5, maxChars = 600) {
    const promptLines = String(prompt)
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length >= MIN_QUOTED_PROMPT_LINE);
    return String(stderr)
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .filter(
            (line) =>
                !prompt.includes(line) &&
                !promptLines.some((promptLine) => line.includes(promptLine)),
        )
        .slice(-maxLines)
        .join("; ")
        .slice(0, maxChars);
}

/** Redact and bound a diagnostic after removing anything echoed from the prompt. */
export function protectedDiagnostic(
    text,
    prompt = "",
    secrets = [],
    maxLines = 5,
    maxChars = 600,
) {
    return redact(
        diagnosticTail(text, prompt, maxLines, Number.MAX_SAFE_INTEGER),
        secrets,
    ).slice(0, maxChars);
}

function objectValue(value) {
    return value && typeof value === "object" && !Array.isArray(value)
        ? value
        : null;
}

function parseJsonDiagnostic(value) {
    if (typeof value !== "string") return null;
    const candidate = value.trim().replace(/^ERROR:\s*/i, "");
    if (!candidate.startsWith("{") && !candidate.startsWith("[")) return null;
    try {
        return JSON.parse(candidate);
    } catch {
        return null;
    }
}

function numericStatus(value) {
    const parsed =
        typeof value === "number"
            ? value
            : typeof value === "string" && /^\d{3}$/.test(value.trim())
              ? Number(value)
              : null;
    return Number.isInteger(parsed) && parsed >= 100 && parsed <= 599
        ? parsed
        : null;
}

function statusFromMessage(message) {
    if (typeof message !== "string") return null;
    const match = message.match(
        /(?:unexpected\s+status|api\s+error|http(?:\s+status)?|status(?:\s+code)?)[\s:=()]*([1-5]\d{2})\b/i,
    );
    return match ? numericStatus(match[1]) : null;
}

function retryAfterValue(value) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        return String(Math.ceil(value));
    }
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        return String(Math.ceil(Number(trimmed)));
    }
    const normalizedDate = trimmed.replace(/\b(\d{1,2})(?:st|nd|rd|th)\b/gi, "$1");
    if (
        !/[\r\n]/.test(normalizedDate) &&
        Number.isFinite(Date.parse(normalizedDate))
    ) {
        return new Date(normalizedDate).toUTCString();
    }
    return null;
}

function retryAfterFromMessage(message) {
    if (typeof message !== "string") return null;
    const duration = message.match(
        /(?:retry\s+after|try\s+again\s+in)\s*:?[\s]*(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m)?\b/i,
    );
    if (duration) {
        const amount = Number(duration[1]);
        const unit = (duration[2] || "seconds").toLowerCase();
        if (unit.startsWith("m") && unit !== "ms" && !unit.startsWith("milli")) {
            return String(Math.ceil(amount * 60));
        }
        if (unit === "ms" || unit.startsWith("milli")) {
            return String(Math.ceil(amount / 1000));
        }
        return String(Math.ceil(amount));
    }
    const at = message.match(/try\s+again\s+at\s+([^\n]+?)(?:\.(?:\s|$)|$)/i);
    return at ? retryAfterValue(at[1]) : null;
}

function errorParts(value, depth = 0) {
    if (depth > 4) return { message: "", status: null, retryAfter: null };
    if (typeof value === "string") {
        const parsed = parseJsonDiagnostic(value);
        if (parsed !== null) return errorParts(parsed, depth + 1);
        // Claude Code reports "API Error: 400 {...}": a status, then the
        // upstream body.
        const brace = value.indexOf("{");
        const embedded =
            brace > 0 ? parseJsonDiagnostic(value.slice(brace)) : null;
        if (embedded !== null) {
            const inner = errorParts(embedded, depth + 1);
            return {
                message: inner.message || value.trim(),
                status: inner.status ?? statusFromMessage(value),
                retryAfter: inner.retryAfter ?? retryAfterFromMessage(value),
            };
        }
        return {
            message: value.trim(),
            status: statusFromMessage(value),
            retryAfter: retryAfterFromMessage(value),
        };
    }

    const object = objectValue(value);
    if (!object) return { message: "", status: null, retryAfter: null };

    const nested = object.error !== undefined
        ? errorParts(object.error, depth + 1)
        : { message: "", status: null, retryAfter: null };
    const messageParts =
        typeof object.message === "string"
            ? errorParts(object.message, depth + 1)
            : typeof object.result === "string"
              ? errorParts(object.result, depth + 1)
              : { message: "", status: null, retryAfter: null };
    const headers = objectValue(object.headers);
    const explicitRetryAfter =
        retryAfterValue(object.retry_after) ??
        retryAfterValue(object.retryAfter) ??
        retryAfterValue(headers?.["retry-after"]) ??
        retryAfterValue(headers?.["Retry-After"]);

    return {
        message: nested.message || messageParts.message,
        status:
            numericStatus(object.status) ??
            numericStatus(object.statusCode) ??
            numericStatus(object.api_error_status) ??
            nested.status ??
            messageParts.status,
        retryAfter:
            explicitRetryAfter ?? nested.retryAfter ?? messageParts.retryAfter,
    };
}

function isRateLimitMessage(message) {
    return /(?:rate[ -]?limit|usage limit|too many requests|quota (?:reached|exceeded|exhausted))/i.test(
        message,
    );
}

/** Map a CLI's upstream failure to the status exposed by the bridge. */
export function cliErrorStatus(upstreamStatus, message = "") {
    if (upstreamStatus === 401 || upstreamStatus === 403) return upstreamStatus;
    if (upstreamStatus === 429 || isRateLimitMessage(message)) return 429;
    if (
        upstreamStatus === 400 ||
        upstreamStatus === 404 ||
        upstreamStatus === 422
    ) {
        return 400;
    }
    return 502;
}

/**
 * Extract a safe terminal error from Codex JSONL or a Claude JSON envelope.
 * Returns null when stdout contains no recognized error event.
 */
export function parseCliError(stdout, prompt = "", secrets = []) {
    const events = [];
    const whole = parseJsonDiagnostic(stdout);
    if (whole !== null) events.push(whole);
    if (events.length === 0) {
        for (const line of String(stdout).split("\n")) {
            const event = parseJsonDiagnostic(line);
            if (event !== null) events.push(event);
        }
    }

    const errors = [];
    const terminal = [];
    for (const event of events) {
        const object = objectValue(event);
        if (!object) continue;
        if (object.type === "turn.failed") {
            terminal.push(errorParts(object.error));
        } else if (object.type === "error") {
            errors.push(errorParts(object));
        } else if (object.is_error === true) {
            terminal.push(errorParts(object));
        }
    }

    const fallback = errors.at(-1);
    const selected = terminal.at(-1) ?? fallback;
    if (!selected) return null;
    const rawMessage = selected.message || fallback?.message || "";
    const message = protectedDiagnostic(rawMessage, prompt, secrets);
    const status = cliErrorStatus(
        selected.status ?? fallback?.status,
        message || rawMessage,
    );
    const retryAfter = selected.retryAfter ?? fallback?.retryAfter;
    return {
        message,
        status,
        ...(status === 429 && retryAfter ? { retryAfter } : {}),
    };
}

/**
 * Shape a successful reply as an OpenAI chat completion.
 * @param {string} model
 * @param {string} content
 * @param {string} id
 * @param {number} [createdMs]
 * @param {Record<string, number> | null} [usage]
 * @param {"stop" | "length"} [finishReason]
 */
export function chatCompletion(model, content, id, createdMs = Date.now(), usage = null, finishReason = "stop") {
    return {
        id: `chatcmpl-${id}`,
        object: "chat.completion",
        created: Math.floor(createdMs / 1000),
        model,
        choices: [
            {
                index: 0,
                message: {
                    role: "assistant",
                    content: finishReason === "length" ? content : extractJson(content),
                },
                finish_reason: finishReason,
            },
        ],
        ...(usage ? { usage } : {}),
    };
}

function nonnegativeNumber(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0
        ? value
        : null;
}

/**
 * The envelope as one JSON document, or the `result` line that ends
 * `stream-json` output.
 */
function claudeEnvelope(stdout) {
    try {
        const whole = JSON.parse(stdout);
        if (objectValue(whole)) return whole;
    } catch {
        // More than one line: `stream-json`.
    }
    for (const line of stdout.trim().split("\n").reverse()) {
        const event = parseJsonDiagnostic(line);
        if (event?.type === "result") return event;
    }
    return null;
}

function removedMedia(line) {
    if (!line.includes("media_removed")) return false;
    const event = parseJsonDiagnostic(line);
    return (
        event?.api_error === "media_removed" ||
        event?.message?.api_error === "media_removed"
    );
}

/**
 * Parse the envelope from the Claude CLI's JSON output. Asked for
 * a JSON Schema (`structured`), the answer is its `structured_output`.
 *
 * @param {string} stdout
 * @param {string} [bin]
 * @param {{structured?: boolean, prompt?: string, secrets?: string[]}} [options]
 */
export function parseClaudeEnvelope(
    stdout,
    bin = "claude",
    { structured = false, prompt = "", secrets = [] } = {},
) {
    // The vendor refused a picture and the CLI asked again without it.
    if (stdout.split("\n").some(removedMedia)) {
        throw new BridgeError(400, `${bin} could not use a picture`, {
            report: true,
        });
    }

    const envelope = claudeEnvelope(stdout);
    if (!envelope) {
        throw new BridgeError(
            502,
            `${bin} produced output that is not the expected JSON envelope`,
        );
    }

    if (envelope.is_error) {
        const extracted = parseCliError(stdout, prompt, secrets);
        throw new BridgeError(
            extracted?.status ?? 502,
            `${bin} reported an error${
                extracted?.message
                    ? `: ${extracted.message}`
                    : ` (subtype: ${redact(String(envelope.subtype ?? "unknown"), secrets)})`
            }`,
            {
                retryAfter: extracted?.retryAfter ?? null,
                report: true,
            },
        );
    }

    let content;
    if (
        structured &&
        envelope.structured_output &&
        typeof envelope.structured_output === "object"
    ) {
        content = JSON.stringify(envelope.structured_output);
    } else {
        const text = typeof envelope.result === "string" ? envelope.result : "";
        if (!text.trim()) {
            throw new BridgeError(502, `${bin} returned an empty result`);
        }
        content = text;
    }

    const cliUsage = envelope.usage;
    const input = nonnegativeNumber(cliUsage?.input_tokens);
    const output = nonnegativeNumber(cliUsage?.output_tokens);
    const cacheCreation = nonnegativeNumber(cliUsage?.cache_creation_input_tokens);
    const cacheRead = nonnegativeNumber(cliUsage?.cache_read_input_tokens);
    const promptTokens =
        input === null && cacheCreation === null && cacheRead === null
            ? null
            : (input ?? 0) + (cacheCreation ?? 0) + (cacheRead ?? 0);
    const reportedCost = nonnegativeNumber(envelope.total_cost_usd);
    const cost =
        reportedCost === 0 && (promptTokens ?? 0) + (output ?? 0) > 0
            ? null
            : reportedCost;
    const usage =
        promptTokens !== null || output !== null || cost !== null
            ? {
                  ...(promptTokens !== null ? { prompt_tokens: promptTokens } : {}),
                  ...(output !== null ? { completion_tokens: output } : {}),
                  ...(promptTokens !== null && output !== null
                      ? { total_tokens: promptTokens + output }
                      : {}),
                  ...(cost !== null ? { cost } : {}),
              }
            : null;
    return { content, usage };
}

/** Read the completed turn's usage and estimate its API-equivalent cost. */
export function parseCodexUsage(stdout, model) {
    let counts = null;
    for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        let event;
        try {
            event = JSON.parse(line);
        } catch {
            continue;
        }
        if (event.type === "turn.completed") counts = event.usage;
    }
    const input = nonnegativeNumber(counts?.input_tokens);
    const output = nonnegativeNumber(counts?.output_tokens);
    if (input === null || output === null) return null;
    const cached = nonnegativeNumber(counts?.cached_input_tokens);
    const cacheWrite = nonnegativeNumber(counts?.cache_write_input_tokens);
    const rates = Object.hasOwn(CODEX_MODELS, model)
        ? CODEX_MODELS[model]
        : null;
    const cost =
        rates &&
        cached !== null &&
        cacheWrite !== null &&
        cached + cacheWrite <= input
            ? ((input - cached - cacheWrite) * rates.input +
                  cached * rates.cachedInput +
                  cacheWrite * rates.cacheWriteInput +
                  output * rates.output) /
              1_000_000
            : null;
    return {
        prompt_tokens: input,
        completion_tokens: output,
        total_tokens: input + output,
        ...(cost !== null ? { cost } : {}),
    };
}
