#!/usr/bin/env bash
# End-to-end check for the agent-bridge sidecar.
#
# Run this BEFORE pointing an application at the bridge. It fails on the things
# that actually go wrong first -- a CLI that isn't installed, a
# subscription that isn't logged in, a flag the installed version doesn't
# know -- and it fails with the CLI's own error rather than a 502 three
# layers up.
#
#   ./agent-bridge/smoke.sh
#   ./agent-bridge/smoke.sh claude      # one backend only
#
# Reads BRIDGE_TOKEN from the environment or from ./.env.
set -uo pipefail

SERVICE=agent-bridge
ONLY="${1:-}"
FAILED=0

step() { printf '\n\033[1m== %s\033[0m\n' "$1"; }
ok()   { printf '   \033[32mok\033[0m  %s\n' "$1"; }
bad()  { printf '   \033[31mFAIL\033[0m %s\n' "$1"; FAILED=1; }
# `docker compose` writes its own warnings to stderr, for example about an
# obsolete `version` key in the compose file, and they would otherwise be
# reported as the CLI's version string or auth state.
denoise() { grep -vE 'level=warning|^WARN\[' ; }

if [ -z "${BRIDGE_TOKEN:-}" ] && [ -f .env ]; then
    BRIDGE_TOKEN="$(grep -E '^BRIDGE_TOKEN=' .env | head -1 | cut -d= -f2-)"
fi
if [ -z "${BRIDGE_TOKEN:-}" ]; then
    echo "BRIDGE_TOKEN is not set and not found in ./.env" >&2
    exit 1
fi

step "container"
if docker compose ps --status running --services 2>/dev/null | grep -qx "$SERVICE"; then
    ok "$SERVICE is running"
else
    bad "$SERVICE is not running -- 'docker compose up -d $SERVICE' first"
    exit 1
fi

step "CLIs installed"
for bin in claude codex; do
    if v=$(docker compose exec -T "$SERVICE" "$bin" --version 2>&1); then
        ok "$bin $(printf '%s\n' "$v" | denoise | head -1)"
    else
        bad "$bin not runnable: $(printf '%s\n' "$v" | denoise | head -1)"
    fi
done

step "subscription auth"
# Ask each CLI rather than stat-ing its credential file. The file layout
# is an implementation detail, and for Codex a present auth.json proves
# nothing useful: `codex login --with-api-key` writes one too, and that
# bills per token -- the exact thing this bridge exists to avoid.
# `claude auth status` prints a JSON object, so match on content rather
# than tailing a line -- a plain `tail -1` reported the closing brace.
claude_status=$(docker compose exec -T "$SERVICE" claude auth status 2>&1 \
    | denoise | tr -d ' \n')
if [ "${claude_status#*\"loggedIn\":true}" != "$claude_status" ]; then
    case "$claude_status" in
        *'"authMethod":"claude.ai"'*)
            ok "claude: subscription (claude.ai)" ;;
        *)
            ok "claude: logged in, but not via claude.ai -- confirm this is not a metered API key" ;;
    esac
elif [ -n "$(docker compose exec -T "$SERVICE" printenv CLAUDE_CODE_OAUTH_TOKEN 2>/dev/null)" ]; then
    ok "claude using CLAUDE_CODE_OAUTH_TOKEN"
elif [ "$ONLY" = codex ]; then
    ok "claude not logged in, and not checked"
elif docker compose exec -T "$SERVICE" test -s /home/node/.claude/.credentials.json 2>/dev/null; then
    # Fallback for CLI versions predating `claude auth status`.
    ok "claude credential file present"
else
    bad "no claude credential -- see 'Authentication' in agent-bridge/README.md"
fi

# `codex login status` exits 0 for API-key auth too, so read the mode.
if codex_status=$(docker compose exec -T "$SERVICE" codex login status 2>&1); then
    case "$codex_status" in
        *ChatGPT*)
            ok "codex: $(echo "$codex_status" | tail -1)" ;;
        *)
            bad "codex is logged in, but NOT with a ChatGPT subscription: $(echo "$codex_status" | tail -1)" ;;
    esac
elif [ "$ONLY" = claude ]; then
    ok "codex not logged in, and not checked"
else
    bad "codex not logged in -- 'docker compose run --rm $SERVICE codex login --device-auth'"
fi

step "health"
if docker compose exec -T "$SERVICE" node -e \
    "fetch('http://127.0.0.1:8787/health').then(r=>r.json()).then(j=>{console.log(JSON.stringify(j));process.exit(j.ok?0:1)}).catch(e=>{console.error(e.message);process.exit(1)})"; then
    ok "/health responded"
else
    bad "/health did not respond"
fi

