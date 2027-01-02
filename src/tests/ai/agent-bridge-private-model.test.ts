import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
    CODEX_TOOL_NAMESPACE,
    hostedLookingIds,
    parseModelIds,
    privateProviderArgs,
    resolveBackend,
    withoutLoopbackProxy,
} from "../../../agent-bridge/lib.mjs";
import { openResponsesAdapter } from "../../../agent-bridge/responses-adapter.mjs";

type Json = Record<string, unknown>;

const message = (text: string) => ({
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text }],
});
const call = (name: string, id = "call-1") => ({
    type: "function_call",
    name,
    call_id: id,
    arguments: '{"text":"Jan"}',
});
const tool = (name: string) => ({
    type: "function",
    name,
    parameters: { type: "object" },
});
const SCHEMA = { format: { type: "json_schema", name: "a", schema: {} } };
const USAGE = { input_tokens: 10, output_tokens: 1, total_tokens: 11 };
const cut = (output: Json[], reason = "max_output_tokens") => ({
    status: "incomplete",
    incomplete_details: { reason },
    output,
    usage: USAGE,
});
const step = (extra: Json = {}) => ({
    model: "my-model",
    stream: true,
    input: [{ type: "message", role: "user", content: "Who is Jan?" }],
    tools: [
        {
            type: "namespace",
            name: CODEX_TOOL_NAMESPACE,
            tools: [tool("find_entities"), tool("other_tool")],
        },
        tool("request_user_input"),
    ],
    text: SCHEMA,
    ...extra,
});

