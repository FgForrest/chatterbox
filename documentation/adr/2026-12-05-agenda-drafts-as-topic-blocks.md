---
title: Agenda drafts are topic blocks with tasks inside, accepted by a person and drawn from the meeting series window
date: 2026-12-05
updated: 2027-01-01 12:40
status: superseded
kind: feature
issues: []
prs: [498]
areas: [src/lib/meetings, src/db/queries/agenda-suggestions.ts, src/db/schema.ts, src/lib/profiles, src/lib/ai/default-provider.ts, src/components/meetings, src/app/api/meetings]
supersedes: [2026-10-27-meeting-agendas, 2026-10-28-agendas-use-all-folder-placements]
superseded-by: [2027-01-01-agenda-draft-arranges-existing-points]
relates: [2026-12-06-tasks-assigned-without-a-recording]
---

# Agenda drafts are topic blocks with tasks inside, accepted by a person and drawn from the meeting series window

"Draft agenda" proposes three to five topic blocks for the next session of a meeting. Each block is
an ordinary root point whose children sit under app-drawn labels: **Delivered** (results reached
since the previous session, then the block's done tasks), **Missing** (its open tasks) and **To
discuss**. Tasks are placed in blocks as live task rows, not copied into text. The draft waits in a
preview; a person adds all of it, a block, or chosen lines, and nothing is added automatically. The
draft reads summaries and tasks from the period since the previous occurrence of the Calendar
series, or the last 30 days. The task review by person stays as a collapsed **Tasks by person**
view.

**Superseded in part:** a block whose title repeats a current point is no longer dropped, and a plain
root can become a block: the draft adds its lines under that point and may move other points under
its blocks. See [the newer record](2027-01-01-agenda-draft-arranges-existing-points.md). The rest still holds.

## Why

Organizers rewrote the old suggestions by hand. The draft produced at most eight flat points with no
order or grouping, and an agenda tended to become a walk through people and their tasks rather than
through the topics the room had to settle. Results, open promises and decisions about the same topic
were scattered over the per-person task list and the point list. Two constraints shaped the answer:
a draft is built from other people's recordings and mail, so every line must stay as visible as its
least visible source, and the local-AI path must keep working, so the output contract has to be
small and checkable rather than trusted.

### Previous state

The job drafted up to eight flat `ai` suggestions plus `carry_over` rows. Its window ended at the
folder's previous meeting, found independently per folder by filing date; without a previous meeting
it read the folder's whole history until the prompt hit a hard limit and failed. Tasks lived only in
the per-assignee section above the points, refreshed from the task source. The summary provider and
the summary step's pin drafted the agenda, and the whole system prompt was app text.

## Options considered

### Topic blocks with virtual group labels (chosen)

A block is a root point; children carry `group_key` `delivered` or `discuss`; tasks are placed on
the root. The labels are drawn by the app.

- **Pros:** the outline, live ticking, coverage, carry-over and the recorder keep working on ordinary
  points; manual outlines render as before; a task's group follows its live status.
- **Cons:** the outline editor has to keep task rows and labels out of point navigation and renumber
  roots.

### Group headings as stored points (declined)

- **Pros:** no schema change for groups.
- **Rejected because:** stored headings would be ticked in live mode, counted in coverage, carried
  over and exported as plan content, and renaming a label would rewrite user data. Revisit only if
  groups become user-defined.

### Tasks written into point text (declined)

- **Pros:** the draft is plain text, nothing new to place.
- **Rejected because:** the text goes stale the moment the task changes, and completing a task in the
  meeting would no longer be possible from the agenda. A nullable `block_point_id` on the existing
  `agenda_tasks` membership keeps note, origin and per-person order in one row instead of a second
  membership table that would have to stay consistent with it.

### Insert the draft directly (declined)

- **Pros:** one click less.
- **Rejected because:** the draft quotes summaries of items other editors may not have reviewed, and
  writing it into a shared plan without a person reading it publishes model output under their name.
  The maintainer chose an explicit preview with per-line choice.

### One suggestion row per block (chosen) or per line (declined)

A block row stores the encrypted title in `text`, the lines in an encrypted `payload`, and the union
of every line's sources in `sources`.

- **Rejected because (per line):** a block title and line order need a parent row, accepting a block
  must be one transaction, and cut cancellation, mail-role filtering and erase already work on a
  row's `sources`. The cost of the union: one source the viewer cannot see hides the whole block.

### Window: previous series occurrence, else 30 days (chosen)

- **Per-folder cutoffs (declined). Rejected because:** unrelated meetings filed in the same folder
  advance the cutoff and drop evidence gathered since this meeting last took place, and a folder
  without a previous meeting had no bound at all.
- **Always a fixed number of days (declined). Rejected because:** a weekly meeting needs exactly
  "since last time", and a monthly one would lose half its period.

### Summaries only (chosen) or transcripts (declined)

- **Rejected because:** one 90-minute transcript would crowd out the whole window, and summaries are
  already the reviewed, visibility-scoped unit. Revisit if summaries prove to miss agenda-relevant
  detail.

### Prompt: app contract plus profile editorial text (chosen) or the whole prompt in the profile (declined)

- **Rejected because:** the contract carries security rules (sources are required and drive
  visibility, input is untrusted data, the JSON shape is validated). A profile edit must not be able
  to drop them. The profile step `agenda` overrides only the editorial part, per locale or in full.

### Provider: its own role defaulting to the summary provider (chosen) or always the summary provider (declined)

- **Rejected because:** drafting is rare and interactive while summaries run in bulk; users want a
  different cost and quality trade-off. With nothing set for `agenda`, the selection equals the
  summary selection, so existing installs see no change.

## Decision

Blocks, placed tasks and explicit acceptance, drafted from summaries and tasks of the series window.
The approach would need revisiting if organizers want their own group names (stored groups), or if
the per-block visibility union hides too many drafts in mixed-audience folders (per-line rows with a
separate title provenance).

## Key technical details

- Migration `0164_wandering_thunderbird.sql` is additive: `agenda_points.group_key`,
  `agenda_tasks.block_point_id` (`ON DELETE SET NULL`) and `block_position`, origin `draft`,
  suggestion kind `block` and an encrypted `payload`. Old archives restore unplaced and ungrouped.
- A task's group is derived from its live status: done is Delivered, anything else Missing, so a
  task dropped after placement stays visible with its restore action. Deleting or demoting a root
  unplaces its tasks in the same transaction. A point's group is fixed when it is added and cleared
  whenever it moves to another parent: in another block it then shows under To discuss, under a
  plain point it stays plain, and a plain root never turns into a block by receiving one.
  `snapshotTasks` keeps placed rows when the task source changes. Carry-over skips delivered
  points.
- The accepted root carries the sources of the whole block, not only the selected lines, so a
  partial acceptance keeps the title as restricted as the draft it came from. Lines that cite the
  previous meeting inherit the sources of its agenda points (`predecessorLineage`).
- Inputs (`agendaSuggestionInputs`): cutoff is the request time capped at the planned start; budgets
  of 100 folder items, 160 recent tasks and 40 older open tasks, clipped to 120,000 characters
  instead of failing. Only tasks that acceptance would take are supplied (one shared eligibility
  condition).
- Output (`normalizeAgendaDraft`): at most 6 blocks with 6 delivered, 8 task and 6 discuss lines;
  lines whose sources were not supplied are dropped, a task appears once, titles that repeat a
  current point or a dismissed block are dropped, and a delivered line that only restates a task of
  its block is dropped. A truncated or unparsable answer fails and keeps the previous draft; a valid
  answer that normalizes to no blocks replaces it, because "nothing new to suggest" is an answer.
- Accepting a whole block takes the task lines that are still eligible and skips the rest; an
  explicitly selected line whose task is no longer eligible returns 409, so the person sees the
  change before anything is added.
- The job publishes only under its active claim: lock order recording versions, then the job row,
  then the agenda.
- The recorder response keeps its released shape: block drafts are omitted and group and placement
  fields stripped. MCP `get_meeting` shows block lines; `edit_agenda` accepts a whole block.
- Audio profiles are schema v4 with `steps.agenda` (`provider`, `prompt`, `fullPrompt`); built-in
  prompts version `2026-12-05.2`. Provider order: profile pin, the user's `agenda` pointer, the
  Organization's `agenda` default, then the summary selection.

## Verification

- Prompt measured on 7 past meetings of one self-hosted instance (a partner meeting with an
  organizer-written reference agenda, four weekly team meetings, a one-on-one, a one-off topic
  meeting), inputs rebuilt as of each meeting's cutoff, one blind judge per meeting comparing four
  shuffled agendas against the meeting's actual summary:

  | Prompt and inputs | Lines | Topic recall | Off-topic or noise | Mean rank |
  |---|---|---|---|---|
  | Old flat prompt, old inputs | 8 | 43% | 21% | 3.29 |
  | Old flat prompt, new inputs | 8 | 45% | 15% | 3.43 |
  | First block prompt | 47 | 71% | 16% | 1.71 |
  | Final block prompt | 35 | 69% | 6% | 1.57 |

  The new inputs alone did not raise recall; the block structure did. Against the partner meeting's
  reference agenda, recall rose from 36% to 79%. The one regression is the one-on-one (41% against
  55%). The English and Czech editorial texts shipped in `agenda-presets.ts` each produced 3 to 5
  blocks on all 7 meetings.
- `src/tests/meetings/agenda-blocks.integration.test.ts`, `block-draft.test.ts`,
  `pipeline.integration.test.ts` (window, lineage, claim fence, normalization),
  `src/tests/meetings/recorder-routes.test.ts` (released shape), `agenda-body.test.tsx` and the
  profile, provider and export suites. The full suite, run with PostgreSQL and a local Keycloak,
  passed 15,329 tests. Its 3 failures, all in `src/tests/regressions/441-storage-range.test.ts`,
  are local to the sandbox file system: the same file fails on `dev` there, and CI passes it.
- An independent review found 5 major and 4 minor issues. Seven are fixed, each with a regression
  test that failed first; the two left predate this change and are listed under open follow-ups
  (raw source ids in archives, the sequential claim test). The web flow was checked in the demo
  stack in English and Czech with a draft produced by the real input builder and a model.
- The automated review of PR #498 raised one major point (a task dropped after placement vanished
  from its block) and seven minor ones. The major point and five minor ones are fixed with tests that
  failed first; the two acceptance rules above were kept by decision. Its second round found that a
  moved point kept its group; the move rule above fixes it.

