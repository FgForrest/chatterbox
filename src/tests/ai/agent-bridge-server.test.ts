import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import {
    access,
    chmod,
    mkdir,
    mkdtemp,
    readdir,
    rm,
    writeFile,
} from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const TOKEN = "bridge-test-token";
const RUN_TOKEN = "lr1.run.signature";

function unusedPort(): Promise<number> {
    return new Promise((resolvePort, reject) => {
        const probe = createNetServer();
        probe.once("error", reject);
        probe.listen(0, "127.0.0.1", () => {
            const address = probe.address();
            if (!address || typeof address === "string") {
                reject(new Error("could not reserve a test port"));
                return;
            }
            const { port } = address;
            probe.close((error) => {
                if (error) reject(error);
                else resolvePort(port);
            });
        });
    });
}

function waitForOutput(read: () => string, needle: string): Promise<void> {
    return new Promise((resolveWait, reject) => {
        const startedAt = Date.now();
        const timer = setInterval(() => {
            if (read().includes(needle)) {
                clearInterval(timer);
                resolveWait();
            } else if (Date.now() - startedAt > 5_000) {
                clearInterval(timer);
                reject(new Error(`timed out waiting for ${needle}`));
            }
        }, 10);
    });
}

describe("agent-bridge server CLI failures", () => {
    let directory = "";
    let temp = "";
    let server: ChildProcessWithoutNullStreams;
    let baseUrl = "";
    let stdout = "";
    let stderr = "";

    beforeAll(async () => {
        directory = await mkdtemp(join(tmpdir(), "agent-bridge-server-test-"));
        const fakeCodex = join(directory, "fake-codex.mjs");
        await writeFile(
            fakeCodex,
            `#!/usr/bin/env node
import { readFileSync, statSync, writeFileSync } from "node:fs";
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { prompt += chunk; });
process.stdin.on("end", () => {
    if (prompt.includes("PICTURE_CASE")) {
        const args = process.argv.slice(2);
        const files = args.flatMap((arg, index) => arg === "--image" ? [args[index + 1]] : []);
        const seen = JSON.stringify({
            files: files.map((path) => ({
                path,
                mode: (statSync(path).mode & 0o777).toString(8),
                base64: readFileSync(path).toString("base64"),
            })),
            stdin: prompt,
        });
        const out = args.indexOf("--output-last-message");
        if (out !== -1) {
            writeFileSync(args[out + 1], seen);
        } else {
            console.log(JSON.stringify({ type: "system" }));
            console.log(JSON.stringify({ type: "result", result: seen }));
        }
        return;
    }
    if (prompt.includes("SYSTEM_CASE")) {
        const args = process.argv.slice(2);
        const claude = args.indexOf("--system-prompt-file");
        const codex = args.find((arg) => arg.startsWith("model_instructions_file="));
        const path = claude !== -1 ? args[claude + 1] : codex && JSON.parse(codex.slice(codex.indexOf("=") + 1));
        const seen = JSON.stringify({
            stdin: prompt,
            path: path ?? null,
            system: path ? readFileSync(path, "utf8") : null,
            mode: path ? (statSync(path).mode & 0o777).toString(8) : null,
            inArgv: args.some((arg) => arg.includes("Write minutes")),
            sawLimit: args.some((arg) => arg.includes("86753")),
        });
        const out = args.indexOf("--output-last-message");
        if (out !== -1) writeFileSync(args[out + 1], seen);
        else console.log(JSON.stringify({ type: "result", result: seen }));
        return;
    }
    if (prompt.includes("RATE_CASE")) {
        console.log(JSON.stringify({
            type: "turn.failed",
            error: { message: "You've hit your usage limit. Retry after 9 seconds." },
        }));
    } else if (prompt.includes("STDERR_CASE")) {
        console.error("ERROR: " + JSON.stringify({
            type: "error",
            status: 403,
            error: { message: "account access was denied" },
        }));
    } else if (prompt.includes("ENVIRONMENT_CASE")) {
        const env = process.env;
        const isolated = env.BRIDGE_TOKEN === undefined &&
            env.BRIDGE_MCP_URL === undefined &&
            env.DATABASE_URL === undefined &&
            env.BRIDGE_MCP_TOKEN === undefined &&
            env.HOME === "/example/bridge-home" &&
            env.CODEX_HOME === "/example/bridge-home/.codex" &&
            env.CLAUDE_CONFIG_DIR === "/example/bridge-home/.claude" &&
            env.CLAUDE_CODE_OAUTH_TOKEN === "example-oauth" &&
            env.ANTHROPIC_API_KEY === "example-anthropic-key" &&
            env.OPENAI_API_KEY === "example-openai-key";
        console.error("ERROR: " + JSON.stringify({
            type: "error",
            status: 403,
            error: { message: isolated ? "isolated environment" : "wrong environment" },
        }));
    } else {
        console.log(JSON.stringify({
            type: "error",
            message: JSON.stringify({
                type: "error",
                status: 400,
                error: {
                    type: "invalid_request_error",
                    message: "The 'gpt-6.1-sol' model is not supported. Token " + process.env.BRIDGE_MCP_TOKEN,
                },
            }),
        }));
    }
    process.exitCode = 1;
});
`,
            { mode: 0o700 },
        );
        await chmod(fakeCodex, 0o700);

        const port = await unusedPort();
        baseUrl = `http://127.0.0.1:${port}`;
        temp = join(directory, "tmp");
        await mkdir(join(temp, `agent-bridge-${port}-left`), {
            recursive: true,
        });
        server = spawn(process.execPath, [resolve("agent-bridge/server.mjs")], {
            cwd: directory,
            env: {
                ...process.env,
                BRIDGE_TOKEN: TOKEN,
                BRIDGE_MCP_URL: "http://app.test/mcp",
                BRIDGE_WORKDIR: directory,
                CLAUDE_BIN: fakeCodex,
                CODEX_BIN: fakeCodex,
                HOME: "/example/bridge-home",
                CODEX_HOME: "/example/bridge-home/.codex",
                CLAUDE_CONFIG_DIR: "/example/bridge-home/.claude",
                CLAUDE_CODE_OAUTH_TOKEN: "example-oauth",
                ANTHROPIC_API_KEY: "example-anthropic-key",
                OPENAI_API_KEY: "example-openai-key",
                DATABASE_URL: "postgres://example.com/db",
                BRIDGE_MCP_TOKEN: "example-stale-run-token",
                PORT: String(port),
                TMPDIR: temp,
            },
            stdio: ["pipe", "pipe", "pipe"],
        });
        server.stdout.setEncoding("utf8");
        server.stderr.setEncoding("utf8");
        server.stdout.on("data", (chunk: string) => {
            stdout += chunk;
        });
        server.stderr.on("data", (chunk: string) => {
            stderr += chunk;
        });
        await waitForOutput(() => stdout, "listening on");
    });

    afterAll(async () => {
        if (server && server.exitCode === null) {
            server.kill("SIGTERM");
            await new Promise<void>((resolveExit) => {
                server.once("exit", () => resolveExit());
            });
        }
        if (directory) await rm(directory, { recursive: true, force: true });
    });

    it("still reads the MCP URL's old variable name, and says so", async () => {
        const port = await unusedPort();
        const { BRIDGE_MCP_URL: _, ...env } = process.env;
        const old = spawn(
            process.execPath,
            [resolve("agent-bridge/server.mjs")],
            {
                env: {
                    ...env,
                    BRIDGE_TOKEN: TOKEN,
                    BRIDGE_LEARN_MCP_URL: "http://app.test/mcp",
                    BRIDGE_WORKDIR: directory,
                    CODEX_BIN: join(directory, "no-such-cli"),
                    PORT: String(port),
                    TMPDIR: temp,
                },
                stdio: ["pipe", "pipe", "pipe"],
            },
        );
        try {
            let out = "";
            let warnings = "";
            old.stdout.on("data", (chunk) => {
                out += chunk;
            });
            old.stderr.on("data", (chunk) => {
                warnings += chunk;
            });
            await waitForOutput(() => out, "listening on");
            expect(warnings).toContain("Rename it to BRIDGE_MCP_URL");

            const response = await fetch(
                `http://127.0.0.1:${port}/v1/chat/completions`,
                {
                    method: "POST",
                    headers: { Authorization: `Bearer ${TOKEN}` },
                    body: JSON.stringify({
                        model: "gpt-6.1-sol",
                        messages: [{ role: "user", content: "Hello" }],
                        mcp: { token: RUN_TOKEN, tools: ["find_entities"] },
                    }),
                },
            );
            // Past the 400 for a missing URL: only the absent CLI stops it.
            expect(response.status).toBe(502);
        } finally {
            old.kill("SIGKILL");
        }
    });

    it("returns and logs Codex's own redacted invalid-request error", async () => {
        const prompt = "Transcript: private board meeting";
        const response = await fetch(`${baseUrl}/v1/chat/completions`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${TOKEN}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                model: "gpt-6.1-sol",
                messages: [{ role: "user", content: prompt }],
                mcp: {
                    token: RUN_TOKEN,
                    tools: ["find_entities"],
                },
            }),
        });
        const body = await response.json();

        expect(response.status).toBe(400);
        expect(body.error.message).toContain(
            "The 'gpt-6.1-sol' model is not supported.",
        );
        expect(body.error.message).toContain("[redacted]");
        expect(body.error.message).not.toContain(RUN_TOKEN);
        expect(body.error.message).not.toContain("private board meeting");
        expect(stderr).toContain("The 'gpt-6.1-sol' model is not supported.");
        expect(stderr).not.toContain(RUN_TOKEN);
        expect(stderr).not.toContain("private board meeting");
    });

    it("returns 429 and Retry-After for a CLI usage limit", async () => {
        const response = await fetch(`${baseUrl}/v1/chat/completions`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${TOKEN}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                model: "gpt-6.1-sol",
                messages: [{ role: "user", content: "RATE_CASE" }],
            }),
        });
        const body = await response.json();

        expect(response.status).toBe(429);
        expect(response.headers.get("Retry-After")).toBe("9");
        expect(body.error.message).toContain("usage limit");
    });

    it("uses a structured error from stderr when stdout has none", async () => {
        const response = await fetch(`${baseUrl}/v1/chat/completions`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${TOKEN}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                model: "gpt-6.1-sol",
                messages: [{ role: "user", content: "STDERR_CASE" }],
            }),
        });
        const body = await response.json();

        expect(response.status).toBe(403);
        expect(body.error.message).toContain("account access was denied");
    });

    const png = Buffer.from("89504e470d0a1a0a49454e44", "hex").toString(
        "base64",
    );
    const pictureRequest = (
        model: string,
        url: string,
        text = "PICTURE_CASE",
    ) =>
        fetch(`${baseUrl}/v1/chat/completions`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${TOKEN}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                model,
                messages: [
                    {
                        role: "user",
                        content: [
                            { type: "text", text },
                            { type: "image_url", image_url: { url } },
                        ],
                    },
                ],
            }),
        });

    it("announces that it passes images on", async () => {
        const health = await fetch(`${baseUrl}/health`);
        expect(await health.json()).toMatchObject({ ok: true, images: true });
    });

    it("hands Codex a picture as a private file that is gone afterwards", async () => {
        const response = await pictureRequest(
            "gpt-6-luna",
            `data:image/png;base64,${png}`,
        );
        expect(response.status).toBe(200);
        const { files, stdin } = JSON.parse(
            (await response.json()).choices[0].message.content,
        );
        expect(stdin).toBe("PICTURE_CASE\n[Image #1]");
        expect(files).toMatchObject([{ mode: "600", base64: png }]);
        await expect(access(files[0].path)).rejects.toThrow();
        expect(stdout).toContain("pictures=1");
        expect(stdout).not.toContain("PICTURE_CASE");
    });

    it("hands Claude a picture on stdin", async () => {
        const response = await pictureRequest(
            "claude-sonnet-5",
            `data:image/png;base64,${png}`,
        );
        expect(response.status).toBe(200);
        const { files, stdin } = JSON.parse(
            (await response.json()).choices[0].message.content,
        );
        expect(files).toEqual([]);
        expect(JSON.parse(stdin).message.content[1].source.data).toBe(png);
    });

    it("leaves no request files behind, not even after a restart or a failure", async () => {
        const failed = await pictureRequest(
            "gpt-6-luna",
            `data:image/png;base64,${png}`,
            "RATE_CASE",
        );
        expect(failed.status).toBe(429);
        expect(await readdir(temp)).toEqual([]);
    });

    const systemRequest = async (
        model: string,
        messages: { role: string; content: string }[],
        limits: Record<string, number> = {},
    ) => {
        const response = await fetch(`${baseUrl}/v1/chat/completions`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${TOKEN}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ model, messages, ...limits }),
        });
        expect(response.status).toBe(200);
        return JSON.parse((await response.json()).choices[0].message.content);
    };

    it.each([
        "claude-sonnet-5",
        "gpt-6.1-sol",
    ])("ignores both limit fields for hosted model %s", async (model) => {
        const seen = await systemRequest(
            model,
            [{ role: "user", content: "SYSTEM_CASE" }],
            { max_tokens: 86753, max_completion_tokens: 86753 },
        );
        expect(seen).toMatchObject({ stdin: "SYSTEM_CASE", sawLimit: false });
    });

    it.each([
        "claude-sonnet-5",
        "gpt-6.1-sol",
    ])("gives %s the system message as its system prompt, in a private file", async (model) => {
        const seen = await systemRequest(model, [
            { role: "system", content: "Write minutes." },
            { role: "user", content: "SYSTEM_CASE" },
        ]);
        expect(seen).toMatchObject({
            stdin: "SYSTEM_CASE",
            system: "Write minutes.",
            mode: "600",
            inArgv: false,
        });
        await expect(access(seen.path)).rejects.toThrow();
    });

    it.each([
        "claude-sonnet-5",
        "gpt-6.1-sol",
    ])("leaves %s its own system prompt without a system message", async (model) => {
        const seen = await systemRequest(model, [
            { role: "user", content: "SYSTEM_CASE" },
        ]);
        expect(seen).toMatchObject({ stdin: "SYSTEM_CASE", path: null });
    });

    it("refuses a picture by address", async () => {
        const response = await pictureRequest(
            "claude-sonnet-5",
            "http://app.test/a.png",
        );
        expect(response.status).toBe(400);
    });

    it.each([
        "claude-sonnet-5",
        "gpt-6.1-sol",
    ])("passes CLI configuration and omits bridge-only credentials for %s", async (model) => {
        const response = await fetch(`${baseUrl}/v1/chat/completions`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${TOKEN}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                model,
                messages: [{ role: "user", content: "ENVIRONMENT_CASE" }],
            }),
        });

        expect(response.status).toBe(403);
        expect((await response.json()).error.message).toContain(
            "isolated environment",
        );
    });
});