describe("agent-bridge with the operator's own model", () => {
    const close: (() => void)[] = [];
    afterEach(() => {
        for (const stop of close.splice(0)) stop();
    });

    /** A stand-in model server that gives `replies` in order, and an adapter for it. */
    async function adapterFor(
        replies: (Json[] | Json)[],
        {
            tools = ["find_entities"],
            apiKey = "",
            status = 200,
            maxOutputTokens = 500,
        } = {},
    ) {
        const requests: { body: Json; authorization?: string }[] = [];
        const server: Server = createServer(async (req, res) => {
            let text = "";
            for await (const chunk of req) text += chunk;
            requests.push({
                body: JSON.parse(text),
                authorization: req.headers.authorization,
            });
            res.writeHead(status, {
                "Content-Type": "application/json",
                "Retry-After": "60",
            });
            const reply = replies[requests.length - 1];
            res.end(
                JSON.stringify(
                    Array.isArray(reply)
                        ? {
                              status: "completed",
                              output: reply,
                              usage: {
                                  input_tokens: 10,
                                  output_tokens: 1,
                                  input_tokens_details: { cached_tokens: 4 },
                              },
                          }
                        : reply,
                ),
            );
        });
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        const adapter = await openResponsesAdapter({
            upstream: {
                baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
                apiKey,
            },
            namespace: CODEX_TOOL_NAMESPACE,
            tools,
            maxOutputTokens,
        });
        close.push(() => {
            adapter.close();
            server.close();
        });
        const send = async (body: Json) => {
            const response = await fetch(`${adapter.baseUrl}/responses`, {
                method: "POST",
                body: JSON.stringify(body),
            });
            const text = await response.text();
            if (!response.ok) {
                return {
                    status: response.status,
                    text,
                    output: [],
                    usage: null,
                };
            }
            // Codex takes the items from their own events, the usage from the last.
            const events = [...text.matchAll(/^data: (.*)$/gm)].map((match) =>
                JSON.parse(match[1]),
            );
            expect(events[0].type).toBe("response.created");
            expect(events.at(-1).type).toBe("response.completed");
            return {
                status: response.status,
                text,
                output: events
                    .filter(({ type }) => type === "response.output_item.done")
                    .map(({ item }) => item),
                usage: events.at(-1).response.usage,
            };
        };
        return { adapter, requests, send };
    }

    it("offers only the requested tools, as plain functions and without the schema", async () => {
        const { requests, send } = await adapterFor([[call("find_entities")]]);
        const { output } = await send(step());

        expect(requests[0].body.tools).toEqual([tool("find_entities")]);
        expect(requests[0].body).not.toHaveProperty("text");
        expect(requests[0].body.max_output_tokens).toBe(500);
        expect(output).toEqual([
            { ...call("find_entities"), namespace: CODEX_TOOL_NAMESPACE },
        ]);
    });

    it("asks for the schema once the model is done with tools", async () => {
        const { requests, send } = await adapterFor([
            [message("It is ent_1.")],
            [message('{"id":"ent_1"}')],
        ]);
        const history = [
            { ...call("find_entities"), namespace: CODEX_TOOL_NAMESPACE },
            {
                type: "function_call_output",
                call_id: "call-1",
                output: "ent_1",
            },
        ];
        const { output, usage } = await send(step({ input: history }));

        expect(requests[0].body.input).toEqual([
            call("find_entities"),
            history[1],
        ]);
        expect(requests[1].body).toMatchObject({ text: SCHEMA });
        expect(requests[1].body).not.toHaveProperty("tools");
        expect(requests.map(({ body }) => body.max_output_tokens)).toEqual([
            500, 500,
        ]);
        expect(JSON.stringify(requests[1].body.input)).toContain(
            "It is ent_1.",
        );
        expect(output).toEqual([message('{"id":"ent_1"}')]);
        expect(usage).toEqual({
            input_tokens: 20,
            output_tokens: 2,
            input_tokens_details: { cached_tokens: 8 },
        });
    });

    it("still asks for the answer when the model ends its lookups in silence", async () => {
        const { send } = await adapterFor([[], [message("{}")]]);
        expect((await send(step())).output).toEqual([message("{}")]);
    });

    it("sends a request without tools on with its schema, and the key with it", async () => {
        const { requests, send } = await adapterFor([[message("{}")]], {
            tools: [],
            apiKey: "example-key",
        });
        await send(step());
        expect(requests).toHaveLength(1);
        expect(requests[0].body).toMatchObject({ text: SCHEMA });
        expect(requests[0].authorization).toBe("Bearer example-key");
    });

    it.each([
        ["a tool it was not given", [call("other_tool")]],
        ["an unfinished tool call", [message("<|tool_call>call:x")]],
    ])("refuses %s without quoting it", async (_, reply) => {
        const { send } = await adapterFor([reply]);
        const { status, text } = await send(step());
        expect(status).toBe(502);
        expect(text).not.toMatch(/other_tool|call:x/);
    });

    it("passes on a summary that mentions a <channel> element", async () => {
        const reply = [message('{"summary":"The RSS <channel> is broken."}')];
        const { send } = await adapterFor([reply], { tools: [] });
        expect((await send(step())).output).toEqual(reply);
    });

    it("lets Codex shorten its history in a later request without tools", async () => {
        const { send, requests } = await adapterFor([
            [call("find_entities")],
            [message("So far: ent_1.")],
        ]);
        await send(step());
        const { output } = await send(step({ tools: [], text: undefined }));
        expect(output).toEqual([message("So far: ent_1.")]);
        expect(requests[1].body).not.toHaveProperty("tools");
        expect(requests[1].body.max_output_tokens).toBe(500);
    });

    it.each<[string, Json[][], Json, string]>([
        ["tools", [], step(), "  partial "],
        ["schema", [[message("draft")]], step(), "  partial "],
        [
            "history",
            [[call("find_entities")]],
            step({ tools: [] }),
            "  partial ",
        ],
        ["function arguments", [], step(), ""],
    ])("ends a cut-off %s step before sending any output to Codex", async (phase, previous, request, content) => {
        const partial = { ...call("find_entities"), arguments: '{"text":' };
        const { adapter, send, requests } = await adapterFor([
            ...previous,
            cut(content ? [message(content), partial] : [partial]),
        ]);
        if (phase === "history") await send(step());
        const { status, text } = await send(request);
        expect(status).toBe(400);
        expect(text).not.toMatch(/partial|find_entities/);
        expect(adapter.cutoff).toEqual({
            content,
            usage: {
                prompt_tokens: previous.length ? 20 : 10,
                completion_tokens: previous.length ? 2 : 1,
                total_tokens: previous.length ? 22 : 11,
            },
            finishReason: "length",
        });
        expect((await send(request)).status).toBe(400);
        expect(requests).toHaveLength(previous.length + 1);
    });

    it("keeps other incomplete reasons as errors", async () => {
        const { adapter, send } = await adapterFor([
            cut([message("partial")], "content_filter"),
        ]);
        expect((await send(step())).status).toBe(502);
        expect(adapter.cutoff).toBeUndefined();
    });

    it("keeps answer text before an unfinished tool marker", async () => {
        const { adapter, send } = await adapterFor([
            cut([message("Draft <|tool_call>call:x")]),
        ]);
        expect((await send(step())).status).toBe(400);
        expect(adapter.cutoff?.content).toBe("Draft ");
    });

    it("refuses a first request that lacks the tools", async () => {
        const { send, requests } = await adapterFor([[message("x")]]);
        expect((await send(step({ tools: [] }))).status).toBe(502);
        expect(requests).toHaveLength(0);
    });

    it("tells a rate limit apart, with its wait", async () => {
        const { send } = await adapterFor([[]], { status: 429 });
        const { status, text } = await send(step());
        expect(status).toBe(429);
        expect(text).toContain("Retry after 60 seconds");
    });

    it("answers only under its own path", async () => {
        const { adapter, requests } = await adapterFor([[message("x")]]);
        const { origin } = new URL(adapter.baseUrl);
        const response = await fetch(`${origin}/v1/responses`, {
            method: "POST",
            body: JSON.stringify(step()),
        });
        expect(response.status).toBe(404);
        expect(requests).toHaveLength(0);
    });

    it("routes only the ids the operator named", () => {
        const models = parseModelIds(" my-model, other/model ,");
        expect(models).toEqual(["my-model", "other/model"]);
        expect(resolveBackend("my-model", models)).toBe("codex");
        expect(resolveBackend("my-model")).toBeNull();
        expect(resolveBackend("my-model-2", models)).toBeNull();
    });

    it("finds ids that would pass for a hosted model", () => {
        expect(
            hostedLookingIds(["my-model", "gpt-6-luna", "codex", "claude-x"]),
        ).toEqual(["gpt-6-luna", "codex", "claude-x"]);
    });

    it("keeps the adapter's address off a proxy", () => {
        expect(withoutLoopbackProxy({ no_proxy: "example.com" })).toEqual({
            NO_PROXY: "example.com,127.0.0.1",
            no_proxy: "example.com,127.0.0.1",
        });
        expect(withoutLoopbackProxy({}).NO_PROXY).toBe("127.0.0.1");
    });

    it("points Codex at the adapter", () => {
        const args = privateProviderArgs("http://127.0.0.1:1/x/v1", 1000).join(
            " ",
        );
        expect(args).toContain('base_url="http://127.0.0.1:1/x/v1"');
        expect(args).toContain("request_max_retries=0,stream_max_retries=0");
    });
});

