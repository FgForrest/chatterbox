---
title: Quick finish runs transcript correction and automatic summaries wait
date: 2026-12-07
updated: 2026-12-08 02:40
status: proposed
kind: fix
issues: [504, 506]
prs: []
areas: [src/lib/learn, src/lib/summary, src/lib/pipeline, src/db/queries/pipeline-jobs.ts, src/db/queries/pipeline-reconciler.ts]
supersedes: [2026-11-02-quick-finish-of-reviews]
superseded-by: []
relates: []
---

# Quick finish runs transcript correction and automatic summaries wait

Finishing a recording review queues the correction pass whenever the profile enables it.
Automatic summaries wait for a live pass on their transcript input. Manual summaries stay available.

## Why

Quick finish applies the decisions already confirmed in review. The Almanac can still fix mishearings
elsewhere in the recording. The automatic summary should use those fixes on its first reading.

### Previous state

Quick finish skipped the pass and cleared the item's summary hold immediately, including when a
review for the other transcript source was still open. Ordinary Finish queued a pass, but an
automatic summary could already be running or could queue without seeing the pass in the
Organization view.

## Options considered

### Option A — Wait for correction (chosen)

Use one liveness rule in planning, enqueue and worker admission. The summary can use the correction
pass's output on its first reading. The summary's wait ends 20 minutes after the pass was queued.
Each correction attempt has its own 20-minute runtime limit starting when the worker claims it.

### Option B — Summarize immediately and regenerate (declined)

The first result would appear sooner. **Rejected because** a second summary doubles generation cost
when correction changes the reading, and replacement races the task proposals from the first summary.

## Decision

Both Finish paths use the same correction queue and conditional hold release. A pass delays
automatic summary of the same input until it settles or the summary's wait deadline arrives.
Queued correction can still run after that deadline. Once the review hold times out, later Finish
can queue a pass and summary admission remains open for that transcript input.

## Key technical details

- `src/lib/learn/correction-liveness.ts` matches a live pass and queue job to the owner, current
  content view, preferred transcript ID and revision. The planner and both automatic summary
  admission checks use it. The summary worker captures the admitted transcript, correction scope,
  and refresh generation under the recording lock. A sharing change before model I/O requires
  another admission check. The write rechecks scope and generation under the recording lock, and
  checks the admitted rendering fingerprint for the first summary. A change requests another
  pipeline advance.
- A hold release marks Learn done only for the input of a finished review in the current scope.
  A release without one (cancelled, superseded or missing run) records a skip for that input
  instead, so the planner neither grants completion to another transcript nor restarts automatic
  Learn on the same input; before this change a cancelled or superseded run restarted Learn on
  every pass.
- `item_processing.phases.learn.reviewTimeouts` records the exempt input by source. Phase updates
  and job binding carry the data forward independently of the visible phase reason.
- Each finished transcript revision has its own correction queue identity, including when a single
  recording has two sources. One correction runs at a time for the recording. The owner pipeline
  can continue from its preferred source while the other source has a correction binding.
- Parking a summary job before provider admission spends no attempt or additional rate-limit slot.
  Immediate automatic enqueues reserve a slot at enqueue. Scheduled rate-limited jobs debit a slot
  after validating scope, before calling the provider. Settlement wakes the planner and parked
  summaries. A manual request can take over a parked summary even when it is already due.
- The reconciler wakes the planner when an active pass reaches 20 minutes in the queue. The pass
  can still run later under its own 20-minute attempt limit. Claim fencing covers both correction
  writes and failure handling. The bridge token's signed timestamp identifies the correction
  attempt. A lookup can debit only the running attempt that issued its token.

## Verification

The PostgreSQL regressions for #504 and #506 reproduced eight failures on the baseline. The
review round added concurrent-claim, dual-source and deadline regressions. All 46 tests in the
#504, #506 and correction-pass suites passed. Two late-correction cases verified that a generated
summary refreshes and an edited summary is marked stale.

Round 2 added regressions for a correction or filing change during the first summary attempt,
legacy job recovery, bounded sweeps, duplicate rate-limit debits and stale bridge lookups. The
final follow-up passed 195 jobs, Learn and regression tests.

## Consequences & open follow-ups

A scheduled automatic summary can wait for correction for up to 20 minutes from queueing, plus
worker scheduling time. Corrections made after that point can regenerate an automatic summary of
the affected input or mark an edited summary stale. Another transcript's corrections leave its
summary alone. Existing queued corrections are recoverable from either job subject format. Active
bridge calls with a token issued before the attempt fence can be rejected after upgrade. Self-host
uses the existing processing JSON and job queue. The shared code paths require no data migration
or deployment configuration in either mode.

## Related work

- [Quick finish of reviews](2026-11-02-quick-finish-of-reviews.md) is superseded for post-review
  correction and the resulting summary wait. Its other quick-finish rules continue to apply.

## Timeline

- **2026-12-07** — The maintainer chose to wait for correction before automatic summary generation.
