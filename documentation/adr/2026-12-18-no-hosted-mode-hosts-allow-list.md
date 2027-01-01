---
title: The hosted mode and its included transcription go; hosting for strangers stays possible through separate settings, first an allow-list of AI provider hosts
date: 2026-12-18
updated: 2027-01-01 10:00
status: accepted
kind: refactor
issues: [576]
prs: [572, 573, 574, 575, 577]
areas: [src/lib/env.ts, src/lib/net/allowed-hosts.ts, src/lib/ai/provider-fetch.ts, src/lib/ai/validate-base-url.ts, src/lib/profiles/providers.ts, src/db/deprecated-columns.ts, src/db/queries/account-deletion.ts, docker-compose.yml, .env.example, AGENTS.md, .claude/rules/public-api.md]
supersedes: [2026-10-18-per-deployment-product-name, 2026-10-19-provider-defaults-and-no-fallback, 2026-10-22-agent-instructions-and-decision-records, 2026-10-22-security-assessment-hardening]
superseded-by: []
relates: []
---

# The hosted mode and its included transcription go; hosting for strangers stays possible through separate settings, first an allow-list of AI provider hosts

The code base carried a second product: the multi-tenant service upstream Riffado operates, switched on
by `IS_HOSTED=true`, with billing, an administration area, campaigns, marketing pages and an included
transcription service (Mynah). This repository never ran it. The maintainer decided to remove it
entirely, while keeping the door open for hosting Chatterbox for other people one day. An instance that
turns the mode on now refuses to start, and its one protection that a self-hosted instance may want,
the guard on AI provider addresses, became a setting of its own: `AI_PROVIDER_ALLOWED_HOSTS`, a list of
hosts, unset by default. The code behind the switch, and then the switch itself, were removed in five
pull requests.

## Why

- **It cost every change.** About 20,600 lines served only the hosted mode, with 8,900 lines of tests
  in their own folders. 89 shared files read the switch and 303 test files set it, so each feature had
  to answer for a mode nobody here could run or check.
- **The project has moved away from upstream.** The hosted contract (live paying users, a managed
  provider under its own name) bound decisions for a service somebody else operates from their own code.
- **One switch hid unrelated things.** `IS_HOSTED` chose a brand, a landing page and billing, but also
  whether a signed-in person may point the server at an address inside the operator's network. The last
  one matters to anyone who lets strangers sign up, with or without billing.

### Previous state

With `IS_HOSTED=true`, provider addresses had to be public, checked at save time and on every request
over a connection pinned to the checked addresses
([security assessment hardening](2026-10-22-security-assessment-hardening.md)). Without it there was no
check at all. `docker-compose.yml` never passed `IS_HOSTED` to the app, so an installation made from it
cannot have been in hosted mode by accident.

## Options considered

### Option A: a list of allowed hosts, unset by default (chosen)

Entries are `host`, `host:port`, `*.example.com`, or the word `public` for any address on the public
internet. A host named in the list may be private and is reached as it is; a host only `public` covers
keeps the old protection (public answers only, pinned connection).

- **Pros:** one setting fits a company that allows three approved services, an instance open to
  strangers, and the default without limits. A private service the operator runs, such as the agent
  bridge, sits next to `public` as one more entry.
- **Cons:** an operator with a list must remember the vendor hosts used without a base URL.

### Option B: an on/off switch `AI_REQUIRE_PUBLIC_TARGETS` (declined)

- **Pros:** the same shape as `WEBHOOKS_REQUIRE_PUBLIC_TARGETS`, and no list to keep.
- **Rejected because:** switched on, it also blocks the operator's own agent bridge and local models,
  which are the reason a private address is allowed at all. It says nothing to a company that wants only
  approved services. The maintainer proposed the list instead.

### Option C: delete the guard with the hosted mode (declined)

- **Pros:** the least code.
- **Rejected because:** whoever hosts Chatterbox for others later would have to know that the guard once
  existed. Without it, the text of an internal page can come back to a stranger as a transcript.

### Option D: ignore `IS_HOSTED=true` and start as self-hosted (declined)

- **Pros:** nothing stops an installation that still sets it.
- **Rejected because:** such an instance would silently lose the protections it relied on, with strangers
  already signed in. Refusing to start names what to set instead.

## Decision

