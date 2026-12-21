---
title: A curator's agent proposes Almanac changes over MCP, and a curator applies them in the app
date: 2026-12-21
updated: 2026-12-21 10:20
status: partially-implemented
kind: feature
issues: []
prs: [592]
areas: [src/lib/knowledge/change-proposals.ts, src/lib/mcp/tools/curation.ts, src/app/api/knowledge/change-proposals, src/components/almanac/change-proposal-list.tsx, src/lib/knowledge/vocabulary.ts, src/lib/authz/catalog.ts, src/lib/mcp/registry.ts, src/db/schema.ts]
supersedes: [2026-10-07-external-mcp-server]
superseded-by: []
relates: [2026-10-14-identity-provider-authorization]
---

# A curator's agent proposes Almanac changes over MCP, and a curator applies them in the app

A person who curates the Organization can let their AI client propose changes to the Organization's
relations over MCP: merge relations that say the same thing, delete one, keep one a share brought,
or rename one. The client needs the new `knowledge:curate` permission, and the tools exist only for
a person who curates at that moment. A proposal changes nothing. It is stored encrypted in
`almanac_change_proposals`, and a curator applies or declines its changes under **Almanac → Care →
Agent proposals**. Each change is checked again when it is applied; one whose relations or
Organization facts changed since the proposal is not applied and says so. Relations ship first;
entity types, things and people follow the same path.

## Why

The Organization's vocabulary grew by hand and through shares, and it repeats itself: relations
that say the same thing under different names, and relations whose shape (a person to free text)
cannot express what their name says. Tidying it means reading hundreds of facts and their
evidence, which is the work an agent does well and a curator does not want to do in a form. Since
Learn stopped inventing relations ([Learn relation preset](2026-12-07-learn-relation-preset.md)),
relations are a one-off cleanup, while things keep arriving.

The constraint is the one the MCP server was built around: the client reads untrusted text from
recordings and mail, so a write it can make on its own is a write an injected instruction can make.
Almanac changes are also hard to undo. A merge moves every account's facts, members' private ones
included; a deletion deletes them.

### Previous state

MCP could only read the Almanac. The [MCP server record](2026-10-07-external-mcp-server.md)
rejected writes to the knowledge area because they "would need Learn-style review or audit".
Curators merged and deleted relations one pair at a time in the app, and that merge deleted the
facts the target relation did not accept.

## Options considered

### The agent proposes, a curator applies in the app (chosen)

The tool stores a proposal and answers with its impact in Organization numbers and a link into
Care. A curator sees every change grouped by kind, with the agent's reason, what it does to the
Organization's facts and the facts themselves with the evidence the curator may open, and applies
or declines the selected changes in one click.

- **Pros:** consent is a person's click in the app, which no text read by the client can produce.
  Proposals are history the agent reads back, so it does not propose a declined change again.
- **Cons:** one more screen for the curator, and a proposal can go stale before anyone decides.

### The agent previews and applies over MCP (declined)

A preview tool returns an opaque plan bound to the caller and the state it saw; an apply tool runs
it.

- **Pros:** no context switch for the curator, who already talks to the agent.
- **Cons:** the same client that reads the untrusted text calls both tools.
- **Rejected because:** holding a fresh plan proves the state did not change, not that a person
  agreed. Tool annotations and descriptions cannot enforce a confirmation. Revisit if MCP clients
  gain a confirmation the server can verify.

### A form in the app only (deferred, not rejected)

- **Pros:** no agent and no new permission.
- **Cons:** the value is the agent reading the facts and generalizing across hundreds of them; a
  form leaves that reading to the curator. It comes last, as a complement for curators without an
  agent.

### Undo of applied changes (declined)

- **Rejected because:** undoing a merge needs before-images of every affected row in every account
  (facts, historical values, evidence, adoptions), checks for references added since, and private
  snapshots kept out of the curator's reach. A per-change check, the facts shown before applying,
  and history cover the risk at a fraction of the cost. Revisit if curators apply changes they then
  need back.

### Permission: a new `knowledge:curate` (chosen) or `knowledge:read` plus curator status

- **Rejected because:** with `knowledge:read` alone, every client a curator ever connected, for
  any purpose, could propose changes. A separate permission lets an administrator leave it out of
  a client in Keycloak. It implies `knowledge:read`, because a proposal needs the reads.

## Decision

**Chosen: the agent proposes, a curator applies in the app.** It keeps the line the MCP server drew
(a client that reads untrusted text cannot change knowledge on its own) while letting the agent do
the reading. The Organization's owner decided it, accepting the extra screen as a safeguard.

## Key technical details

