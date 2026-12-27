---
title: An agent's Almanac proposal belongs to the person it works for, for the Organization's Almanac or their own
date: 2026-12-23
updated: 2026-12-27 00:10
status: superseded
kind: feature
issues: []
prs: [612, 613, 614, 615, 616]
areas: [src/lib/knowledge/change-proposals.ts, src/lib/knowledge/change-proposal-statements.ts, src/lib/knowledge/change-proposal-people.ts, src/lib/knowledge/change-proposal-names.ts, src/lib/knowledge/change-proposal-erasure.ts, src/lib/knowledge/change-proposal-creations.ts, src/lib/knowledge/change-proposal-reshape.ts, src/lib/knowledge/change-proposal-organization.ts, src/lib/knowledge/share-review.ts, src/lib/knowledge/care-summary.ts, src/lib/mcp/tools/almanac-care.ts, src/lib/mcp/tools/curation.ts, src/components/almanac/change-proposal-list.tsx, src/lib/knowledge/restore-care.ts]
supersedes: [2026-12-21-almanac-changes-proposed-over-mcp]
superseded-by: [2026-12-27-agent-passes-on-the-persons-decision]
relates: [2026-12-26-recordings-ordered-by-an-agent-as-proposals]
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

Proposals also delete people, turn a record that was never a person into a thing, set e-mails, add
and remove nicknames and misheard forms, and take back corrections in transcripts.

Finally, they create relations, types and things, change what a relation relates, allow a rejected
name again, and take back what a share added.

**Superseded in part:** the person no longer has to apply a change in the app. Their agent may do it
when it states their explicit consent
([2026-12-27-agent-passes-on-the-persons-decision](2026-12-27-agent-passes-on-the-persons-decision.md)). The rest of this
record holds.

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

### Members' private knowledge follows the curator's change (chosen)

- **Pros:** a record that is wrong for the Organization can be put right. The curator learns only
  that private facts may move or go.
- **Cons:** a member can lose a private fact about an Organization record without being asked.

### Refuse a change that would lose a member's private fact (declined)

- **Pros:** nobody loses anything unasked.
- **Cons:** the refusal itself tells the curator that someone keeps private facts about the record.
- **Rejected because:** the record could then never be corrected, and nobody could be told why. The
  Organization's owner decided for the curator.

### A relation's new shape: changed in place (chosen)

- **Pros:** the relation keeps its key, so facts, members' adoptions, suggestions and earlier wordings
  need no move, and the name stays free for it.
- **Cons:** its earlier shape is not kept anywhere.

### A relation's new shape: a new relation, with the facts moved to it (declined)

- **Pros:** the old one could stay until every fact had moved.
- **Cons:** two relations of one name cannot exist, and everything that points at the key must follow.
- **Rejected because:** it does the work of a merge to end where the in-place change starts.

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
  the caller may read over MCP. What shares added comes only when `share_additions` is asked for, for
  two weeks after the share, and never in the overview or a badge. Care does not list it since
  `2026-11-18-remove-per-share-review-from-care`, and that stands: an agent needs the ids to take a
  bad share back, not a queue to work through.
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

- Changes to people (`change-proposal-people.ts`) are not tried out when proposed, since a trial
  deletion locks recordings and everyone's proposals. One list of checks, `personChangeIssues`, serves
  proposing and applying.
- Whoever has an account, by any address the Almanac knows them by, is refused for deletion,
  conversion and a new e-mail. Without the last, clearing the address first would let the rest through.
- What of a converted person's facts does not fit is worked out for every account. The owner's block
  the proposal until named; members' go silently and are in neither the issues nor the fingerprint.
- Erasing a person takes the reasons of every change concerning them out of proposals, found by the
  ids of their facts and corrections before those are deleted, and by `about` where a change names
  facts only. Titles and other reasons go when a word may be the person's name; Czech declines names,
  so the match is by stem and rather takes too much. In proposals about others the full name must
  appear, and one of a single word is left, since it may be anyone's. A nickname or private record counts only where the proposal's owner or author uses it, since what disappears
  would otherwise tell the curator of a member's private nickname.
- A deletion or conversion goes stale when a value it would bring back changes, or when a record that
  nothing named gets its first recording, task or correction. Later ones do not, since the card shows
  the numbers as they are and a person in use gains some daily.
- A nickname is stored by text and record. The words of a correction are not stored: they are read
  when shown, and only while its recording is one the reader may open.

- What a proposal creates has no key until it is applied, so nothing else in the proposal can use it.
  People are not created: a proposal would hold a name with no id for erasure to find it by.
- Creating a thing under a rejected name is refused. By hand it lifts the rejection; an agent has to
  propose `allow_rejected` first, so that the curator decides about it knowingly.
- `reshape_relation` splits facts as a conversion does: the owner's must be named, members' go or
  become earlier values, and only a constant sentence says so. Its fingerprint holds the owner's
  misfits, and for each subject with several values what stays, so that swapping the one that stays
  makes it stale. One of several values always has to stay.
- `undo_share_additions` uses the plan of the folder's own undo (`planUndo`), which also makes its
  fingerprint: one addition that came into use makes the whole change stale, since a partial result
  has no place in an outcome, and one that went out of use under the
  last locks does too, since nobody was shown it. Unlike the folder's undo it refuses people with an account.
- Allowing names and undoing shares are the Organization's only, since a member's Almanac has neither.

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
- The same file, "people, names and corrections": what moves and goes of everyone's, what is counted,
  accounts refused, stale cases, erasure of titles and reasons.
- `src/tests/knowledge/change-proposals-vocabulary.integration.test.ts`: what is created and refused,
  facts a new shape drops with members' never mentioned, allowing a name, undoing a share in whole and
  in part. `src/tests/almanac/vocabulary-change.test.tsx`: the cards.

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

- A task or recording that names a person in the moment between the check and the deletion loses its
  assignee or speaker, as when the person is deleted on their page.
- The facts a deletion card unfolds are the current ones; earlier values are only counted.
- Changes of one proposal can still make each other out of date (a relation deleted under a fact a
  conversion drops, a conflict settled over a correction taken back). Nothing wrong is applied.

## Related work

- [2026-12-21-almanac-changes-proposed-over-mcp](2026-12-21-almanac-changes-proposed-over-mcp.md):
  supersedes who sees and decides a proposal, what its cap and the badge count, and what starts
  selected. The rest of that record holds.
- [Recordings ordered by an agent](2026-12-26-recordings-ordered-by-an-agent-as-proposals.md): the same
  rule of proposing and confirming, for a person's own recordings.

## Timeline

- **2026-12-23**: decided and implemented.
