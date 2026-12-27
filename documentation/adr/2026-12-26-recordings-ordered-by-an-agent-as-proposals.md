---
title: An agent proposes how to order a person's recordings, and each change is applied by the function the app itself uses
date: 2026-12-26
updated: 2026-12-27 10:45
status: superseded
kind: feature
issues: []
prs: [617, 618, 619, 621, 622]
areas: [src/lib/recordings/change-proposals.ts, src/lib/recordings/change-proposal-store.ts, src/lib/recordings/care.ts, src/lib/recordings/speaker-proposals.ts, src/lib/recordings/change-proposal-erasure.ts, src/lib/mcp/tools/recording-speakers.ts, src/lib/recordings/rename.ts, src/lib/folders/folders.ts, src/lib/folders/private-folder-use.ts, src/lib/mcp/tools/recording-care.ts, src/lib/mcp/tools/recording-proposals.ts, src/components/almanac/recording-proposal-list.tsx]
supersedes: []
superseded-by: [2026-12-27-agent-passes-on-the-persons-decision, 2026-12-27-agent-proposes-to-share-with-the-organization]
relates: [2026-12-23-almanac-proposals-belong-to-their-curator]
---

# An agent proposes how to order a person's recordings, and each change is applied by the function the app itself uses

A person's AI client can look over the recordings the person owns and propose to file, move or
rename them. Nothing changes until the person applies a change under **Review**. The permission is
`recordings:organize`; it implies no other one.

**Superseded in part:** the person no longer has to apply a change under Review. Their agent may do
it when it states their explicit consent
([2026-12-27-agent-passes-on-the-persons-decision](2026-12-27-agent-passes-on-the-persons-decision.md)). It may also
propose to file a recording into the Organization's folders, which changes who can open it
([2026-12-27-agent-proposes-to-share-with-the-organization](2026-12-27-agent-proposes-to-share-with-the-organization.md)). The rest of this
record holds.

## Why

Recordings pile up unfiled and under generated titles, and an agent can read enough to sort them.
But filing is not only a label here. It may start the processing of a recording, copy it out through
a folder export, or open it to the people a folder is shared with. An agent also reads transcripts
and mail, which other people wrote, so a write it may make on its own is a write such a text can ask
for.

## Options considered

### Proposals in a table of their own, applied through the existing functions with a guard (chosen)

`recording_change_proposals` holds a person's proposals. Applying calls `addRecordingToFolder`,
`moveRecordingBetweenFolders` or `renameRecording` with a `guard`, which runs under the locks those
functions take.

- **Pros:** the rules of filing (locks, redundant placements, exports, processing) stay in one place.
  The change and its outcome commit together, so neither exists without the other.
- **Cons:** three functions of the app carry a parameter only proposals use.

### Rows of `almanac_change_proposals` (declined)

- **Pros:** no new table; one list and one engine.
- **Cons:** that table is keyed by whose Almanac it is, and its scopes, erasure, badge and backup
  follow from that. Every query over it would have to tell the two kinds apart.
- **Rejected because:** one forgotten filter would count or restore a recording's change as an
  Almanac's.

### Claim the change, call the function, record the outcome (declined)

- **Pros:** the existing functions stay as they are.
- **Cons:** three transactions. After a crash in between, nobody knows whether a claimed change was
  made.
- **Rejected because:** recovering would mean guessing from where the recording is now.

### Let the agent file on its own and offer an undo (declined)

- **Rejected because:** an export that ran, or processing that was paid for, cannot be undone.

## Decision

**Chosen: a table of its own and a guard.**

- **Whose:** only recordings the person owns, and only their own private tree. The Organization's
  folders and folders shared with people are refused, because filing there changes who can open a
  recording. Moving recordings into the Organization may come later, marked and never preselected.
- **Never offered:** deleting recordings, cutting audio, changing access. The tool names what looks
  empty or recorded twice, and the person decides in the app.
- **Renaming a shared recording is allowed**, as its owner may do so in the app. The change says that
  the Organization, or people it is shared with, will see the title, and it does not start selected.
- **Private folders** can be renamed, moved and deleted the same way. Only a folder nothing uses is
  deleted, although the app deletes one with all its subfolders: a person who confirms fifty changes
  must not lose a tree, a share or tasks' places by one of them. `privateFolderUse` is the one list of
  what counts; a new reference to `recording_folders` belongs in it. A proposal may empty a folder
  and delete it, so deletions are applied last whatever their index. Renaming a shared folder is
  allowed and marked, as with a shared recording.
- **Naming a speaker** must quote what is said that tells who it is, and the server refuses a quote
  that is not in the transcript. It proves the words exist, not that they mean what the agent says, so
  the person sees them with a link to the moment. Only a person's answer counts as a name to replace;
  a guess of the app does not. A new person is made when the change is applied, and found by name
  first; its id is kept in every change of the proposal with that name, so fifty recordings do not
  make fifty people.
- **The quote is stored**, although suggested speakers keep only a time and read the words from the
  transcript: a person has to judge the words the agent chose, and a time alone does not hold them. It is encrypted and
  goes with the transcript, as a proposed title does.
