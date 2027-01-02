---
title: A task can be assigned to a colleague without a recording; tasks without an item are filed, recognized, merged and put on agendas like item tasks but stay visible only to their author and assignee
date: 2026-12-06
updated: 2026-12-31 10:51
status: superseded
kind: feature
issues: []
prs: [501]
areas: [src/lib/tasks, src/db/queries/task-visibility.ts, src/db/queries/task-list.ts, src/db/queries/tasks.ts, src/lib/mcp/tools/tasks.ts, src/lib/mcp/resolve.ts, src/components/tasks, src/lib/meetings, src/lib/folders, src/lib/knowledge/people.ts, src/db/schema.ts]
supersedes: [2026-10-22-assignee-task-list, 2026-10-07-tasks-from-summaries]
superseded-by: [2026-12-31-agenda-points-outlive-private-tasks]
relates: [2026-12-05-agenda-drafts-as-topic-blocks, 2026-10-19-processing-profiles-and-workflow]
---

# A task can be assigned to a colleague without a recording; tasks without an item are filed, recognized, merged and put on agendas like item tasks but stay visible only to their author and assignee

A member can give a colleague a task that belongs to no recording or mail, on the web and through
the MCP tools. Such a **direct task** is a `recording_tasks` row with `source = 'direct'`, no item,
its author in `user_id` and an Organization person as assignee. Only the author and the assignee
see it; the assignee marks it done or reopens it and writes its note, everything else stays with
the author. An own task becomes a direct task when its author assigns it to a colleague and becomes
private again when they take it back. Own and direct tasks (together, **tasks without an item**) may
be filed in the author's private folders or in Organization folders, and once filed they take part
in automatic recognition from later recordings and mail and in meeting agendas. They can be merged.
None of this widens who sees them: every list, candidate set, agenda and model prompt filters them
for the person it is shown to.

**Superseded in part:** a point citing a deleted private task is no longer shown to everyone, and
account deletion also clears points from the leaver's private recordings and mail; see
[Agenda points outlive private tasks](2026-12-31-agenda-points-outlive-private-tasks.md). The rest
of this record still holds.

## Why

A task for someone else could only be added to a recording. The colleague saw it only while that
recording was shared with the Organization or with them, so a request made in a hallway, in chat or
by an AI client had no home. MCP clients could create own tasks only, and `update_task` refused any
assignee change on a task without an item. Own tasks also stood outside everything that keeps item
tasks current: a later recording could not mark them done, an agenda could not list them, and they
could not be merged with the recording task that duplicated them.

The constraint: tasks reached other people only through an item's visibility, and own tasks were
guaranteed author-only. The new kind and the new paths must not loosen either guarantee. A folder,
an agenda, a recording or a proposal must never give anyone access to a task without an item.

### Previous state

- An item task is visible through its item (owner, Organization share, person share); its assignee
  sees it in Mine when the person's primary email is their login email.
- An own task (`source = 'personal'`) had no item and no assignee person, was implicitly assigned to
  its author and visible only to them. It could not be shared or reassigned, could be filed only in
  its author's Private tree, and never entered recognition or agendas.
- MCP `create_task` created own tasks; `update_task` refused an assignee on own tasks;
  `merge_tasks` required `confirm_private_to_shared` when private text joined a shared task.

## Options considered

The maintainer decided visibility, assignee rights, conversion, filing, recognition, agendas, merges
and the MCP confirmations on 2026-12-06. The storage, Organization-only assignees, the badge-only
notice and backups were proposed in the design and accepted without change.

### Who sees a direct task

- **Author and assignee only (chosen).** The same privacy as a person share of one task.
- **Author, assignee and curators.** **Rejected because** curators govern Organization content, and
  a direct task is an exchange between two members with no item that the Organization owns or
  archives. Revisit if the Organization wants oversight of delegated work; that would be a curator
  view, not a change of who receives the task.
- **The whole Organization, like a task on a shared recording.** **Rejected because** it would
  publish a two-person request to every member; sharing a recording already gives that path.

### How the assignee may change it

- **Done, reopen and note (chosen),** exactly what an assignee may do on a shared item.
- **Also move the due date.** **Rejected because** the author would see their deadline change without
  acting; the note is the place to negotiate it.
- **Co-owner rights (text, reassign, drop).** **Rejected because** the assignee could pass the task
  on or drop it out of the author's control.

