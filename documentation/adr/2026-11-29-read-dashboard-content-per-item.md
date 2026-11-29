---
title: Read dashboard content per item
date: 2026-11-29
updated: 2026-11-29 20:25
status: accepted
kind: optimization
issues: [470]
prs: [471, 473, 474, 478, 480]
areas: [src/app/(app)/dashboard, src/components/items, src/components/dashboard, src/lib/pipeline/presentation.ts, src/lib/recordings/content.ts, src/lib/search/item-search.ts, src/app/api/items/search]
supersedes: [2026-11-20-one-store-per-open-item]
superseded-by: []
relates: []
---

# Read dashboard content per item

The dashboard page's data boundary is list metadata. The open recording's item store owns reads
of transcript variants and cached waveform peaks, and the list and palette search transcript
content on the server. Initial renders and dashboard refreshes use the same server projection
for the own, Organization and received libraries.

## Why

The page serialized the full library's transcript bodies so the browser could search them and
open any item without another read. The measured payload was about 16 MB for 160 items. Cost grew
with transcript size on initial visits and again when the page refreshed list metadata.

### Previous state

The item store used processing versions to request a dashboard refresh for newer transcripts.
The list and palette matched local text, and the recording player received cached peaks on the
list row. Corrected text had already been decrypted and rendered even for closed items.

## Options considered

### Option A: Item reads and authorized server search (chosen)

- **Pros.** Detail transfer follows the open item. Search keeps matches in the original and
  corrected text without downloading the library. List refresh can reconcile metadata
  independently.
- **Cons.** Cold opens need item requests. Search incurs server-side scan work and can return a
  continuation. Version checks and cancellation are needed where reads overlap.

### Option B: Keep the library body payload and local search (declined)

- **Pros.** Selection and local search can respond immediately after the page arrives.
- **Cons.** Every page refresh pays the cost of closed items and duplicates work across views.
- **Rejected because** transcript length drives both load and refresh latency. Revisit only if the
  client can use a compact, access-scoped index with equivalent corrected-text search.

### Search alternatives declined in PR #473

| Alternative | Reason |
| --- | --- |
| Apply personal corrections to shared own rows | The Organization's corrections apply while shared, matching the dashboard's view of that item. |
| Fuzzy-match transcript previews in the palette | Content search runs on the server. The palette keeps local fuzzy title matching. |
| Extend the final visibility query to private-only hits | Private-only hits use the authorized batch snapshot. Opening an item checks live access, and a separate turn read checks access and revision again. |

## Decision

Use access-checked reads for the visible item's content, let likely selections start those same
reads after a short hover dwell, and move transcript matching behind the existing search surface.
Metadata refreshes continue to reconcile titles, badge counts, folders, and sharing.

## Key technical details

- The server projection reads recording metadata, scoped presence flags and search revision
  markers. The search marker includes unreaped transcript revisions and applicable confirmed
  correction metadata, plus summary revisions. A change to the item date also restarts an open
  search. The page decrypts titles and other display metadata. Meeting rows carry
  dates, authors, editors, counts and placements. Mail rows carry subject, sender and flags.
  The page can render before transcript, waveform, mail body and agenda detail reads finish.
- The store starts content and cached peaks reads in parallel. Content is keyed by viewer,
  item, row view, correction scope, received share ID and version, cut marker, and transcript
  reap marker. The owner's private row uses the Organization's corrections while shared.
  Dependent correction and speaker reads check the scope reported by the server.
- The processing projection and content response use the same versions for each transcript
  revision, stored topics, and correction selection. The projection also carries the viewer's
  preferred transcript source. Corrected `readText` uses stored replacements and spoken words.
  Linked Almanac names never appear in it. The correction version includes link-target
  visibility because a visible link can take precedence over an overlapping replacement.
- Peaks use recording read access and are keyed by viewer, item, audio checksum (`audioMd5`),
  cut marker, and audio reap marker. The row and peaks GET use the same stored checksum. Peaks
  survive changes to view, sharing, and content versions. A clear, access denial, or audio identity
  change invalidates them. The player uses a plain scrubber while it waits and after read failures.
  Only a confirmed miss permits decode. Both waveform writes recheck the decoded audio identity.
- A 150 ms pointer dwell starts warm reads of the same identities. Selection can take over a
  pending read. Hiding detail starts no part reads, and reopening can reuse settled data with
  the same identity. Reads have a 30 s deadline from their start, including reads taken over
  from hover. Focus can retry an expired read.