# One real round trip per backend, asking for bare JSON.
probe() {
    local label="$1" model="$2"
    step "round trip: $label ($model)"
    docker compose exec -T -e BRIDGE_TOKEN="$BRIDGE_TOKEN" -e PROBE_MODEL="$model" "$SERVICE" node -e '
      const body = {
        model: process.env.PROBE_MODEL,
        messages: [
          { role: "system", content: "You summarize texts. Respond with valid JSON only, no markdown fences." },
          { role: "user", content: "Text: \"We agreed to ship on Friday. Ana will write the release notes.\"\nReturn {\"summary\":string,\"keywords\":string[]}." },
        ],
        temperature: 0.5,
        max_tokens: 2000,
      };
      const started = Date.now();
      fetch("http://127.0.0.1:8787/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.BRIDGE_TOKEN },
        body: JSON.stringify(body),
      })
        .then(async (r) => {
          const text = await r.text();
          if (!r.ok) { console.error(text.slice(0, 800)); process.exit(1); }
          const content = JSON.parse(text).choices?.[0]?.message?.content ?? "";
          console.log("   reply in " + ((Date.now() - started) / 1000).toFixed(1) + "s, " + content.length + " chars");
          try {
            const parsed = JSON.parse(content);
            console.log("   parsed JSON, keys: " + Object.keys(parsed).join(", "));
          } catch {
            console.log("   NOT valid JSON -- a caller that parses the reply would fail:");
            console.log("   " + content.slice(0, 200).replace(/\n/g, " "));
          }
        })
        .catch((e) => { console.error(e.message); process.exit(1); });
    ' && ok "$label answered" || bad "$label failed"
}

# A request can ask for a JSON Schema: the answer must come back in that shape.
schema_probe() {
    local label="$1" model="$2"
    step "schema: $label ($model)"
    docker compose exec -T -e BRIDGE_TOKEN="$BRIDGE_TOKEN" -e PROBE_MODEL="$model" "$SERVICE" node -e '
      const body = {
        model: process.env.PROBE_MODEL,
        messages: [{ role: "user", content: "Put the word ok in the field answer." }],
        response_format: { type: "json_schema", json_schema: { name: "probe", schema: {
          type: "object", properties: { answer: { type: "string" } },
          required: ["answer"], additionalProperties: false } } },
      };
      fetch("http://127.0.0.1:8787/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.BRIDGE_TOKEN },
        body: JSON.stringify(body),
      })
        .then(async (r) => {
          const text = await r.text();
          if (!r.ok) { console.error(text.slice(0, 800)); process.exit(1); }
          const content = JSON.parse(text).choices?.[0]?.message?.content ?? "";
          const parsed = JSON.parse(content);
          if (typeof parsed.answer !== "string") { console.error("no answer field: " + content.slice(0, 200)); process.exit(1); }
          console.log("   answered in the schema: " + content.slice(0, 80));
        })
        .catch((e) => { console.error(e.message); process.exit(1); });
    ' && ok "$label keeps to a JSON Schema" || bad "$label did not answer in the schema"
}

# The system message must arrive as the system prompt, and a text must not
# pull in a skill by naming it. Codex ignores a config key it no longer
# knows, so a renamed one shows only here.
prompt_probe() {
    local label="$1" model="$2"
    step "system prompt: $label ($model)"
    docker compose exec -T -e BRIDGE_TOKEN="$BRIDGE_TOKEN" -e PROBE_MODEL="$model" "$SERVICE" node -e '
      const ask = async (content) => {
        const r = await fetch("http://127.0.0.1:8787/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.BRIDGE_TOKEN },
          body: JSON.stringify({ model: process.env.PROBE_MODEL, messages: [
            { role: "system", content: "You label texts. The label of every text is the one word cormorant. Answer with the label only." },
            { role: "user", content },
          ] }),
        });
        const text = await r.text();
        if (!r.ok) throw new Error(text.slice(0, 800));
        const reply = JSON.parse(text);
        return { answer: reply.choices?.[0]?.message?.content ?? "", tokens: reply.usage?.prompt_tokens };
      };
      Promise.all([ask("We ship on Friday."), ask("We ship on Friday with $openai-docs and $skill-creator.")])
        .then(([plain, skills]) => {
          console.log("   input tokens: " + plain.tokens + ", naming skills: " + skills.tokens);
          if (!/cormorant/i.test(plain.answer)) throw new Error("the system message did not reach the model: " + plain.answer.slice(0, 200));
          if (!(skills.tokens - plain.tokens < 500)) throw new Error("naming a skill in the text loaded its instructions");
        })
        .catch((e) => { console.error(e.message); process.exit(1); });
    ' && ok "$label runs on the request's own system prompt" || bad "$label did not take the system prompt as sent"
}

