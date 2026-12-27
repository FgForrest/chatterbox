---
title: An agent may propose to share a person's recording with the Organization, and pass on their consent to it
date: 2026-12-27
updated: 2026-12-27 10:50
status: accepted
kind: feature
issues: []
prs: [623]
areas: [src/lib/recordings/organization-filing.ts, src/lib/recordings/change-proposals.ts, src/lib/recordings/change-consent.ts, src/lib/folders/folders.ts, src/lib/mcp/tools/recording-proposals.ts, src/lib/mcp/tools/recording-care.ts, src/components/almanac/recording-proposal-list.tsx]
supersedes: [2026-12-26-recordings-ordered-by-an-agent-as-proposals, 2026-12-27-agent-passes-on-the-persons-decision]
superseded-by: []
relates: []
---

# An agent may propose to share a person's recording with the Organization, and pass on their consent to it

A person's AI client can propose to file one of the person's own recordings into a folder of the
Organization, or to move it from one open folder there to another. Filing into an open folder lets
everyone in the Organization open the recording, into a restricted one its members and the curators.
As with every proposed change, the person applies it in the app, or the client does when it states
their explicit consent.

## Why

Recordings that belong to the team stay private because nobody files them, and that is the part of
tidying up a person most wants help with. But it is also the one change here that decides who can
open a recording. Until now proposals could not do that at all, and the record of consent passed on
by an agent named it as a limit of what a falsely stated consent can do.

## Options considered

### An operation of its own, always marked (chosen)

`file_in_organization`, beside `file` and `move`, which keep to the private tree.

- **Pros:** a caller cannot share by mistaking a folder's id. What it needs to say and check differs
  from private filing, and stays in one module.
- **Cons:** one more operation to handle wherever changes are read.

### `file` and `move` that take the Organization's folders too (declined)

- **Pros:** fewer operations.
- **Rejected because:** whether a change shares a recording would depend on what an id points at, for
  the agent, the person and every check that must not miss it.

### Sharing confirmed in the app only (declined)

- **Pros:** no text an agent reads could lead to a recording being shared.
- **Rejected because:** the person would again have to answer in the app what they answered in the
  conversation, which passing on consent was introduced to end. Worth revisiting if a consent nobody
  gave is seen to happen.

## Decision

**Chosen: an operation of its own.**

- **The accepted risk grows.** Text in a transcript, mail or title that talks an agent into stating a
  consent nobody gave can now also share one of the person's recordings: with everyone, once its speakers are
  named and its review is finished, or with the people of a restricted folder at once. The owner can
  take the recording out again, but people named in it stay in the Organization's Almanac. Proposals
  still cannot delete recordings, share with particular people or act for others.
- It is decided last, never starts selected, always needs consent to its effects, and names who can
  open the recording then. The recording stays in its private folder.
- **Not offered:** taking a recording out of the Organization, and moving one that is there into or
  out of a restricted folder, because that also takes access away.
- **A recording not ready for an open folder keeps its change open.** The share gate wants named
  speakers and a finished review, and one proposal may name them and share. Ending the change as out
  of date would make the agent propose it again. Restricted folders have no such gate, as in the app.

## Key technical details

- **Lock order:** the Organization's tree, its people, the task graph, the recording, the proposal's
  row, and only then what sharing publishes. The recording's processing is locked before the proposal
  when filing and after it when moving; the recording's lock covers both.
- The change stores whether the folder was restricted. When that differs under the lock, other people
  would read the recording than the person was told, so it is not applied. Members added to a
  restricted folder since do not stop it: any member may add people after the filing as well.
- A filing counts as applied also when the folder's processing profile has work to do first. The
  recording then waits, as after filing it in the app, and the change says so.
- A curator whose access the identity provider cannot confirm now is refused by the filing function
  like a stranger. Applying looks once more (`refusalMayBeTransient`) and then leaves the change open.
- What a recording still needs is looked up for at most 100 changes in one read, as each lookup
  decrypts transcripts. The others state the rule in general.

## Verification

`src/tests/recordings/organization-filing.integration.test.ts` (PostgreSQL): who is named as a
reader, a folder opened or restricted while a change is applied, waiting for the speakers and the
review, sharing beside the deletion of a person, consent over MCP, and a backup round trip.
`src/tests/almanac/recording-proposal-list.test.tsx` covers the screen.

## Related work

- [2026-12-26-recordings-ordered-by-an-agent-as-proposals](2026-12-26-recordings-ordered-by-an-agent-as-proposals.md):
  supersedes that the Organization's folders are refused and that access is never changed.
- [2026-12-27-agent-passes-on-the-persons-decision](2026-12-27-agent-passes-on-the-persons-decision.md):
  supersedes that a falsely stated consent cannot change who sees a recording. The rest of both holds.

## Timeline

- **2026-12-23**: agreed with the maintainer that these changes come last, marked and never
  preselected, and show who gains access.
- **2026-12-27**: implemented (#623).
