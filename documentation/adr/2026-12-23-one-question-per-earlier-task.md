---
title: The task review asks one question about each earlier task, and a mere mention starts as "Keep open"
date: 2026-12-23
updated: 2026-12-23 09:20
status: accepted
kind: feature
issues: []
prs: [606]
areas: [src/lib/tasks/review-answers.ts, src/lib/tasks/store.ts, src/components/tasks/earlier-task-card.tsx, src/components/tasks/earlier-task-cards.ts]
supersedes: [2026-10-19-processing-profiles-and-workflow, 2026-10-22-owner-reviews-tasks-sharing-ungated]
superseded-by: []
relates: []
---

# The task review asks one question about each earlier task, and a mere mention starts as "Keep open"

When a summary recognizes tasks that already exist, the review shows one card per task with one
question and always the same five answers: keep it open, mark it as done, cancel it, create a new
task, do nothing. The answer is one request that the server turns into the mention and change rows
that existed before. A task that was only mentioned starts as "Keep open".

## Why

- **"Attach this mention" did not say what it does or why anyone should approve it.** The
  maintainer read the review as a user and could not tell what a tick would change on the earlier
  task.
- **The same situation asked in different ways.** A match, a match with a completion, a standalone
  completion, a deadline change and several candidates each had their own controls and wording.
- **There was no way to say "neither".** With several candidates the choice was one of them or a new
  task.

### Previous state

Every stored row had its own control: a checkbox per match, a checkbox or radio per suggested
change, and radio groups that ticked several rows from the browser one after another. A reviewer
could not finish a task the summary had merely mentioned, because no row existed for it.

## Options considered

### Option A: one card, five fixed answers, one request per answer (chosen)

- **Pros:** the same question everywhere; the result is written on the card before saving; mention
  and changes cannot end up half ticked.
- **Cons:** the server has to create rows for what the reviewer decides and the model did not
  suggest.

### Option B: keep the per-row controls and reword them (declined)

- **Pros:** no server change.
- **Cons:** the number and kind of controls still depend on which rows the model produced.
- **Rejected because:** the differing sets of actions were the complaint, and wording does not
  remove them.

### Option C: one sentence per task with the outcome in a menu (declined)

- **Pros:** the lowest height.
- **Cons:** the other outcomes are hidden behind a click.
- **Rejected because:** shown both, the maintainer found cards simpler, once their height was
  constant.

### Preselecting nothing (declined)

- **Pros:** the evaluation behind the workflow record measured 46.7 % precision of pre-ticked
  matches against a 95 % target, and that led to starting every match unticked.
- **Cons:** the most frequent and least harmful answer costs a click on every card.
- **Rejected because:** the maintainer accepted the risk for this one case. A mere mention changes
  no field; it is visible before saving and "Undo match" separates it later. The measurement covered
  all matches with the model of that time, so the precision of mere mentions alone is unknown. If
  wrong mentions turn out to be a nuisance, `merelyMentioned()` in `src/lib/tasks/store.ts` is the
  only place that decides it.

## Decision

**Chosen: Option A, with "Keep open" preselected for a mere mention only.** Suggested changes are
marked and never selected, because they close or alter a task. No answer has the same result as "Do
nothing".

## Key technical details

- Entry point: `answerEarlierTask()` behind `PUT /api/recordings/[id]/tasks/answer`.
- What the reviewer decides against or beyond the summary is stored as a waiting task change with
  `decidedByUserId` already set. That mark, on a row that still awaits review, is what tells the
  reviewer's own choice from the model's. Its statement time is the moment of the answer, so an edit
  made after the recording does not turn it into an "Earlier mention".
- Such a row has `updatedAt` later than `createdAt` on purpose: a new summary replaces untouched
  rows only.
- A preselected mention counts as untouched. "Skip" stays available, and skipping attaches nothing.
- A mention is preselected only when no change is suggested for its task, its words come from the
  item itself (not from quoted or unverified mail), and no other match rests on the same words.
- A proposal belongs to a card only when the summary offered it as the alternative to those tasks
  or when the card made it. Both are marked by `ticked` on the proposal's home mention, which is
  otherwise unused there; merging another task into it clears the mark. Another task said in the same
  sentence is listed as its own, because hiding it would reject it unseen.
- One sentence that finishes several tasks makes one card for each. Such cards offer no "Create a new
  one", as nothing records which of them the new task would answer.
- Changing the answer deletes the card's new task only while nobody edited it or merged into it.
  Otherwise it is unticked and stays listed.
- `PATCH …/tasks/updates/[updateId]` still accepts ticks, for tabs opened before an upgrade.

## Verification

- `src/tests/tasks/tasks.integration.test.ts`, "answers about earlier tasks": every answer, a change
  of mind, several candidates, a new summary in between, sharing, refusals.
- `src/tests/tasks/review-ui.test.tsx` and `src/tests/tasks/recording-tasks-answer.test.tsx`: the
  card and its optimistic state.
- Card height measured in Chromium with eleven variants in both languages: 130 px at 900 px width, 196 px at 680 px and
  266 px at 360 px, the same for every variant and answer shown.

## Consequences & open follow-ups

- **Negative:** choosing another deadline or assignee than the suggested one replaces the
  suggestion; it is not offered again when the choice is taken back.
- **Deferred:** a measurement of mere mentions alone, if reviewers often change the preselection.

## Related work

- [Processing profiles and workflow](2026-10-19-processing-profiles-and-workflow/README.md): its
  rule that no suggested match starts selected no longer holds for a mere mention.
- [Owner reviews tasks, sharing ungated](2026-10-22-owner-reviews-tasks-sharing-ungated.md): the same
  default, and its "Keep as new" choice for ambiguous matches, changed here.
