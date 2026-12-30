---
title: Screenshots reach the summary model by one switch at the provider, and a summary may embed only what the model got
date: 2026-12-30
updated: 2026-12-30 22:45
status: accepted
kind: feature
issues: [547]
prs: [626, 627]
areas: [src/lib/summary/screenshot-prompt.ts, src/lib/summary/summary-screenshots.ts, src/lib/summary/summary-model.ts, src/lib/summary/generate-summary.ts, src/lib/ai/bridge-images.ts, agent-bridge, src/db/schema.ts]
supersedes: []
superseded-by: []
relates: [2026-09-28-agent-bridge-cli-providers, 2026-12-20-recording-and-screenshots-as-one]
---

# Screenshots reach the summary model by one switch at the provider, and a summary may embed only what the model got

A summary of a recording with screenshots tells every model when each one was taken. The pictures
themselves go only to a provider whose card says **The model reads images**, which is off by default.
Such a model may put up to five of the pictures it got in the summary; any other reference it writes becomes
plain text before the summary is stored.

## Why

Screenshots hold the slides and numbers that the audio only refers to, so the model that writes the minutes should
see them. A picture is also the most sensitive part of a recording and the most expensive to send, and many
models, above all local ones, cannot read it. Chatterbox never decides by a provider's name, so somebody has to say
that a model reads images.

An embed is more than decoration: an MCP client with `summaries:read` alone may fetch every screenshot that the
current summary references. Whoever writes the summary therefore decides who sees a picture, and the
transcript, which the model reads, is not written by a trusted person.

## Options considered

### One switch, at the provider (chosen)

- **Pros:** one place that says both "it can" and "it may"; nothing to look for when pictures do not arrive.
- **Cons:** it covers every summary on that provider. To keep pictures of one kind of meeting away, add
  the same provider a second time without images and pin it in that profile.

### A second switch in the profile's summary step (declined)

- **Pros:** the kind of meeting decides, and a member could opt out of an Organization provider's pictures in their
  own profile; needs no migration.
- **Rejected because:** the maintainer preferred the simpler setting. It can be added later without changing what is
  stored now; revisit when people need it for one kind of meeting.

### Pictures in every pass of a multi-pass summary (declined)

- **Rejected because:** each pass would pay for all of them again. The first pass gets them and the merge keeps its embeds.

### The set of screenshots as part of the stored input fingerprint (declined)

- **Pros:** a deleted screenshot would mark the summary as outdated.
- **Rejected because:** the fingerprint also belongs to topics and the correction flow, and every existing summary of a recording with
  screenshots would become outdated on upgrade. Pictures cannot be added to a published recording, and a
  removed one already shows only its description.

## Decision

One switch, `api_credentials.reads_images`, for personal and Organization providers alike. The maintainer also decided that a model
without images must never add a picture, although it knows when each was taken.

## Key technical details

- `markScreenshots` returns the same text for a recording without screenshots, so its request does not change. The markers live only in the
  summary: `modelInput`, which also feeds topics, titles and Learn, does not know them.
- `keepAllowedScreenshots` runs before the summary is stored. **It is an access check, not formatting.** A correction from
  remarks keeps the embeds that the corrected summary already had, for any model.
  Taking one embed out can join the text around it into another, so the result is parsed again until nothing refused is left. In a
  multi-pass summary, a pass that saw no pictures loses its embeds before the merge.
- One request carries at most 20 pictures and 12 MB, spread evenly, because base64 adds a third and the agent bridge accepts 20 MB.
- When the request with pictures fails, or the context is full, the pass runs once more without them. Refusals about the
  account (401, 402, 403, 429) are not repeated. The only trace is a warning in the log.
- The output allowance follows the text of the prompt, never the size of the pictures.

- **The agent bridge announces that it passes pictures on** (`"images": true` in `/health`), because operators build it themselves and an
  older one drops them silently and answers as if it had read them. The presets of Claude Code and Codex carry `announcesImages`, and
  `imagesReachModel` asks before each summary that has pictures. Checking the reply instead was declined: an outdated bridge would run every
  such summary twice, the first time told of pictures it never got.
- **Claude gets each picture right behind its caption.** With all of them behind the text, `claude-haiku-5-5` described two pictures
  correctly and swapped their numbers, which would embed the wrong screenshot. Codex can only take files; it labels them `[Image #1]`,
  and the bridge writes the same label into the prompt.
- **Both CLIs leave out a picture that cannot be processed and still report success.** The bridge refuses a cut-off file, and answers 400
  when Claude Code says that it removed a picture, so the summary is made again without pictures. Damage inside a complete file, and a
  picture that Codex leaves out, still go unnoticed.

## Verification

`src/tests/summary/summary-screenshots.test.ts`, `src/tests/summary/run-summary-pictures.test.ts`, the screenshot cases in
`src/tests/regressions/299-summary-edit-remarks.integration.test.ts` and
`src/tests/settings/provider-output-tokens.integration.test.ts`. For the bridge, `src/tests/ai/agent-bridge.test.ts`,
`agent-bridge-server.test.ts` and `bridge-images.test.ts`. Through the bridge with real CLIs, `claude-haiku-5-5`, `claude-sonnet-5-6` and
`gpt-6-luna` matched all six captioned pictures behind a 20 kB prompt to their numbers in each of five runs.

## Consequences & open follow-ups

- A Custom provider that points at an agent bridge built before pictures is not recognized; the documentation says to rebuild the bridge
  first.
- An outdated bridge shows only as a warning in the log, not in the settings.
- Pictures have no caption or text for search yet.

## Related work

- [Claude Code and Codex through a sidecar](2026-09-28-agent-bridge-cli-providers.md): the bridge, whose lockdown flags stay as they are.
- [A recording and its screenshots are sent as one whole](2026-12-20-recording-and-screenshots-as-one.md): a published recording never gets
  more pictures, which is why the summary does not have to watch for them.

## Timeline

- **2026-12-30**: one switch chosen; implemented (PR #626).
- **2026-12-30**: the agent bridge passes pictures on (PR #627).
