---
title: Task proposals from recordings describe commitments
date: 2026-12-05
updated: 2026-12-05 15:29
status: accepted
kind: feature
issues: []
prs: []
areas: [src/lib/tasks/directive.ts, src/lib/ai/summary-presets.ts, src/lib/profiles/prompts.ts]
supersedes: [2026-10-07-tasks-from-summaries]
superseded-by: []
relates: []
---

# Task proposals from recordings describe commitments

The summary proposes a task when someone takes on work with a concrete result that someone else
could confirm. A proposal records who promised what, to whom and by when, when those details
were stated.

## Why

The maintainer wanted the review to capture promises people could follow up on.

### Previous state

The prompt asked the model to collect every commitment across the transcript, including opening
logistics. The resulting review mixed commitments with progress reports, standing duties and
intentions.

## Options considered

### Require a doer and a concrete result (chosen)

- **Pros.** Proposals capture work that someone took on and that others can verify.
- **Cons.** The narrower definition recovers fewer of the tasks users previously accepted.

### Preserve the recall push (declined)

- **Pros.** It catches more incidental work and recovered 91 of 92 qualifying previously accepted
  tasks.
- **Rejected because** about 40% of its proposals fell outside the confirmed definition.

### Include group commitments without a doer and every question to investigate (declined)

- **Pros.** It captures more collective work and open questions.
- **Rejected because** the evaluated variant brought back proposals without clear ownership or an
  answer someone was waiting for.

### Give the recipient a separate field (declined)

- **Pros.** A separate field would make stated recipients available as structured data.
- **Rejected because** the maintainer saw no benefit over putting the recipient in the task text.

### Propose instructions addressed to an entire role (declined)

- **Pros.** It captures directions given to people by role.
- **Rejected because** a role-only instruction has no addressee.

## Decision

A doer must promise the work, announce a concrete next step following a stated event, or accept a
request or assignment. Someone else must be able to confirm the result. Cover for a colleague
during a stated absence qualifies even when the meeting only confirms an earlier arrangement.
Finding something out qualifies when a named person or the group waits for the answer. Preserve a
stated prerequisite in the task text, and include the recipient in the text when stated.

Exclude progress reports, ongoing work without a promised result, standing duties, intentions
without a result anyone waits for, and learning solely for oneself. Exclude quick actions handled
during or right after the meeting, steps of the meeting itself (including scheduling its next
session), and topics left for a later meeting. Floated options, unaccepted offers, conditional
maybes, hypotheticals and completed work also stay out. Role-only instructions without an addressee
are excluded.

Use one entry per result. When several people take on the same result, assign the proposal to the
lead or the person who promised it, and name the others in the text.

Broader extraction would be worth revisiting if the review also had to capture open questions or
group work with no clear owner and users needed to act on those entries. A separate recipient field
would need a use for the recipient outside the task text.

## Key technical details

- `src/lib/tasks/directive.ts` defines the action-item rules for recording extraction and multi-pass
  merge. The General and Meeting Notes skeletons in `src/lib/ai/summary-presets.ts` reinforce them.
- `src/lib/profiles/prompts.ts` records built-in prompt version `2026-12-05.1` with runs and exports.
  The version bump triggers no reprocessing.
- `src/lib/ai/mail-summary-prompts.ts` supplies both mail directives and preserves the previous
  merge wording.

## Verification

Blind judges applied the confirmed definition to proposals from 15 recordings, with 10 used for
tuning and 5 held out. Each variant ran once. About 60% of the old prompt's proposals qualified as
tasks. With the new prompt, 84% qualified on gpt-6.1-sol and 78% on gpt-6.2-sol. On the five
held-out recordings the shares were 56% before, 83% on gpt-6.1-sol and 80% on gpt-6.2-sol.

Of 92 previously accepted tasks that met the definition, the new prompt recovered 81 on
gpt-6.1-sol and 82 on gpt-6.2-sol. The old prompt recovered 91 and had produced the accepted tasks
used for that comparison. Rerunning the same prompt changed 1 to 4 of 25 commitments.

Before implementation, the first name in one evaluated example was replaced with the invented
name Vilém, and a missing comma in the Czech preset sentence was added. Nothing else differs
from the measured wording.
`src/tests/summary/minutes-prompts.test.ts` pins the recording rules and checks the mail merge
directive byte for byte.

## Consequences & open follow-ups

- Recording summaries produce fewer proposals. Quick on-the-spot actions, moving the next meeting
  and checking a topic at that meeting are intentionally omitted, including cases users
  previously accepted.
- Full custom summary prompts keep their own text and receive only the new system-side task
  instructions. The built-in General and Meeting Notes skeletons carry the localized wording when
  the profile has no full custom prompt.
- The English presets and recording multi-pass merge mirror the evaluated Czech wording.
  The evaluation measured the Czech presets with multi-pass off.
- Mail extraction and merge retain their previous wording.

## Related work

- [Tasks from summaries](2026-10-07-tasks-from-summaries.md) established proposals in the summary
  call and its merge. This decision supersedes its per-deliverable-per-person granularity for
  recording prompts and retains manual merge in review.

## Timeline

- **2026-12-05** The maintainer confirmed the definition and approved the evaluated wording.