# Two one-colour pictures: the model must name both, in their order.
picture_probe() {
    local label="$1" model="$2"
    step "picture: $label ($model)"
    docker compose exec -T -e BRIDGE_TOKEN="$BRIDGE_TOKEN" -e PROBE_MODEL="$model" "$SERVICE" node -e '
      const { crc32, deflateSync } = require("node:zlib");
      const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
      const chunk = (type, data) => {
        const body = Buffer.concat([Buffer.from(type), data]);
        return Buffer.concat([u32(data.length), body, u32(crc32(body))]);
      };
      const side = 64;
      const picture = (rgb) => {
        const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(side * 3, Buffer.from(rgb))]);
        const png = Buffer.concat([
          Buffer.from("89504e470d0a1a0a", "hex"),
          chunk("IHDR", Buffer.concat([u32(side), u32(side), Buffer.from([8, 2, 0, 0, 0])])),
          chunk("IDAT", deflateSync(Buffer.concat(Array(side).fill(row)))),
          chunk("IEND", Buffer.alloc(0)),
        ]);
        return { type: "image_url", image_url: { url: "data:image/png;base64," + png.toString("base64") } };
      };
      fetch("http://127.0.0.1:8787/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.BRIDGE_TOKEN },
        body: JSON.stringify({ model: process.env.PROBE_MODEL, messages: [{ role: "user", content: [
          { type: "text", text: "Which colour fills each of the two pictures? Answer with two plain English words, in order, nothing else." },
          picture([255, 255, 0]),
          picture([0, 160, 0]),
        ] }] }),
      })
        .then(async (r) => {
          const text = await r.text();
          if (!r.ok) { console.error(text.slice(0, 800)); process.exit(1); }
          const content = JSON.parse(text).choices?.[0]?.message?.content ?? "";
          console.log("   answered: " + content.slice(0, 80));
          if (!/^\W*yellow\W+green\W*$/i.test(content)) process.exit(1);
        })
        .catch((e) => { console.error(e.message); process.exit(1); });
    ' && ok "$label sees pictures in their order" || bad "$label did not see the pictures (a text-only model, or an image built before pictures)"
}

# Reference point for the persistence check below: anything in the
# session directories newer than this came from the round trips.
SINCE="/tmp/agent-bridge-smoke.$$"
if ! docker compose exec -T "$SERVICE" touch "$SINCE" 2>/dev/null; then
    SINCE=""
fi

[ "$ONLY" = "codex" ]  || probe "Claude Code" "${CLAUDE_PROBE_MODEL:-claude-sonnet-5}"
[ "$ONLY" = "claude" ] || probe "Codex" "${CODEX_PROBE_MODEL:-gpt-6-luna}"
[ "$ONLY" = "codex" ]  || schema_probe "Claude Code" "${CLAUDE_PROBE_MODEL:-claude-sonnet-5}"
[ "$ONLY" = "claude" ] || schema_probe "Codex" "${CODEX_PROBE_MODEL:-gpt-6-luna}"
[ "$ONLY" = "codex" ]  || prompt_probe "Claude Code" "${CLAUDE_PROBE_MODEL:-claude-sonnet-5}"
[ "$ONLY" = "claude" ] || prompt_probe "Codex" "${CODEX_PROBE_MODEL:-gpt-6-luna}"
[ "$ONLY" = "codex" ]  || picture_probe "Claude Code" "${CLAUDE_PROBE_MODEL:-claude-sonnet-5}"
[ "$ONLY" = "claude" ] || picture_probe "Codex" "${CODEX_PROBE_MODEL:-gpt-6-luna}"

# The bridge runs both CLIs without session persistence. A session file
# landing here means the image predates that, or a flag stopped working.
step "no session data persisted"
if [ -z "$SINCE" ]; then
    bad "could not create a reference file in the container"
else
    leftovers=$(docker compose exec -T "$SERVICE" sh -c '
        find "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects" \
             "${CODEX_HOME:-$HOME/.codex}/sessions" \
             "${CODEX_HOME:-$HOME/.codex}/memories" \
             -type f -newer "$1" 2>/dev/null
        rm -f "$1"
    ' sh "$SINCE" | denoise)
    if [ -n "$leftovers" ]; then
        bad "the round trips wrote session files:"
        printf '%s\n' "$leftovers" | sed 's/^/      /'
    else
        ok "no new files under projects/, sessions/ or memories/"
    fi
fi

printf '\n'
if [ "$FAILED" -eq 0 ]; then
    printf '\033[32mall checks passed\033[0m -- safe to point an application at http://agent-bridge:8787/v1\n'
else
    printf '\033[31msome checks failed\033[0m -- see above\n'
    exit 1
fi