### Storage

- **A new source `direct` (chosen).** Every existing `personal` predicate keeps its author-only
  meaning, so no own-task path changes by accident.
- **Own tasks with an optional assignee.** **Rejected because** `assignedToViewer` treats every own
  task as assigned to its author, and dozens of call sites rely on `personal` meaning author-only;
  each would silently widen.
- **A hidden notebook item per task.** Already rejected in the
  [assignee task list](2026-10-22-assignee-task-list.md) record: it would enter the library, folders,
  search and item retention.

### Converting an own task

- **Assigning it to a colleague converts it (chosen).** Text, note, folder, mentions and history
  stay. Choosing **Me** or `null` makes it own again.
- **Refuse, create a new task instead.** **Rejected because** it duplicates the text and loses the
  note, the filing and the status history.
- **Refuse conversion of an own task that absorbed a recording or mail task.** Proposed during
  review because the absorbed quote, mentions and mail-sourced note could reach the assignee.
  **Rejected because** per-viewer filtering already covers it: a mention or quote is shown only to
  someone who can read its item, a quote without a traceable item stays author-only, and a
  mail-sourced note keeps its `mail:read` gate and untrusted flag over MCP.

### Filing in Organization folders

- **The author's private tree and the Organization folders where the author may place items
  (chosen).** Recognition and agendas select tasks by folder, so a task filed only privately would
  never meet the recordings and meetings of the project it belongs to.
- **Private tree only,** as decided in the [assignee task list](2026-10-22-assignee-task-list.md)
  record because Organization filing "would imply sharing". **Rejected because** visibility is
  checked per viewer on every read, never derived from the folder; the row still shows **Only you**
  or **You and {name}**. The assignee sees the folder's name only when it is an Organization folder
  they can see.

### Recognition and agendas

- **Filed tasks without an item join both (chosen),** filtered by who may see them. A later
  recording or mail in the folder scope may propose done, a due date or an attachment for a filed own
  or direct task, and an agenda of the folder lists it, for the people who see the task.
- **Keep them out of both,** as the first version of this change did, because agendas are shared
  with attendees and a proposal is reviewed by whoever reviews the later recording. **Rejected
  because** the maintainer wants direct tasks marked done when a later recording says so, and the
  per-viewer filters already keep the task away from reviewers and attendees who cannot see it:
  an Organization review gets no task without an item as a candidate, and an agenda shared with
  someone who cannot see a linked task lists it in the sharing disclosure.

### Merges

- **Allowed, the task more people see survives (chosen).** The survivor rank:
  1. an Organization-shared item task;
  2. a direct task;
  3. every other item task (unshared, shared with people, or in a restricted folder) and own tasks,
     which rank equally.

  Between two of the same rank the chosen target survives. The disappearing task's text and note
  are appended.
- **Rights.** Only someone who may edit the disappearing task may merge, so an assignee cannot merge
  a direct task away. When the disappearing task has no item, the surviving task must be one the
  person could already merge into:
  - an item task they may edit or that is assigned to them;
  - a direct task they wrote or are assigned;
  - their own task.

  Merging an item task into a direct task also requires being that direct task's author or
  assignee. An assignee may therefore merge their own task into a direct task, but nobody can append
  an own or direct task to an arbitrary shared task or to a task on an item shared with them. Merges
  between two item tasks keep their earlier rules, including a task received through a person share
  being refused as either side.
- **Audiences.** Two tasks with different audiences cannot merge without someone gaining or losing
  text. The web preview names both: who newly sees the moved text, and who loses the task (the other
  assignee of two direct tasks, the people an item was shared with or the members of its restricted
  folder). It asks for confirmation when either list is non-empty.
- **A fixed order of item task, then direct, then own.** The first version of the rule. **Rejected
  because** an author merging a direct task into their unshared recording task took it from the
  assignee without notice, and an own task merged with a private item task died with the item.
- **Refuse any merge that takes the task from someone.** **Rejected because** the maintainer preferred
  consolidating duplicates with a warning over leaving them apart.
- **No merges with direct tasks,** proposed in the first version because a merge changes who sees
  text in one direction or the other. **Rejected because** duplicates between a colleague's request
  and a recording task could not be consolidated.

### Confirmations over MCP

