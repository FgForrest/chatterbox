---
title: An agent's Almanac proposal belongs to the person it works for, for the Organization's Almanac or their own
date: 2026-12-23
updated: 2026-12-23 17:50
status: accepted
kind: feature
issues: []
prs: [612, 613, 614]
areas: [src/lib/knowledge/change-proposals.ts, src/lib/knowledge/change-proposal-statements.ts, src/lib/knowledge/care-summary.ts, src/lib/mcp/tools/almanac-care.ts, src/lib/mcp/tools/curation.ts, src/components/almanac/change-proposal-list.tsx, src/lib/knowledge/restore-care.ts]
supersedes: [2026-12-21-almanac-changes-proposed-over-mcp]
superseded-by: []
relates: []
---

# An agent's Almanac proposal belongs to the person it works for, for the Organization's Almanac or their own

A proposal of changes to the Organization's Almanac now belongs to the curator whose agent sent it.
Only they see it, read the facts under it and apply or decline its changes. Other curators see a
change once it is applied, with the proposal's title and the change's reason. Merges and deletions
are no longer selected when a proposal opens, and a change stored by a newer version no longer makes
the list unreadable.

A member who curates nothing can have their agent propose changes to their own Almanac as well. Only
they see and decide those, under **Review**.

Proposals also change facts, settle conflicts and decide the relations members suggested, and a
read-only tool, `list_almanac_care`, tells the agent what needs tidying. A fact proposed this way
counts as entered by hand.

## Why

An agent reads what its curator may read, private recordings and mail included, and writes titles,
reasons and new names in its own words. The tool asks it not to quote and to name no person, but
nothing can enforce that on free text. Showing every open proposal to every curator therefore
published one curator's private material to the others before the curator had read it.

### Previous state

Every curator saw, applied and declined every proposal, and all open changes started selected. That
suited a list of relation names; the tools are now growing towards facts and people, where the text
of a proposal says more.

Members' own Almanacs need the same tidying, and an agent can do it only if the tools exist for
people who are not curators.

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

### Members: the same permission and table, the Almanac named by the proposal (chosen)

- **Pros:** `knowledge:curate` already means "may propose"; who may change what is decided by the
  owner of the records. No migration and nothing to set up.
- **Cons:** after an upgrade every member whose client carries the permission gets the tools.

### Members: a permission or setting of their own (declined)

- **Pros:** an administrator could give the Organization's tools without the personal ones.
- **Cons:** one more role in every realm.
- **Rejected because:** a proposal changes nothing until the person applies it to what is theirs, so
  there is nothing to protect them from. The Organization's owner decided against it.

### Proposed facts: entered by hand by whoever applies them (chosen)

- **Pros:** says truthfully what backs the fact: a person who vouches for it. No quote to check.
- **Cons:** a fact the agent read in a transcript loses its link to it.

### Proposed facts: with a quote from a recording (declined)

- **Pros:** a proposed fact would be as well supported as one Learn finds.
- **Cons:** the quote has to be found in the transcript as it is when applied, its speaker confirmed,
  and withdrawn with the recording's share.
- **Rejected because:** Learn already does this with its own review. An agent's claim of a source that
  nobody verified would be worse than none.

## Decision

**Chosen: the author alone until a change is applied, and members under the same permission.** The Organization's owner decided it. The
shared queue would win if proposals ever carried no free text.

## Key technical details

- `decideProposalChanges` and `requireProposalSubject` match the author in the query, so another
  curator gets the same 404 as for a proposal that does not exist. `org.curate` is still checked
  on every call and again in the deciding transaction.
- `user_id` of the row is the Almanac's owner: the Organization account, or the member. The scope
  follows from comparing it with the author, so it is stored nowhere else. Every read and change
  matches that owner exactly. The Organization account has no personal scope.
- A personal proposal takes only `PERSONAL_CHANGE_OPS`, checked when proposing and when applying:
  `mergeRelationsInTx` and `mergeEntityTypesInTx` move every account's facts and things, and keeping
  or marking pairs is about shares and Care. Offering another operation needs a helper that stays
  within one owner. A member's rename is checked against the Organization's names too.
- A record that a share made the Organization's after the proposal makes the change stale.
- The backup of a member holds their proposals in `knowledge/care-decisions.json` with
  `scope: "personal"`. The restore takes the scope from the archive, never from the request, so a
  curator cannot bring their private proposals into the Organization's history.
- Erasing one of the Organization's people clears their name from everyone's proposals, since the
  person may have been private when proposed.
- Changes to facts (`change-proposal-statements.ts`) store ids and the new value only. Old values, a
  suggestion's words and what a conflict states are read when shown, so history does not keep what
  was deleted. The text proposed about a person is blanked when they are erased.
- What makes a fact change stale is the whole chain of its value, earlier ones included, since a
  deletion can bring one back. A conflict is stale when its key is no longer found. It is not tried
  out when proposed, because finding it takes a scan.
- While a relation that keeps one value has several current ones, adding and correcting are refused:
  the fact writer replaces one of them, so the card would promise more than happens.
- A fact whose source the author cannot open is refused, so a proposal deletes nothing unseen.
- Overlaps are refused when proposing: two changes about one fact or one value, or one about a record
  or relation that another merges or deletes.
- `list_almanac_care` gives recording titles and quotes only with `transcripts:read`, for recordings
  the caller may read over MCP. Additions by shares are left out: Care does not list them since
  `2026-11-18-remove-per-share-review-from-care`.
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
- `src/tests/knowledge/change-proposals.integration.test.ts`, "a member's own Almanac": curators get
  404, records and relations of the same name of others stay, Organization-only operations are
  refused also when stored, backup and restore. `src/tests/almanac/review-page.test.tsx`: the section.

- The same file, "facts, conflicts and suggestions": each operation applied, stale and refused, what a
  deletion brings back, erasure, backup. `src/tests/knowledge/evidence-review.integration.test.ts`:
  quotes only with transcript access.

## Consequences & open follow-ups

- Conflicts and duplicates are detected in the Organization's Almanac only, so a member's agent has
  to find its own by reading.
- Another curator's agent no longer reads what a colleague declined, so it may propose the same change
  again to its own curator.
- After the upgrade, a proposal still open disappears for every curator but its author.
- An open proposal of a deleted account stays in the table and in the backup, where nobody sees it.
- A member cannot yet have relations or types of their own merged, only renamed or deleted.
- An image before this one ignores `scope` in the archive, so a curator who restores their own backup
  there puts their proposals into the Organization's history.
- A restored proposal whose author does not exist on the instance shows applied changes only.

## Related work

- [2026-12-21-almanac-changes-proposed-over-mcp](2026-12-21-almanac-changes-proposed-over-mcp.md):
  supersedes who sees and decides a proposal, what its cap and the badge count, and what starts
  selected. The rest of that record holds.

## Timeline

- **2026-12-23**: decided and implemented.
