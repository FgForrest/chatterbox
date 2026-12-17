---
title: Every change of an item reaches the open pages of everybody who can read it, checked again at delivery
date: 2026-12-17
updated: 2026-12-17 22:52
status: accepted
kind: feature
issues: []
prs: []
areas: [src/app/api/events/route.ts, src/db/queries/events.ts, src/db/queries/item-shares.ts, src/lib/events, src/lib/sharing/notify.ts, src/lib/folders/folders.ts, src/hooks/use-org-events.ts, src/hooks/use-event-refresh.ts]
supersedes: [2026-09-23-shared-organization-scope, 2026-12-17-open-page-asks-only-what-changed]
superseded-by: []
relates: [2026-12-17-pages-catch-up-and-reload-for-a-new-build, 2026-10-22-person-to-person-sharing]
---

# Every change of an item reaches the open pages of everybody who can read it, checked again at delivery

A change of a private item, or of one shared directly with a person, now reaches every open page that
shows it, as changes in the Organization already did. Three personal events carry it. The server
checks right before it writes an event to a browser that this person may still read the item.

## Why

- Only items published in the Organization announced their changes. A private recording opened in
  two tabs, or received from a colleague, kept its old title, names, transcript and summary until the
  person came back to the tab. Its processing steps showed after up to a minute.
- Several changes announced nothing to anybody, the Organization included: a Learn review that became
  due or was finished (except a changed language), an undone correction, topics, an automatic title, a
  transcript made in the browser, corrected after Learn or imported from Plaud later, data removed by
  retention (except screenshots), a title or length changed in Plaud, and a meeting created, renamed,
  attached to a recording or deleted.
- An event names an item. A share can end between the change and the delivery, and a process that
  listens delivers to people it knows nothing about.

## Options considered

### How a private change reaches a page

- **Personal events, one per reader (chosen).** The readers are selected in the same statement that
  sends the notification.
- **Shorter polling.** Rejected because every open tab would pay for changes that are rare, and a
  received item would still lag.
- **Send private changes as Organization events and let the check at delivery sort them out.**
  Rejected because every private change would then run an access query for every open tab of the
  instance.

### How a tab recognises its own change

- **The route passes the tab's id as a parameter (chosen).** Writes of the page to the app's own API
  carry it in `x-chatterbox-event-origin`.
- **`AsyncLocalStorage` around the request.** Rejected because `nudge()` starts the job worker inside
  the request's context. Results of finished jobs would carry the id of the tab that started them, and
  that tab would ignore them.

## Decision

**Chosen: personal events with an explicit origin.** Polling stays as the safety net: an event is a hint
to read again, never the only way to learn something.

## Key technical details

- The events, all on the channel `riffado_personal`, with ids only:

  | Event | Means | Goes to |
  |---|---|---|
  | `item {recordingId, origin?}` | the content of an item outside the Organization changed | owner, receivers of the item or of its folder, audience of its restricted folder |
  | `processing {recordingId}` | its processing moved on | owner |
  | `library {origin?}` | something appeared, disappeared or moved | owner |

- **After a change of content call `notifyItemChanged()`** (`src/lib/sharing/notify.ts`), once, after
  the commit, also for a change the owner made. It sends one Organization event for a published item and
  `item` otherwise, never both, because an Organization event also reaches the owner and receivers.
- **After an item or a folder appears, disappears or moves call `notifyLibraryChanged()`**, for a
  meeting `meetingListChanged()`. An import of many items calls it once at its end.
- `/api/events` drops a personal event that names an item when the person may not read it any more or the
  check fails (`mayReceivePersonalEvent()`). `library` and `share` name nothing, so they need no
  check. A deleted item is announced by them, never by its id.
- `processing` is sent where a generation of the pipeline completes and where a job of an item or a
  cut is queued, inside the transaction. A busy item is polled every 5 seconds, so no step in between
  announces itself.