- **No disclosure confirmation in MCP `update_task` or `merge_tasks` (chosen).** The tool
  descriptions say what becomes visible to whom. The web keeps its confirmations, because a person
  there clicks a control rather than asking for an outcome.
- **Require `confirm_private_to_shared` in both tools.** **Rejected because** the maintainer wanted
  the two tools symmetric and the AI client already acts on an explicit request; the flag was removed
  from `merge_tasks` as well.

### Smaller forks

- **Assignees: Organization people only.** A private Almanac person is the author's own record; its
  name would reach the recipient, and an email match from a private record would bypass the
  Organization's directory. A person without an email is allowed with a warning: the task then
  reaches nobody else.
- **The assignee follows the person's email, which curators manage (accepted by the maintainer).**
  A curator can therefore redirect a direct task by changing the person's email or merging the
  person. **Unassigning direct tasks whenever a person's email changes or the person is merged** was
  rejected because it would also unassign them on a legitimate correction, and curators already
  decide who is who in the Organization.
- **Badge only.** The assignee's task badge counts a direct task from `assigned_at`, as it counts
  tasks assigned on recordings. No email, as decided for tasks in
  [tasks from summaries](2026-10-07-tasks-from-summaries.md).
- **Backups follow the author.** The author's personal archive carries direct tasks next to own
  tasks; neither the assignee's nor the Organization's archive contains them.
- **Edit rights on recording tasks are unchanged.** An assignee of a task on someone else's
  recording still cannot move its due date or reassign it; the maintainer confirmed that the missing
  "edit" in MCP was creation and reassignment, which `update_task` now covers.

## Decision

**Chosen: a separate `direct` source, visible to its author and its assignee, with the assignee's
rights of a shared item; tasks without an item join filing, recognition, agendas and merges under
per-viewer filters.** It adds one audience to one row without changing who sees any existing task,
keeps the Organization out of exchanges it does not own, and lets the machinery that keeps item tasks
current work for tasks people create by hand. A competing design would need a reason to let a folder
or an agenda grant access to a task.

## Key technical details

- **Schema:** migration `0165_dashing_dracula.sql` replaces three check constraints on
  `recording_tasks` (source list, item-less rows, folder only on item-less rows). A `direct` row may
  have a null assignee: deleting the person sets it null, and the task then stays visible to its
  author only, shown as unassigned. That state is intended, not a broken row.
- **Visibility:** `src/db/queries/task-visibility.ts`. `directTaskAssignee` requires an Organization
  person whose `primary_email_hash` is the viewer's login email hash, re-evaluated on every read, and
  never matches the author. `taskVisible(…, true)` includes own and direct tasks; `false` includes
  neither. `src/lib/tasks/access.ts` gives the author edit and merge rights and both people close and
  note rights; a curator gets nothing extra. The curator's Organization task view excludes tasks
  without an item.
- **Writes:** `src/lib/tasks/tasks.ts`. `createPersonalTask` creates an own or a direct task;
  `updateTask` converts between them. Assignment takes `lockOrgPeopleShared` before the task lock to
  serialize with person merges and deletions. A person whose primary email is the viewer's own
  counts as "me" and creates an own task.
- **Filing:** `src/lib/tasks/folders.ts`. `requireTaskFolder` reuses the item placement check
  (`requireOrganizationPlacementFolder`, restricted folders, the hosted Public tree);
  `lockTaskFolderTrees` takes the Organization tree lock before the author's private-tree lock. A
  folder moved inside the Organization tree keeps its tasks; a filing whose author later loses
  placement rights stays, but its folder is shown only to people who can see it. `deleteFolder`
  unfiles tasks without an item explicitly, with a version bump, rather than relying on
  `ON DELETE SET NULL`.
- **Recognition:** candidates (`src/lib/tasks/store.ts`, `src/db/queries/tasks.ts`
  `reviewableTaskTargetCondition`) include filed tasks without an item in the item's folder scope
  that the reviewer can see. Routed proposals reach the author for edits and the reviewing assignee
  for done; `taskAssigneeAccounts` (`src/lib/tasks/assignee-accounts.ts`) finds the assignee's login
  by the same email hash as `directTaskAssignee`. A proposal for a task without an item names only an
  Organization person as the new assignee. The inbox decides a proposal by its id
  (`PATCH /api/tasks/proposals/[proposalId]`), so a recipient who cannot read the source item never
  learns its id, quote or hint; a due change from such a source applies the date without the phrase.
