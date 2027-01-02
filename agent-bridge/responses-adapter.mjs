/**
 * Lets Codex run a model on an OpenAI-compatible server that reads only the
 * plain form of the Responses API, such as vLLM.
 *
 * Codex offers MCP tools inside a `namespace` and sends the answer's JSON
 * Schema with every step. Such a server shows its model the namespace
 * instead of the tools in it, and holds every step to the schema, so the
 * model answers at once and makes up the ids it should have looked up. This
 * adapter passes the tools on as plain functions, puts the namespace back on
 * the calls, and asks for the schema only once the model is done with tools.
 *
 * It listens on loopback, for one `codex exec`, under a path only that
 * process is given. It never runs a tool: Codex stays the MCP client.
 */

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_STEPS = 40;
/** Tool syntax the server's parser missed and returned as text. */
const LEAKED_MARKER = /<\|(?:tool_call|channel)\|?>|<(?:tool_call|channel)\|>/;
/** Errors the bridge tells its caller apart. */
const PASSED_ON_STATUSES = new Set([401, 403, 429]);
const OUTPUT_TYPES = new Set(["function_call", "message", "reasoning"]);

/** What the model or its server did wrong. Never quotes the prompt or the reply. */
export class AdapterError extends Error {
    constructor(message, status = 502) {
        super(message);
        this.status = status;
    }
}

/** The functions of `namespace` the request may use; anything else Codex offers is left out. */
function flatTools(tools, namespace, allowed) {
    const flat = (tools ?? [])
        .filter((tool) => tool.type === "namespace" && tool.name === namespace)
        .flatMap((tool) => tool.tools)
        .filter((tool) => tool.type === "function" && allowed.has(tool.name));
    if (flat.length !== allowed.size) {
        throw new AdapterError("Codex did not offer the requested tools");
    }
    return flat;
}

function flatHistory(input) {
    return input.map((item) => {
        if (item.type !== "function_call") return item;
        const { namespace: _, ...flat } = item;
        return flat;
    });
}

function outputText(output) {
    return output
        .filter((item) => item?.type === "message")
        .flatMap((item) => item.content ?? [])
        .map((part) => part?.text ?? "")
        .join("");
}

function messageText(output) {
    const text = outputText(output);
    if (LEAKED_MARKER.test(text)) {
        throw new AdapterError("the model returned an unfinished tool call");
    }
    return text;
}

function cutoffReply(output, usage) {
    const text = outputText(output);
    const marker = text.search(LEAKED_MARKER);
    const { input_tokens, output_tokens, total_tokens } = usage ?? {};
    const hasInput = Number.isFinite(input_tokens) && input_tokens >= 0;
    const hasOutput = Number.isFinite(output_tokens) && output_tokens >= 0;
    const total = hasInput && hasOutput ? input_tokens + output_tokens : total_tokens;
    const hasTotal = Number.isFinite(total) && total >= 0;
    return {
        content: marker === -1 ? text : text.slice(0, marker),
        usage: hasInput || hasOutput || hasTotal
            ? {
                  ...(hasInput ? { prompt_tokens: input_tokens } : {}),
                  ...(hasOutput ? { completion_tokens: output_tokens } : {}),
                  ...(hasTotal ? { total_tokens: total } : {}),
              }
            : undefined,
        finishReason: "length",
    };
}

/** The calls under the names Codex knows them by. */
function namespacedCalls(calls, namespace, allowed) {
    return calls.map((call) => {
        if (!allowed.has(call.name) || !call.call_id) {
            throw new AdapterError("the model called a tool it was not given");
        }
        return { ...call, namespace };
    });
}

function addUsage(total, usage) {
    if (!total || !usage) return total ?? usage;
    const sum = { ...total };
    for (const [key, value] of Object.entries(usage)) {
        if (typeof value === "number") sum[key] = (total[key] ?? 0) + value;
        else if (value && typeof value === "object" && !Array.isArray(value)) {
            sum[key] = addUsage(total[key], value);
        }
    }
    return sum;
}

/**
 * POST without `fetch`, which in Node gives up on a server that is silent for
 * five minutes: this one answers only once the whole step is generated.
 */
function postJson(url, apiKey, body, signal) {
    const payload = JSON.stringify(body);
    const request = url.startsWith("https:") ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
        const outgoing = request(
            url,
            {
                method: "POST",
                signal,
                headers: {
                    "Content-Type": "application/json",
                    "Content-Length": Buffer.byteLength(payload),
                    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
                },
            },
            (response) => resolve(response),
        );
        outgoing.on("error", reject);
        outgoing.end(payload);
    });
}

async function generate({ baseUrl, apiKey }, body, signal) {
    const response = await postJson(`${baseUrl}/responses`, apiKey, body, signal);
    const status = response.statusCode;
    if (status !== 200) {
        response.resume();
        const seconds = Number(response.headers["retry-after"]);
        throw new AdapterError(
            `the model server answered ${status}` +
                (seconds > 0 ? `. Retry after ${seconds} seconds.` : ""),
            PASSED_ON_STATUSES.has(status) ? status : 502,
        );
    }
    const data = await readJson(response);
    if (
        data.status === "incomplete" &&
        data.incomplete_details?.reason === "max_output_tokens"
    ) {
        return { ...data, output: Array.isArray(data.output) ? data.output : [] };
    }
    if (data.status !== "completed" || !Array.isArray(data.output)) {
        throw new AdapterError("the model's answer was cut off");
    }
    if (data.output.some((item) => !OUTPUT_TYPES.has(item.type))) {
        throw new AdapterError("the model server returned an unknown item");
    }
    return data;
}

