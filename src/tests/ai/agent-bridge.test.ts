import { describe, expect, it } from "vitest";
// Plain ESM sidecar module. `allowJs` infers its signatures, so this
// needs no declaration file.
import {
    type BridgeError,
    buildArgs,
    buildPrompt,
    chatCompletion,
    claudeMcpConfig,
    claudePictureInput,
    cliErrorStatus,
    collectPictures,
    contentToText,
    diagnosticTail,
    extractJson,
    MCP_TOKEN_ENV,
    parseClaudeEnvelope,
    parseCliError,
    parseCodexUsage,
    parseExtensions,
    protectedDiagnostic,
    redact,
    resolveBackend,
    sanitizeForLog,
    schemaForCodex,
    splitArgs,
} from "../../../agent-bridge/lib.mjs";

/**
 * Pure logic of the agent-bridge sidecar (`agent-bridge/`). CI has no
 * Claude or Codex subscription, so nothing here drives a real CLI --
 * `agent-bridge/smoke.sh` covers that against a running container. What
 * IS covered here is every decision the bridge makes about a request
 * before it spawns anything, which is where the Riffado-specific
 * assumptions live.
 */
describe("agent-bridge", () => {
    describe("pictures", () => {
        const png = Buffer.concat([
            Buffer.from("89504e470d0a1a0a", "hex"),
            Buffer.from("IEND"),
        ]);
        const jpeg = Buffer.from("ffd8ff00ffd9", "hex");
        const url = (type: string, bytes: Buffer) =>
            `data:${type};base64,${bytes.toString("base64")}`;
        const image = (address: unknown) => ({
            type: "image_url",
            image_url: { url: address },
        });
        const messages = [
            { role: "system", content: "Summarize." },
            {
                role: "user",
                content: [
                    { type: "text", text: "Transcript [Image #1]" },
                    { type: "text", text: "Screenshot 3:" },
                    image(url("image/png", png)),
                    { type: "text", text: "Screenshot 7:" },
                    image(url("image/jpeg", jpeg)),
                ],
            },
        ];

        it("labels each picture in the prompt where the request has it", () => {
            expect(buildPrompt(messages)).toBe(
                "Summarize.\n\nTranscript [Image #1]\nScreenshot 3:\n[Image #1]\nScreenshot 7:\n[Image #2]",
            );
            expect(
                collectPictures(messages).map(({ extension, bytes }) => [
                    extension,
                    bytes,
                ]),
            ).toEqual([
                ["png", png],
                ["jpg", jpeg],
            ]);
        });

        it("gives Claude each picture right after its caption", () => {
            const input = claudePictureInput(
                messages,
                collectPictures(messages),
            );
            expect(input.endsWith("\n")).toBe(true);
            const { type, message } = JSON.parse(input);
            expect(type).toBe("user");
            expect(message.role).toBe("user");
            const source = (media_type: string, bytes: Buffer) => ({
                type: "image",
                source: {
                    type: "base64",
                    media_type,
                    data: bytes.toString("base64"),
                },
            });
            expect(message.content).toEqual([
                {
                    type: "text",
                    text: "Summarize.\n\nTranscript [Image #1]\nScreenshot 3:",
                },
                source("image/png", png),
                { type: "text", text: "Screenshot 7:" },
                source("image/jpeg", jpeg),
            ]);
        });

        it.each([
            ["an address", "https://example.com/a.png"],
            ["a file", "file:///home/node/.claude/.credentials.json"],
            ["another type", url("image/svg+xml", Buffer.from("<svg/>"))],
            ["an inherited key", "data:constructor/x;base64,AAAA"],
            ["bytes of another type", url("image/png", jpeg)],
            ["a cut-off JPEG", url("image/jpeg", jpeg.subarray(0, 4))],
            ["a cut-off PNG", url("image/png", png.subarray(0, 9))],
            [
                "a cut-off WebP",
                url(
                    "image/webp",
                    Buffer.concat([
                        Buffer.from("RIFF"),
                        Buffer.from([9, 0, 0, 0]),
                        Buffer.from("WEBPVP8 "),
                    ]),
                ),
            ],
            ["no address", undefined],
        ])("refuses %s", (_name, address) => {
            expect(() =>
                collectPictures([{ role: "user", content: [image(address)] }]),
            ).toThrow(expect.objectContaining({ status: 400 }));
        });

        it("refuses pictures it could not place and more than 20", () => {
            const one = image(url("image/png", png));
            expect(() =>
                collectPictures([{ role: "system", content: [one] }]),
            ).toThrow("only a user message");
            expect(() =>
                collectPictures([
                    { role: "user", content: [{ type: "input_image" }] },
                ]),
            ).toThrow("`image_url` part");
            const many = (count: number) => [
                { role: "user", content: Array(count).fill(one) },
            ];
            expect(collectPictures(many(20))).toHaveLength(20);
            expect(() => collectPictures(many(21))).toThrow("at most 20");
        });

        it("keeps the lockdown flags on a request with pictures", () => {
            const plain = buildArgs("claude", "claude-sonnet-5");
            expect(
                buildArgs("claude", "claude-sonnet-5", [], "", {
                    pictures: ["x"],
                }),
            ).toEqual([
                "--print",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--verbose",
                ...plain.slice(3),
            ]);
            const codex = buildArgs("codex", "gpt-6-luna", [], "/out", {
                pictures: ["/t/image-1.png", "/t/image-2.jpg"],
            });
            const at = codex.indexOf("--image");
            expect(codex.splice(at, 4)).toEqual([
                "--image",
                "/t/image-1.png",
                "--image",
                "/t/image-2.jpg",
            ]);
            expect(codex[at]).toMatch(/^--/);
            expect(codex).toEqual(buildArgs("codex", "gpt-6-luna", [], "/out"));
        });

        it("reads the result line that ends stream-json output", () => {
            const lines = (result: object) =>
                [
                    { type: "system", subtype: "init" },
                    { type: "assistant", message: { content: [] } },
                    { type: "result", ...result },
                ]
                    .map((line) => JSON.stringify(line))
                    .join("\n");
            expect(
                parseClaudeEnvelope(
                    `${lines({ result: "text", usage: { input_tokens: 2, output_tokens: 1 } })}\n`,
                ),
            ).toMatchObject({ content: "text", usage: { total_tokens: 3 } });
            expect(() =>
                parseClaudeEnvelope(
                    lines({
                        is_error: true,
                        result: 'API Error: 400 {"error":{"message":"image too large"}}',
                    }),
                ),
            ).toThrow(
                expect.objectContaining({
                    status: 400,
                    message: expect.stringContaining("image too large"),
                }),
            );
            expect(() =>
                parseClaudeEnvelope(
                    lines({
                        is_error: true,
                        api_error_status: 400,
                        result: "Could not process image",
                    }),
                ),
            ).toThrow(expect.objectContaining({ status: 400 }));
            expect(() =>
                parseClaudeEnvelope(
                    `${JSON.stringify({ type: "assistant", api_error: "media_removed" })}\n${lines({ result: "text" })}`,
                ),
            ).toThrow(expect.objectContaining({ status: 400 }));
            expect(() => parseClaudeEnvelope('{"type":"system"}\n{}')).toThrow(
                "expected JSON envelope",
            );
        });
    });

    describe("resolveBackend", () => {
        it("routes claude ids to the Claude Code CLI", () => {
            expect(resolveBackend("claude-sonnet-5")).toBe("claude");
            expect(resolveBackend("claude-opus-5")).toBe("claude");
            expect(resolveBackend("claude-haiku-4-5-20251001")).toBe("claude");
        });

        it("routes Codex ids and every GPT model id", () => {
            expect(resolveBackend("codex")).toBe("codex");
            expect(resolveBackend("gpt-5-codex")).toBe("codex");
            expect(resolveBackend("gpt-6-sol")).toBe("codex");
            expect(resolveBackend("gpt-6.1-sol")).toBe("codex");
            expect(resolveBackend("gpt-6.2-sol")).toBe("codex");
            expect(resolveBackend("gpt-6.2-astra")).toBe("codex");
            expect(resolveBackend("gpt-4o-mini")).toBe("codex");
            expect(resolveBackend("gpt-oss-120b")).toBe("codex");
        });

        it("refuses ids carrying whitespace or control characters", () => {
            // These reach both the CLI's argv and the request log. A
            // newline in a model id lets a caller forge log lines
            // (CodeQL js/log-injection, flagged on PR #12); no real model
            // id has ever needed one.
            expect(resolveBackend("claude-sonnet-5\ninjected")).toBeNull();
            expect(
                resolveBackend("claude-sonnet-5\r\n[agent-bridge] x"),
            ).toBeNull();
            expect(resolveBackend("claude sonnet 5")).toBeNull();
            expect(resolveBackend("claude;rm -rf /")).toBeNull();
            expect(resolveBackend(`claude-${"x".repeat(200)}`)).toBeNull();
        });

        it("still accepts the punctuation real ids use", () => {
            expect(resolveBackend("claude-haiku-4-5-20251001")).toBe("claude");
            expect(resolveBackend("claude-sonnet-5.1")).toBe("claude");
            expect(resolveBackend("codex/gpt-5")).toBe("codex");
        });

        it("refuses unrelated and unsafe ids", () => {
            expect(resolveBackend("llama3")).toBeNull();
            expect(resolveBackend("mistral-large")).toBeNull();
            expect(resolveBackend("gpt-6 ; rm")).toBeNull();
            expect(resolveBackend("")).toBeNull();
            expect(resolveBackend(undefined)).toBeNull();
        });
    });

    describe("buildPrompt", () => {
        const system = { role: "system", content: "Respond with JSON only." };

        it("emits a lone user message verbatim under the system text", () => {
            // Riffado always sends exactly this shape. No role labels --
            // prefixing "user:" would put a token in front of the
            // transcript that the prompt never asked for.
            expect(
                buildPrompt([system, { role: "user", content: "the talk" }]),
            ).toBe("Respond with JSON only.\n\nthe talk");
        });

        it("labels roles once a conversation has more than one turn", () => {
            const prompt = buildPrompt([
                { role: "user", content: "a" },
                { role: "assistant", content: "b" },
            ]);
            expect(prompt).toBe("user: a\n\nassistant: b");
        });

        it("flattens array content parts", () => {
            expect(
                buildPrompt([
                    {
                        role: "user",
                        content: [
                            { type: "text", text: "one" },
                            { type: "text", text: "two" },
                        ],
                    },
                ]),
            ).toBe("one\ntwo");
        });

        it("survives a missing or malformed messages array", () => {
            expect(buildPrompt(undefined)).toBe("");
            expect(buildPrompt([])).toBe("");
            expect(buildPrompt([system])).toBe("Respond with JSON only.");
        });
    });

    describe("contentToText", () => {
        it("passes strings through and ignores non-text parts", () => {
            expect(contentToText("plain")).toBe("plain");
            expect(
                contentToText([
                    { type: "text", text: "kept" },
                    { type: "image_url", image_url: { url: "x" } },
                ]),
            ).toBe("kept");
            expect(contentToText(null)).toBe("");
        });
    });

    describe("extractJson", () => {
        // The failure this exists for: Riffado's own fence-stripping in
        // `generate-summary.ts` is anchored to the very start and end of
        // the string, so a single sentence of preamble defeats it and the
        // whole reply lands in the summary field with empty keyPoints.
        const payload = '{"summary":"s","keyPoints":[],"actionItems":[]}';
        // A literal triple-backtick inside a template needs escaping that
        // obscures what is being tested; naming it keeps the cases legible.
        const FENCE = "```";

        it("returns bare JSON untouched", () => {
            expect(extractJson(payload)).toBe(payload);
            expect(extractJson(`  ${payload}  `)).toBe(payload);
        });

        it("unwraps a fenced block", () => {
            expect(extractJson(`${FENCE}json\n${payload}\n${FENCE}`)).toBe(
                payload,
            );
            expect(extractJson(`${FENCE}\n${payload}\n${FENCE}`)).toBe(payload);
        });

        it("strips agent preamble around a fenced block", () => {
            expect(
                extractJson(
                    `Sure! Here's the summary:\n\n${FENCE}json\n${payload}\n${FENCE}`,
                ),
            ).toBe(payload);
        });

        it("strips preamble around an unfenced object", () => {
            expect(extractJson(`Here you go: ${payload}`)).toBe(payload);
        });

        it("leaves plain text alone, so titles still work", () => {
            // `generateTitleFromTranscription` wants a bare title. Any
            // narrowing applied here would corrupt it.
            expect(extractJson("Quarterly Planning Call")).toBe(
                "Quarterly Planning Call",
            );
            expect(extractJson("Budget {draft} review")).toBe(
                "Budget {draft} review",
            );
        });

        it("leaves a broken JSON-ish reply alone rather than half-parsing it", () => {
            const broken = 'Here: {"summary": unterminated';
            expect(extractJson(broken)).toBe(broken);
        });

        it("tolerates empty and non-string input", () => {
            expect(extractJson("")).toBe("");
            expect(extractJson(null)).toBeNull();
        });
    });

    describe("buildArgs", () => {
        it("never puts the prompt in argv", () => {
            // Linux caps one argv element at 128 KiB (MAX_ARG_STRLEN) and
            // rejects longer with E2BIG. Riffado buckets transcripts at
            // 50k+ chars as "very_long", so a long meeting crosses it.
            const claude = buildArgs("claude", "claude-sonnet-5");
            const codex = buildArgs("codex", "gpt-5-codex", [], "/tmp/out.txt");
            for (const arg of [...claude, ...codex]) {
                expect(arg.length).toBeLessThan(256);
            }
        });

        it("asks Claude for the JSON envelope and never uses --bare", () => {
            const args = buildArgs("claude", "claude-sonnet-5");
            expect(args).toContain("--print");
            expect(args.join(" ")).toContain("--output-format json");
            // --bare disables OAuth and demands ANTHROPIC_API_KEY, which
            // is the one thing this bridge exists to avoid.
            expect(args).not.toContain("--bare");
        });

        it("gives Codex a file to write its final message to", () => {
            const args = buildArgs("codex", "gpt-5-codex", [], "/tmp/out.txt");
            expect(args[0]).toBe("exec");
            expect(args).toContain("--json");
            expect(args).toContain("--output-last-message");
            expect(args).toContain("/tmp/out.txt");
            // Trailing "-" makes Codex read the prompt from stdin.
            expect(args.at(-1)).toBe("-");
        });

        it("omits --model for a bare backend id", () => {
            // Vendor slugs are gated by plan: `gpt-5-codex` is refused on
            // a ChatGPT subscription ("not supported when using Codex
            // with a ChatGPT account"). A bare id lets the CLI resolve
            // whatever the account actually grants.
            expect(buildArgs("claude", "claude")).not.toContain("--model");
            const codex = buildArgs("codex", "codex", [], "/tmp/out.txt");
            expect(codex).not.toContain("--model");
            expect(codex.at(-1)).toBe("-");
        });

        it("still passes an explicit model through", () => {
            expect(buildArgs("claude", "claude-sonnet-5")).toContain("--model");
            expect(buildArgs("claude", "claude-sonnet-5")).toContain(
                "claude-sonnet-5",
            );
            expect(buildArgs("codex", "gpt-5", [], "/tmp/o")).toContain(
                "gpt-5",
            );
        });

        it("appends extra args ahead of the stdin marker", () => {
            const args = buildArgs(
                "codex",
                "gpt-5-codex",
                ["--foo", "bar"],
                "/tmp/out.txt",
            );
            expect(args.at(-3)).toBe("--foo");
            expect(args.at(-2)).toBe("bar");
            expect(args.at(-1)).toBe("-");
        });

        // The prompt is a user's transcript, and anything in it can act as
        // an instruction. A tool would let that instruction read the
        // credentials volume and put what it found into the summary.
        it("leaves out the texts Codex adds to every request", () => {
            const args = buildArgs("codex", "gpt-6-luna", [], "/tmp/o");
            expect(args.filter((arg) => arg.endsWith("=false"))).toEqual([
                "include_permissions_instructions=false",
                "include_environment_context=false",
                "include_collaboration_mode_instructions=false",
                "skills.include_instructions=false",
                "skills.bundled.enabled=false",
            ]);
        });

        it("replaces the CLI's system prompt only when given one", () => {
            const argsFor = (backend: string, systemPath?: string) =>
                buildArgs(backend, "a-model", [], "/tmp/o", {
                    systemPath,
                }).join(" ");
            const path = "/tmp/x/system.txt";
            expect(argsFor("claude", path)).toContain(
                `--system-prompt-file ${path}`,
            );
            expect(argsFor("codex", path)).toContain(
                `model_instructions_file="${path}"`,
            );
            expect(argsFor("claude") + argsFor("codex")).not.toMatch(
                /system-prompt|model_instructions_file/,
            );
        });

        describe("runs each CLI without tools or session persistence", () => {
            /** Values that follow each occurrence of `flag`. */
            const valuesOf = (args: string[], flag: string) =>
                args.flatMap((arg, i) => (arg === flag ? [args[i + 1]] : []));

            it("empties Claude's tool set with --tools, not --allowedTools", () => {
                // `--allowedTools` only pre-approves tools; `--tools ""` is
                // what removes them.
                for (const model of ["claude-sonnet-5", "claude"]) {
                    const args = buildArgs("claude", model);
                    expect(valuesOf(args, "--tools")).toEqual([""]);
                    // Variadic option: whatever follows "" must be a flag,
                    // or the CLI reads it as a tool name.
                    expect(args[args.indexOf("--tools") + 2]).toMatch(/^--/);
                    expect(args).not.toContain("--allowedTools");
                }
            });

            it("loads no MCP server for Claude", () => {
                // `--tools ""` leaves MCP tools in place; an MCP server in
                // the volume's user config was still offered to the model.
                const args = buildArgs("claude", "claude-sonnet-5");
                expect(args).toContain("--strict-mcp-config");
                expect(args).not.toContain("--mcp-config");
            });

            it("reads no user or project settings, so no advisor rides along", () => {
                // A user `advisorModel` setting keeps a server-side advisor
                // that forwards the conversation; only dropping the
                // setting sources removes it (Spike 0.1).
                const args = buildArgs("claude", "claude-sonnet-5");
                expect(valuesOf(args, "--setting-sources")).toEqual([""]);
            });

            it("keeps Claude sessions and auto-memory off disk", () => {
                const args = buildArgs("claude", "claude-sonnet-5");
                expect(args).toContain("--no-session-persistence");
                // Every request shares the /work directory, so an
                // auto-memory file would be shared across users too.
                const settings = valuesOf(args, "--settings");
                expect(settings).toHaveLength(1);
                expect(JSON.parse(settings[0])).toEqual({
                    autoMemoryEnabled: false,
                    disableClaudeAiConnectors: true,
                });
            });

            it("runs Codex ephemeral and without the volume's config.toml", () => {
                const args = buildArgs("codex", "gpt-5.6-luna", [], "/tmp/o");
                expect(args).toContain("--ephemeral");
                // Otherwise config.toml could add an MCP server or turn a
                // feature back on.
                expect(args).toContain("--ignore-user-config");
            });

            it("disables every Codex feature that reaches past the prompt", () => {
                const args = buildArgs("codex", "gpt-5.6-luna", [], "/tmp/o");
                expect(valuesOf(args, "--disable")).toEqual(
                    expect.arrayContaining([
                        "shell_tool",
                        "view_image",
                        "apps",
                        "plugins",
                        "multi_agent",
                        "browser_use",
                        "computer_use",
                        "image_generation",
                        "memories",
                        "goals",
                    ]),
                );
                expect(valuesOf(args, "-c")).toEqual(
                    expect.arrayContaining([
                        'web_search="disabled"',
                        'history.persistence="none"',
                    ]),
                );
            });

            it("keeps the Codex read-only sandbox", () => {
                // `apply_patch` has no off switch in these versions; the
                // sandbox is what refuses its writes.
                const args = buildArgs("codex", "gpt-5.6-luna", [], "/tmp/o");
                expect(valuesOf(args, "--sandbox")).toEqual(["read-only"]);
            });

            it("places operator extra args after the lockdown flags", () => {
                const claude = buildArgs("claude", "claude-sonnet-5", [
                    "--max-turns",
                    "1",
                ]);
                expect(claude.slice(-2)).toEqual(["--max-turns", "1"]);
                expect(claude.indexOf("--no-session-persistence")).toBeLessThan(
                    claude.indexOf("--max-turns"),
                );

                const codex = buildArgs(
                    "codex",
                    "gpt-5.6-luna",
                    ["--foo"],
                    "/tmp/o",
                );
                expect(codex.indexOf("--ephemeral")).toBeLessThan(
                    codex.indexOf("--foo"),
                );
                expect(codex.at(-1)).toBe("-");
            });
        });
    });

    describe("sanitizeForLog", () => {
        it("strips newlines and carriage returns so log lines cannot be forged", () => {
            expect(sanitizeForLog("ok\nforged")).toBe("okforged");
            expect(sanitizeForLog("ok\r\nforged")).toBe("okforged");
            expect(sanitizeForLog("ok\tforged")).toBe("okforged");
        });

        it("strips DEL and the C1 range", () => {
            // Built from char codes so no control byte lands in this file.
            const DEL = String.fromCharCode(0x7f);
            const C1 = String.fromCharCode(0x9f);
            expect(sanitizeForLog(`a${DEL}b${C1}c`)).toBe("abc");
        });

        it("caps length so one field cannot flood the log", () => {
            expect(sanitizeForLog("x".repeat(500))).toHaveLength(128);
            expect(sanitizeForLog("x".repeat(500), 10)).toHaveLength(10);
        });

        it("leaves an ordinary model id untouched", () => {
            expect(sanitizeForLog("claude-haiku-4-5-20251001")).toBe(
                "claude-haiku-4-5-20251001",
            );
        });
    });

    describe("splitArgs", () => {
        it("splits on whitespace and drops empties", () => {
            expect(splitArgs("--max-turns 1")).toEqual(["--max-turns", "1"]);
            expect(splitArgs("  ")).toEqual([]);
            expect(splitArgs(undefined)).toEqual([]);
        });
    });

    describe("parseClaudeEnvelope", () => {
        it("returns the result field", () => {
            expect(
                parseClaudeEnvelope(
                    JSON.stringify({ type: "result", result: "hello" }),
                ),
            ).toEqual({ content: "hello", usage: null });
        });

        it("forwards measured tokens and Claude's estimated cost", () => {
            expect(
                parseClaudeEnvelope(
                    JSON.stringify({
                        result: "hello",
                        total_cost_usd: 0.0123,
                        usage: {
                            input_tokens: 100,
                            cache_creation_input_tokens: 20,
                            cache_read_input_tokens: 300,
                            output_tokens: 50,
                        },
                    }),
                ),
            ).toEqual({
                content: "hello",
                usage: {
                    prompt_tokens: 420,
                    completion_tokens: 50,
                    total_tokens: 470,
                    cost: 0.0123,
                },
            });
        });

        it("does not report a zero cost when Claude consumed tokens", () => {
            const result = parseClaudeEnvelope(
                JSON.stringify({
                    result: "hello",
                    total_cost_usd: 0,
                    usage: { input_tokens: 100, output_tokens: 50 },
                }),
            );
            expect(result.usage).toEqual({
                prompt_tokens: 100,
                completion_tokens: 50,
                total_tokens: 150,
            });
        });

        it("raises on an error envelope, unparseable output, or an empty result", () => {
            expect(() =>
                parseClaudeEnvelope(
                    JSON.stringify({ is_error: true, subtype: "boom" }),
                ),
            ).toThrow(/boom/);
            expect(() => parseClaudeEnvelope("not json")).toThrow(
                /JSON envelope/,
            );
            expect(() =>
                parseClaudeEnvelope(JSON.stringify({ result: "   " })),
            ).toThrow(/empty result/);
        });

        /** The error a Claude envelope raises, or null when it raised none. */
        const envelopeError = (envelope: unknown) => {
            try {
                parseClaudeEnvelope(JSON.stringify(envelope));
            } catch (error) {
                return error as BridgeError;
            }
            return null;
        };

        it("surfaces a Claude error result with its upstream status", () => {
            const error = envelopeError({
                is_error: true,
                result: JSON.stringify({
                    status: 403,
                    error: { message: "account is not allowed" },
                }),
            });
            expect(error?.status).toBe(403);
            expect(error?.message).toContain("account is not allowed");
        });

        it("reads Claude's API Error line: the status, then the upstream body", () => {
            const error = envelopeError({
                is_error: true,
                subtype: "success",
                result: `API Error: 400 ${JSON.stringify({
                    type: "error",
                    error: {
                        type: "invalid_request_error",
                        message: "model: claude-unknown is not available",
                    },
                })}`,
            });
            expect(error?.status).toBe(400);
            expect(error?.message).toBe(
                "claude reported an error: model: claude-unknown is not available",
            );
        });
    });

    describe("diagnosticTail", () => {
        it("drops stderr lines echoed from the prompt", () => {
            // Codex prints the prompt to stderr before failing. Without
            // this filter the 502 body carried transcript text into
            // Riffado's logs -- seen on the first real deployment, where
            // the error led with the last line of the summary prompt.
            const prompt =
                "You summarize transcripts.\n\nTranscript: We agreed to ship on Friday.";
            const stderr = [
                "Transcript: We agreed to ship on Friday.",
                "warning: Model metadata not found",
                'ERROR: {"status":400,"message":"model not supported"}',
            ].join("\n");

            const tail = diagnosticTail(stderr, prompt);
            expect(tail).not.toContain("ship on Friday");
            expect(tail).toContain("model not supported");
            expect(tail).toContain("warning: Model metadata not found");
        });

        it("keeps everything when there is no prompt to match against", () => {
            expect(diagnosticTail("boom", "")).toBe("boom");
        });

        it("caps lines and characters so a stack trace cannot flood the reply", () => {
            const many = Array.from({ length: 40 }, (_, i) => `line${i}`).join(
                "\n",
            );
            expect(diagnosticTail(many, "")).toBe(
                "line35; line36; line37; line38; line39",
            );
            expect(diagnosticTail("x".repeat(2000), "")).toHaveLength(600);
        });

        it("redacts secrets after filtering and keeps the final result bounded", () => {
            const secret = "lr1.run.signature";
            const result = protectedDiagnostic(
                `${secret} ${"x".repeat(1000)}`,
                "",
                [secret],
            );
            expect(result).not.toContain(secret);
            expect(result).toContain("[redacted]");
            expect(result.length).toBeLessThanOrEqual(600);

            const boundarySecret = "SECRET-RUN-TOKEN";
            const boundary = protectedDiagnostic(
                `${"x".repeat(595)}${boundarySecret}`,
                "",
                [boundarySecret],
            );
            expect(boundary).not.toContain("SECRET");
            expect(boundary.length).toBeLessThanOrEqual(600);
        });
    });

    describe("parseCliError", () => {
        it("unwraps Codex's nested invalid-model response", () => {
            const upstream = {
                type: "error",
                status: 400,
                error: {
                    type: "invalid_request_error",
                    message:
                        "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.",
                },
            };
            const stdout = JSON.stringify({
                type: "error",
                message: JSON.stringify(upstream),
            });

            expect(parseCliError(stdout)).toEqual({
                message:
                    "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.",
                status: 400,
            });
            expect(parseCliError(`ERROR: ${JSON.stringify(upstream)}`)).toEqual(
                {
                    message:
                        "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.",
                    status: 400,
                },
            );
        });

        it("reads a terminal turn.failed event", () => {
            expect(
                parseCliError(
                    JSON.stringify({
                        type: "turn.failed",
                        error: {
                            message:
                                "unexpected status 401 Unauthorized: log in again",
                        },
                    }),
                ),
            ).toEqual({
                message: "unexpected status 401 Unauthorized: log in again",
                status: 401,
            });
        });

        it("classifies a usage limit and carries its retry delay", () => {
            expect(
                parseCliError(
                    JSON.stringify({
                        type: "turn.failed",
                        error: {
                            message:
                                "You've hit your usage limit. Try again in 17 seconds.",
                        },
                    }),
                ),
            ).toEqual({
                message:
                    "You've hit your usage limit. Try again in 17 seconds.",
                status: 429,
                retryAfter: "17",
            });
        });

        it("turns a dated usage-limit reset into Retry-After", () => {
            const result = parseCliError(
                JSON.stringify({
                    type: "error",
                    message:
                        "You've hit your usage limit. Try again at Dec 31st, 2099 5:09 PM.",
                }),
            );
            expect(result?.status).toBe(429);
            expect(Date.parse(result?.retryAfter ?? "")).not.toBeNaN();
        });

        it("returns null when stdout has no error event", () => {
            const stdout = [
                JSON.stringify({ type: "thread.started", thread_id: "t" }),
                JSON.stringify({ type: "turn.completed", usage: {} }),
            ].join("\n");
            expect(parseCliError(stdout)).toBeNull();
        });

        it("drops prompt text echoed as the error", () => {
            const prompt = "Transcript: private meeting words";
            const stdout = JSON.stringify({
                type: "turn.failed",
                error: { message: `request failed: ${prompt}` },
            });
            const result = parseCliError(stdout, prompt);
            expect(result).toEqual({ message: "", status: 502 });
            expect(JSON.stringify(result)).not.toContain("private meeting");
        });

        it("keeps a JSON error when the prompt has bracket-only lines", () => {
            // Summary prompts show their JSON shape, one brace per line.
            const prompt =
                'Answer in this shape:\n{\n  "summary": "...",\n  "keyPoints": []\n}\n\nTranscript: we agreed.';
            const stderr = `ERROR: ${JSON.stringify({
                type: "error",
                status: 400,
                error: { message: "model is not supported" },
            })}`;
            expect(parseCliError(stderr, prompt)).toEqual({
                message: "model is not supported",
                status: 400,
            });
            expect(diagnosticTail(stderr, prompt)).toContain(
                "model is not supported",
            );
        });

        it("redacts a run token and caps extracted messages", () => {
            const token = "lr1.run.signature";
            const stdout = JSON.stringify({
                type: "error",
                message: `failed with ${token}: ${"x".repeat(1000)}`,
            });
            const result = parseCliError(stdout, "", [token]);
            expect(result?.message).not.toContain(token);
            expect(result?.message).toContain("[redacted]");
            expect(result?.message.length).toBeLessThanOrEqual(600);
        });
    });

    describe("cliErrorStatus", () => {
        it.each([
            [400, 400],
            [404, 400],
            [422, 400],
            [401, 401],
            [403, 403],
            [429, 429],
            [500, 502],
            [undefined, 502],
        ])("maps upstream status %s to %s", (upstream, expected) => {
            expect(cliErrorStatus(upstream, "provider failed")).toBe(expected);
        });

        it("recognizes a usage or rate limit without a status", () => {
            expect(cliErrorStatus(undefined, "usage limit reached")).toBe(429);
            expect(cliErrorStatus(undefined, "rate limited")).toBe(429);
        });
    });

    describe("chatCompletion", () => {
        it("shapes a reply the openai SDK can read", () => {
            const body = chatCompletion(
                "claude-sonnet-5",
                '```json\n{"summary":"s"}\n```',
                "abc",
                1_700_000_000_000,
            );

            // This is the exact access path in generate-summary.ts.
            expect(body.choices[0].message.content).toBe('{"summary":"s"}');
            expect(body.choices[0].message.role).toBe("assistant");
            expect(body.choices[0].finish_reason).toBe("stop");
            expect(body.object).toBe("chat.completion");
            expect(body.model).toBe("claude-sonnet-5");
            expect(body.created).toBe(1_700_000_000);
        });

        it("omits usage when the CLI provided no counts or cost", () => {
            const body = chatCompletion("claude-sonnet-5", "hi", "abc");
            expect(body).not.toHaveProperty("usage");
        });

        it("includes the CLI's reported usage and cost", () => {
            const usage = {
                prompt_tokens: 100,
                completion_tokens: 50,
                total_tokens: 150,
                cost: 0.0123,
            };
            expect(
                chatCompletion("claude-opus-5-5", "hi", "abc", 0, usage).usage,
            ).toEqual(usage);
        });
    });

    describe("parseCodexUsage", () => {
        it("prices completed usage with the published cached-input rate", () => {
            const stdout = [
                JSON.stringify({ type: "thread.started", thread_id: "t" }),
                JSON.stringify({
                    type: "turn.completed",
                    usage: {
                        input_tokens: 1_000_000,
                        cached_input_tokens: 800_000,
                        cache_write_input_tokens: 0,
                        output_tokens: 100_000,
                    },
                }),
            ].join("\n");
            expect(parseCodexUsage(stdout, "gpt-5.6-luna")).toEqual({
                prompt_tokens: 1_000_000,
                completion_tokens: 100_000,
                total_tokens: 1_100_000,
                cost: 0.176,
            });
        });

        it("prices cache writes separately from uncached input", () => {
            const stdout = JSON.stringify({
                type: "turn.completed",
                usage: {
                    input_tokens: 1_000_000,
                    cached_input_tokens: 800_000,
                    cache_write_input_tokens: 100_000,
                    output_tokens: 100_000,
                },
            });
            expect(parseCodexUsage(stdout, "gpt-6-sol")).toEqual({
                prompt_tokens: 1_000_000,
                completion_tokens: 100_000,
                total_tokens: 1_100_000,
                cost: 1.61,
            });
        });

        it("prices gpt-6.1-sol with its own cached-input rate", () => {
            const stdout = JSON.stringify({
                type: "turn.completed",
                usage: {
                    input_tokens: 1_000_000,
                    cached_input_tokens: 800_000,
                    cache_write_input_tokens: 100_000,
                    output_tokens: 100_000,
                },
            });
            expect(parseCodexUsage(stdout, "gpt-6.1-sol")).toEqual({
                prompt_tokens: 1_000_000,
                completion_tokens: 100_000,
                total_tokens: 1_100_000,
                cost: 1.53,
            });
        });

        it.each([
            ["gpt-6.2-sol", 0.153],
            ["gpt-6.2-astra", 0.612],
        ])("prices %s at Standard short-context rates", (model, cost) => {
            const stdout = JSON.stringify({
                type: "turn.completed",
                usage: {
                    input_tokens: 120_000,
                    cached_input_tokens: 80_000,
                    cache_write_input_tokens: 30_000,
                    output_tokens: 5_000,
                },
            });
            expect(parseCodexUsage(stdout, model)).toEqual({
                prompt_tokens: 120_000,
                completion_tokens: 5_000,
                total_tokens: 125_000,
                cost,
            });
        });

        it("keeps unknown models and incomplete usage unpriced", () => {
            const stdout = JSON.stringify({
                type: "turn.completed",
                usage: {
                    input_tokens: 10,
                    cached_input_tokens: 0,
                    output_tokens: 5,
                },
            });
            expect(parseCodexUsage(stdout, "codex")).toEqual({
                prompt_tokens: 10,
                completion_tokens: 5,
                total_tokens: 15,
            });
            expect(parseCodexUsage(stdout, "gpt-6-sol")).toEqual({
                prompt_tokens: 10,
                completion_tokens: 5,
                total_tokens: 15,
            });
            const completeUsage = JSON.stringify({
                type: "turn.completed",
                usage: {
                    input_tokens: 10,
                    cached_input_tokens: 0,
                    cache_write_input_tokens: 0,
                    output_tokens: 5,
                },
            });
            expect(parseCodexUsage(completeUsage, "gpt-9-unpriced")).toEqual({
                prompt_tokens: 10,
                completion_tokens: 5,
                total_tokens: 15,
            });
            expect(parseCodexUsage("", "gpt-5.6-luna")).toBeNull();
        });
    });

    /**
     * One request may call the tools of one MCP server and answer in a JSON
     * Schema. The tools' URL is the bridge's own setting; the request brings
     * only a token and the tool names.
     */
    describe("tools and JSON Schema", () => {
        const URL = "http://app:3000/api/mcp/learn";
        const schema = {
            type: "object",
            properties: { speakers: { type: "array" } },
        };
        const valuesOf = (args: string[], flag: string) =>
            args.flatMap((arg, i) => (arg === flag ? [args[i + 1]] : []));

        it("reads the schema and the MCP extension, with the URL from the bridge's env", () => {
            expect(
                parseExtensions(
                    {
                        response_format: {
                            type: "json_schema",
                            json_schema: { name: "learn", schema },
                        },
                        mcp: {
                            token: "lr1.run-1.1.sig_-",
                            tools: ["find_entities", "get_entity"],
                        },
                    },
                    URL,
                ),
            ).toEqual({
                schema,
                mcp: {
                    url: URL,
                    token: "lr1.run-1.1.sig_-",
                    tools: ["find_entities", "get_entity"],
                },
            });
            // A draft declaration Claude's validator refuses is dropped.
            expect(
                parseExtensions(
                    {
                        response_format: {
                            type: "json_schema",
                            json_schema: {
                                schema: {
                                    $schema:
                                        "https://json-schema.org/draft/2020-12/schema",
                                    ...schema,
                                },
                            },
                        },
                    },
                    URL,
                ).schema,
            ).toEqual(schema);
            expect(parseExtensions({}, URL)).toEqual({
                schema: null,
                mcp: null,
            });
        });

        it("takes other servers' base64 tokens and tool names", () => {
            const mcp = {
                token: "aGVsbG8+d29/bGQ=",
                tools: ["search-records", "getUser"],
            };
            expect(parseExtensions({ mcp }, URL).mcp).toEqual({
                url: URL,
                ...mcp,
            });
        });

        it("redacts the token from an error the CLI reports without a message", () => {
            expect(() =>
                parseClaudeEnvelope(
                    JSON.stringify({ is_error: true, subtype: "boom s3cret" }),
                    "claude",
                    { secrets: ["s3cret"] },
                ),
            ).toThrow("boom [redacted]");
        });

        it("still reads the field's old name, and prefers the new one", () => {
            const named = (tool: string) => ({ token: "t", tools: [tool] });
            expect(
                parseExtensions({ riffado_mcp: named("old") }, URL).mcp?.tools,
            ).toEqual(["old"]);
            expect(
                parseExtensions(
                    { mcp: named("new"), riffado_mcp: named("old") },
                    URL,
                ).mcp?.tools,
            ).toEqual(["new"]);
        });

        it("refuses tools where this bridge has no URL for them, and odd tokens or names", () => {
            const mcp = { token: "t", tools: ["find_entities"] };
            const refused = (payload: unknown, url = URL) => {
                try {
                    parseExtensions(payload, url);
                } catch (error) {
                    return (error as BridgeError).status;
                }
                return null;
            };
            expect(refused({ mcp }, "")).toBe(400);
            expect(refused({ mcp: { ...mcp, token: "a b" } })).toBe(400);
            expect(refused({ mcp: { ...mcp, token: "" } })).toBe(400);
            expect(refused({ mcp: { ...mcp, tools: ["a,b"] } })).toBe(400);
            expect(refused({ mcp: { ...mcp, tools: ["Bash(ls)"] } })).toBe(400);
            expect(refused({ mcp: { ...mcp, tools: [] } })).toBe(400);
            expect(
                refused({
                    response_format: {
                        type: "json_schema",
                        json_schema: { schema: "no" },
                    },
                }),
            ).toBe(400);
        });

        it("offers Claude exactly the named tools, pre-approved, from one MCP config and nothing else", () => {
            const args = buildArgs("claude", "claude-opus-5-5", [], "", {
                mcp: {
                    tools: ["find_entities", "get_entity"],
                    configPath: "/tmp/x/mcp.json",
                },
                schema: { json: JSON.stringify(schema) },
            });
            const names = [
                "mcp__tools__find_entities",
                "mcp__tools__get_entity",
            ];
            const at = args.indexOf("--tools");
            expect(args.slice(at + 1, at + 3)).toEqual(names);
            expect(args[at + 3]).toMatch(/^--/);
            const allowed = args.indexOf("--allowedTools");
            expect(args.slice(allowed + 1, allowed + 3)).toEqual(names);
            expect(args[allowed + 3]).toMatch(/^--/);
            expect(valuesOf(args, "--mcp-config")).toEqual(["/tmp/x/mcp.json"]);
            expect(args).toContain("--strict-mcp-config");
            expect(valuesOf(args, "--json-schema")).toEqual([
                JSON.stringify(schema),
            ]);
            // Still no sessions on disk, no settings files.
            expect(args).toContain("--no-session-persistence");
            expect(valuesOf(args, "--setting-sources")).toEqual([""]);
        });

        it("puts the token in the child's environment, never in the MCP config or argv", () => {
            const config = JSON.parse(claudeMcpConfig(URL));
            expect(config).toEqual({
                mcpServers: {
                    tools: {
                        type: "http",
                        url: URL,
                        headers: {
                            Authorization: `Bearer \${${MCP_TOKEN_ENV}}`,
                        },
                    },
                },
            });
            const codex = buildArgs("codex", "gpt-5.6-terra", [], "/tmp/o", {
                mcp: { url: URL, tools: ["find_entities"] },
                schema: { path: "/tmp/x/schema.json" },
            });
            expect(valuesOf(codex, "-c")).toEqual(
                expect.arrayContaining([
                    `mcp_servers.tools.url=${JSON.stringify(URL)}`,
                    `mcp_servers.tools.bearer_token_env_var="${MCP_TOKEN_ENV}"`,
                    'mcp_servers.tools.enabled_tools=["find_entities"]',
                ]),
            );
            expect(valuesOf(codex, "--output-schema")).toEqual([
                "/tmp/x/schema.json",
            ]);
            // The shell stays off with MCP on.
            expect(valuesOf(codex, "--disable")).toContain("shell_tool");
            expect(codex.at(-1)).toBe("-");
        });

        it("answers with Claude's structured output when a schema was asked for", () => {
            const stdout = JSON.stringify({
                result: "Done.",
                structured_output: { speakers: [] },
            });
            expect(
                parseClaudeEnvelope(stdout, "claude", { structured: true }),
            ).toEqual({ content: '{"speakers":[]}', usage: null });
            expect(parseClaudeEnvelope(stdout)).toEqual({
                content: "Done.",
                usage: null,
            });
        });

        it("gives Codex the schema without regex patterns, on which it stalls", () => {
            expect(
                schemaForCodex({
                    type: "object",
                    properties: {
                        start: { type: "string", pattern: "^\\d+$" },
                        list: {
                            type: "array",
                            items: { type: "string", pattern: "x" },
                        },
                    },
                }),
            ).toEqual({
                type: "object",
                properties: {
                    start: { type: "string" },
                    list: { type: "array", items: { type: "string" } },
                },
            });
        });

        it("redacts the token from anything it could reach", () => {
            expect(
                redact("401 for Bearer lr1.x.y and lr1.x.y", ["lr1.x.y"]),
            ).toBe("401 for Bearer [redacted] and [redacted]");
            expect(redact("nothing", [""])).toBe("nothing");
        });
    });
});
