# agent-bridge

An OpenAI-compatible `chat/completions` endpoint backed by the **Claude Code** and **Codex** CLIs, so an application can use a Claude or ChatGPT *subscription* instead of a metered API key.

```
your application ──http──▶ agent-bridge :8787/v1/chat/completions
                             │
                             ├─▶ claude --print      ─▶ Claude subscription
                             └─▶ codex exec          ─▶ ChatGPT subscription
```

The bridge is a general wrapper and knows nothing about the applications that call it. Anything that can talk to an OpenAI-compatible base URL can use it. Beyond plain completions it passes on [pictures](#pictures), a JSON Schema for the answer, and the [tools of one MCP server](#tools-and-json-schema) you allow.

## Setup

**1. Add the service** to your application's compose file, see [Compose service](#compose-service).

**2. Generate a bridge token** and put it in the `.env` next to that compose file:

```sh
echo "BRIDGE_TOKEN=$(openssl rand -hex 32)" >> .env
```

**3. Build and start it:**

```sh
docker compose up -d --build agent-bridge
```

**4. Authenticate each CLI**, once. See [Authentication](#authentication) below. This is the only fiddly step, because the container has no browser and publishes no port.

**5. Verify before wiring anything up.** Run `smoke.sh` from the directory of the compose file; it calls `docker compose` there and reads `BRIDGE_TOKEN` from `./.env`:

```sh
/path/to/agent-bridge/smoke.sh
```

This checks both CLIs run, both are authenticated *against a subscription*, `/health` answers, each backend completes a real round trip, keeps to a JSON Schema, takes the request's system prompt and sees attached pictures, and that those round trips left no session files behind (see [Hardening](#hardening-no-built-in-tools-no-persistence)). It fails with the CLI's own error rather than a 502 three layers up. With one subscription only, run `smoke.sh claude` or `smoke.sh codex`.

**6. Point your application at it:** base URL `http://agent-bridge:8787/v1`, API key `BRIDGE_TOKEN`, and a [model id](#model-routing) such as `claude-sonnet-5-6` or `gpt-6-luna`. Text and pictures go in, text comes out; the bridge takes no audio.

## Building the image

**Do not publish the image.** It bundles both vendor CLIs, and they are licensed differently: `@openai/codex` is Apache-2.0, but `@anthropic-ai/claude-code` declares `SEE LICENSE IN README.md`, which points at [Anthropic's Commercial Terms](https://www.anthropic.com/legal/commercial-terms): proprietary, granting no redistribution right. A public image containing it would republish Anthropic's client. Build it yourself and keep it where only you can pull it.

```sh
docker build -t agent-bridge:local /path/to/agent-bridge
```

The Dockerfile pins the CLI versions the bridge was last tested with. To use others, pass both:

```sh
docker build -t agent-bridge:local \
  --build-arg CLAUDE_CODE_VERSION=x.y.z \
  --build-arg CODEX_VERSION=x.y.z \
  /path/to/agent-bridge
```

An empty value or `latest` means the pinned default, never the newest release: a container holding credentials for two paid subscriptions should not be the first to run a new one. Run `smoke.sh` after every rebuild: it tells you whether the CLI still accepts the bridge's [hardening flags](#hardening-no-built-in-tools-no-persistence) and still keeps sessions off disk.

## Compose service

The bridge must join the compose project of the application that calls it, because `http://agent-bridge:8787/v1` only resolves inside that project's network:

```yaml
services:
  agent-bridge:
    image: agent-bridge:local
    build: /path/to/agent-bridge     # or leave out and build the tag yourself
    restart: unless-stopped
    # Reaps what a killed CLI leaves behind.
    init: true
    # Named variables only, never `env_file: .env`: that would hand this
    # container your application's own secrets.
    environment:
      BRIDGE_TOKEN: ${BRIDGE_TOKEN:?set BRIDGE_TOKEN in .env}
      CLAUDE_CODE_OAUTH_TOKEN: ${CLAUDE_CODE_OAUTH_TOKEN:-}
      BRIDGE_MAX_CONCURRENCY: ${BRIDGE_MAX_CONCURRENCY:-1}
      BRIDGE_TIMEOUT_MS: ${BRIDGE_TIMEOUT_MS:-300000}
      # Extra CLI flags, see "Extra arguments for the CLIs".
      CLAUDE_EXTRA_ARGS: ${CLAUDE_EXTRA_ARGS:-}
      CODEX_EXTRA_ARGS: ${CODEX_EXTRA_ARGS:-}
      # Only for tools, see "Tools and JSON Schema".
      BRIDGE_MCP_URL: ${BRIDGE_MCP_URL:-}
      # Only for a model on your own server, see "Your own model server".
      BRIDGE_PRIVATE_MODELS: ${BRIDGE_PRIVATE_MODELS:-}
      BRIDGE_PRIVATE_BASE_URL: ${BRIDGE_PRIVATE_BASE_URL:-}
      BRIDGE_PRIVATE_API_KEY: ${BRIDGE_PRIVATE_API_KEY:-}
      BRIDGE_PRIVATE_CONTEXT_TOKENS: ${BRIDGE_PRIVATE_CONTEXT_TOKENS:-131072}
    volumes:
      - agent_creds:/home/node
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8787/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 30s
      timeout: 5s
      start_period: 10s
      retries: 3

volumes:
  agent_creds:
```

Three things that are easy to get wrong here:

- **No `ports:`.** The bridge spends your subscription, so only services on the compose network should reach it.
- **No `user:`**, even if your other services set one. The image runs as its own `node` user, which owns `/home/node`; forcing a different uid makes the directory the CLIs rewrite their tokens in read-only.
- A variable set only in `.env` does nothing until the service lists it under `environment:`.

Prove the wiring from a container of your application (here `app`, with Node in it) before going further:

```sh
docker compose exec app node -e \
  "fetch('http://agent-bridge:8787/health').then(r=>r.json()).then(j=>console.log(j))"
```

## Authentication

Both flows below are **headless**: you authorize on whatever machine has a browser, and the credential lands in the `agent_creds` volume, where the CLIs refresh it in place. Neither needs a browser or an open port inside the container.

If the service is already running, use `docker compose exec agent-bridge <cmd>` — same volume, no second container, and the server keeps serving while you log in. The `docker compose run --rm` form below is for the case where it is not up; it mounts the same named volume, so either way the credential persists.

### Claude

Either put a long-lived token in `.env` — nothing to do inside the container, compose passes it through:

```sh
claude setup-token          # on any machine with Claude Code installed
# paste the result into .env as CLAUDE_CODE_OAUTH_TOKEN, then:
docker compose up -d agent-bridge
```

…or log in from inside the container. `claude auth login` prints a URL and accepts a pasted code, which is what makes it work without a browser:

```sh
docker compose run --rm agent-bridge claude auth login
docker compose run --rm agent-bridge claude auth status
```

### Codex

Codex needs a login; it has no env-var equivalent. Use **`--device-auth`**:

```sh
docker compose run --rm agent-bridge codex login --device-auth
```

It prints a verification URL and a one-time code — open the URL anywhere, enter the code, and it polls until you're done.

Plain `codex login` (no flag) is the wrong call here: it starts a loopback callback server *inside the container* and waits for a browser to redirect to it. There is no browser in the container and nothing published, so it can never complete. `--device-auth` is the flag that exists for exactly this situation.

Verify, and read the answer carefully:

```sh
docker compose run --rm agent-bridge codex login status
```

`Logged in using ChatGPT` is what you want. **`Logged in using an API key` means you are on metered billing**, not your subscription — `codex login --with-api-key` writes a perfectly valid `auth.json` too, so the file existing proves nothing. `smoke.sh` checks for this.

### Revoking

```sh
docker compose run --rm agent-bridge codex logout
docker compose run --rm agent-bridge claude auth logout
docker compose down agent-bridge

# To wipe both credentials entirely. The volume carries the compose
# project name as a prefix, so look it up rather than guessing:
docker volume ls --filter name=agent_creds
docker volume rm <the name it printed>
```

## Hardening: no built-in tools, no persistence

What an application sends often quotes text from other people, and that text is untrusted input: a sentence in it can be written as an instruction to the agent. Both CLIs are coding agents, and by default they run with their full tool sets. A prompt injection could have the agent read the credentials in this container's volume and write them into the reply, which the requesting user then reads. Codex's `--sandbox read-only` blocks writes, not reads.

By default both CLIs also save every session to disk, in the credentials volume: the full prompt, outside the calling application's retention rules and never pruned. Both also have a cross-session memory (Claude Code's auto-memory is on by default; Codex's memories feature was off by default when this was tested). One bridge serves every user of an application from the same working directory, so a memory written during one user's request would be loaded into the next user's.

The bridge only turns a prompt into text, so it runs both CLIs without their own tools and saves nothing. These flags are built into `lib.mjs` (`buildArgs`), not left to `*_EXTRA_ARGS`.

**Claude Code**

| Flag | Effect |
|---|---|
| `--tools ""` | Empties the built-in tool set. `--allowedTools` would only pre-approve tools; this removes them. |
| `--strict-mcp-config` | Loads no MCP server (none is passed with `--mcp-config`). Needed on top of `--tools ""`, which leaves MCP tools in place. A request with [tools](#tools-and-json-schema) passes exactly one, yours. |
| `--setting-sources ""` | Reads no user, project or local settings file. A user `advisorModel` setting keeps a server-side advisor that forwards the whole conversation to another model; neither `--disallowedTools` nor `--settings` removes it. OAuth still works. |
| `--no-session-persistence` | No session file under `~/.claude/projects/`. |
| `--settings '{"autoMemoryEnabled":false,"disableClaudeAiConnectors":true}'` | No auto-memory (a `MEMORY.md` per working directory, loaded into every session), and no claude.ai connectors, the subscription account's own MCP servers. |

**Codex**

| Flag | Effect |
|---|---|
| `--ephemeral` | No rollout under `~/.codex/sessions/`, no thread history. |
| `--ignore-user-config` | Skips `~/.codex/config.toml`, so nothing in the volume can add an MCP server or re-enable a feature below. Auth still comes from `CODEX_HOME`. |
| `--disable shell_tool` | No shell commands. |
| `--disable view_image` | No reading local files into the conversation. |
| `--disable apps`, `--disable plugins` | No ChatGPT connectors, no plugin-provided tools or MCP servers. |
| `--disable multi_agent`, `browser_use`, `computer_use`, `image_generation` | No sub-agents, browser or desktop control, image generation. |
| `--disable memories`, `--disable goals` | No cross-session memories or goals. |
| `-c web_search="disabled"` | No web search, which would otherwise be a way out for anything the model read. |
| `-c history.persistence="none"` | No `~/.codex/history.jsonl`. `exec` did not write it in testing either. |

`--sandbox read-only` stays. Codex still offers `apply_patch`, which no flag in these versions removes, and the sandbox is what refuses its writes (`patch rejected: writing is blocked by read-only sandbox`). What Codex still sends the model is `apply_patch` inside its code-mode `exec` wrapper (a JavaScript isolate with no file system or network access), plus `wait` and `request_user_input`. Codex still creates `state_*.sqlite`, `logs_*.sqlite`, `goals_*.sqlite`, `memories_*.sqlite` and `queue_*.sqlite` on every run; none of them held prompt text in testing.

**What this does not cover.** An injected instruction can still shape the reply itself: a text can talk the model into a misleading answer. What it can no longer do is reach anything outside the prompt.

**How it was verified.** On Claude Code 2.1.270 and 2.1.281 and Codex 0.153.3 and 0.155.1, each flag is in the CLI's `--help`, each Codex feature name in `codex features list`, and each settings or config key in the CLI's own settings schema or config validation. Each CLI was then run with the exact argv `buildArgs` produces against a local stand-in for the vendor API (no model, no subscription), in a throwaway home with an MCP server configured, and the requests it sent and the files it left were inspected:

- Before: Claude Code offered 20 to 21 built-in tools (`Bash`, `Read`, `WebFetch`, `Write`, ...) plus the configured MCP server's, put an auto-memory section in its system prompt, and left the prompt in `projects/<cwd>/<session>.jsonl`. Codex offered `exec_command`, `write_stdin`, `view_image`, `apply_patch`, goal tools and MCP resource tools, and left the prompt in `sessions/`, `thread_history_*.sqlite` and `state_*.sqlite`.
- After: Claude Code offered no tools and no auto-memory, and no file held the prompt. Codex offered only what is listed above, and no file held the prompt.

The stand-in logs in with an API key, so what only loads for a subscription login (claude.ai connectors, ChatGPT apps, hosted tools) could not be observed; those are switched off by the flags above but were not seen being switched off.

**Upgrading the CLIs.** A flag the installed version does not know fails every request, and Codex's `--disable` refuses a feature name it does not recognise (`Unknown feature flag: ...`). That is deliberate: a renamed feature fails loudly instead of quietly handing the shell back. A `-c` key it no longer knows is silently ignored, so `smoke.sh` checks the two that matter most by their effect: the system message reaches the model, and naming a skill in the text loads nothing. Run `smoke.sh` after every CLI upgrade.

### Purging session data from before this fix (optional)

**Nothing needs to be deleted.** The hardening stops new session data from being written; what earlier bridges left in the credentials volume simply stays there. Leaving it alone is a perfectly valid choice, and the bridge never deletes anything itself.

If you do want it gone, read this first:

- **Only purge a dedicated volume.** The commands below delete directories under `/home/node/.claude` and `/home/node/.codex`. That is safe only when `/home/node` is the bridge's own Docker volume (`agent_creds` in the compose service above). If your setup bind-mounts a personal home directory, or your own `~/.claude` / `~/.codex`, into the container, **do not run them**: they would delete your own coding sessions, history and memories along with the bridge's. Step 2 checks this.
- **Back up first.** Step 3 writes the whole volume to a tarball you can restore.

The commands remove saved sessions, thread history and memories, and keep the login credentials (`.claude/.credentials.json`, `.codex/auth.json`) and configuration (`.claude.json`, `settings.json`, `config.toml`, `models_cache.json`). Run them from the directory whose compose project owns the bridge.

```sh
# 1. Stop the bridge, so no CLI has these files open.
docker compose stop agent-bridge

# 2. Check what /home/node is. Continue only if it prints
#    "volume <project>_agent_creds -> /home/node" and no "bind" line.
docker inspect "$(docker compose ps -a -q agent-bridge)" \
  --format '{{range .Mounts}}{{.Type}} {{if .Name}}{{.Name}}{{else}}{{.Source}}{{end}} -> {{.Destination}}{{"\n"}}{{end}}'

# 3. Back the volume up (mounted read-only). Use the volume name step 2
#    printed.
docker run --rm -v <volume>:/v:ro -v "$PWD":/backup alpine \
  tar czf /backup/agent-creds-$(date +%F).tgz -C /v .

# 4. Look.
docker compose run --rm --no-deps agent-bridge \
  sh -c 'ls -la /home/node/.claude /home/node/.codex'

# 5. Delete.
docker compose run --rm --no-deps agent-bridge sh -c '
  cd /home/node/.claude &&
    rm -rf projects file-history tasks plans agent-memory session-env \
           shell-snapshots paste-cache debug history.jsonl
  cd /home/node/.codex &&
    rm -rf sessions session_index.jsonl history.jsonl memories \
           shell_snapshots generated_images \
           thread_history_*.sqlite* state_*.sqlite* memories_*.sqlite* \
           goals_*.sqlite* queue_*.sqlite* logs_*.sqlite*
'

# 6. Start it again and confirm both logins survived.
docker compose up -d agent-bridge
docker compose exec agent-bridge claude auth status
docker compose exec agent-bridge codex login status
```

To undo, stop the bridge and restore the tarball into the volume:
`docker run --rm -v <volume>:/v -v "$PWD":/backup alpine tar xzf /backup/agent-creds-<date>.tgz -C /v`.

What those are:

- **`.claude/projects/`** holds one JSONL file per session, under `projects/-work/` for this bridge, and the auto-memory under `projects/-work/memory/`. It is where the prompts were found in testing. `file-history`, `tasks`, `plans`, `agent-memory`, `session-env`, `shell-snapshots`, `paste-cache`, `debug` and `history.jsonl` hold state from the tools the bridge used to allow; none of them is needed to log in.
- **`.codex/sessions/`**, **`thread_history_*.sqlite*`** and **`state_*.sqlite*`** held the prompt in testing (the thread history, and the `title`, `first_user_message` and `preview` columns of the state database's `threads` table). `memories/` and `memories_*.sqlite*` hold memories, `goals_*` and `queue_*` goal and queued-message state, `logs_*` per-session logs. Codex recreates the SQLite files it needs on its next run.

Files an agent may have written into `/work` are in the container's own filesystem, not the volume; recreating the container (which a rebuild does) discards them.

## Tools and JSON Schema

A request can ask for an answer in a JSON Schema, and can let the model call tools of one MCP server over HTTP while it works. Two fields do that:

- `response_format: {"type": "json_schema", "json_schema": {"schema": {...}}}`, as in the OpenAI API. Claude gets `--json-schema` and the bridge returns its `structured_output`; Codex gets `--output-schema` (a `0600` file).
- `mcp: {"token": "<bearer token>", "tools": ["search", ...]}`, the bridge's own extension: the token for the MCP server and the names of the 1 to 16 tools the model may call (letters, digits, `_` and `-`). **The URL is never the request's:** it is `BRIDGE_MCP_URL`, and without it the bridge refuses such a request (400).

```sh
curl http://agent-bridge:8787/v1/chat/completions \
  -H "Authorization: Bearer $BRIDGE_TOKEN" -H "Content-Type: application/json" -d '{
    "model": "claude-sonnet-5-6",
    "messages": [{"role": "user", "content": "Which customer is meant by Acme?"}],
    "mcp": {"token": "example-token", "tools": ["search"]}
  }'
```

| | Claude Code | Codex |
|---|---|---|
| Tools | `--tools` and `--allowedTools` list exactly `mcp__tools__<tool>`; nothing built in | the one server via `-c mcp_servers.tools.url=…`, with only the requested tools of that server (`enabled_tools`); Codex adds its own helpers for listing and reading MCP resources; the shell and every other feature stay disabled |
| Server | `--strict-mcp-config --mcp-config <0600 file>` with one HTTP server | `--ignore-user-config` keeps any other out |
| Token | `Authorization: Bearer ${BRIDGE_MCP_TOKEN}` in the file, expanded by the CLI from its environment | `-c mcp_servers.tools.bearer_token_env_var="BRIDGE_MCP_TOKEN"` |

What your MCP server should do:

- **Mark read-only tools with `annotations.readOnlyHint: true`.** Some Codex versions refuse every other tool in a run that cannot ask for approval. Offer read-only tools where you can: an instruction hidden in the input can make the model call them.
- **Issue a token per request or job**, short-lived and limited to what that user may see. The bridge keeps it in the child's environment only: never in argv or a file, redacted from error text, never logged. The temp files go when the request ends.

Send a schema's `pattern` rules if you like, but check the answer against them yourself: the bridge leaves them out for Codex, whose constrained decoding stalls on them.

The field was called `riffado_mcp` and the variable `BRIDGE_LEARN_MCP_URL` before; both old names still work.

## Pictures

A user message may carry up to 20 pictures as `image_url` parts with a `data:` URL (JPEG, PNG or WebP in base64). A picture by address, of another type or in another role is refused with 400: the bridge never fetches anything a request names. So is a cut-off file, because both CLIs replace a picture they cannot read with a note to the model and still report success. When the vendor refuses a picture, Claude Code asks again without it; the bridge notices and answers 400, so the caller can decide to ask again without pictures. What still goes unnoticed: a complete file with damage inside, and a picture Codex leaves out, for example because its model takes text only.

| | Claude Code | Codex |
|---|---|---|
| How | on stdin, `--input-format stream-json` with `--output-format stream-json --verbose`; each picture stands where the request has it | a `0600` file in the request's private temp directory, `--image <file>`; the prompt names it `[Image #1]`, which is also how Codex labels it |
| Afterwards | nothing on disk | the directory is deleted when the request ends, before the container stops, and on start if the bridge was killed |

The hardening flags are the same as for a request without pictures. Codex's `view_image` tool stays off, so the model still cannot open a file.

`GET /health` answers `"images": true`. An older bridge dropped pictures silently, so a caller that may meet one can check this first.

Verified with Claude Code 2.1.337 and 2.1.358 and Codex 0.174.0 and 0.180.0: against a local stand-in for the vendor API, both pictures reached the model request, Claude Code was offered no tool, and no file held the prompt afterwards. Claude Code recompresses a large picture itself (a 1.7 MB JPEG went out as 0.4 MB); seven of them, 12 MB together, all arrived. With the newer two and real models (`claude-haiku-5-5`, `claude-sonnet-5-6`, `gpt-6-luna`), all six captioned pictures behind a 20 kB prompt were matched to their numbers in every one of five runs.

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `BRIDGE_TOKEN` | *(required)* | Bearer token. The bridge refuses to start without it. |
| `BRIDGE_MCP_URL` | — | The one MCP server whose tools a request may use, e.g. `http://app:3000/mcp`. Unset, requests cannot use tools. See [Tools and JSON Schema](#tools-and-json-schema). |
| `CLAUDE_CODE_OAUTH_TOKEN` | — | From `claude setup-token`. Optional if you logged in interactively. |
| `BRIDGE_MAX_CONCURRENCY` | `1` | Each request spawns a model session drawing on the same rolling window as your interactive coding. |
| `BRIDGE_TIMEOUT_MS` | `300000` | Per request. The child is SIGKILLed on expiry, and when the caller goes away. A long input with tools can need several minutes more. |
| `BRIDGE_MAX_BODY_BYTES` | `20000000` | The largest request the bridge reads. Pictures count in base64. |
| `CLAUDE_EXTRA_ARGS` / `CODEX_EXTRA_ARGS` | — | Extra flags, space-separated, applied verbatim after the bridge's own. |
| `BRIDGE_PRIVATE_MODELS` | — | Comma-separated model ids of your own server, run through Codex. See [Your own model server](#your-own-model-server). |
| `BRIDGE_PRIVATE_BASE_URL` | — | That server's address ending in `/v1`. Required with `BRIDGE_PRIVATE_MODELS`. |
| `BRIDGE_PRIVATE_API_KEY` | — | Its bearer token, when it asks for one. Stays in the bridge process; the CLI never sees it. |
| `BRIDGE_PRIVATE_CONTEXT_TOKENS` | `131072` | The models' context window. |
| `CLAUDE_BIN` / `CODEX_BIN` | `claude` / `codex` | Override to test a different build. |

### The extra-args escape hatch

The flags the bridge is unsafe without are built in (see [Hardening](#hardening-no-built-in-tools-no-persistence)). `CLAUDE_EXTRA_ARGS` / `CODEX_EXTRA_ARGS` are for anything else, adopted with an env change instead of an image rebuild. A flag the installed binary doesn't recognise is a **hard failure** on every request, not a warning, so confirm it against your installed version first:

```sh
docker compose exec agent-bridge claude --help
# then, in .env:
CLAUDE_EXTRA_ARGS=--effort low
```

They are appended after the built-in flags, so they can override them. Do not use them to hand tools or session persistence back. Codex settings belong here too, as `-c key=value`: the bridge runs Codex with `--ignore-user-config`, so a `config.toml` in the volume is not read.

Underneath the flags, the CLIs run as a non-root user with `/work`, an empty directory, as their working directory.

## Model routing

One sidecar serves both CLIs; the `model` field picks the backend.

| Model id | Backend |
|---|---|
| `claude…` (e.g. `claude-sonnet-5`, `claude-haiku-4-5-20251001`) | Claude Code CLI |
| `codex…`, `gpt-…` (any GPT model id, e.g. `gpt-6.2-sol`) | Codex CLI |
| exactly `claude` or `codex` | that CLI, with **no `--model`** — the account's own default |
| an id listed in `BRIDGE_PRIVATE_MODELS` | Codex CLI, on your own server |
| anything else | **400** |

Every valid id starting with `gpt-` routes to Codex and passes through to the CLI unchanged, so the usable set tracks whatever the installed CLI supports rather than a list this bridge has to keep current. Ids outside the `claude…`, `codex…`, and `gpt-…` families, such as `llama3` or `mistral-large`, return 400.

### Pin a cheap model; the default is the expensive one

Asking for exactly **`claude`** or **`codex`** makes the bridge omit `--model`, so each CLI resolves whatever your plan grants. Convenient, but **the CLI then picks its own default, which has been the account's most capable model** (on a ChatGPT plan, `gpt-6-astra` when this was tested). Most requests do not need that, and it draws on the same rolling window as your interactive coding.

Name a model instead, for example `gpt-6-luna`, which the catalog describes as a "Fast and affordable model for easier tasks". To see what your own account offers:

```sh
docker compose exec -T agent-bridge node -e '
const j = JSON.parse(require("fs").readFileSync("/home/node/.codex/models_cache.json","utf8"));
for (const m of (j.models || j)) {
  if (m.visibility === "list") console.log(m.slug, "--", m.description);
}
'
```

That cache is written after login and reflects your plan. If a pinned slug is not in it, the run fails with the backend's own message (`The '<slug>' model is not supported when using Codex with a ChatGPT account.`) — loud, which is what you want; the alternative is failing expensively.

Slugs are gated by tier, and the failure is not graceful: `gpt-5-codex` is refused outright on a ChatGPT account —

```
The 'gpt-5-codex' model is not supported when using Codex with a ChatGPT account.
```

— while the same CLI, given no `--model`, resolved `gpt-6-astra` on the same account.

Any routed id other than a bare backend id passes through to the CLI unchanged.

## Your own model server

A model on your own hardware can use the [tools](#tools-and-json-schema) too. With it and an MCP server of your own, nothing leaves your network. Name it and its server in the bridge's environment:

```sh
BRIDGE_PRIVATE_MODELS=my-model
BRIDGE_PRIVATE_BASE_URL=http://vllm.example.com:8000/v1
```

The name must not start with `claude`, `codex` or `gpt-`; the bridge refuses to start with one that does, so that a lost setting can never send your text to a hosted model of the same name.

Your application then asks for `my-model` like for any other. For requests without tools the bridge adds nothing: an application can talk to such a server directly.

The server must offer the Responses API with function calling and JSON Schema output. Codex groups MCP tools in a `namespace` and sends the answer's schema with every step; vLLM 0.22 understood neither, so its model saw no usable tool and made up ids. `responses-adapter.mjs` sits between the two on loopback for the length of one run: it passes the tools on as plain functions, turns calls back into Codex's form, and asks for the schema in a last step without tools. It answers only under a random path given to that one CLI, and refuses a call to a tool the request did not name. The bridge also repeats after the input that the model should make the tool calls its instructions ask for, because a small model forgets it behind a long text. The hardening flags stay the same.

For these models, the bridge forwards the caller's `max_completion_tokens` (or `max_tokens` if unset) as `max_output_tokens` on each Responses API request. The value must be a positive safe integer. Invalid values are ignored. The limit applies separately to tool steps, history summaries and the final answer. When the server reports `incomplete` with reason `max_output_tokens`, the bridge ends the run and returns HTTP 200 with `finish_reason: "length"`, any partial text and known usage. It discards unfinished tool calls and logs `cut=1`.

**Check the results before you rely on them.** The adapter makes the lookups work, not the model good at using them. In a trial on long texts, a 26B mixture-of-experts model made dozens of lookups and still missed almost everything a large hosted model had found with them.

## Things worth knowing

**The request's system prompt replaces the CLI's own.** Each CLI brings a long system prompt for coding, and every request pays for it. The bridge writes the request's system messages to a `0600` file in the request's temp dir and passes it as Claude Code's `--system-prompt-file` or Codex's `model_instructions_file`. For Codex it also turns off the sandbox, environment, collaboration-mode and skills texts, and the bundled skills, which a text could otherwise call up by saying `$openai-docs`. A request without a system message keeps the CLI's own prompt. Measured on a two-sentence prompt, input tokens per call went from 2,983 to 750 with `claude-sonnet-5-6` and from 10,753 to 4,055 with `gpt-6.2-sol`; most of what Codex still sends is its built-in tool description. The saving is a fixed amount per call, so it matters most for short requests.

**These are coding agents, not completion endpoints.** Asked for bare JSON, an agent sometimes prefaces it with a sentence. The bridge compensates: `extractJson` pulls a JSON payload out of a fenced block or surrounding prose. Anything not recognisably JSON passes through untouched, so callers that want plain text are unaffected. To be sure of the shape, send a [JSON Schema](#tools-and-json-schema).

**`temperature` is dropped.** Claude Code and hosted Codex also ignore `max_tokens` and `max_completion_tokens` and use their own output limits. The bridge forwards token limits for [models on your own server](#your-own-model-server).

**Streaming is not supported.** The whole reply comes at once, so give your client a timeout longer than `BRIDGE_TIMEOUT_MS`.

**Rate limits are shared with your interactive coding.** Every request draws from the same rolling window as your terminal. `BRIDGE_MAX_CONCURRENCY=1` is the default for that reason; further requests wait in a queue. If your application sends several requests in parallel and waits for all of them, raise it to that number, or they run one after another.

**Usage and cost are estimates.** Claude Code's JSON result supplies token counts and `total_cost_usd`, which the bridge forwards. Codex's JSONL `turn.completed` event supplies token counts, and the bridge applies published Standard short-context API rates (up to 272K input tokens) for the listed GPT-5.6, GPT-6, GPT-6.1 and GPT-6.2 models, including cached input and 30-minute cache writes. These are API-equivalent values, not an allocation of your subscription fee or an authoritative bill. If a CLI omits usable data, the reply has no `usage`; if a Codex model has no known rate, it has tokens without a cost.

**Terms.** Both subscriptions are licensed for the individual subscriber's use, and neither vendor documents the headless token as a backend integration path. There's no SLA on the token flow and either vendor can change it. Keeping an API key as a fallback in your application is cheap insurance.

**The credentials volume is sensitive.** `agent_creds` holds `~/.claude` and `~/.codex` — live OAuth tokens for two paid accounts, which the CLIs rotate in place. Treat it like your most sensitive secret. It is why this is a separate container rather than code inside your application.

**The bridge publishes no port.** It is reachable only from other services on the compose network. Do not add a `ports:` mapping; the bearer token is the only thing between a caller and your subscription.

## Troubleshooting

`docker compose logs -f agent-bridge` shows the bridge side. On a non-zero exit, the bridge reads structured errors from the CLI's stdout first and falls back to stderr. Prompt text is removed, MCP tokens are redacted, and the diagnostic is bounded before it reaches either the response or the log. Invalid requests return 400, authentication failures preserve 401/403, usage and rate limits return 429 (with `Retry-After` when supplied), and unclassified failures return 502.

| Symptom | Cause |
|---|---|
| `connect ECONNREFUSED agent-bridge:8787` | Container isn't up. If the service sits behind a compose profile, a plain `docker compose up -d` skips it: start it by name. |
| `401 missing or invalid bearer token` | `BRIDGE_TOKEN` in `.env` and the API key in your application differ. The bridge compares them exactly. |
| `400 unknown model "llama3"` | The bridge only routes `claude…`, `codex…`, and `gpt-…` ids, and those in `BRIDGE_PRIVATE_MODELS`. |
| `400 … model is not supported` | The selected model is not available to the CLI's account. Choose a model listed by that account, or use the bare `claude` / `codex` id to let the CLI pick its default. |
| `429 … usage limit` | The CLI account has reached a usage or rate limit. The response carries `Retry-After` when the CLI supplied a usable delay. |
| `502 … exited with code 1: … unknown/unexpected argument` | A flag in `CLAUDE_EXTRA_ARGS` / `CODEX_EXTRA_ARGS`, or one of the built-in [hardening flags](#hardening-no-built-in-tools-no-persistence), isn't in the installed version. Check with `docker compose exec agent-bridge claude --help`; pin a version the hardening was verified against. |
| `502 … Unknown feature flag: <name>` | The installed Codex no longer knows a feature the bridge disables. Pin a verified version, then check `codex features list` for what the feature became before changing `lib.mjs`. |
| `smoke.sh`: `did not take the system prompt as sent` | The installed CLI ignores a setting the bridge relies on, or reports no token usage. Pin a verified version. |
| `smoke.sh`: `the round trips wrote session files` | The running image predates the hardening, or a flag stopped working in the installed CLI. Rebuild the image. Files written before that stay where they are; removing them is optional (see [Purging](#purging-session-data-from-before-this-fix-optional)). |
| `401` / `403` mentioning login or account access | Authentication or account access failed. Re-run the status commands under [Authentication](#authentication). |
| `502 … produced output that is not the expected JSON envelope` | The Claude CLI's `--output-format json` envelope changed shape. Pin the version and check `parseClaudeEnvelope` in `lib.mjs`. |
| `504 … exceeded BRIDGE_TIMEOUT_MS` | A long input against a slow model. Raise `BRIDGE_TIMEOUT_MS`. |
| The reply contains prose around the JSON | It wasn't recognisably JSON, so `extractJson` passed it through untouched. Send a JSON Schema, or try a stronger model. |
| Everything is slow when many requests come at once | Working as designed: `BRIDGE_MAX_CONCURRENCY=1` queues them so they don't burn the rolling window in parallel. |

## What only `smoke.sh` checks

Unit tests can cover the pure request and response logic in `lib.mjs`. Whether the installed CLIs accept the arguments, keep sessions off disk and answer with your subscription shows only in a running container. Run `smoke.sh` after every rebuild and CLI upgrade.