/** One step of Codex's turn: tool calls, or the final answer. */
async function answerStep(upstream, body, { namespace, allowed, first, maxOutputTokens }, signal) {
    const input = flatHistory(body.input);
    const base = {
        model: body.model,
        instructions: body.instructions,
        input,
        store: false,
        stream: false,
        max_output_tokens: maxOutputTokens,
    };
    const answer = (request) =>
        generate(upstream, { ...base, text: body.text, ...request }, signal);

    // Codex shortens a long run's history in a request of its own, without tools.
    const summarizing =
        !first && !(body.tools ?? []).some((tool) => tool.name === namespace);
    if (allowed.size === 0 || summarizing) return finished(await answer({}));

    const tools = flatTools(body.tools, namespace, allowed);
    const step = await generate(
        upstream,
        { ...base, tools, tool_choice: "auto" },
        signal,
    );
    if (step.status === "incomplete") return step;
    const calls = step.output.filter((item) => item.type === "function_call");
    const draft = messageText(step.output);
    if (calls.length > 0) {
        return { ...step, output: namespacedCalls(calls, namespace, allowed) };
    }
    if (body.text?.format?.type !== "json_schema") return finished(step);

    const response = await answer({
        input: [
            ...input,
            ...(draft.trim() ? [{ role: "assistant", content: draft }] : []),
            {
                role: "user",
                content:
                    "Give the final answer in the requested JSON Schema. Keep every value and id exactly as found.",
            },
        ],
    });
    return finished({ ...response, usage: addUsage(step.usage, response.usage) });
}

function finished(response) {
    if (response.status === "incomplete") return response;
    if (!messageText(response.output).trim()) {
        throw new AdapterError("the model returned an empty answer");
    }
    return {
        ...response,
        output: response.output.filter((item) => item.type === "message"),
    };
}

/** The whole response as the events Codex reads; it needs no partial text. */
function toEventStream(response) {
    const events = [
        {
            type: "response.created",
            response: { ...response, status: "in_progress", output: [], usage: null },
        },
        ...response.output.map((item, index) => ({
            type: "response.output_item.done",
            output_index: index,
            item,
        })),
        { type: "response.completed", response },
    ];
    return events
        .map(
            (event, index) =>
                `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: index })}\n\n`,
        )
        .join("");
}

async function readJson(stream) {
    const chunks = [];
    let size = 0;
    for await (const chunk of stream) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) throw new AdapterError("the request or its answer is too large");
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * Start an adapter for one CLI run. `tools` are the MCP tools the run may
 * call, offered by Codex under `namespace`. Close it when the CLI ends.
 *
 * @param {{
 *   upstream: { baseUrl: string; apiKey?: string };
 *   namespace: string;
 *   tools?: string[];
 *   maxOutputTokens?: number;
 * }} options
 */
export async function openResponsesAdapter({ upstream, namespace, tools = [], maxOutputTokens }) {
    const path = `/${randomUUID()}/v1`;
    const run = { namespace, allowed: new Set(tools), maxOutputTokens };
    const closed = new AbortController();
    // Codex treats this 400 as terminal with both private-provider retries set to zero.
    const outputLimit = new AdapterError("the model reached its output limit", 400);
    let steps = 0;
    let usage;
    let cutoff;

    const server = createServer(async (req, res) => {
        if (req.method !== "POST" || req.url !== `${path}/responses`) {
            res.writeHead(404).end();
            return;
        }
        const gone = new AbortController();
        res.on("close", () => gone.abort());
        try {
            if (cutoff) throw outputLimit;
            steps += 1;
            if (steps > MAX_STEPS) {
                throw new AdapterError("the model kept calling tools");
            }
            const signal = AbortSignal.any([closed.signal, gone.signal]);
            const body = await readJson(req);
            if (cutoff) throw outputLimit;
            const response = await answerStep(
                upstream,
                body,
                { ...run, first: steps === 1 },
                signal,
            );
            signal.throwIfAborted();
            if (cutoff) throw outputLimit;
            usage = addUsage(usage, response.usage);
            if (response.status === "incomplete") {
                cutoff = cutoffReply(response.output, usage);
                throw outputLimit;
            }
            res.writeHead(200, { "Content-Type": "text/event-stream" });
            res.end(toEventStream(response));
        } catch (error) {
            if (res.destroyed) return;
            const { message, status } =
                error instanceof AdapterError
                    ? error
                    : new AdapterError("the model server could not be reached");
            res.writeHead(status, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { message } }));
        }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    return {
        baseUrl: `http://127.0.0.1:${server.address().port}${path}`,
        get cutoff() {
            return cutoff;
        },
        close() {
            closed.abort();
            server.close();
            server.closeAllConnections();
        },
    };
}
