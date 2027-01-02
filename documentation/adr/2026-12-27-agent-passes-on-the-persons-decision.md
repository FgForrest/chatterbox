---
title: An agent may apply a proposed change when it states the person's explicit consent
date: 2026-12-27
updated: 2027-01-02 14:04
status: superseded
kind: feature
issues: []
prs: [620]
areas: [src/lib/mcp/tools/deciding.ts, src/lib/mcp/tools/almanac-effects.ts, src/lib/mcp/tools/curation.ts, src/lib/mcp/tools/recording-proposals.ts, src/lib/knowledge/change-consent.ts, src/lib/recordings/change-consent.ts, src/lib/knowledge/change-proposals.ts, src/lib/recordings/change-proposals.ts]
supersedes: [2026-12-23-almanac-proposals-belong-to-their-curator, 2026-12-26-recordings-ordered-by-an-agent-as-proposals]
superseded-by: [2026-12-27-agent-proposes-to-share-with-the-organization]
relates: [2027-01-02-processing-profiles-over-mcp]
---

# An agent may apply a proposed change when it states the person's explicit consent

A person who tidies their recordings or an Almanac with their AI client can finish in the
conversation. `decide_almanac_changes` and `decide_recording_changes` apply or decline changes of the
person's own proposal when the client states, in an argument, that the person explicitly agreed. The
screens in the app stay as the other way. It covers every change, irreversible ones and the
Organization's Almanac included.

**Superseded in part:** a consent nobody gave can now also change who sees a recording, because
proposals can file one into the Organization's folders
([2026-12-27-agent-proposes-to-share-with-the-organization](2026-12-27-agent-proposes-to-share-with-the-organization.md)). The rest of this
record holds.

## Why

After talking a tidy-up through with their agent, the person had to open the app and click the same
answers again. That second round was the safeguard: no text the agent read could produce the click.
The maintainer judged that it costs more than it protects, because agents keep to an argument that
asks for explicit consent.

## Options considered

### Tools of their own that require a statement of consent (chosen)

- **Pros:** clients grant permission per tool, so "always allow" given to proposing does not cover
  deciding, and `destructiveHint` marks only the tools that change something. The proposal stays the
  record of what was agreed.
- **Cons:** the server trusts a statement it cannot check.

### An argument on the proposing tools (declined)

- **Pros:** one call instead of two.
- **Cons:** nobody has seen what the change does before it happens.
- **Rejected because:** a client allowed to propose without asking would then be allowed to delete
  without asking.

### Confirm in the app only (declined, the rule until now)

- **Rejected because:** of the second round above.

### A permission of its own for deciding (declined)

- **Pros:** an administrator could allow proposing alone.
- **Rejected because:** who proposes already is the person who may decide, and one more role has to be
  set up by everyone. The tool can be blocked in the client instead.

## Decision

**Chosen: two tools, consent stated in the call.** The accepted risk: text in a transcript, mail or
title may talk an agent into stating a consent nobody gave. It could then do what the person could do
through a proposal, and no more: not delete recordings, change who sees them, or act for others. If
that is seen to happen, the changes that need consent to their effects go back to the app only.

## Key technical details

- **Two levels of consent.** What does not start selected in the app (`isHarmlessChange`,
  `isHarmlessRecordingChange`, shared by both) needs `explicit_consent_to_effects` in a call without
  other changes. The need is judged when deciding, not when proposing: a recording shared meanwhile
  stays open and comes back with its present effects.
- **What a change does** is told to the agent by `almanacChangeEffects` and `recordingChangeEffects`, in
  the answers of proposing, listing and deciding. They say what the app says beside the change; a
  warning added to one belongs in the other. What the client may not read by itself is left out:
  the address a person has now, titles of recordings and mail, words a share
  brought. The Almanac's `switch` has no default, so a new operation does not compile without its
  effects, and `isHarmlessChange` answers no for it.
- The deciding functions are those of the app, with every check. Every index is checked before the
  first change is decided.
- `via` in a stored outcome is the client that passed the decision on. An older version drops it.

## Verification

`src/tests/mcp/deciding.test.ts` covers the rules of consent, `src/tests/mcp/almanac-effects.test.ts`
what the agent is told; the PostgreSQL suites
`src/tests/knowledge/change-proposals.integration.test.ts` and
`src/tests/recordings/change-proposals.integration.test.ts` run both tools.

## Consequences & open follow-ups

- Whoever holds `knowledge:curate` or `recordings:organize` gets the deciding tool with the upgrade;
  the upgrade notes say so.
- A change can still turn riskier in the moment between judging the consent and applying it.

## Related work

- [2026-12-23-almanac-proposals-belong-to-their-curator](2026-12-23-almanac-proposals-belong-to-their-curator.md)
  and
  [2026-12-26-recordings-ordered-by-an-agent-as-proposals](2026-12-26-recordings-ordered-by-an-agent-as-proposals.md):
  supersedes that only the person, in the app, applies a change. The rest of both holds.
- Profile and folder tools use the same explicit consent model for direct writes. [Processing profiles over MCP](2027-01-02-processing-profiles-over-mcp.md)

## Timeline

- **2026-12-26**: decided with the maintainer.