## Consequences & open follow-ups

- A second PR renders blocks in the recorder panel, adds MCP draft tools and labels groups in the
  Calendar export. Until then the recorder shows blocks as plain points and MCP has no line-level
  accept.
- Drafting after the planned start excludes tasks created after it, by design of the cutoff.
- One-on-one meetings lost recall in the measurement; the editorial text is overridable per profile.
- Archives still contain raw source ids of items outside the archive scope (also true of flat points
  before this change).
- The cross-worker claim test in `pipeline.integration.test.ts` runs its two claims sequentially and
  would pass without the per-user lock; it predates this change.

## Related work

- [Meeting agendas](2026-10-27-meeting-agendas.md) is superseded in part: tasks placed in a block
  survive a change of the task source; the snapshot rules for unplaced tasks still hold.
- [Agenda filing uses all folder placements](2026-10-28-agendas-use-all-folder-placements.md) is
  superseded in part: one series window replaces independent folder cutoffs. Every visible placement
  still contributes activity.
- [Tasks assigned without a recording](2026-12-06-tasks-assigned-without-a-recording.md): own and
  direct tasks filed in the agenda's folder scope are eligible for drafts, placement and carry-over,
  for the people who can see them.

## Timeline

- **2026-12-05**: design approved by the maintainer, prompt measured, implemented.