- **A name may let a waiting recording be shared** with the Organization, because the share gate waits for the
  speakers. The person asked for that share before. The change says so and never starts selected.
- **Where it is confirmed:** by whose the thing is, not by the kind of work. **Review** holds what is
  the viewer's own; **Organization care** holds what is the Organization's. A new screen for
  confirming something follows the same rule.

## Key technical details

- **Lock order:** folder, recording, then the proposal's row, and only then a knowledge scope. Deleting or erasing a recording
  takes the recording's lock and then the proposals about it. Proposing takes a shared lock on the
  recordings, after the person's own row in `users`, which keeps the limit of waiting proposals exact
  and follows the order of deleting an account. Never call a filing function from a transaction that already holds a proposal's row.
- For a folder: renaming and deleting lock the folder's row, then the proposal's; `moveFolder` locks
  the trees, the proposal and only then writes the rows, so renaming and moving retry on a deadlock
  and their guard runs again each time. A refusal marked `retryable` (a busy tree, export copies
  being removed, a folder that open changes of the same proposal are yet to empty) leaves the change
  open. A name another
  folder has is refused by the unique index, not by the guard.
- A folder change is compared with what it decides, the name or the parent, not with the folder's
  `version`: a proposal may rename and move the same folder.
- For a speaker: the Organization's people (shared), recording, transcript, then the proposal's row.
  Deleting a person takes the people's lock exclusively and the recordings naming them, then the
  proposals (`forgetPeopleInRecordingProposalsInTx`): of everyone for a person of the Organization, of the owner
  for a private one. Proposing a name takes the people's lock (shared) first and looks at the people
  again, so nothing is stored about someone deleted meanwhile. Deleting a recording and deleting a person both lock recordings, tasks, these
  proposals and only then the changes proposed to tasks. It removes the name, the quote and reasons that name them. Proposed titles stay, as titles do.
- What a proposal says of a speaker comes from a transcript, so a caller needs `transcripts:read` for it, also
  to read or decide a change made earlier.
- A guard uses only its `tx`. It checks again that the folder is the person's own, below the root and
  shared with nobody; inviting someone to a folder waits for the same folder row.
- A new folder is found or made before the filing, in its own transaction, by name under the tree's
  lock (`createFolder` with `reuse`). When the filing is then refused, an empty folder may stay.
- `recording_ids` is not encrypted, so that deleting a recording finds what is said of it without
  decrypting every proposal. `forgetRecordingInProposalsInTx` removes proposed titles, folder names,
  reasons and the proposal's own title, also from decided changes. Call it wherever a recording's
  transcript goes.
- Adding an export configuration takes no lock the guard could wait for. That is fine: an export
  added later copies what is already in the folder anyway.

## Verification

`src/tests/recordings/change-proposals.integration.test.ts` (PostgreSQL): concurrent apply and
decline, a folder shared while a change is applied, changes out of date, a failure in the middle of
several changes, the limit under concurrent proposals, what deleting, erasing and retention remove,
and a backup round trip. `src/tests/recordings/speaker-proposals.integration.test.ts` does the same for speakers. `src/tests/regressions/327-recording-cut.integration.test.ts` covers a cut. `src/tests/almanac/recording-proposal-list.test.tsx` covers the
screen, `src/tests/mcp/recording-care.integration.test.ts` the overview.

## Consequences & open follow-ups

- An administrator adds the role `recordings:organize` in the identity provider; without it nothing
  changes.
- An upload without a date of its own is dated by its upload, so the overview compares such
  recordings by their audio only.
- A meeting joined to a recording keeps a hidden placement of its own. A proposal that deletes the
  folder puts it where the recording is by then; deleting the folder in the app still drops it.
- An interrupted recording or a video still being uploaded does not hold a folder; when it ends after
  the folder went, the recording arrives in no folder, as after a deletion in the app.
- An agent cannot propose that nobody knows a speaker, or to clear an answer.

- As in the app, a rename moves the recording's files before the title is written. When the change
  is then refused, the files carry the proposed title until the storage reconciliation job, queued
  at once, names them after the kept one.
- A restore takes at most 10,000 proposals per request and an export has no such limit; with 20
  waiting at once, reaching it by hand is not expected.
- Transcribing again does not remove what a proposal says: the person replaced the words, they did
  not erase them, and the summary and the title made from the old transcript stay too.
- Proposal ids are kept by a restore, so an archive restored into another account of the same
  installation brings back no proposal that is still in the first one, as with the Almanac's.

## Related work

- [An agent's Almanac proposal belongs to the person it works for](2026-12-23-almanac-proposals-belong-to-their-curator.md):
  the same rule of proposing and confirming, for the Almanac.

## Timeline

- **2026-12-23**: scope agreed with the maintainer.
- **2026-12-26**: Review and Organization care split by whose the work is (#617), overview merged
  (#618), proposals implemented (#619).
- **2026-12-27**: private folders added (#621), naming speakers added (#622).