- Tools: `propose_almanac_changes` and `list_almanac_proposals` in `src/lib/mcp/tools/curation.ts`.
  `McpToolDef.available(caller)` hides them from anyone who is not a person curating at that moment;
  listing and calling both check it. A service account never curates. In `AUTHZ_MODE=local` the only
  curator is the Organization account, which MCP refuses, so nobody gets them there.
- Proposals: `src/lib/knowledge/change-proposals.ts`, table `almanac_change_proposals` (migration
  0173), title, changes and outcomes encrypted. `open_changes` feeds the Care badge. At most 50
  changes per proposal and about 20 open proposals per Organization: the cap is counted before the
  insert, so two proposals sent at once may both pass it.
- Care reads a relation's facts (`organizationRelationFacts`) 200 at a time and at most 2,000, so
  a large relation costs a bounded number of decryptions.
- Applying: `POST /api/knowledge/change-proposals/[id]`. Each change runs in its own transaction:
  `lockOrgPeople`, the decider's curator status checked again, the proposal row, the relation rows
  the change names (in id order), then the fingerprint, the change in a savepoint (which goes on
  to recordings and facts) and its outcome in the same row. Manual renames and keeps lock only the
  relation row, so the fingerprint is taken after it.
  A change decided once is never applied twice; two curators deciding at once get one outcome.
- The fingerprint holds the names and shapes of the relations involved and, for a deletion, the
  set of the Organization's fact ids. The same count with different facts is stale too.
- A merge never deletes facts (`mergeRelationsInTx` in `src/lib/knowledge/vocabulary.ts`): the
  target must accept every source's subject and object types, the same object kind, and many
  values; every account's facts move, combine where they say the same, and keep the old name in
  `earlier_wordings`. A new target relation is created inside the merge, so a stale merge leaves
  none behind. The older one-pair merge keeps its behavior.
- Impact counts and the facts shown are the Organization's only. Members' private facts are never
  counted, named or hinted at; a deletion states in a fixed sentence that members' facts go too.
  Evidence is read per viewer when Care opens, not stored with the proposal.
- The Organization account's full backup carries proposals in `knowledge/care-decisions.json`;
  restoring brings them back as history, and an undecided change returns as not applied.

## Verification

- `src/tests/knowledge/change-proposals.integration.test.ts` (18 tests): a lossless merge into a
  new target across owners and into an existing one, refusals per change, only curators and a role
  withdrawn before deciding, stale with the same fact count and after a rename, a refused merge
  leaving no relation behind, deletion, keep, rename, two curators racing, repeated decisions, the
  open-proposal cap, the facts shown (members' and unreadable ones left out, past the first batch),
  restore with remapped relations and types, both routes, and the MCP tools offered and refused.
- `src/tests/knowledge/merge-race.integration.test.ts`: a relation merge waits for a recording
  rewrite that touches evidence of a fact it moves or joins.
- `src/tests/mcp/tool-guard.test.ts`, `registry.test.ts`, `metadata.test.ts`,
  `src/tests/authz/policy.test.ts`: the permission, its implication and the availability check.
- `src/tests/almanac/care.test.tsx`: the Care section, its default selection and the confirmation
  before a deletion.
- Whole suite against Postgres 16 in the sandbox: 16,852 passed; the two failures it found (a
  brand literal in a tool description, a mock the archive's new import broke) fixed and rerun.
  Keycloak suite: 98 passed.

## Consequences & open follow-ups

- Entity types (merge, keep, rename), things and people follow on the same tables and tools. A
  merge of people must say before applying that it moves access to directly assigned tasks.
  Deleting an entity type is not offered until its effect on members' things is decided.
- An administrator adds the `knowledge:curate` client scope (or role in local mode) to MCP clients
  in Keycloak; without it nothing changes.
- Proposals do not expire with time, only when the state they describe changes.
- A restore keeps the author and deciders of an archived proposal when those accounts exist on the
  instance; a hand-edited archive could attribute history to another account. It grants nothing.

## Related work

- [2026-10-07-external-mcp-server](2026-10-07-external-mcp-server.md): supersedes its rejection of
  writes to the knowledge area. Knowledge changes now come over MCP as proposals a curator applies
  in the app; the rest of that record holds.
- [2026-10-14-identity-provider-authorization](2026-10-14-identity-provider-authorization.md): the
  `org.curate` capability that decides who may propose and apply.

## Timeline

- **2026-12-20**: design reviewed and decided with the Organization's owner; reading tools and
  earlier wordings merged first (#586, #588).
- **2026-12-21**: proposals, the Care section and `knowledge:curate` implemented.
