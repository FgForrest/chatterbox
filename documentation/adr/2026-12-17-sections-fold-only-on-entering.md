---
title: Finished sections fold when a person enters an item, and nothing on an open item folds or disappears by itself
date: 2026-12-17
updated: 2026-12-17 09:45
status: accepted
kind: fix
issues: []
prs: []
areas: [src/hooks/use-workflow-section.ts, src/components/dashboard/transcription-panel.tsx, src/components/summary/summary-widget.tsx, src/components/mail/mail-detail-pane.tsx, src/components/items/item-detail-store.tsx, src/components/items/use-recording-parts.ts, src/components/dashboard/screenshot-deletions.ts, src/lib/pipeline/workflow-widgets.ts]
supersedes: [2026-10-19-processing-profiles-and-workflow]
superseded-by: []
relates: []
---

# Finished sections fold when a person enters an item, and nothing on an open item folds or disappears by itself

Entering a recording or mail whose workflow still runs folds its finished sections to one line, as
before. From then on the page leaves them alone: a step that starts or finishes, here or in another
tab, no longer folds the transcript or the summary a person is reading. Content that is read again
stays on screen until the answer arrives.

## Why

People saw surprising refreshes while they read. A browser baseline on the demo stack (2026-12-16)
found one cause in the workflow rule itself. Making a summary again folded the open transcript for
9.5 s and moved the summary 510 px, then moved everything back. Screenshots vanished for 0.1 to
1.4 s on any change to the recording, pictures in a summary flipped to their alternative text while
it was read again, and a cut removed the whole summary section for about 5 s.

### Previous state

The [processing workflow](2026-10-19-processing-profiles-and-workflow/README.md) derived folding
from the current step on every render: finished sections were folded while the workflow was visible
and open once it ended. Each section kept two fold states, one for each of those modes. That was
meant for the moment an item is opened, when the finished steps are in the way of the next one, but
it also applied to a page somebody was already reading. Screenshots were cleared on every hint so
that a withdrawn one could not stay visible.

## Options considered

### Option A: decide once on entering (chosen)

- **Pros:** The page is calm while the workflow runs, and the original purpose stays: a newly opened
  item leads to its next step.
- **Cons:** A section folded on entering stays folded when the workflow ends, so reading it takes a
  click.

### Option B: keep the derived folding, but not for a section the person opened

- **Pros:** Smaller change.
- **Cons:** Sections are open by default when no workflow runs, so most readers never open one.
- **Rejected because** the measured case, an open transcript folded by a new summary run, would
  remain.

### Option C: never fold

- **Pros:** Simplest rule.
- **Cons:** A long transcript pushes the waiting Learn review or task review off the screen.
- **Rejected because** the maintainer wants the original behavior on entering.

## Decision

**Chosen: Option A.** It is the maintainer's reading of the original rule. Entering an item decides,
and after that only the person moves things. Revisit if people ask for the sections to open again
when a workflow ends.

## Key technical details

- `useWorkflowSection` (`src/hooks/use-workflow-section.ts`) holds one fold state per section. The
  transcription panel and the mail pane call it, not the summary widget: that widget mounts late and
  again after a cut, and would take a summary made during the visit for an old one.
- A visit starts when the detail comes on screen. A phone mounts the detail behind the list, so
  opening an item from the list and returning to it each decide again.
- The first projection read since the detail opened decides. One remembered from earlier does not:
  `confirmed` on the item store tells them apart.
- A person's choice wins for the rest of the visit. Without one, a section folded on entering opens
  when its own step becomes active. A section that first appears during the visit appears open.
- A failed read still opens its section while the error lasts, so that the error and its retry are
  visible.
- Screenshots stay until the new set arrives or access is denied (401, 403 or 404). An access
  withdrawal can therefore show already loaded screenshots until that read answers; the maintainer
  accepted this.
- A deleted screenshot stays in the pending set of `screenshot-deletions.ts` for the life of the
  page. Removing the entry after the DELETE would show the picture again until the next read ends.
- A cut still drops the old transcript and summary as soon as the page knows of it, because they
  describe audio that no longer exists. Only the place of the summary section stays.
  `SummaryWidget` is keyed by the cut marker for this.

## Verification

- `src/tests/dashboard/transcription-dialog-open.test.tsx` and
  `src/tests/summary/summary-widget.test.tsx` cover entering, running, finishing, switching items
  and the person's choice. `src/tests/regressions/426-panels-follow-versions.test.tsx` covers the
  remembered projection, phones, a summary made during the visit, the cut, and unsaved text, scroll
  position, player and open dialog across background updates.
  `src/tests/dashboard/recording-screenshots.test.tsx` covers screenshots on hints, denial and
  deletion. `src/tests/mail/mail-detail-layout.test.tsx` covers mail.
- In a browser on the demo stack, same scenarios before and after (one run each, so read the
  durations as orders of magnitude):

  | What the open recording did | Before | After |
  |---|---|---|
  | Transcript folded while the person made the summary again | 9.5 s, summary moved 510 px | stays open, no move |
  | Transcript folded after a summary made elsewhere | 5.0 s | stays open |
  | Screenshots vanished when one was deleted | 0.1 to 0.3 s | stay |
  | Screenshots vanished when an unrelated folder was renamed | 0.2 s | stay |
  | Screenshots vanished when the item moved between folders | 1.4 s | stay |
  | Summary section gone after a cut | 5 s | keeps its place |

## Consequences & open follow-ups

- If the answer to a screenshot deletion is lost although the server deleted it, the picture comes
  back until the read that follows ends.
- This change does not reduce the number of requests and does not add missing live updates. Both are
  planned as separate changes.

## Related work

- [Processing profiles and workflow](2026-10-19-processing-profiles-and-workflow/README.md): its rule
  that finished widgets fold while the workflow runs now applies only on entering an item.
- [Use one client store per open item](2026-11-20-one-store-per-open-item.md): the store that tells a
  visit and a fresh projection apart, and the same "first projection decides" rule for the
  transcript tab.

## Timeline

- **2026-12-16**: browser baseline measured
- **2026-12-17**: the maintainer decided that folding applies only on entering; implemented
