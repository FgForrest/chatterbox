---
paths:
  - "README.md"
---

# Marketing surfaces and positioning

The app has no marketing pages and no analytics: `/` goes to the dashboard or to the sign-in page.
What presents the product is the README (and any text about Chatterbox published elsewhere). Its
feature sections follow product design, not the agent style rules in `AGENTS.md`, and the positioning
rules below.

## Positioning rules

Chatterbox is **not** positioned as a Plaud competitor or a "subscription killer." Even though Plaud
is the only device family supported today, marketing copy stays vendor-agnostic and forward-looking:

- Frame Chatterbox as a **multi-device transcription layer**, not a Plaud alternative.
- Use the category noun **"voice recorders"** (not "Plaud devices") wherever possible.
- Plaud references are factual / interoperability only ("currently supports the Plaud Note
  family"). No "replace", "subscription", "cheaper than", "$X/mo", or "skip the subscription"
  framing.
- When pricing context is needed, present it survey-style across 3+ vendors (Plaud Pro, Otter
  Business, Rev AI Pro, not just Plaud) with each vendor's published number. No qualitative claims.
- Do not republish disparaging third-party quotes about Plaud (the previous `reddit-quotes.tsx` was
  removed for commercial-disparagement risk; do not reinstate without legal review).
- A future Chatterbox-branded device is on the roadmap but **must not be announced** in any
  user-facing copy until product confirms.
- **Lead with what a person gets.** Name real vendors and outcomes ("OpenAI, Anthropic, Groq",
  "your recordings, your transcripts") before categories and implementation details
  ("OpenAI-compatible providers", "S3-compatible object storage"), which follow for the reader who
  installs it.
- **Never claim compliance we don't own.** HIPAA, SOC2, attorney-client privilege: the claim belongs
  to the user's AI provider and their self-host setup, not to Chatterbox.

## Audience slices

- **Slice 1: voice recorder owners who want choice** (the default reader). Driver: own your
  transcripts, choose your AI, choose your storage, leave anytime. Don't care where the code runs.
- **Slice 2: privacy / compliance professionals**: lawyers, journalists, consultants, researchers.
  Driver: sovereignty. Default to self-host + local AI (Whisper / Ollama). Care about auditability
  (AGPL) and infrastructure control.

## Delivery tiers

- **Self-host (free, forever)**: AGPL source, `docker compose up`. Shipped. Default for Slice 2.
- There is no hosted tier. Upstream Riffado's hosted service is a different product.

## Marketing-vs-product gap

**Always cross-check a claim against actual code before repeating it or designing features that depend
on it.** Known gaps:

- Plaud sign-ins end after 30 days even with automatic renewal. Email-code sign-ins last 30 days.
  The current web app token (`pld_ut`) lasts 24 hours. Connector 0.2.4+ can renew it during the
  30-day session. Older connector versions and manual paste use the web token alone. Older
  tokens issued before the lifetime change still expire according to their JWT claims.

## Screenshots

Dev screenshot route: `/dev/demo-dashboard` (dev-only, hidden in production) renders the real
dashboard `<Workstation>` against hand-curated fixtures in `src/lib/demo/fixtures.ts`. Used to
capture marketing screenshots without polluting a real account. Summaries for `demo-` ids are
served by a dev-only branch in `/api/recordings/[id]/summary` GET; audio playback is intentionally
broken (404) since screenshots don't need it. User-guide screenshots use the demo stack instead
(`.claude/rules/i18n.md`, Docs pages).
