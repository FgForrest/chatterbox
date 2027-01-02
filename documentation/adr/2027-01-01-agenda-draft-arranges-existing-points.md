---
title: An agenda draft also arranges the points people already wrote, and moves them only when the person accepts it
date: 2027-01-01
updated: 2027-01-01 12:40
status: accepted
kind: feature
issues: [527]
prs: []
areas: [src/lib/meetings, src/db/queries/agenda-suggestions.ts, src/components/meetings, src/lib/mcp/tools/meetings.ts]
supersedes: [2026-12-05-agenda-drafts-as-topic-blocks]
superseded-by: []
relates: []
---

# An agenda draft also arranges the points people already wrote, and moves them only when the person accepts it

"Draft agenda" used to append its topic blocks below the points already on the agenda. Now a block
can build on an existing top-level point, and a block can take in existing points that belong to its
topic. The person sees the result in the preview and decides whether the existing points move.

## Why

Organizers write a few points first and then ask for a draft. The draft came out as a second agenda
under the first one, and a topic the organizer had already named was dropped, along with everything
the sources said about it. The points belong to people: their text, notes and discussed state must
survive, a colleague's point may be moved only by someone who manages the agenda, and the answer
comes from a model that may be small and local.

## Options considered

### Option A: the model refers to existing points by id, the app moves them (chosen)

A block may carry `pointId` (the existing point that is the block) and `pointIds` (points that
belong under it).

- **Pros:** the model cannot change a person's text. Two optional fields that a weak model may omit.
- **Cons:** sub-points cannot be split between topics.

### Option B: the model returns the whole outline (declined)

- **Pros:** any arrangement is possible.
- **Rejected because:** every point would have to come back unchanged, and one that does not is
  either lost or rewritten. The answer grows with the agenda.

### Option C: placements as draft lines beside the new ones (declined)

- **Pros:** one list, one selection.
- **Rejected because:** web pages and agents send back every line key they were given, so an older
  page or an agent adding a block would move people's points without anyone asking.

## Decision

**Chosen: Option A**, with moving behind its own `arrange` flag. The flag is off for every API and MCP
caller that does not send it; the web preview turns it on by default, because there the person sees
the result first. Points the draft does not place stay above the blocks in their order.

## Key technical details

- No migration: `rootPointId` and `pointIds` live in the encrypted suggestion payload. A block on an
  existing point stores an empty title; its text is read from the live point for each viewer.
- `canJoinBlock` in `agenda-arrange.ts` decides which points may move: top-level, at most one level
  of children, and not a block itself (grouped children or placed tasks, which a move would unplace).
  It is checked when the draft is published and again on acceptance, because both can be minutes
  apart. A point that no longer qualifies is skipped. A block whose own point is gone is hidden, and
  is refused as stale when it is chosen by id.
- Only accepting the whole draft changes the order of existing top-level points, and only of those the
  person may move. Accepting one block leaves the order alone.
- The model may write a block's title from the points it takes in, so the title also carries their
  sources: whoever may not see one of those points does not see the block.
- A point can therefore sit under a block a viewer may not see. `getMeeting` shows such a point at
  the top level (`inHiddenBlock`) instead of hiding it with its block; drafted lines still go with
  the block. That viewer cannot move the point, and `storedSiblingIndex` translates the positions
  they ask for to the stored outline.
- A block that only groups existing points stays open when it is accepted without `arrange`.
- MCP callers without `mail:read` do not see mail-derived points, and accepting skips those points and
  any point with one below it.

## Verification

- `agenda-draft-output.test.ts`, `agenda-blocks.integration.test.ts` and `agenda-blocks-ui.test.tsx`
  cover normalization, acceptance, permissions, visibility and the preview.
- The Czech prompt was run four times with three models on one invented agenda with four existing
  points. All four answers were valid, every answer put the licence point under the budget point and
  added new lines to the budget point. A point with nothing to add came back as an empty block at the
  end; the app now leaves such a point where it is.

## Related work

- [Agenda drafts are topic blocks](2026-12-05-agenda-drafts-as-topic-blocks.md) is superseded in part: its rule that titles repeating a
  current point are dropped, and that a plain root never turns into a block.
