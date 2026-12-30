---
title: A recording and its screenshots are sent as one whole; only the person may leave a picture out
date: 2026-12-20
updated: 2026-12-23 15:00
status: accepted
kind: fix
issues: [547]
prs: [585]
areas: [extensions/recorder/service-worker.js, extensions/recorder/lib/screenshot-upload.js, extensions/recorder/lib/screenshot-store.js, extensions/recorder/lib/capture-state.js, extensions/recorder/lib/pending-recordings.js, extensions/recorder/lib/recording-controls.js, extensions/recorder/options/options.js]
supersedes: [2026-12-20-meeting-screenshots-on-click]
superseded-by: []
relates: [2026-11-28-recorder-sealed-offline, 2026-12-30-screenshots-reach-a-model-by-one-provider-switch]
---

# A recording and its screenshots are sent as one whole; only the person may leave a picture out

The recorder extension publishes a recording only when the server holds every screenshot the person
kept. Until then the recording waits encrypted in the browser, the extension keeps trying, and the person can
try at once or decide to save the recording without the pictures that were not sent.

## Why

The audio and each picture travel in separate requests, so a recording can arrive while a picture does not: a
proxy refuses a large picture, a slow line runs into a time limit, the server reports a full quota, a local file is
damaged. A network or server outage stops both.

The first version published the recording after two minutes without progress and left the missing pictures out. They
were then lost in practice: a published recording accepts no more pictures, and the copy in the browser is
encrypted for the server only, so nobody can open it. The person learned about it afterwards and could do nothing but
discard them. The maintainer asked for the behaviour of an archive: it arrives whole or not at all, and sending can be
repeated.

### Previous state

Two minutes without an accepted picture, not counting time without a connection, ended the wait. Some refusals (size,
format, quota) left the picture out at once. This shipped in no release: the server gate for screenshots was still closed.

## Options considered

### Hold the recording until every picture is in, with a way out for the person (chosen)

- **Pros:** nothing is lost without a decision; a passing cause (quota, proxy, restart) resolves itself.
- **Cons:** the transcript and the summary of the whole meeting can wait for one picture until somebody decides.

### Publish without the missing pictures after two minutes (declined)

- **Pros:** a picture never delays the transcript.
- **Rejected because:** it loses pictures for good without asking. Losing them is worse than a delay the person can end
  with one click.

### Hold with no way out (declined)

- **Pros:** the simplest rule.
- **Rejected because:** a damaged local file or a proxy with a low limit never gets better, and the only way left would be to
  discard the whole recording.

### Publish the audio and attach the pictures later (declined)

- **Pros:** neither waits for the other.
- **Rejected because:** the transcript, its exports and the backup would change after people read them, and the server would
  need a second way in with its own receipts and quotas.

## Decision

`complete` is sent only with all kept pictures. No refusal is final for the extension: it tries again after at least a minute, then
later each time, at most 15 minutes apart (30 seconds without a connection) unless the server asks for a longer pause. When the cause is worth telling, one
notification per recording says so, and the popup, the side panel and Options show the reason with two buttons, Retry and
"Save without these screenshots". The choice covers exactly the pictures the person was told about: the button sends their ids, because the list can grow
between the display and the click.

A held recording must not stand in the way of the next one. Once the wait has a reason, its tab stops
showing REC. "Record another meeting" in the popup takes it out of the panel
until the browser restarts, and it is sent in the background. Only a question that needs an answer, a refused folder, brings it back sooner.

The rule concerns pictures that do not reach the server. Pictures taken after the end of the saved audio (a recording cut at a
gap) are still dropped by the server and reported.

## Key technical details

- `holdForScreenshots` in the worker decides and stores `screenshotHold` (which pictures, how many, why); `nextScreenshotRetry` in
  `lib/screenshot-upload.js` sets the pace; `screenshotSkip` stores the person's choice with the ids it covers.
- The server ends an upload session after 24 hours without activity and frees its pictures and audio parts. A held recording therefore asks for the
  state of its session before `complete` and, when it has ended, opens a new one and sends everything again. The server keeps
  the keys for that for 30 days after the last activity.
- A failed read of a picture's files is not the same as a missing picture. `lib/screenshot-store.js` keeps such a picture at Stop and never
  purges it; treating the two alike would delete it and publish the recording without it. When the person saves without such a
  picture, the extension still offers it to the server, because only the server knows whether it has it; `SCREENSHOTS_MISSING`
  narrows the list, and a picture named there (`screenshotSkip.missing`) is not offered again.
- `attachSession` keeps `screenshotSkip` across a replaced session on purpose: the person has already decided.
- `claimBufferedUpload` refuses the panel to a recording that was set aside. Without it the recording came back within 300 ms and
  the popup never offered the start of the next meeting.
- When the server switches screenshots off, the recording waits too, and the extension asks for the configuration every five minutes.

## Verification

- The recorder suite with the regression tests that touch the extension: 1,917 tests passed on Node 22.20. `screenshot-worker.test.js` covers every
  refusal, the retry, the person's choice, an ended session, a switched-off feature and the next recording; `screenshot-store.test.js`
  the failed reads. Twenty safeguards were removed one at a time, and a test failed each time.
- Real Chromium with a stand-in meeting and the real server, gate open: 18 scenarios. With a refusing proxy, an overloaded server, an
  unresponsive one and the feature switched off, the server had no recording while the extension held it; after the cause went away all
  three pictures were attached each time. A second meeting was recorded and saved from the popup while the first one waited.
- The scenarios also showed what the mocked tests did not: the tab kept the REC badge while its recording was only waiting.
- Review by a second model in three rounds. It found the failed read at Stop.

## Consequences & open follow-ups

- A recording can stay unpublished for as long as nobody decides. The notification comes once; after that the popup and
  Options show it, and after a browser restart the popup again.
- After 30 days without activity the server no longer has the key, and the recording cannot be recovered. That limit is the same as for an unsent
  recording without pictures.

- A read of the local files that never returns (not one that fails) can still stall a held recording until the browser restarts. The
  pictures have time limits; the recording's own description does not. It was so before this change.

## Related work

- [Meeting screenshots on a click](2026-12-20-meeting-screenshots-on-click.md) is superseded for one rule: what happens when pictures
  cannot be sent. Where pictures come from, the controls, the gate and the receipts still hold.
- [The recorder seals audio offline](2026-11-28-recorder-sealed-offline.md): a held recording waits in the same encrypted
  buffer and is recovered the same way after its session ends.

## Timeline

- **2026-12-20**: screenshots in the extension merged (PR #584); the maintainer reviewed the rule for unsent pictures and reversed it.
