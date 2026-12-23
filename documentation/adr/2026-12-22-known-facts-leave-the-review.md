---
title: Compare proposed facts with the Almanac when the review is read, not only when Learn runs
date: 2026-12-22
updated: 2026-12-23 08:30
status: accepted
kind: fix
issues: []
prs: [602]
areas: [src/lib/learn/known-review-facts.ts, src/lib/learn/review-policy.ts, src/lib/learn/review.ts, src/lib/pipeline/presentation.ts, src/components/learn/learn-widget.tsx]
supersedes: [2026-11-08-optional-speaker-review-and-speech-samples]
superseded-by: []
relates: []
---

# Compare proposed facts with the Almanac when the review is read, not only when Learn runs

A fact the Almanac holds already never asks for confirmation. Learn compared proposals with the
Almanac only while it ran. A waiting review now compares them again whenever it is read, counted or
finished, and finishing links the known ones to the recording by itself.

## Why

Reviewers kept confirming facts they had confirmed on earlier recordings. A fact about a speaker
("I lead the project") names its subject by the speaker's label. Until somebody confirms who the
speaker is, the run has no person to compare, so the fact is stored as new. Facts about oneself are
the commonest kind in a meeting, and most speakers are unconfirmed when Learn runs, so the same facts
returned with every recording.

### Previous state

The run stored a `known_fact` for what it recognized; those are hidden and applied on finish. Anything
else stayed a `fact` to the end, whatever the reviewer or another review confirmed meanwhile.

## Options considered

### Option A: compare when the review is read and finished (chosen)

- **Pros:** follows the reviewer's choice of speaker and what other reviews confirmed since; works for
  reviews already waiting; no migration.
- **Cons:** a status poll of an item with a waiting review decrypts its proposed facts and runs up to
  four indexed queries more.

### Option B: compare in the run against the person Learn proposes (declined)

- **Pros:** no work at read time.
- **Rejected because:** the reviewer often names somebody else. A fact hidden for the proposed person
  would then be lost, or linked to a person it was never known for.

### Option C: keep the SQL count and store the known people in a plain column (declined)

- **Pros:** the status poll stays one count.
- **Rejected because:** it needs a migration and goes stale with every confirmed, merged or deleted
  fact. Worth revisiting if the poll ever shows up in measurements.

## Decision

**Chosen: Option A.** Known means the same relation and object, current, and entered by hand or
supported by evidence, in a scope the review may read. For a named subject the answer is yes or no.
For an unconfirmed speaker it is the list of people the fact is known for, and the review follows the
reviewer's choice against that list.

## Key technical details

- `heldFactsFor` answers for both reading and finishing, so the two cannot disagree.
  `withoutKnownFacts` is the one filter for the widget and every count.
- Finishing compares after speakers and new records are applied, and turns the row into a `known_fact`.
  A fact the reviewer explicitly rejected stays rejected. One hidden for a proposed speaker who was
  then not confirmed becomes `not_now`, never a dismissal: nobody saw it.
- A fact only the Organization holds is not offered on a private recording, and not copied or linked
  there either (outcome `known_elsewhere`), as before.
- The count decrypts speakers, facts, and new records when there are facts. Corrections stay
  undecrypted (`every-speaker.integration.test.ts`).
- A ready run can lose its last question after it was published. Its actor opening the review finishes
  it (`finishKnownFactsOnly` from the review's GET route), unless a fact was rejected or a speaker
  row was touched.

## Verification

- `review-finish.integration.test.ts`: linking without a tick, another speaker chosen, speaker left
  unnamed, Organization-only fact, a fact confirmed since the run, quick finish.
- `mail-learn.integration.test.ts`: a fact about a mail's writer. `review-dependencies.test.tsx`: the
  widget follows the chosen speaker.

## Consequences & open follow-ups

- A private record and an Organization record of the same thing are two objects, so a fact known for one
  is still offered for the other. Merging the private record into the Organization's ends that. The
  owner is offered it under **Review**, not in Care: a curator never sees a member's private records. A
  pair counts only on the terms sharing already merges by (a person's primary email, a thing's name and
  type), so a similar name alone suggests nothing.
- Until its actor opens it, a review that lost its last question keeps its pending mark and its hold.

## Related work

- [Optional speaker review](2026-11-08-optional-speaker-review-and-speech-samples.md): superseded only
  for how processing reads count findings.

## Timeline

- **2026-12-22**: maintainer reported repeated confirmations and decided known facts must never ask;
  implemented the same day.
