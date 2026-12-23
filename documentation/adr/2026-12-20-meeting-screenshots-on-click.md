---
title: A meeting screenshot is taken only on a click, travels encrypted beside the audio, and never holds the recording back
date: 2026-12-20
updated: 2026-12-23 14:40
status: superseded
kind: feature
issues: [547]
prs: [550, 555, 557, 580, 584, 609]
areas: [extensions/recorder, src/lib/recording-sessions, src/app/api/v1/recording-sessions, src/app/api/v1/recorder/config, src/db/queries/recording-screenshots.ts, src/db/queries/storage-deletions.ts, src/db/schema.ts]
supersedes: [2026-10-22-meeting-recorder-banner, 2026-11-11-recorder-panel-recording-block]
superseded-by: [2026-12-20-recording-and-screenshots-as-one]
relates: [2026-11-28-recorder-sealed-offline, 2026-12-14-recorder-confirms-stop-while-meeting-runs, 2026-12-20-recorder-panel-strip-while-scrolled]
---

# A meeting screenshot is taken only on a click, travels encrypted beside the audio, and never holds the recording back

While the recorder extension records a meeting tab, a camera button or a keyboard shortcut saves a
picture of that tab at that moment. Between two pictures nothing runs and nothing is held. The picture is
encrypted like the audio, uploaded after it, and attached to the recording when the recording is
published. If pictures make no progress for two minutes after Stop, the recording is published
without the missing ones, says so, and they stay in the browser until the person deletes them.

**Superseded in part** by [A recording and its screenshots are sent as one whole](2026-12-20-recording-and-screenshots-as-one.md),
which changes what happens when pictures cannot be sent: the recording waits for all of them, and only the person may leave one
out. Everything else in this record still holds. The gate opened after 2026.45, the first release with this code.

## Why

People share slides, diagrams and numbers that the audio only refers to. The maintainer asked for
pictures taken by the person recording, under two conditions: the extension must not watch or
hold any image between them, and everyone gets the feature without switching it on.

Three constraints made this non-obvious. Chrome lets an extension read a tab's image only after the
person invoked it on that tab. The extension must work with servers of several versions, and a server
runs several processes that may be on different versions during an upgrade. And losing a recording is far
worse than losing a picture, so no failure of a picture may delay or block audio for long.

### Previous state

The recorder captured the tab's audio, stopped the video track at once, and its privacy text said that it
never records the picture. The controls in the pill were text: the product name, the folder, the agenda
and "Stop and save".

## Options considered

### Where the picture comes from

#### `chrome.tabs.captureVisibleTab` after the click (chosen)

- **Pros:** costs nothing between pictures and holds no image; the required `activeTab` permission shows
  no warning on update.
- **Cons:** only the visible tab of its window can be captured, at its current zoom. The grant ends
  when the tab moves to another site; then one press of the shortcut restores it.

#### Keep the video track of the tab capture open (declined)

- **Pros:** works for a tab in the background and needs no further permission.
- **Rejected because:** the capturer runs through every recording, also one without a single picture, which
  is the opposite of the first condition. Its rate can be lowered but not stopped. Revisit only if Chrome
  can pause it fully.

#### Open the tab's video again for each picture (declined)

- **Rejected because:** Chrome refuses a second capture of a tab that is already being captured.

#### `getDisplayMedia` for each picture (declined)

- **Rejected because:** it opens Chrome's sharing dialog every time.

#### Permission for all sites instead of `activeTab` (declined)

- **Pros:** the grant would survive every navigation.
- **Rejected because:** Chrome disables an updated extension until the person accepts the new warning, so every
  existing installation would stop recording.

### What happens when pictures cannot be sent

#### Publish without them after two minutes without progress (chosen)

- **Pros:** a recording is never held by a picture; time without a connection does not count.
- **Cons:** a recording can be published with fewer pictures than were taken, and a published recording
  cannot receive them later.

#### Wait until every picture is uploaded (declined)

- **Rejected because:** one refused or stuck picture would hold the transcript and the summary of the whole
  meeting, possibly for days, with nobody at the computer to decide.

#### Attach pictures to a published recording (declined)

- **Rejected because:** the transcript, its exports and the backup would change after people read them, and the
  server would need a second way in with its own receipts and quotas. Revisit if people lose pictures often.

### Which recordings have the camera

Only recordings encrypted to the account's offline key (protocol 2). Protocol 1 recordings were considered
too. **Rejected because** that path exists for older servers, which have no screenshots, and a second
set of rules for recovery after a lost session would have no users.

## Decision

Pictures are taken with `captureVisibleTab` for a click or the shortcut, for everyone and without a setting,
only in recordings of a tab. The participant notice and the privacy texts say that a recording may include
screenshots.

The pill sits in the page of the meeting, so it never receives image data and cannot delete anything. It takes a
picture, shows the count and opens the side panel. Previews, Delete and Undo live in the popup and the
panel. The pill hides itself for the picture; if it does not confirm that within 300 ms, no
picture is taken.

A picture first waits eight seconds so that Delete can be undone before anything leaves the
computer. Audio always goes first. Stop freezes the set of pictures, and `complete` names exactly
those that the server holds. The server answers with a receipt, and the extension deletes its copies only
after a receipt that matches.

The server takes pictures only behind a closed gate. One release ships code that knows them everywhere, and
only the next release opens the gate, so during an upgrade no process of an older version can finish
a recording and lose its pictures silently.

