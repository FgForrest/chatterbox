---
title: An agent's Almanac proposal is seen and decided only by the curator it works for, until it is applied
date: 2026-12-23
updated: 2026-12-23 16:20
status: accepted
kind: feature
issues: []
prs: [612]
areas: [src/lib/knowledge/change-proposals.ts, src/lib/knowledge/care-summary.ts, src/lib/mcp/tools/curation.ts, src/components/almanac/change-proposal-list.tsx]
supersedes: [2026-12-21-almanac-changes-proposed-over-mcp]
superseded-by: []
relates: []
---

# An agent's Almanac proposal is seen and decided only by the curator it works for, until it is applied

A proposal of changes to the Organization's Almanac now belongs to the curator whose agent sent it.
Only they see it, read the facts under it and apply or decline its changes. Other curators see a
change once it is applied, with the proposal's title and the change's reason. Merges and deletions
are no longer selected when a proposal opens, and a change stored by a newer version no longer makes
the list unreadable.

## Why

An agent reads what its curator may read, private recordings and mail included, and writes titles,
reasons and new names in its own words. The tool asks it not to quote and to name no person, but
nothing can enforce that on free text. Showing every open proposal to every curator therefore
published one curator's private material to the others before the curator had read it.

### Previous state

Every curator saw, applied and declined every proposal, and all open changes started selected. That
suited a list of relation names; the tools are now growing towards facts and people, where the text
of a proposal says more.

## Options considered

### The author alone until a change is applied (chosen)

- **Pros:** the person who may read the sources reads the proposal first, and applying is their
  decision to publish it. Nothing about the text has to be judged by the server.
- **Cons:** a curator cannot take over a colleague's open proposals. An open proposal whose author's
  account is deleted can no longer be decided.

### Every curator, with a warning to agents (declined)

- **Pros:** curators share the work.
- **Cons:** relies on the client following an instruction.
- **Rejected because:** it is the previous state, and a tool description is not a safeguard.

### Every curator sees the change, only the author its title and reason (declined)

- **Pros:** keeps the shared queue.
- **Cons:** new names and descriptions are free text as well, so hiding must be decided per field and
  per operation.
- **Rejected because:** each new operation could leak through a field nobody thought to hide, and a
  curator would decide without the reason.

## Decision

**Chosen: the author alone until a change is applied.** The Organization's owner decided it. The
shared queue would win if proposals ever carried no free text.

## Key technical details

- `decideProposalChanges` and `requireProposalSubject` match the author in the query, so another
  curator gets the same 404 as for a proposal that does not exist. `org.curate` is still checked
  first, on every call and again in the deciding transaction.
- Lists go through `visibleTo` (the query) and `asSeenBy` (the changes): of another curator's
  proposal only applied changes remain. Declined and stale ones stay with the author, since nobody
  chose to publish them. A page of the MCP list may hold fewer proposals than its limit.
- The Care badge and the cap of 20 open proposals count the curator's own.
- An operation this version does not know reads as `unknown`, is kept unchanged in the row and in
  the backup, and can only be declined. A new operation must not change the format version. Only
  operations are read this way: an unknown field of a known operation is dropped and an unknown stale
  reason fails the whole row. So new behavior is a new operation, never a field or a reason added to
  an existing one. Images before this one still fail on an unknown operation.
- The Organization account's full backup carries every proposal, open ones of all curators included.
  A backup a curator makes carries published content only and no proposals.

## Verification

- `src/tests/knowledge/change-proposals.integration.test.ts`: another curator sees, reads facts of
  and decides nothing before a change is applied, and only that change after; the cap and the badge
  per curator; an unknown operation listed, refused, declined, archived and restored.
- `src/tests/almanac/care.test.tsx`: what starts selected, **Select all**, and an unknown change left
  out when applying.

## Consequences & open follow-ups

- Another curator's agent no longer reads what a colleague declined, so it may propose the same change
  again to its own curator.
- After the upgrade, a proposal still open disappears for every curator but its author.
- An open proposal of a deleted account stays in the table and in the backup, where nobody sees it.
- A restored proposal whose author does not exist on the instance shows applied changes only.

## Related work

- [2026-12-21-almanac-changes-proposed-over-mcp](2026-12-21-almanac-changes-proposed-over-mcp.md):
  supersedes who sees and decides a proposal, what its cap and the badge count, and what starts
  selected. The rest of that record holds.

## Timeline

- **2026-12-23**: decided and implemented.
