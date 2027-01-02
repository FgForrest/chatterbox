---
title: Explicit folder profiles apply while withheld and survive publication
date: 2027-01-02
updated: 2027-01-02 15:18
status: accepted
kind: fix
issues: []
prs: [646]
areas: [src/lib/profiles, src/lib/pipeline, src/lib/folders, src/lib/transcription, src/components/pipeline]
supersedes: [2026-10-19-processing-profiles-and-workflow, 2026-10-22-owner-edits-shared-recording, 2026-11-10-restricted-organization-folders]
superseded-by: []
relates: [2026-11-11-removing-contributors-from-restricted-folders]
---

# Explicit folder profiles apply while withheld and survive publication

A team can set a folder profile that pins internal providers while its channel default uses external providers. The folder’s own or inherited choice governs processing for owners who can read the restricted folder.

## Why

Resolving a channel default during a placement change can send future work to an external provider even though a folder selected internal providers. Binding before both sides of a move are final can also cancel the wrong jobs.

## Options considered

Resolving only from current placements avoids storing provenance. It loses the existing choice when the destination has no default or the transaction cannot establish the owner’s folder access. An Organization profile is readable by every Organization member. Keeping the assigned profile in those cases preserves the intended provider and allows work to continue.

## Decision

- Restricted defaults apply to owners who can read the folder. Restricting or lifting a folder keeps an existing folder choice and its frozen revision.
- Bind once after a move. An explicit Organization destination choice takes precedence over a prior folder choice. A destination without a choice keeps a folder-selected Organization profile and its automation policy. Withdrawal resolves remaining placements, and explicit removal of the final withheld placement uses the same rule. If an owner’s remaining restricted or withheld placement cannot be resolved, keep the current binding. Losing folder access alone leaves the assigned Organization profile usable.
- Pending automatic work uses the new revision if the step remains automatic. Settle disabled steps when binding the final placement. Release a cancelled Learn run’s summary hold after withdrawal cleanup and binding, in the same transaction. Running work keeps its revision. Hand-picked profiles stay assigned, and curators can run a shared item’s hand-picked Organization profile.
- The summary picker starts from a folder-selected or hand-picked profile and applies a different profile only for the run the person selects it for.
- **Transcribe now** uses the assigned profile or freezes the card selection before filing and rechecks access at execution. It uses the account language. First filing preserves a completed transcript when the recorded audio, revision, effective language and profile provider match. A null pin or provider or model override lacks sufficient evidence for that equivalence.

## Key technical details

Placement provenance is optional Categorize metadata. Placement and job changes share the filing transaction. Admission checks automatic policy under the processing lock. Learn resolves provider access outside the lock and rechecks the revision before insertion. Learn settlement takes the processing lock before its run lock. The server checks the current assignment before honoring a remembered summary profile. Owner folder authority is supplied by the caller or checked through audience membership on the transaction executor.

## Verification

The shared-owner and private profile admission PostgreSQL suites cover moves, withdrawal, queue interleavings, job settlement and first filing. The placement resolver, summary picker and Categorize panel suites cover selection and manual runs.

## Related work

- [Restricted Organization folders](2026-11-10-restricted-organization-folders.md). Supersedes the rule that ignored restricted folder defaults.
- [Owner edits shared recording](2026-10-22-owner-edits-shared-recording.md). Supersedes the channel-default rebind when a folder already chose an Organization profile.
- [Processing profiles and workflow](2026-10-19-processing-profiles-and-workflow/README.md). Supersedes the provider selection for transcription before filing.

- [Removing restricted-folder contributors](2026-11-11-removing-contributors-from-restricted-folders.md). A retained placement can keep its profile after audience membership ends.

## Timeline

- **2027-01-02** Adopted the folder profile and queued work rules.
