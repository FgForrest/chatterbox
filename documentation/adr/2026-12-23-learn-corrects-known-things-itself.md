---
title: Learn corrects misheard names of known things without asking
date: 2026-12-23
updated: 2026-12-23 00:15
status: accepted
kind: feature
issues: []
prs: [603]
areas: [src/lib/learn/automatic-corrections.ts, src/lib/learn/fingerprint.ts, src/lib/learn/fingerprint-hmac.ts, src/lib/learn/learn-job-handler.ts, src/lib/learn/correction-pass-job.ts, src/lib/knowledge/corrections.ts]
supersedes: [2026-09-30-learn, 2026-10-02-almanac-guided-transcript-correction, 2026-11-02-quick-finish-of-reviews]
superseded-by: []
relates: [2026-12-31-learn-final-pass-reads-again]
---

# Learn corrects misheard names of known things without asking

A correction that rewrites a misheard name to a thing the Almanac already holds no longer waits in the
review. The Learn run writes it when it ends, marked as automatic, with an undo per spot. Undoing one
is remembered, so nothing writes it on that recording again.

## Why

Reviewers accepted nearly every correction they were asked about. On past reviews of one production
instance, corrections of known things were right in 46 of 47 cases with the stronger model and 43 of 47
with the weaker one. The correction pass already wrote the same kind of fix unasked, minutes after the
review, so the question protected little.

### Previous state

Only a person confirmed corrections. A heard form confirmed before, written exactly as the record's
name, started ticked; every other correction started unticked.

## Options considered

### Option A: write corrections of known things as automatic fixes (chosen)

- **Pros:** no question; works with the correction pass off; reuses the marking, undo, export and API
  shape of the pass's fixes; no migration.
- **Cons:** a few wrong rewrites reach the summary before anyone sees them. Fewer heard forms are
  learned, because only a confirmed correction teaches one.

### Option B: keep asking, with more of them ticked in advance (declined)

- **Rejected because:** the review still opens and the summary still waits for it.

### Option C: write only when the heard and correct words look alike (declined)

- **Rejected because:** similarity did not separate the wrong corrections from the right ones: a wrong
  one scored 0.89 and a right one 0.67. Worth revisiting with a larger sample of undone fixes.

### Option D: drop them from the review and leave them to the correction pass (declined)

- **Rejected because:** the pass is optional and is a second model call that may not find the same words.

## Decision

**Chosen: Option A**, for `correct` corrections whose target is an existing thing. These still ask:

- people's names, because of namesakes;
- names of records the same run proposes to add;
- nicknames (`link`), which say what words mean and do not rewrite them.

## Key technical details

- The fixes are written in the transaction that publishes the run, in the run's scope, as kind `fix`
  with no `pass_id` and no author. The run counts them as `stats.fixed`.
- A run that writes takes the scope generation rows `for update` in its fence. Two runs of one scope
  raising a shared lock to bump it would deadlock. The rows cover every scope the run reads, so on a
  private recording this briefly holds the Organization's too.
- When knowledge moved through every fence attempt, nothing is written unasked and the corrections go
  to the review.
- Undoing any `fix`, also one from the correction pass, stores two `learn_dismissals`: the correction of
  that target, and the rewrite alone. Learn and the pass check both, because a model may name the
  target one time and not the next, or name the private twin of an Organization record. **Propose rejected items again** clears both.
- An existing summary is made again once, by whichever ends last: the job, the review's finish or the
  pass. A run that leaves a review open does not authorize the replacement; the finish does.
- The cap of 50 corrections a run (`MAX_CORRECTION_ITEMS`) still counts the automatic ones.
- In new recording reviews no correction can start ticked. Pre-ticks in `validate.ts` now matter only
  to reviews that were already waiting.

## Verification

- `src/tests/learn/learn-runs.integration.test.ts`: written without a review, a mixed run asks only
  about the fact, people and nicknames still ask, an Organization thing on a private recording, undo
  kept until rejections are forgotten, summary made again.
- `src/tests/learn/correction-pass.integration.test.ts`: undone fixes are not written again.
- Not measured live after the change.

## Consequences & open follow-ups

- Reviews already waiting keep their corrections to tick.
- Corrections of things no longer teach heard forms by themselves, so Speechmatics' `sounds_like`
  gets fewer new ones. A person can still add one in the Almanac.
- New runs tick no correction in advance any more, and the lookup that did is removed. The stored tick
  stays for reviews already waiting and for old archives.

## Related work

- [Learn](2026-09-30-learn/README.md): superseded for "only a person confirms" and "Two review
  defaults" where they cover corrections of known things.
- [Almanac-guided transcript correction](2026-10-02-almanac-guided-transcript-correction.md): superseded
  for fixes coming only from the pass, and for an undone fix being free to return.
- [Quick finish of reviews](2026-11-02-quick-finish-of-reviews.md): superseded for applying previously
  confirmed corrections, which no longer reach new reviews.
