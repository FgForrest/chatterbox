---
title: A person's MCP client can edit versioned processing profiles with explicit consent
date: 2027-01-02
updated: 2027-01-02 14:04
status: accepted
kind: feature
issues: []
prs: [645]
areas: [src/lib/mcp/tools/profiles.ts, src/lib/mcp/data/providers.ts, src/lib/profiles/folder-defaults.ts, src/lib/authz/catalog.ts]
supersedes: []
superseded-by: []
relates: [2026-10-19-processing-profiles-and-workflow, 2026-12-27-agent-passes-on-the-persons-decision]
---

# A person's MCP client can edit versioned processing profiles with explicit consent

A person can ask an AI client to inspect processing profiles, adapt prompts, choose existing
provider pins and set folder defaults within the person's app permissions.

## Why

Previously these changes required the web editor. A separate `profiles:manage` permission
lets operators grant profile access independently of recording and Almanac access.
Organization changes still require current curation. Service clients act without a
person's consent and receive none of these tools.

## Options considered

- **Write directly after stated consent (chosen).** The client shows the exact change and its
  effects before the person agrees. The app keeps earlier profile revisions, and the tools
  create, edit or set a folder choice without deleting profiles or items.
- **Store proposals for review.** Proposals provide a separate review surface and would support
  unattended drafting. They add a queue and a second apply step for changes already covered by
  version checks, revision history and consent in the conversation.

## Decision

Use direct writes with `explicit_user_consent: true`, the shared app permission checks and
the existing profile writer. Treat the consent claim as a statement from the client that the
server cannot independently verify.

Keep provider configuration in the app. A base URL determines where content is sent and can
carry credentials itself. MCP may identify a provider by its ID, expose an explicit set of
descriptive columns and select the provider for a step.

## Key technical details

The web route and MCP share the folder-default rules in `src/lib/profiles/folder-defaults.ts`.
An update with an old version returns the current version and changes nothing.
The initial OAuth challenge asks for `openid`. Resource discovery advertises `profiles:manage`
only when the issuer lists the client scope, so a realm without it continues to work.

## Verification

`src/tests/mcp/profiles.integration.test.ts` covers permissions, consent, argument validation,
copying, provider pins, prompt and language settings, revision conflicts and folder defaults.
`src/tests/folders/default-profiles-route.integration.test.ts` covers the web route.

## Related work

[Processing profiles](2026-10-19-processing-profiles-and-workflow/README.md) defines the
processing recipe. [The person's decision](2026-12-27-agent-passes-on-the-persons-decision.md)
sets the consent model for recording and Almanac proposals.

## Timeline

- **2027-01-02**: implemented profile tools and the separate permission.
