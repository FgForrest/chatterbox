---
title: The recorder keeps the chosen folder at completion
date: 2026-12-04
updated: 2026-12-04 21:44
status: accepted
kind: fix
issues: []
prs: []
areas: [extensions/recorder/service-worker.js, extensions/recorder/lib/recording-controls.js, content/docs/guides/meeting-recorder.mdx]
supersedes: [2026-10-21-meeting-recorder-extension, 2026-12-04-recorder-agenda-choice-at-stop]
superseded-by: []
relates: []
---

# The recorder keeps the chosen folder at completion

The folder shown for a recording is its destination. When completion rejects that folder,
the recorder keeps the encrypted audio and asks the user where to save it.

## Why

Users relied on the displayed folder when they stopped recording, including when an agenda
preselected the folder. Changing the destination during recovery can change who can see the
recording, whether it is filed at all, and the processing profile applied to it.

### Previous state

A folder refusal triggered another completion with the folder field omitted. This used the
session's folder and could save a stopped recording somewhere other than the displayed target.
A protocol 1 session on a server without the override capability could also display a different
agenda's folder while retaining the folder chosen at session creation.

## Options considered

### Option A: Wait for an explicit folder choice (chosen)

The recording stays encrypted in the browser until the user picks a destination.

- **Pros:** The recording only ever lands in a folder the user saw and chose, so its audience
  and processing profile never change silently.
- **Cons:** It takes another action and can delay server processing when the user has left the
  meeting.

### Option B: Automatically retry into the start folder (declined)

The existing fallback completes again without the folder field, into the folder sent at session
creation.

- **Pros:** It finishes without interrupting the user, and the start folder may still be usable.
- **Cons:** The start folder can also be unavailable or have a different audience than the one
  the user last saw.
- **Rejected because:** it treats a superseded folder choice as current consent. Revisit only if
  the recorder stops promising that the folder it shows is the destination.

## Decision

**Chosen: Option A.** A refusal names the folder and stops automatic completion. The folder control, including its
explicit **File later** option, and the named action for the original destination can restart
completion. Folder recovery applies only to that recording and preserves the agenda decision.
Protocol 1 sessions without the override capability show the start folder when the user switches
agendas. Protocol 2 supplies its destination at completion.

If a protocol 1 session refuses the target at creation, the recorder starts without a folder
and names the refused folder in the recording pill and block. This lets capture start on time.
The folder control shows the unfiled state and choosing a folder clears the notice. Older servers
keep the actual start destination fixed. A switch from direct tab capture to Chrome's source
picker carries the user's explicit folder choice.

## Key technical details

- The worker records the refusal in the same capture metadata as the completion request.
  Recovery changes the folder in that request and keeps the original agenda, stop time and
  segment counts. The pending recording survives worker and browser restarts.
- The popup and side panel use the recording folder control. A recording that failed in the
  background also exposes the choice in **Options**. Folder lookups refresh labels without
  clearing a recording's target if the folder becomes unavailable.
- A sealed completion that reports an explicitly unfiled session after a named choice shows a
  notice linked to the saved recording. An omitted response field leaves older server behavior
  intact.

## Verification

`agenda-stop-worker.test.js` covers four refusal paths across the two protocols, immediate and
queued completion, both recovery choices and a reloaded worker. It also checks fixed-folder
agenda changes and three sealed response outcomes. `stop-after-folder-refusal.test.js`
checks both recovery choices in the two shared recording surfaces and the notice with a link
after a sealed completion saved without its folder. `pending-buffers.test.js` checks the same
choices for a waiting recording in **Options**. `stop-after-folder-refusal.test.js` and
`meeting-banner.test.js` also check the unfiled control and the named notice after a start
refusal. `agenda-worker.test.js` checks the successful fallback, notice clearing on a folder
pick, and the folder choice carried into Chrome's source picker. The 108 recorder regressions
cover clearing the refused default and reporting an error if the second session also fails.

## Consequences & open follow-ups

The server can also lose filing access during the asynchronous save. Its session response
reports the requested folder after that race, so the extension cannot tell that the recording
arrived unfiled. The recording is still saved, only without a folder. The maintainer left this
out as an edge case: it needs a folder deletion or access change during the few seconds or
minutes of the save. An additive field with the final placement on the session response would
cover it if it turns out to matter.

## Related work

- [Meeting Recorder as a Chromium extension](2026-10-21-meeting-recorder-extension/README.md)
  defined the automatic completion retry into the start folder. That retry now requires a choice.
- [The recorder asks before stopping a recording linked to an untouched agenda](2026-12-04-recorder-agenda-choice-at-stop.md)
  kept the fallback while preserving the agenda choice. The new flow preserves that agenda
  choice while waiting for the user to confirm a folder.

## Timeline

- **2026-12-04** The maintainer chose to keep the displayed destination and require confirmation
  after a completion refusal. Start retains the unfiled fallback with a visible notice.
