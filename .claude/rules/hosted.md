---
paths:
  - "src/lib/hosted/**"
  - "src/app/*hosted*/**"
  - "src/app/api/stripe/**"
  - "src/lib/entitlements.ts"
  - "src/db/queries/billing.ts"
  - "src/lib/transcription/included-provider.ts"
  - "src/app/api/v1/**"
  - "src/lib/v1/**"
  - "src/lib/webhooks/**"
  - "src/lib/rate-limit.ts"
  - "src/lib/auth-request.ts"
---

# The public API, egress, and the hosted mode being removed

## The public API is a contract

The external API at `/api/v1/*` (automation API, personal API keys, signed webhooks), webhook
payloads, the token format, and API behavior under load are a contract with people's automations.
Change them additively; anything else is a breaking change with a migration note. The meeting
recorder extension also calls `/api/v1/recorder/*` and `/api/v1/recording-sessions/*`
(`.claude/rules/recorder-extension.md`).

- **Secrets at rest.** High-entropy secrets (API tokens) are hashed with HMAC keyed off
  `API_TOKEN_HASH_SECRET`, falling back to `BETTER_AUTH_SECRET` (see `src/lib/auth-request.ts`), not
  plain SHA-256. Never reuse `ENCRYPTION_KEY` for HMAC; that key is reserved for AES-GCM at-rest
  encryption via `src/lib/encryption.ts`.
- **Rate limiting on `/api/v1/*`.** Per token and per IP (`src/lib/rate-limit.ts`). Required before a
  new write endpoint or a new external surface is exposed.

The multi-process, multi-tenant and per-user-fairness rules apply to all background work and are in
`AGENTS.md`.

## Requests to addresses people enter

A signed-in person can make the server send a request: to an AI provider or to a webhook. A homelab
`http://ollama:11434` or `http://n8n:5678/...` over the docker bridge must work by default, so the
limits are settings the operator turns on:

- **AI providers: `AI_PROVIDER_ALLOWED_HOSTS`**, checked when a provider is saved and on every request
  (`src/lib/ai/validate-base-url.ts`, `src/lib/ai/provider-fetch.ts`). See
  `.claude/rules/ai-providers.md`.
- **Webhooks: `WEBHOOKS_REQUIRE_PUBLIC_TARGETS`.** Public HTTPS targets only, with the connection pinned
  to the checked addresses (`src/lib/net/public-target.ts`).

A new kind of request to an address a person enters gets the same: resolve, check, pin, no redirects.

## The hosted mode is being removed

The multi-tenant service upstream Riffado operates (`IS_HOSTED=true`, billing, administration,
campaigns, Mynah) is no longer supported here: an instance that turns it on refuses to start
(`validateEnv()` in `src/lib/env.ts`). Its public pages, analytics, administration, campaigns and
newsletter are already gone. Why, and what replaces it:
`documentation/adr/2026-12-18-no-hosted-mode-hosts-allow-list.md`.

- The code behind `IS_HOSTED` cannot run any more. It goes in separate pull requests; removing it is
  no regression. Do not extend it, fix it, or add a new branch on the switch.
- When a shared file loses the switch, keep what self-host does today (`IS_HOSTED` is `false`).
- The database tables stay until a separate decision (`.claude/rules/database.md`). `admin_action_log`
  is not one of them: every change of the Organization's AI providers writes to it.
- Protections that look hosted-only but serve every instance stay: the caller check on every query,
  fair queues, rate limits, `DISABLE_REGISTRATION`, and the `suspendedAt` checks (set in the database
  by the operator; nothing in the app writes the column any more).
- **Never claim compliance we don't own** (`AGENTS.md`, Product invariants).
