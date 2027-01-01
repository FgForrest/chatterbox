import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
        replies: Json[][],
        { tools = ["find_entities"], apiKey = "", status = 200 } = {},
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
            res.end(
                JSON.stringify({
                    status: "completed",
                    output: replies[requests.length - 1],
                    usage: {
                        input_tokens: 10,
                        output_tokens: 1,
                        input_tokens_details: { cached_tokens: 4 },
                    },
                }),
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
        expect(
            privateProviderArgs("http://127.0.0.1:1/x/v1", 1000).join(" "),
        ).toContain('base_url="http://127.0.0.1:1/x/v1"');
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

    async function startBridge(settings: Record<string, string>) {
        const directory = await mkdtemp(join(tmpdir(), "bridge-private-"));
        cleanup.push(() => rm(directory, { recursive: true, force: true }));
        const codex = join(directory, "fake-codex.mjs");
        await writeFile(codex, FAKE_CODEX, { mode: 0o700 });

        const keys: (string | undefined)[] = [];
        const upstream = createServer((req, res) => {
            keys.push(req.headers.authorization);
            req.resume();
            res.setHeader("Content-Type", "application/json");
            res.end(
                JSON.stringify({
                    status: "completed",
                    output: [message("from my server")],
                }),
            );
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
        const ask = async (model: string, content: string) => {
            const response = await fetch(
                `http://127.0.0.1:${port}/v1/chat/completions`,
                {
                    method: "POST",
                    headers: { Authorization: "Bearer example-token" },
                    body: JSON.stringify({
                        model,
                        messages: [{ role: "user", content }],
                    }),
                },
            );
            return { status: response.status, body: await response.json() };
        };
        return { started, stderr: () => stderr, ask, keys };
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
        ["BRIDGE_PRIVATE_BASE_URL", ""],
        ["BRIDGE_PRIVATE_MODELS", "gpt-6-luna"],
        ["BRIDGE_PRIVATE_CONTEXT_TOKENS", "128k"],
    ])("does not start with a wrong %s", async (name, value) => {
        const { started, stderr } = await startBridge({ [name]: value });
        expect(started).toBe(false);
        expect(stderr()).toContain(name);
    });
});