- Received rows lack projection versions. Every selection starts a live content read even
  when warm or retained data is available to display. Access denial clears both parts. Focus
  starts at most one received content read per item in 30 s. Organization recording events
  reload received content. Private and Organization rows revalidate the projection and read
  content again when its versions change. Browser transcription also invalidates the saved
  item's content directly and refreshes metadata.
- Search uses the owner's confirmed corrections on private records, the Organization's on shared
  records in either row view, and original text for received rows. Each batch reads candidates,
  content and correction metadata in one snapshot and releases its connection before decryption.
  Needed turns are read separately with authorization and revision checks.
- Before returning hits with an Organization or received match, search runs a final query for
  those item IDs. It drops deleted items and removes any match whose view is no longer visible.
  A hit with no remaining match is dropped.
- Item search uses `boundedScan` with `finishBatchAfterDeadline`. A batch already loaded
  finishes after the deadline, and the continuation starts after its last visited item.
- Search scans spend about 400 ms per response and return a continuation. The list follows it and
  the palette stops once its section fills or after about 1.5 s. Tab and surface sequence numbers
  supersede older requests. Each user can have two live scans and two cancelled scans draining SQL
  per process. Aborts stop further batch work, and busy retries expire after ten seconds.

## Verification

- PR #473 measured five-run medians on Node 22 with 160 transcripts, 120 with corrections and a
  largest transcript of 0.8 MB. A common word returned in 304 ms and completed in 436 ms. A rare
  word took 247 ms and a correction-only word took 295 ms. [Server-only search PR](https://github.com/FgForrest/chatterbox/pull/473)
- Slice 4a went through three review rounds; every finding has a regression test that fails
  without its fix. The identity, access, deadline, waveform and browser transcription cases are
  in `470-open-recording-parts.test.tsx` and `470-browser-transcription-worker.test.tsx`, the
  dashboard, panel and scope cases in `470-recording-detail-review.test.tsx`.
- On Node 22.22.2 with Postgres and FFmpeg, the final focused run passed 898 tests with 7
  skipped (the 470, 426, 381 and 327 regressions, pipeline, speaker and route-classification
  suites). The 29 tests of `470-recording-content.integration.test.ts` cover content versions,
  response scopes, transcript flags and the waveform write fences, including a cut-marker-only
  change.
- `470-dashboard-payload.integration.test.ts` seeds 160 distinct recordings in Postgres, with
  20 appearing in both the own and Organization lists, and three pending invitations. It checks
  the same SQL projection on render and refresh and serializes the actual Workstation props as
  UTF-8 JSON with Map entries.
  It rejects transcript and waveform content fields, caps each library row at 1 KiB and caps the
  complete props at 150 KiB. The fixture measured 127,063 bytes total, including 967 bytes
  for invitations, and 748 bytes for the largest row.
- Before and after on the same seeded Compose stack under Bun 1.4.0: 158 audio rows (92 own,
  65 Organization including 27 of the viewer's, 1 received), 135 timed transcript variants up to
  0.8 MB, corrections and peaks on every recording. Ten samples per path after a warm-up, median:

  | Metric | Before | After |
  | --- | ---: | ---: |
  | Full reload, decoded document | 16,849,761 B | 556,182 B |
  | Full reload, gzip document | 2,730,244 B | 126,274 B |
  | Inline Flight | 16,215,963 B | 334,781 B |
  | Time to first byte | 522 ms | 82 ms |
  | Logged page total | 392 ms | 48 ms |
  | RSC navigation, total | 585 ms | 45 ms |

  The Workstation props were 105,734 B; the rest of the inline Flight is the layout and message
  catalogue. Opening the selected recording read 42,558 B of content in 12 ms and 3,037 B of
  peaks in 9 ms; the largest transcript's content read was 2,565,049 B in 193 ms.

## Consequences & open follow-ups

- The metadata snapshot still grows with the library, meetings and folder placements. A recording
  in both the own and Organization libraries contributes a row to each.
- The app serves the item JSON reads uncompressed. A deployment whose reverse proxy does not
  compress them sends the largest transcripts at full size (2.5 MB for 0.8 MB of text).
- A mail reply that only matches a quote from an original in another folder can be missed in
  folders with more than 100 items. The search PR documents this limit.

## Related work

- Transcript delivery now belongs to the open item's reads. Title, summary and transcript flags,
  and the cut marker reconcile through the dashboard refresh. The existing workflow, queue, and tab
  policy carry forward. If a settled read loses the picked source, the visible replacement becomes
  the pick.
  [Use one client store per open item](2026-11-20-one-store-per-open-item.md)

## Timeline

- **2026-11-29** Search and per-item server reads merged in #473 and #474. Slice 4a implements the
  client boundary. Slice 4b completes the server projection and adds the payload budget test.