- **A tab ignores `item` and `library` of its own writes.** A route passes `origin` only when the page
  that calls it shows the result by itself; without it the tab only refreshes once more. A finished
  review passes none, because the list would keep its review mark. The list already ignored Organization
  events of its own tab, and more routes now name the tab.
- After a transcription the replaced text stays hidden until the new one is read.
- A quiet page refreshes 300 ms after the last event of a burst, and 1 second after its first at the
  latest. While events keep coming, it refreshes once in 5 seconds at most.
- The open item reads its processing once after a change in the library, also when it is not filed yet.
  Filing now announces itself, so the 30-second series that waited for it is gone.

## Verification

- `src/tests/sharing/personal-events.integration.test.ts` runs the whole way from the change to the
  frame in the browser against a real database: who gets what, an access that ended before the
  delivery, deleted items, an instance without an Organization and mail. With the check at delivery
  switched off, 5 of its cases fail.
- `src/tests/sharing/events.test.ts`, `src/tests/hooks/use-org-events.test.tsx`,
  `src/tests/hooks/use-event-refresh.test.tsx`, `src/tests/pipeline/item-detail-store.test.tsx`,
  `src/tests/dashboard/transcript-after-run.test.tsx`, `src/tests/auth/session-expiry.test.ts`.
- In a browser on the demo stack, with the change made elsewhere (one run each; the AI cost timer is left
  out). On the previous build none of these pages received an event, and none made a request until the
  person came back to it, except the 60-second check of the open item's processing:

  | Change | Shown after | Requests of the page |
  |---|---|---|
  | Private recording renamed, recording open | 0.2 s | 4 |
  | The same, another recording open, or the task page | 0.6 s, 0.4 s | 2, 1 |
  | Private recording put into a folder, recording open | 0.2 s | 4 |
  | Private recording deleted, another recording open | 0.8 s | 3 |
  | Private meeting renamed | 0.7 s | 3 |
  | Received recording renamed, receiver has it open | 0.8 s | 6 |
  | Private recording transcribed again, recording open | 0.4 s the first step (before: 47 s, all at once) | 49 in 113 s (before: 10) |
  | 50 changes of one recording within 26 s, another one open | | 7 page refreshes |
  | The same, that recording open | | 7 page refreshes and 50 reads of its processing |
  | Any of these, a colleague who cannot read the item | | 0 |

- Renaming in the page itself makes the same 4 requests as before: its own event adds none.
- Organization changes cost what they did before, except a new summary. The owner's page reads the
  processing at each step: 8 requests instead of 6, and 14 instead of 11 in the tab that asked for it.
- Reviews, undone corrections, topics and imports from Plaud were checked by tests only.

## Consequences & open follow-ups

- Each event that names an item costs one access query for each open tab of its recipient.
- An open stream does not check again whether its session expired or its account was suspended. Events
  that name an item are checked for access; the others carry no id.
- A page that shows each step of the processing moves its content with the steps: four times while a
  private recording was transcribed again, where the previous build showed everything at once after
  47 seconds. Published recordings already did this.
- Curators can open an item in a restricted folder without belonging to its audience. They are not told
  of its changes, as they are not told of its shares.
- An open mail whose text retention removed keeps showing the text until it is opened again, because the
  pane reads it once. Its summary goes at once.
- The page still refreshes for a folder it does not show: the event does not say which folder changed.
- A tab of the previous build ignores the new events. It reloads itself for the new build.

## Related work

- [Shared Organization scope](2026-09-23-shared-organization-scope/README.md): its row on live updates
  knew only Organization events and no check at delivery.
- [An open page asks only what changed](2026-12-17-open-page-asks-only-what-changed.md): its rule that an
  unfiled item keeps the 30-second series after a folder change is gone.
- [Pages catch up and reload for a new build](2026-12-17-pages-catch-up-and-reload-for-a-new-build.md):
  covers events lost while the stream was down.
- [Person-to-person sharing](2026-10-22-person-to-person-sharing.md): its `share` event still tells of
  shares granted, accepted and withdrawn.

## Timeline

- **2026-12-17**: designed and implemented
