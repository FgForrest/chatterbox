---
title: An open page checks once after a change that may not concern it, and loads linked pages only on intent
date: 2026-12-17
updated: 2026-12-17 21:53
status: superseded
kind: optimization
issues: []
prs: []
areas: [src/db/queries/item-content-versions.ts, src/lib/pipeline/item-processing-events.ts, src/components/items/item-detail-store.tsx, src/components/items/use-recording-parts.ts, src/components/intent-link.tsx, src/hooks/use-event-refresh.ts, src/components/dashboard/workstation.tsx]
supersedes: [2026-11-20-one-store-per-open-item]
superseded-by: [2026-12-17-live-updates-outside-the-organization]
relates: [2026-12-17-pages-catch-up-and-reload-for-a-new-build]
---

# An open page checks once after a change that may not concern it, and loads linked pages only on intent

Every change in the Organization made each open page send 9 to 19 requests, even the rename of a
folder the page does not show. Each reaction now asks only for what the change can have touched:
one projection read after a folder change, no reload of parts whose content is the same, one page
refresh for a burst of events, and no repeated loading of the pages behind the menu.

**Superseded in part.** [Live updates outside the Organization](2026-12-17-live-updates-outside-the-organization.md)
announce every filing, so an unfiled item no longer keeps the 30-second series after a folder change. The
rest still holds.

## Why

A browser measurement on the demo stack showed one event and one reaction per consumer for almost
every change, so the cost was in the reactions:

- a folder change started the 30-second retry series of the open item. Nothing about the item had
  changed, so the series never ended early: six projection reads;
- reading the recording's content again paused the parts that depend on it, and resuming them read
  speakers, corrections, summary, topics and Learn again, with the same answers;
- after `router.refresh()` Next.js loads every visible link again: the menu, the footer and the
  people named in a summary.

### Previous state

[One client store per open item](2026-11-20-one-store-per-open-item.md) made the retry series the
answer to every invalidation, Organization events included, because a read right after a person's own
write can miss the pipeline's next step. That reason does not hold for a folder change made by
somebody else.

## Options considered

### Option A: make each reaction precise (chosen)

- **Pros:** Small changes in place, each measurable and testable on its own.
- **Cons:** The consumers of live events stay spread over several modules.

### Option B: one invalidation hub with topics and coalescing

- **Pros:** One place to reason about live updates.
- **Cons:** It replaces every event subscription and the in-tab bus at once.
- **Rejected because** coalescing saves almost nothing when a change arrives as one event. Revisit if
  one change starts to arrive as several events.

### For the links: switch Next's `prefetch` on while hovered

- **Rejected because** the link then joins the links that Next loads again after each refresh.

## Decision

**Chosen: Option A.** The maintainer accepted that a first tap on a phone may be a little slower,
because a phone has no hover.

## Key technical details

- `invalidateItemProcessing(id, "check")` marks a change that may not concern the item. The store
  reads the projection once and leaves no timestamp for a later mount to continue. Local writes and
  `recording` events of the open item keep the series.
- **An unfiled item keeps the series after a folder change.** Filing it in another tab announces only
  the new folder; the filing itself sends no event, so one early read would miss it.
- The version of the speakers includes the newest change of the linked people, because a rename in the
  Almanac writes only the person. Before, such a name arrived on a return to the tab by accident, with
  the reload described above, and only for recordings with screenshots.
- Parts that depend on the transcript keep running while the content is read again, as long as the
  projection's versions match what is shown. A received item has no versions, so its parts still
  wait and read again: that is how its viewer learns of changes.
- `IntentLink` never prefetches by being visible. It calls `router.prefetch()` on pointer enter,
  which a touch fires too, and on focus. Use it for links that stay on screen while the page
  refreshes.
- `useEventRefresh` holds event-driven refreshes while the tab is hidden and makes one on return. An
  immediate refresh covers the events before it.
- The upload queue reads its callbacks through a ref. Before, each page refresh stopped following a
  running video conversion and started again. It now asks for active conversions on mount, on return
  after a failed first request, and when the file picker opens.

## Verification

- `src/tests/pipeline/item-detail-store.test.tsx`,
  `src/tests/regressions/426-panels-follow-versions.test.tsx`,
  `src/tests/regressions/470-open-recording-parts.test.tsx`,
  `src/tests/dashboard/workstation-empty-upload.test.tsx`, `src/tests/hooks/use-event-refresh.test.tsx`,
  `src/tests/hooks/use-task-folder-tree.test.tsx`,
  `src/tests/ui/intent-link.test.tsx`, `src/tests/uploads/use-upload-queue.test.tsx`.
- In a browser on the demo stack, requests of a page with the changed recording open, owner and member
  (one run each; the AI cost timer is left out):

  | Change | Before | After |
  |---|---|---|
  | Unrelated Organization folder renamed | 15 to 19 | 3 to 4 |
  | Recording moved between Organization folders | 12 to 15 | 5 |
  | Title renamed elsewhere | 16 | 4 |
  | Task done elsewhere | 11 | 4 |
  | Summary made elsewhere | 22 to 30 | 6 |
  | Return to the tab, recording with screenshots | 7 to 9 | 4 |
  | Return to the tab, received recording | 7 | 7 |

## Consequences & open follow-ups

- The page still refreshes for a folder it does not show, because the event a browser receives does not
  say which folder changed. That needs a change of the event format.
- A received item still reads all its parts again on every return to the tab.
- A transcription started elsewhere after the recording was opened shows in the open recording, but
  the list gets no spinner for it once another recording is selected. Before, any page refresh during
  the job picked it up.
- A Learn review held open in two tabs: a choice in one tab does not move the version of the review, so
  the other tab learns of it from the refusal of its next choice. Before, this depended on whether the
  recording had screenshots.

## Related work

- [Live updates outside the Organization](2026-12-17-live-updates-outside-the-organization.md): removes the
  exception for unfiled items, and limits how often a page refreshes while events keep coming.
- [Use one client store per open item](2026-11-20-one-store-per-open-item.md): its rule that
  Organization events start the retry series no longer covers folder changes.
- [Pages catch up and reload for a new build](2026-12-17-pages-catch-up-and-reload-for-a-new-build.md):
  what a page does when it may have missed an event.

## Timeline

- **2026-12-16**: requests measured
- **2026-12-17**: scope narrowed from the hub to the four causes; implemented
