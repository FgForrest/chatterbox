---
title: The recorder side panel keeps its whole recording block and adds a strip with Stop once the block scrolls away
date: 2026-12-20
updated: 2026-12-22 12:10
status: accepted
kind: feature
issues: []
prs: [590, 593]
areas: [extensions/recorder/lib/recording-controls.js, extensions/recorder/lib/recording-stop.js, extensions/recorder/agenda]
supersedes: []
superseded-by: []
relates: [2026-12-14-recorder-confirms-stop-while-meeting-runs, 2026-12-20-meeting-screenshots-on-click]
---

# The recorder side panel keeps its whole recording block and adds a strip with Stop once the block scrolls away

While a meeting is recorded, the side panel shows the recording block first and the agenda below it.
When the block scrolls out of view, a strip appears at the top of the panel with the dot and time,
the camera with the count of pictures, the sound levels and Stop. The agenda's title and progress
bar (sticky since #589) stay right under the strip. Each point and task now has an icon for its
note instead of the word Note.

## Why

Since the screenshots arrived in extension 0.12, the recording block takes 341 of the first 690 px of
the panel on a notebook (360 px wide, Czech, a server that offers pictures; 215 px without them). With
a ten-point agenda only seven points fit before scrolling, and once the agenda is scrolled, Stop and the
camera are out of reach. The maintainer asked for a shorter agenda and for its progress to stay in view.
The block is shared with the popup by an earlier decision, and its layout (Stop first, the levels
between the camera and Stop) is part of that decision.

## Options considered

The options were compared on live copies of the panel built from its real HTML and CSS, captured in
Chromium while recording, at 690, 800 and 910 px of panel height.

### Option A: fold the block to two rows while recording (declined)

The first row keeps the time, the camera with its count, the levels and Stop; the second the folder
and a Details button that unfolds the rest.

- **Pros:** the block drops to 95 px; all ten points and two of three tasks fit on a notebook.
- **Cons:** the previews, the folder change and the shortcuts are one click further; warnings would
  have to unfold the block by themselves; the popup and the panel would no longer share one block.
- **Rejected because:** it splits the block that the popup and the panel share by
  [2026-12-20-meeting-screenshots-on-click](2026-12-20-meeting-screenshots-on-click.md), which would
  take a record superseding that rule, and the microphone, storage and ended-source warnings would sit
  behind the fold unless the block unfolded itself for each of them. The panel has shown the complete
  block since extension 0.9.9. Worth revisiting if the block grows again or panel heights below 700 px
  become the common case.

### Option B: keep the block, add a strip once it scrolls away (chosen)

- **Pros:** nothing changes at the top of the panel or in the popup; Stop and the camera are always in
  reach; no earlier decision changes.
- **Cons:** the agenda is not shorter, so a notebook still scrolls; while scrolled, 112 px stay pinned
  (strip 53 px, agenda header 59 px).

### Option C: dock the folded block at the bottom like a player (declined)

- **Pros:** the agenda starts at the top; Stop is always visible.
- **Cons:** the block jumps to the bottom when recording starts.
- **Rejected because:** it reverses the panel's capture-first order
  ([2026-11-11-recorder-panel-recording-block](2026-11-11-recorder-panel-recording-block.md): the
  recording block above the agenda), the largest change of the three for a gain that B gives as well.

Leaving the panel as it was cost nothing but left Stop out of reach while scrolling.

## Decision

**Chosen: Option B with the note as an icon.** It keeps the shared block and the earlier layout rules,
and it answers the two complaints that matter during a meeting: Stop and the progress stay in view.
The note icon removes a red word from every row and gives long points room (a 60-character point takes
two lines instead of three).

## Key technical details

- `mountRecordingControls` builds the strip for the panel variant only and places it before the block.
  It is on while the row with Stop is above the viewport and the recording view is shown. That is
  measured each time the strip updates: an `IntersectionObserver` on the row only triggers the update,
  and `show()` runs it on every view change, because the observer reports no crossing when the
  recording view appears with the row already above the viewport (a recording started from the pill or
  the shortcut while the agenda is scrolled). It sets `recording-strip-on` and
  `--recording-strip-height` on the root element; `agenda.css` moves the sticky agenda header and
  `scroll-padding-top` by that height.
- The strip does not have flows of its own. Its Stop calls the block's Stop check
  (`recordingStop.request(fields, from)`), so the dialog for a running meeting or an untouched agenda is
  the same; `link()` shares the disabled state. A dismissed dialog returns the focus to the button that
  opened it, or to the block's Stop once the strip is inert, and when the strip goes while it holds the
  focus, the focus moves to the same control in the block. Its camera calls the block's handler and
  keeps the trusted-click check and `gesture: true`.
- What follows a click shows in the block: a refused picture scrolls to the screenshots section, a
  finished Stop and a Stop error scroll back to the block.
- The strip keeps the pill's order (the levels between the camera and Stop). Below 330 px the levels
  go, as on a narrow page in the pill, and Stop keeps its distance at the end of the strip.
- One warning mark stands between the levels and Stop while the block shows a microphone, storage or
  ended-source warning, the offline badge or an upload error. When it appears only the levels shrink, so the
  camera and Stop do not move under the pointer. Its name and tooltip carry the texts of the warnings; a
  click scrolls to the first one and moves the focus to its text, not to Stop, so a second press of a key
  cannot stop the recording.

## Verification

- `src/tests/recorder/screenshot-controls.test.js`, "panel recording strip" (7 tests): the strip exists
  only in the panel, follows the scroll, appears when the recording starts on a scrolled panel, mirrors
  time, count and levels, stays during a live error and goes in the stopped and error views, takes a
  picture only from a trusted click, stops through the block's check, gives the focus back to the strip
  or to the block, scrolls back to the block after a Stop and after its error, and is removed with the
  controls. The recorder suite passes 1,513 tests with 25 skipped.
- `src/tests/recorder/agenda-panel.test.js` and `agenda-links.test.js`: the note icon has the name
  "Note for <point>" and opens and closes the note as the link did.
- Real Chromium side panel beside a meeting tab, 360 × 860 px, a 24-point agenda: the strip appeared
  after scrolling, a picture taken from it was stored, a note opened from its icon and saved with Enter,
  Stop from the strip showed the running-meeting dialog and Keep returned the focus, and Stop scrolled the
  panel back to the upload view. In a second run the agenda was scrolled before the start: the shortcut
  started the recording and the strip appeared at once (the Stop row 339 px above the top); scrolling up
  moved the focus from the strip's camera and Stop to the block's, and Keep after the strip had gone
  focused the block's Stop.

- The warning mark: `screenshot-controls.test.js` covers each stored warning, several at once and the focus. In a
  real Chromium side panel with the server cut off, the mark appeared and went once the server was back, a
  click led to the offline badge, and the full row fitted 360 and 320 px (the camera shown by hand, because
  the test server offered no pictures).

## Consequences & open follow-ups

- The agenda of a running meeting in the web app should get the same look (header with progress, notes
  behind an icon); that is a separate change.
- The strip marks only the warnings listed above. A refused start folder still shows only
  in the block and in the pill.

## Related work

- [A meeting screenshot is taken only on a click](2026-12-20-meeting-screenshots-on-click.md) defines the
  shared block and the pill's order of controls; the strip adds to the panel and follows that order.
- [While others were heard, the recorder asks before stopping](2026-12-14-recorder-confirms-stop-while-meeting-runs.md)
  owns `lib/recording-stop.js`; the strip's Stop goes through it with `request(fields, from)` and
  `link()`, so the question and the disabled state are the block's.

## Timeline

- **2026-12-20**: options shown on live copies of the panel; the maintainer chose B with the note as an icon; implemented.
- **2026-12-22**: the open question whether the strip should mark warnings was decided: one mark that leads back to the block.