- **Mentions and mail:** `loadVisibleTaskMentions` shows a mention only to someone who can read its
  item. A quote or evidence on the row without a traceable item reaches the author only. A
  mail-sourced note keeps its `mail:read` gate, masking and untrusted flag for both kinds.
- **Agendas and model context:** agenda selection, drafts, snapshots and carry-over admit visible
  tasks without an item. `loadRecordingAgenda` (`src/lib/meetings/pipeline-context.ts`) scopes agenda
  tasks, and points derived from tasks, to the audience of the processing run before they reach a
  summary, transcription or Learn prompt; an Organization-view run sees only shared tasks.
- **Points citing a task:** `agendaPointTaskSourcesVisible` (`src/db/queries/agenda-task-sources.ts`)
  hides a point when one of its `sources.taskIds` exists and the viewer cannot see it. An id that no
  longer exists does not hide the point, as before this change. That is safe only because every hard
  delete of a task without an item rewrites or removes the points citing it first, and every writer
  of a task id into `sources` holds a lock on the cited task until it commits. A merge moves the ids
  to the survivor (`moveAgendaTaskSourcesInTx`). Account deletion (`removeAccountAgendaTaskSourcesInTx`,
  called from `deleteUser`) removes such points and suggestions from other people's agendas; the
  removed points' sub-points take their place under the nearest surviving parent, in order.
- **Lock order:** agenda rows before task rows, the order agenda edits use
  (`src/db/queries/agenda-source-locks.ts`). Merge, account deletion, status changes, an item's task
  graph (recording deletion, review, routed proposal decisions) and deferred share routing lock the
  agendas that cite or link the tasks in id order, then the tasks, then re-read the agendas. When a
  new one appeared they restart: as a serialization failure where the caller retries one, otherwise
  inside a savepoint. Drafts, block drafts, carry-over, snapshots, manual links and restore take
  `FOR KEY SHARE` on the cited tasks after the agenda lock. A new hard-delete path or writer of task
  ids into an agenda must follow the same order.
- Archives, list counts, collaborative text editing and the pipeline context use the same
  point-visibility predicate. A block suggestion
  keeps the old id inside its encrypted payload; accepting that line follows the existing "no longer
  eligible" path.
- **Merges:** `prepareTaskMerge` and `mergeTargetPermission` (`src/lib/tasks/merge-rules.ts`) rank
  the survivor and check who may merge; the picker candidates (`src/lib/tasks/proposals.ts`) apply the
  same survivor rights. `previewTaskMerge` returns the widened `audience` (Organization, the item's
  audience, or a person by name) and `losses` (a person by name, `itemShares`, `restrictedFolders`).
  Restricted Organization folders count whether the placement is withheld or released. The web API
  refuses a merge with either one without `confirmPrivateToShared`; MCP passes it server-side.
- **Badge:** `countNewTasks` left-joins items so item-less rows can count; own tasks still never
  count.
- **Person merge:** `mergePeople` (`src/lib/knowledge/people.ts`) gives a surviving Organization
  person without a primary email the loser's primary email. Without it, a merge silently ended the
  assignee's access to their direct tasks, and the same applied to item tasks before.
- **MCP:** `create_task` takes `assignee` (a person id or name, or `me`); `update_task` converts.
  Task items gain `kind: "direct"` and `assigned_by`; `folder` is returned only when the reader can
  see it. Service clients and the Organization account still cannot create tasks without an item.
- **Restore:** `src/lib/tasks/restore.ts` restores a direct task as direct when its assignee exists
  as an Organization person, otherwise as an own task, counted as skipped. Folder references map to
  restored private folders or to Organization folders the importer may place items in. Anything
  else, including a folder the author has since lost placement rights in, restores unfiled and is
  counted as skipped instead of failing the restore.

## Verification

- Full suite against Postgres 16 and Keycloak, default timeout, no retries: 15,437 passed, 107
  skipped, 2 failed. Both failures are in `src/tests/regressions/441-storage-range.test.ts`, which
  is flaky in the test sandbox on the base branch too. After a last fix to share routing, the task,
  merge, share-intent and archive suites (218 tests) and all Keycloak suites (97 tests) were rerun
  and passed.