/** Codex as far as the bridge sees it: one call to the provider it was given. */
const FAKE_CODEX = `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
let stdin = "";
for await (const chunk of process.stdin) stdin += chunk;
const provider = args.find((arg) => arg.startsWith("model_providers.private="));
const baseUrl = /base_url="([^"]+)"/.exec(provider ?? "")?.[1] ?? null;
const reply = baseUrl && await fetch(baseUrl + "/responses", {
    method: "POST",
    body: JSON.stringify({ model: "my-model", stream: true, input: [] }),
});
if (reply && stdin.includes("WAIT_CASE")) {
    writeFileSync("provider-answered", String(reply.status));
    setInterval(() => {}, 1000);
} else if (reply && !reply.ok && !stdin.includes("FAIL_CASE")) {
    process.exit(1);
}
writeFileSync(args[args.indexOf("--output-last-message") + 1], JSON.stringify({
    baseUrl,
    stdin,
    answered: reply ? (await reply.text()).includes("from my server") : null,
    provider: args.includes('model_provider="private"'),
    context: args.includes("model_context_window=5000"),
    noProxy: process.env.NO_PROXY ?? null,
    sawKey: JSON.stringify([process.env, args]).includes("example-server-key"),
}));
if (stdin.includes("FAIL_CASE")) {
    console.error("ERROR: failed at " + baseUrl);
    process.exitCode = 1;
}
`;