**Chosen: Option A, with the mode removed and no mode switch in its place.** Hosting for strangers is a
matter of separate settings, each useful alone: `AI_PROVIDER_ALLOWED_HOSTS`,
`WEBHOOKS_REQUIRE_PUBLIC_TARGETS`, `SELF_HOST_MODE=local`, `DISABLE_REGISTRATION` and the rate-limit
proxy headers. If Chatterbox is ever offered as a service, what it needs beyond these (plans, billing)
is designed anew. The database tables of the hosted mode were dropped later (issue #576), because schema
changes are additive.

## Key technical details

- `src/lib/net/allowed-hosts.ts` parses and matches the list. `src/lib/env.ts` imports it, so it must
  stay free of `node:` modules.
- `src/lib/ai/validate-base-url.ts` decides (`checkProviderHost`, `checkVendorHost`); both the routes
  that save a provider and `src/lib/ai/provider-fetch.ts` ask it. A new adapter sends through
  `providerFetch`, or `vendorFetch` when the host is fixed in our code. Plain `fetch` goes around the
  list.
- `DEFAULT_ENDPOINTS` in `src/lib/ai/provider-presets.ts` holds the addresses used without a base URL.
  They are checked too, also when the provider is saved.
- **A named host wins over `public`.** It is the operator's word, so it is neither resolved nor pinned.
  That holds for wildcards too: whoever controls the DNS of a named domain decides where its requests go.
- **`public` keeps a five-minute idle timeout** on its pinned connection. A service that stays silent
  longer, as some long transcriptions do, has to be named as well.
- With any list set, redirects are refused: they would lead around it.
- A refusal is `INVALID_INPUT`/400 that names the host and the setting. It is not retried, and no other
  provider is tried instead.
- The embedding service, the identity provider and the other addresses only the operator sets stay
  outside the list.

## Verification

- `src/tests/net/allowed-hosts.test.ts`: entries, refused entries with a readable reason, and look-alike
  hosts that must not match.
- `src/tests/ai/provider-fetch.test.ts`, `src/tests/validate-base-url.test.ts` and
  `src/tests/ai/provider-public-target-routes.test.ts`: the guard's former hosted tests now run with the
  list `public`, next to new ones for named hosts and for an unset list.
- `src/tests/regressions/439-transcription-retry.test.ts`: over real sockets, a named host's redirect is
  refused and its target is never contacted. The same was checked by hand under Bun 1.4, which production
  runs; the request tests also pass under Node 22.20.
- `src/tests/regressions/70-is-hosted.test.ts`: `IS_HOSTED=true` and `BILLING_ENABLED=true` stop the start.

## Consequences & open follow-ups

- **An instance with `IS_HOSTED=true` or `BILLING_ENABLED=true` does not start.** The message says what
  to remove and which settings replace the protections. Nothing changes for any other instance until the
  list is filled in.
- **Only the refusal to start still reads `IS_HOSTED`.** Where a shared file branched on it, the
  self-hosted behavior stayed. The product name no longer depends on the deployment either: Chatterbox
  in English, Klepna in Czech.
- **Asking for a verification e-mail or a change of address now fails openly.** The mails were sent in
  hosted mode only. Elsewhere Better Auth's `/send-verification-email` and `/change-email` answered as if
  they had been sent; now they answer 400. No screen calls either of them.
- **The tables and columns went in one migration (0181), after the releases 2026.45 and 2026.46.** Eleven
  tables and nine columns of `users` had no reader and no writer, and waited so that an installation could
  go back one release (issue #576). 2026.46 and older cannot run on the migrated database; going back
  needs the dump taken before the upgrade.
- **A setting may still name the included transcription.** Its id was `riffado-included`, never a
  credential. As a default or a profile pin it now fails like any provider that no longer exists, with
  no other provider tried.
- **Nothing deletes an account any more.** Only the billing did. `deleteUser`
  (`src/db/queries/account-deletion.ts`) is kept with its tests, because it knows what a deletion must
  settle (addresses, task sources, screenshots); see the open point in the Learn record.
- `STORAGE_QUOTA_EXCEEDED` stays a known error code although nothing returns it: released recorder
  extensions handle it.
- **`admin_action_log` is in use although it came with the administration.** Every change of the
  Organization's AI providers writes a row (`src/lib/profiles/organization-providers.ts`), so the
  drop of the hosted tables kept it.
- **The administration was the only screen that suspends an account**, and it never worked outside the
  hosted mode. The operator sets `users.suspended_at` in the database; sign-in, the API, sync and sharing
  go on checking it.
- **The log is the only place an error is reported.** Nothing is sent to an analytics or error service
  any more, so a background job that catches an error has to write it to the log itself. Three did not
  (two in the recording session sweep, one in the deletion of stored files) and now do.
- Records that say a feature is hidden, ignored or limited in hosted mode (Drive export, single sign-on,
  MCP, Learn, embeddings, the pause between backups) keep their rules; the condition has only lost its
  subject. The same holds for the records that have a
  route outside the proxy check the administration's own hostname (uploads, MCP, incoming mail): those
  routes stay outside the proxy, and `ADMIN_HOSTNAME` is gone.

## Related work

- [Security assessment hardening](2026-10-22-security-assessment-hardening.md): this record changes its
  rule that provider addresses are restricted in hosted mode only. Its hostname gate, the headers for
  the administration and the Reacher endpoint went with the code they served. The pinned transport, the
  address classes and the rest of that record still hold.
- [Per-deployment product name](2026-10-18-per-deployment-product-name.md): asked to be revisited "only
  if the codebase stops shipping a hosted mode". It does: the hosted name goes, the Chatterbox/Klepna
  names stay. Its unsubscribe links, which worked everywhere, went with the campaigns that sent them.
- [Provider defaults and no fallback](2026-10-19-provider-defaults-and-no-fallback.md): the managed
  transcription step at the end of its order goes with Mynah.
- [Agent instructions and decision records](2026-10-22-agent-instructions-and-decision-records.md): the
  hosted invariants it kept in the agent rules are replaced by rules that hold for every instance, and
  its pointer to upstream's private `riffado/ops` repository is gone.

## Timeline

- **2026-12-18**: removal decided; the allow-list proposed by the maintainer instead of a switch; list
  and refusal to start implemented.
- **2026-12-19**: public pages, PostHog and Rybbit removed; then the administration, campaigns and
  newsletter; then billing and Mynah; then the switch and the second product name.
- **2027-01-01**: the tables, columns and enums dropped (migration 0181).