- `src/tests/tasks/direct-tasks.integration.test.ts` (73 cases) covers visibility, assignee rights,
  conversion, filing, recognition and routed proposals, agendas and point visibility, merges,
  account deletion, restore and the person merge. Among them:
  - a proposal from a recording received through a person share is refused by the item route (403)
    and applied through the proposal route;
  - while another connection holds an agenda row, a merge or an account deletion waits on it and
    both task rows stay lockable (`FOR UPDATE NOWAIT`);
  - a merge, an account deletion and deferred share routing restart when another transaction
    commits a new citing or linking agenda while they wait for a task lock;
  - account deletion keeps a removed point's sub-points in its place.
- An independent probe raced a merge against accepting a suggestion that cites the merged task (32
  rounds), and an account deletion against the same acceptance (20 rounds). `pg_stat_database.deadlocks`
  stayed at 0; before the lock order changed, a reviewer measured 8 deadlocks in 8 rounds. Accepting
  an agenda block was not raced.
- The merge picker and the server preview agreed on every pair of a merge matrix covering all task
  kinds and audiences.

## Consequences & open follow-ups

- The assignee learns about a direct task from the badge only. An email or push notice for new
  assignments is open and would apply to recording tasks as well.
- An assignee without a login matching the person's primary email does not see the task; the web
  form warns when the person has no email at all.
- The assignee's personal archive does not contain the tasks given to them.
- A task without an item that is not filed in a folder never becomes a recognition candidate and
  never enters an agenda automatically; a manual agenda link still works.
- MCP clients can disclose an own task to a colleague, or private text to a shared task, in one call
  without a confirmation step. The tool descriptions name the new audience.
- The assignee is whoever logs in with the Organization person's primary email, and curators manage
  those emails. A curator who changes the person's email to their own, or merges the person into
  one with their email, receives the direct task. Curators do not see direct tasks otherwise.
- A summary of a private recording is generated with its owner's own and direct tasks among the
  candidates and may mention them. If the recording is shared later, the summary goes with it, as it
  already did for tasks on the owner's private recordings.
- Agenda points drafted from own or direct tasks are shown only to people who can see those tasks,
  also in archives. A calendar export, which reaches every invitee, leaves out own and direct tasks
  and the points drafted from them.
- Deleting an account removes, from colleagues' agendas, the points and suggestions drafted from
  that account's own and direct tasks, together with those points' meeting notes. Their sub-points
  take the removed point's place. Keeping the points would show the deleted task's text to everyone
  who sees the agenda.
- A point drafted from a task on a private or person-shared recording or mail is hidden from agenda
  viewers who cannot see that task, but only while the task exists. When the item is purged or its
  owner's account is deleted, the task row goes and the point is shown to every agenda viewer, as
  every point was before this change. Keeping it hidden would need the same cleanup on item purge,
  or a stored flag on the point.
- Matching filed tasks without an item uses the existing `(user_id, folder_id, status)` index, which
  scans every filed open task without an item of all users. A partial index on
  `(folder_id, status)` would scope it per folder if that set grows large.

## Related work

- [Assignee task list](2026-10-22-assignee-task-list.md): superseded in part. These rules no longer
  hold:
  - an own task cannot be shared or reassigned (assigning it makes it a direct task);
  - own tasks are filed only in the Private tree and Organization folder filters exclude them;
  - MCP merges confirm private disclosure (the web still does).

  Own-task privacy, follows, notes and archives otherwise stand.
- [Tasks from summaries](2026-10-07-tasks-from-summaries.md): superseded in part. Its rule that a
  task reaches other people only through the Organization (later also through person shares) gains
  a third path, the direct task.
- [Agenda drafts as topic blocks](2026-12-05-agenda-drafts-as-topic-blocks.md): the eligible tasks
  of a draft now include visible tasks without an item filed in the agenda's folder scope.
- [Processing profiles and workflow](2026-10-19-processing-profiles-and-workflow/README.md): the
  folder-scope candidates now include visible tasks without an item filed in that scope.

## Timeline

- **2026-12-06**: the maintainer chose visibility, assignee rights and own-task conversion. After
  the first implementation the maintainer opened tasks without an item to Organization filing,
  recognition, agendas and merges and dropped the MCP confirmations; after review, set the merge
  survivor rank and the survivor rights. Implemented on `feat/direct-tasks`.