describe("agent-bridge server with the operator's own model", () => {
    const cleanup: (() => unknown)[] = [];
    afterEach(async () => {
        for (const undo of cleanup.splice(0).reverse()) await undo();
    });

    async function startBridge(
        settings: Record<string, string>,
        reply: Json = {
            status: "completed",
            output: [message("from my server")],
        },
    ) {
        const directory = await mkdtemp(join(tmpdir(), "bridge-private-"));
        cleanup.push(() => rm(directory, { recursive: true, force: true }));
        const codex = join(directory, "fake-codex.mjs");
        await writeFile(codex, FAKE_CODEX, { mode: 0o700 });

        const keys: (string | undefined)[] = [];
        const requests: Json[] = [];
        const upstream = createServer(async (req, res) => {
            keys.push(req.headers.authorization);
            let text = "";
            for await (const chunk of req) text += chunk;
            requests.push(JSON.parse(text));
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify(reply));
        });
        await new Promise<void>((done) =>
            upstream.listen(0, "127.0.0.1", done),
        );
        cleanup.push(() => upstream.close());

        const port = await new Promise<number>((done) => {
            const probe = createServer().listen(0, "127.0.0.1", () => {
                const { port } = probe.address() as AddressInfo;
                probe.close(() => done(port));
            });
        });
        const bridge = spawn(
            process.execPath,
            [resolve("agent-bridge/server.mjs")],
            {
                env: {
                    NODE_ENV: "test",
                    PATH: process.env.PATH,
                    BRIDGE_TOKEN: "example-token",
                    BRIDGE_WORKDIR: directory,
                    CODEX_BIN: codex,
                    TMPDIR: directory,
                    PORT: String(port),
                    NO_PROXY: "example.com",
                    BRIDGE_PRIVATE_MODELS: "my-model",
                    BRIDGE_PRIVATE_BASE_URL: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1/`,
                    BRIDGE_PRIVATE_API_KEY: "example-server-key",
                    BRIDGE_PRIVATE_CONTEXT_TOKENS: "5000",
                    ...settings,
                },
            },
        );
        cleanup.push(() => bridge.kill("SIGKILL"));
        let stdout = "";
        bridge.stdout.on("data", (chunk) => {
            stdout += chunk;
        });
        let stderr = "";
        bridge.stderr.on("data", (chunk) => {
            stderr += chunk;
        });
        const started = await new Promise<boolean>((done) => {
            bridge.stdout.on("data", (chunk) => {
                if (String(chunk).includes("listening on")) done(true);
            });
            bridge.once("close", () => done(false));
        });
        const ask = async (
            model: string,
            content: string,
            extra: Json = {},
            signal?: AbortSignal,
        ) => {
            const response = await fetch(
                `http://127.0.0.1:${port}/v1/chat/completions`,
                {
                    method: "POST",
                    headers: { Authorization: "Bearer example-token" },
                    signal,
                    body: JSON.stringify({
                        model,
                        messages: [{ role: "user", content }],
                        ...extra,
                    }),
                },
            );
            return { status: response.status, body: await response.json() };
        };
        return {
            started,
            stdout: () => stdout,
            stderr: () => stderr,
            ask,
            keys,
            requests,
            providerStatus: () =>
                readFile(join(directory, "provider-answered"), "utf8").catch(
                    () => null,
                ),
            health: async () =>
                (await fetch(`http://127.0.0.1:${port}/health`)).json(),
        };
    }

    it("runs the named model through an adapter that is gone afterwards", async () => {
        const { ask, keys } = await startBridge({});
        const { status, body } = await ask("my-model", "Hello");
        expect(status).toBe(200);
        const seen = JSON.parse(body.choices[0].message.content);
        expect(seen).toMatchObject({
            stdin: "Hello",
            answered: true,
            provider: true,
            context: true,
            noProxy: "example.com,127.0.0.1",
            sawKey: false,
        });
        expect(keys).toEqual(["Bearer example-server-key"]);
        await expect(fetch(`${seen.baseUrl}/responses`)).rejects.toThrow();
    });

    it("closes the adapter when the CLI fails", async () => {
        const { ask, stderr } = await startBridge({});
        expect((await ask("my-model", "FAIL_CASE")).status).toBe(502);
        const url = /failed at (http:\S+)/.exec(stderr())?.[1];
        expect(url).toBeDefined();
        await expect(fetch(`${url}/responses`)).rejects.toThrow();
    });

    it("leaves a hosted model on its own provider", async () => {
        const { ask, keys } = await startBridge({});
        const { body } = await ask("gpt-6-luna", "Hello");
        expect(JSON.parse(body.choices[0].message.content)).toMatchObject({
            baseUrl: null,
            provider: false,
            noProxy: "example.com",
        });
        expect(keys).toEqual([]);
    });

    it.each([
        [{ max_tokens: 71 }, 71],
        [{ max_completion_tokens: 72, max_tokens: 71 }, 72],
        [{ max_completion_tokens: null, max_tokens: 71 }, 71],
        [{ max_completion_tokens: "72", max_tokens: 71 }, undefined],
        [{ max_tokens: 0 }, undefined],
        [{ max_tokens: -1 }, undefined],
        [{ max_tokens: 1.5 }, undefined],
        [{ max_tokens: Number.MAX_SAFE_INTEGER + 1 }, undefined],
    ])("uses a positive safe integer limit from %j", async (fields, limit) => {
        const { ask, requests } = await startBridge({});
        expect((await ask("my-model", "Hello", fields)).status).toBe(200);
        expect(requests[0].max_output_tokens).toBe(limit);
    });

    it.each([
        [
            '  Draft: {"id":1} and ',
            USAGE,
            { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
        ],
        ["", undefined, undefined],
    ])("returns a cut-off reply verbatim, including an empty reply", async (content, usage, expectedUsage) => {
        const { ask, stdout, stderr, requests } = await startBridge(
            {},
            {
                ...cut(content ? [message(content)] : [call("find_entities")]),
                usage,
            },
        );
        const { status, body } = await ask("my-model", "Hello");
        expect(status).toBe(200);
        expect(body.choices).toEqual([
            {
                index: 0,
                message: { role: "assistant", content },
                finish_reason: "length",
            },
        ]);
        expect(body.usage).toEqual(expectedUsage);
        expect(requests).toHaveLength(1);
        expect(stdout()).toContain(" cut=1");
        expect(stdout() + stderr()).not.toContain("Draft:");
    });

    it("lets a timeout win over a recorded cutoff", async () => {
        const { ask, stdout, providerStatus, requests } = await startBridge(
            { BRIDGE_TIMEOUT_MS: "1000" },
            cut([message("partial")]),
        );
        expect((await ask("my-model", "WAIT_CASE")).status).toBe(504);
        expect(await providerStatus()).toBe("400");
        expect(requests).toHaveLength(1);
        expect(stdout()).not.toContain("cut=1");
    });

    it("lets caller abort win over a recorded cutoff", async () => {
        const { ask, stdout, providerStatus, health } = await startBridge(
            {},
            cut([message("partial")]),
        );
        const abort = new AbortController();
        const request = ask("my-model", "WAIT_CASE", {}, abort.signal);
        const aborted = expect(request).rejects.toMatchObject({
            name: "AbortError",
        });
        try {
            await expect.poll(providerStatus).toBe("400");
        } finally {
            abort.abort();
            await aborted;
        }
        await expect.poll(async () => (await health()).active).toBe(0);
        expect(stdout()).not.toContain("cut=1");
    });

    it.each([
        ["BRIDGE_PRIVATE_BASE_URL", ""],
        ["BRIDGE_PRIVATE_MODELS", "gpt-6-luna"],
        ["BRIDGE_PRIVATE_CONTEXT_TOKENS", "128k"],
    ])("does not start with a wrong %s", async (name, value) => {
        const { started, stderr } = await startBridge({ [name]: value });
        expect(started).toBe(false);
        expect(stderr()).toContain(name);
    });
});