The recording controls become icons with a name for screen readers and a tooltip. From left to right the pill has the logo
(instead of the product name), the dot, the time, the folder, a checklist for the agenda (only with one), the camera
joined with the count, the sound levels and Stop, a filled circle with a square. On a narrow page the logo and
the levels go first. The levels stand between the camera and Stop, because Stop cannot be taken back. The popup and the
panel share one block: Stop in its first row, then levels, folder, and the screenshots with the camera and a
strip of previews.

## Key technical details

- Extension: `lib/screenshot-capture.js` checks the tab, hides the pill and takes the picture,
  `lib/screenshot-host.js` encodes and encrypts in the offscreen document, `lib/screenshot-store.js` keeps
  one file per fact (image, description, deletion, upload), because the worker and the offscreen document
  write at the same time.
- Server: `uploadRecordingScreenshot`, the `screenshots` manifest of the `complete` route, and
  `RECORDING_SCREENSHOTS_ENABLED` in `screenshot-config.ts` as the gate. Every blob has a row in
  `storage_deletions` before its bytes are written, so a crash cannot leave an unknown file.
- Tables `recording_screenshots` and `storage_deletions`, migrations 0169 to 0171. Both stayed empty and
  inert until the gate opened.
- **`captureVisibleTab` works on a window, not on a tab.** The worker watches tab and window events during the
  capture and throws the picture away after any change. Removing that check would let a picture of
  another page through.
- **The offscreen document's messages have no `documentId`**, and an open popup makes its window report
  `focused: false`. Requiring either one refuses every picture in real Chrome, while mocked tests pass.
- **Waiting is judged by the time of the last accepted picture and stored on disk.** Sleep does not count as lack of
  progress: after it, one more attempt of 30 seconds follows.
- A 409 means nothing by itself. The extension asks for the state of the session and decides from that.
- The camera's shortcut never falls back to the toolbar icon: in Auto mode a click on the icon stops the
  recording.

## Verification

- The recorder suite with the regression tests that touch the extension: 1,897 tests passed.
- `src/tests/recording-sessions/screenshots.integration.test.ts`, `screenshot-routes.test.ts` and
  `screenshot-input.test.ts` cover the server; `src/tests/recorder/screenshot-*.test.js` the extension.
- Real Chromium 156 with a stand-in meeting and the real server, gate open: 15 scenarios, among them no
  connection, an unresponsive server, a killed browser, a restarted worker, the feature switched off in the middle,
  an older server and an update from 0.11.0 while recording. Every recording was published. When the
  server never took the pictures, it followed about 150 seconds after Stop. After 16 browser crashes all 48
  pictures were attached. A picture taken while the previous one could still be restored kept its preview, and Space after a
  mouse click on the camera went to the meeting, not to the camera.
- The same browser showed the pill, popup, panel and options in English and Czech, light and dark, and on pages 440 and 360 px wide.
- The pill was in none of 24 pictures; with hiding switched off it was in 24 of 24. A picture took
  about 0.2 s at rest and 0.5 to 0.7 s on one busy core.
- Not covered: real meeting sites, macOS, Windows and Chrome's split view. They are checked by hand before the first
  release with the gate open.

## Consequences & open follow-ups

- The gate opened after 2026.45, the first release with this code. The Store release of the extension (0.12.0) goes
  first and not after it as planned: against a server with the gate closed it records audio only and shows no camera,
  and its other improvements did not have to wait. `RECORDING_SCREENSHOTS_ENABLED` stays as the way to stop intake again.
- `finalize_receipt_conflict` marks a session whose recording is already published but whose receipt does not match. Pictures cannot
  cause it while every process knows them. A deployment that runs several processes and jumps from a version without screenshots straight
  to one with the gate open could hit it during the switch: the audio is published, the pictures are not. The release
  note of the gate says to stop the old processes first.
- Pictures in the summary are a later phase of issue #547.
- A tab in the background cannot be photographed; the controls offer to switch to it.
- A published recording does not accept the pictures that stayed in the browser. The person can only delete them.
- The Store entry has its reason for `activeTab` in `extensions/recorder/store/STORE_SUBMISSION.md`.

## Related work

- [Meeting Recorder asks inside the meeting page](2026-10-22-meeting-recorder-banner.md) is superseded for the
  content and layout of the recording pill. Its opt-in for site access, the notification fallback and the rule that the
  pill reads nothing from the page still hold.
- [Recorder panels keep capture first](2026-11-11-recorder-panel-recording-block.md) is superseded for the layout of the
  recording block: Stop is an icon and the screenshots section joins the block. Capture first, agenda visibility and
  invitations still hold.
- [The recorder seals audio offline](2026-11-28-recorder-sealed-offline.md): pictures use the same key of the
  recording, with their time and identity authenticated.
- [The recorder confirms Stop while the meeting runs](2026-12-14-recorder-confirms-stop-while-meeting-runs.md) declined
  `activeTab` for its dialog because it adds a permission. Pictures need it for another reason; the dialog for the
  shortcut stays in its own window. No picture is taken while that question is open.
- [The recorder side panel adds a strip with Stop](2026-12-20-recorder-panel-strip-while-scrolled.md) keeps this
  shared block and adds, in the panel only, a strip with the time, the camera, the levels and Stop once the block scrolls away.

## Timeline

- **2026-12-14**: design reviewed and approved; server storage merged (PR #550).
- **2026-12-15**: lifecycle, retention, quotas and backup merged (PR #555).
- **2026-12-16**: web and MCP merged (PR #557).
- **2026-12-20**: permission behaviour confirmed in Chromium; extension logic and controls built.
- **2026-12-23**: 2026.45 released with the gate closed; the maintainer lets extension 0.12.0 go to the Store first; the gate opened (PR #609).
