---
title: An agenda point drafted from a private task stays with the task's owner after the task is deleted, and nobody else starts to see it
date: 2026-12-31
updated: 2026-12-31 10:51
status: accepted
kind: fix
issues: [502]
prs: [629]
areas: [src/db/queries/agenda-task-sources.ts, src/db/queries/agenda-source-locks.ts, src/db/queries/account-agenda-sources.ts, src/lib/tasks/mentions.ts, src/lib/tasks/store.ts, src/lib/meetings/restore.ts]
supersedes: [2026-12-06-tasks-assigned-without-a-recording]
superseded-by: []
relates: []
---

# An agenda point drafted from a private task stays with the task's owner after the task is deleted, and nobody else starts to see it

An agenda point drafted from a task is hidden from people who cannot see that task. The rule needs
the task row. When a task the whole Organization could not see is deleted for good, the points
citing it now record whose task it was, and only that person keeps seeing them. When the
Organization saw the task, the point stays visible to everyone. When the owner's account goes, the
points only they could still see are removed from other people's agendas.

## Why

A point keeps the ids of its tasks in `sources.taskIds`, and an id that no longer exists does not
hide the point. So a point hidden while its task lived appeared to every agenda viewer, and in the
Organization archive, the moment the task was gone. Deleting a recording or a mail does that, and
so do removing its last summary, the retention sweep of summaries and deleting an account.

The visibility of a deleted task cannot be worked out later, so it has to be recorded while the
task, its item and the item's folders still exist.

## Options considered

### Option A: record the owner of the deleted task in the point (chosen)

- **Pros:** nobody loses text they wrote. No migration: `sources` is `jsonb`.
- **Cons:** someone who saw the task through a person share stops seeing the point.

### Option B: remove the point with its task (declined)

- **Pros:** one rule, the one account deletion already had for tasks without an item.
- **Cons:** points carry notes, discussed marks and sub-points, also on meetings already held.
- **Rejected because** the retention sweep deletes tasks on its own, so it would silently take
  people's notes out of past agendas.

### Option C: let every missing task hide the point (declined)

- **Pros:** nothing to record.
- **Cons:** it hides the point from its owner as well.
- **Rejected because** points left by deletions before this change would disappear for everyone on
  upgrade, although nothing says their tasks were private.

## Decision

**Chosen: Option A**, by the maintainer on 2026-12-31. It is the only one that neither discloses
nor destroys text.

## Key technical details

- **Marker:** `agenda_points.sources.deletedTaskOwnerIds`, written by `withholdDeletedTaskPointsInTx`
  and read by `agendaPointTaskSourcesVisible` (`src/db/queries/agenda-task-sources.ts`), the one
  predicate behind the agenda view, list counts, text editing, model context and both archives.
  Two owners in one point hide it from both, as two private tasks would.
- **What counts as seen by the Organization:** the archive's rule (`publishedToOrganization`), an
  unrestricted published placement at the time of deletion.
- **Suggestions** need no marker: one citing a missing task is already hidden from everybody.
- **A new path that hard-deletes tasks must call it** before the item or its folder placements go,
  and must lock item, then citing agendas, then tasks: `lockItemTaskGraphInTx` with `deletesTasks`,
  or `lockTasksForDeletionInTx`. Plain graph locks (folder moves, reviews) take only linked agendas.
- **The dead task id stays in `taskIds`**, so carry-over and drafts still refuse such a point.
- **Restore** sets the marker to the restoring person: an archive holds only points its owner saw.

## Verification

`src/tests/regressions/502-agenda-points-after-deletion.integration.test.ts`, 20 cases: each
deletion path against the agenda view, list count and both archives, the lock order, a published
task, a task with another mention, a merge, account deletion and restore. Sixteen fail on the
code before the change.

## Consequences & open follow-ups

- Points whose task was deleted before this change carry no marker and stay visible. Whose task it
  was cannot be recovered.
- Erasing the summary of a published item withdraws it first, so its points are hidden like those of
  any withdrawn item. Deleting the published item outright leaves them visible to everyone.
- Account deletion now also covers tasks on the leaver's own recordings and mail. Colleagues'
  points drafted from published ones stay.

## Related work

- [A task can be assigned without a recording](2026-12-06-tasks-assigned-without-a-recording.md):
  superseded in part. Its rule that a cited id that no longer exists never hides a point, and that
  account deletion clears only points from tasks without an item, no longer holds. Its lock order
  and the rest stand.

## Timeline

- **2026-12-07**: found in the review of PR #501, reported as #502
- **2026-12-31**: behaviour decided and implemented
