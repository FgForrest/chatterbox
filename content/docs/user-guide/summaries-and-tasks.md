---
title: Summaries and tasks
description: Summaries, processing profiles, and tasks followed across recordings and mail.
---

## Summaries

Once a recording has a transcript and the workflow reaches **Summarize**, the **Summary** widget appears below it. Mail has the same widget. When you open an item whose workflow still runs, a finished summary shows as one line; click its chevron to open it. While you stay on the item, the summary keeps the state you see. Completed Learn results are in the header's **Knowledge** panel.

![A summary card with its processing profile in the footer](images/summary.png)

1. **Profile** followed by its name in the footer below the tasks shows the profile that produced the displayed summary. Its pencil opens the profile list. Choosing a different profile starts a replacement run, with confirmation if the summary was hand-edited; before the first summary, it only selects the next profile. Read-only viewers see no pencil. If the producing profile cannot be resolved, the next run's profile is shown.
2. For the first summary, use **Summarize** in the body or the sparkles icon in the header. The circular arrow **Re-summarize** replaces an existing summary. The chevron left of the title collapses or expands the card. The header also offers **Edit summary** and **Summary remarks** to the owner, followed by download and copy.

The manual picker can use any available profile for that kind of item. Starting a summary yourself keeps the card in place and changes it to its running state. The profile supplies the summary instructions, output language and format, provider, task detection, and multi-pass settings. See [Processing and profiles](processing-and-profiles.md).

![Choosing the processing profile for a manual summary](images/summary-profile-picker.png)

While it runs, the card shows how long it has taken and, for a multi-pass summary, how far it is: `Summarizing — 1/3 passes`, then `Merging 3 passes…`. You can leave the page; the summary keeps going and is there when you come back.

Summaries are written in Markdown, so headings, lists and tables show as such. **Key Points** are the last section inside the same summary box. Copied and downloaded Markdown keeps that order: summary text, then key points. The footer below the tasks shows warnings with their actions in an amber band, then one line with the profile, provider, model and markers such as multi-pass or **Hand-edited**.

If you correct names in the transcript after the summary was written, the summary shows **May contain stale names or terms** with a **Regenerate** link. The workflow strip also marks work made from older inputs as **Outdated**.

### Edit a summary

The item's owner can use **Edit summary** (the pencil in the card header) on a generated summary, including on their own recording shared with the Organization, from either view. On someone else's item, curators, other members and recipients do not get these correction controls. The Organization account has no correction controls. Imported **Plaud** summaries cannot be edited or corrected with remarks.

![Editing summary text and key points](images/summary-edit.png)

While editing, the **Edit summary** button is inactive. Use the editor’s **Save** or **Cancel** buttons to finish; focus returns to the pencil.

Edit **Summary text** as Markdown and **Key Points**, each on its own line starting with `- `, then **Save** or **Cancel**. Speaker links show the current names, for example `[Alex Morgan](#speaker-1)`. Keep the `#speaker-N` link so the name follows later speaker renames. Editing the summary does not edit tasks; change those in the task list below it.

Saved text has a **Hand-edited** footer marker; hover over it to see who edited it and when. Automatic processing never overwrites it, including after re-transcription or Learn corrections. It may therefore describe older input. A manual **Re-summarize**, profile change or **Regenerate** asks for confirmation before replacing hand edits. The owner can choose **Write a remark** there instead. Confirming a replacement clears the hand-edited marker.

### Correct a summary with remarks

Open **Summary remarks** (the speech-bubble icon). The dialog lists **Stored remarks** with their author and time, a **Delete remark** button for each, and the profile, provider and model that will run.

![Stored remarks and the model used for correction](images/summary-remarks.png)

Write a **New remark** describing what the summary got wrong and click **Correct summary**. This saves the remark and starts one correction run using the source, current summary and all stored remarks. You can also run it with only the existing remarks. A correction of hand-edited text keeps the **Hand-edited** marker. If the model run fails, the remark stays saved for another attempt. If the summary fails to reload while the dialog is open, it stays open and correction actions are temporarily disabled.

Stored remarks belong to the item and apply to every later summary run by you, including automatic runs and runs after explicit regeneration, in either your private or Organization view. Another actor's manual run, such as a curator's, does not use your remarks. **Delete remark** affects future runs; it does not rewrite the current summary or remove its provenance marker.

![A hand-edited summary corrected from a stored remark](images/summary-edited.png)

The owner sees **From remarks · 1** (with the applied count) in the footer and can click it to reopen the dialog. Readers see the resulting shared text, **Hand-edited** with its author and time when present, and **Corrected from remarks**, without the private remark text or correction controls. Another actor's run clears the remarks marker for that output but keeps the owner's stored remarks for a later owner run.

### Summary instructions and multi-pass

Chatterbox includes summary instructions such as **General Summary**, **Meeting Notes**, **Key Points**, and **Action Items**. They now live inside processing profiles rather than in the summary picker. Edit the profile to change the focus, instructions, output language, or output format.

![A summary made with two of three passes](images/summary-multi-pass.png)

A profile can run a summary 2 to 5 times and merge the results, so a point only one pass noticed still makes it into the summary. It costs about as many times more as there are passes. The footer says **multi-pass · 3**. When a pass failed and the summary was made from fewer, the marker turns amber, for example **multi-pass · 2/3**; hover over it to see why.

<span id="tasks-from-a-summary" />
<span id="tasks-across-items" />

## Tasks across items

### Tasks from a summary

In recordings, Chatterbox proposes a task when someone takes responsibility for a concrete result. The proposal records who committed to what, and includes the recipient and deadline if they were stated. Ongoing work, quick actions handled on the spot and topics saved for the next meeting are left out.

A task no longer belongs to one summary: it collects mentions from recordings and mail filed in its folder scope. **Where it was said** opens the audio passage or highlights the relevant mail text. **Earlier mention** shows older evidence without changing the task.

Only the owner can review task proposals from their recording or email, including after sharing it with the Organization. Before the first share of a recording, the owner finishes or skips its review. Mail can be shared with its task review still pending.

When task changes are ready, the inline **Task review** widget opens after the summary. The workflow strip says **Review needed** and **Review tasks** jumps to it. If the tasks came from a summary you started yourself after the workflow, a compact **Task review** line offers **Review**; that explicit click opens the review window.

![Reviewing proposed tasks](images/task-review.png)

**You spoke of tasks you already have** lists earlier open tasks from the same folder scope that came up again. Each one is a card with the task, its assignee and deadline, and the quote that mentions it. The card asks one question, always with the same choices:

| Choice | What happens |
|---|---|
| **Keep open** | The quote is saved with the earlier task, which stays open. You can change its assignee and deadline on the card; a value the summary suggests is already filled in and marked **(new)**. |
| **Mark as done** | The quote is saved with the earlier task and the task is marked as done. |
| **Cancel task** | The quote is saved with the earlier task and the task is cancelled. |
| **Create a new one** | The quote becomes a new task, listed under **New tasks**. The earlier task does not change. |
| **Do nothing** | Nothing is created and nothing changes. |

- A task that was only mentioned starts as **Keep open**. When the summary suggests that a task is done, cancelled, moved or handed to someone else, the card says so and marks that choice, but nothing is selected for you. Without a choice, nothing changes.
- When several earlier tasks are similar, first pick the one you spoke of. Until then only **Create a new one** and **Do nothing** are available. The tasks you did not pick do not change.
- When the earlier task belongs to the Organization and this item is not shared yet, the task changes only once you share the item. The card says so, and a suggested value is marked **(proposal)**. The same mark appears when someone else [decides about the task](#routed-proposals).
- An older statement than the task's latest edit appears under **Earlier mention** and needs no decision.

**New tasks** lists what the summary found for the first time:

- Untick a task that is not real. Correct its text, assignee, or deadline before accepting it. Below the list, **Add task** adds and focuses a task the summary missed.
- **Merge into an earlier task** searches open merge targets using the same picker as [Merging tasks](#merging-tasks). It includes Organization tasks in the recording’s intended folder before the recording is shared.

The sticky footer sums up what will happen. **Save** applies it; **Save and continue later** preserves the review without applying it.

The New tasks heading has a checkbox to tick or untick the whole group and a selected count. When you create no task and change no earlier one, the primary action reads **Finish without tasks**. Finish is final: all unticked proposals are rejected, including when none is selected.

While you have changed nothing, **Skip** in the review header means “not now”. It records no rejections. After the first choice, tick, edit, merge or added task, Skip disappears and stays hidden after a reload. Skipping hides the card and offers **Undo** for about eight seconds; leaving the page commits immediately. Finished and skipped reviews leave no extra line.

The owner can reopen **Skipped proposals (n)** under the summary, next to **Add task** or in the task list header. Closing that window keeps them skipped; finishing there is final. Later summaries keep this item’s review skipped until you finish it. The owner can also choose **Speakers and summary only** in Learn to skip the subsequent task review.

An audio evidence button shows its time and changes to pause while that passage is playing. Playback starts 15 seconds before the quote, so you hear what it refers to; the same applies in **Proposals for you**. The review flags quotes it cannot place in the transcript.

![Task changes in the review](images/task-review-changes.png)

![Choosing an earlier task to merge into](images/task-merge-earlier.png)

Only the source item’s owner can undo an accepted match from that item’s task list. Undoing separates this mention into its own task. Field changes already applied to the earlier task stay applied.

Accepted tasks are listed on the item. Tick one off when it is done, or use **Add task** to add one by hand. A task lives while at least one mention exists, even if the summary that first found it is replaced.

<span id="routed-proposals" />

## Routed proposals

If you review a proposed change but do not have permission to apply it, Chatterbox routes it to someone who does. **Proposals for you** on the Tasks page is the inbox for those decisions, and its navigation badge shows how many wait. Permission is checked again when a proposal is applied.

![A routed task proposal in the Tasks inbox](images/tasks-routed.png)

On a shared task, its home item's owner and Organization curators may edit, change its deadline or assignee, drop it, merge it, and close it. The assignee may also close or reopen it, write its note, and merge it with another task assigned to them. On a private task, only its owner may do those things. These task rights are an exception to the other editing rules for shared items.

When the home item is deleted, the newest surviving mention in the same scope becomes home. If none remains, the task disappears. When a shared home item is withdrawn from the Organization, the newest remaining shared mention becomes home. If none remains, the task becomes private with the withdrawn item. The withdrawn mention is no longer visible to the Organization. Retention that removes audio or generated content does not move the home.

<span id="the-tasks-page" />

## The Tasks page

**Tasks** in the top bar lists tasks from recordings and mail, your own tasks and direct assignments.

![Tasks assigned to you](images/tasks-mine.png)

- **Mine**: tasks assigned to you and your own private tasks. Chatterbox knows which person in the Almanac is you by your email address; open your own person in the Almanac and choose **This is me** if your tasks do not show here.
- **Followed**: tasks you explicitly follow, plus tasks from your own items assigned to others or nobody and direct tasks you assigned. **Stop following** removes either kind. Curators can switch to **All Organization tasks**; the Organization account continues to see all shared tasks. Old `tab=tracked` links still open this tab.
- **All**: every task you may see: your own private tasks, direct assignments you sent or received, tasks on your items, on Organization items and on items shared with you. The folder filter includes subfolders, and the assignee filter works here as on Followed. The Organization account has Followed and All, without Mine.

![Tasks you track](images/tasks-tracked.png)

The filters show open, done or dropped tasks, tasks in a folder, and tasks that are overdue, due this week or have no due date. The folder picker offers folders with tasks in the current tab and their parent folders. In **Followed** and **All**, the assignee picker lists people with tasks in the selected folder and its subfolders, sorted by surname. A task you change can stay visible until you change filters or reload the page, even if it no longer matches. Sort with **Newest first** or **By due date**. Each task offers the actions you have permission to use and **Where it was said** for every mention.

In the library, **Folder tasks** (the checklist below a folder’s name) opens the same list in the right pane, grouped by folder, starting on **All**. **Open in Tasks** keeps the folder and list. See [Folder tasks](recordings.md#folder-tasks).

### Own and direct tasks

In **Mine**, **Followed** or **All**, **Add task** is at the top right of the list next to the sort order. The form opens as the first row. While it is open, **Add task** is inactive. Use **Add** or **Cancel** in the form.

Enter up to 2,000 characters and an optional due date. Leave the assignee set to **Me** to create an own task visible only to you. Choose someone from the Organization to assign a direct task. You'll find it in **Followed**, and they'll find it in **Mine** with your name under **From**. They need a login email that matches their Almanac entry. If their entry has no email, the form shows a warning and the task is visible only to you. An own task does not raise an assignment badge. A direct assignment raises the assignee’s badge, as an assignment from a recording does. It never raises yours.

![Assigning a task to a colleague without a recording](images/task-direct.png)

To assign an existing own task or reassign a direct task, choose a colleague on the task row. Confirm that they can read its text, due date and note. Choose **Me** to make a direct task your own again. Both of you can mark a direct task done, reopen it, and write or clear its note. You control the text, due date, assignee, and whether to drop or restore the task. Own and direct tasks survive item retention and deletion.

A later recording or email in the same folder scope can recognize a filed task and propose a change, such as marking it done. Changes that require edit rights go to the task author. Filed tasks can also appear in agendas and agenda drafts for people who can see them.

You can file your own and direct tasks in a private subfolder or an Organization folder where you can place items. The form defaults to the selected filing folder or **No folder**. On the task row, click the folder name or **File in a folder** to change it. For an unfiled task, the action appears on hover or keyboard focus when using a mouse and stays visible on touch. Only you see a private folder. The assignee sees the name and path of an Organization folder they can access. Filing helps you organize your list and grants no one access. Tasks do not change the library’s folder item counts. Recording and mail tasks use their source item’s folders.

Private folder filters include subfolders. The **Private** root and **All folders** both include unfiled own and direct tasks. Deleting a folder or moving it outside Private clears the filing. An Organization folder filter and its task panel include the own and direct tasks you can see. Moving a folder within the Organization keeps its tasks.

Right-click **Tasks** in the navigation, press the context-menu key or Shift+F10 while it is focused, or long press it on touch to open Mine with the form focused. Ctrl-click and middle-click retain normal new-tab behavior. Hold Shift, Ctrl, Alt or Meta while right-clicking to open the browser menu.

### Notes and follows

Ticking a task opens an optional note box. Choose **Skip** or **Save note**. **Note** opens it again after the editor closes. While editing, its trigger is inactive; use **Skip** or **Save note**. Focus then returns to **Note**. There is one encrypted note of at most 2,000 characters per task; saving replaces it. Everyone who sees the task reads the note with its author and time. Anyone allowed to mark it done may write the note. Notes are searched and backed up; they never enter summary prompts.

**Follow** is available on visible tasks under a recording or mail and on the Tasks page. **Following** remains visible between row actions. A follow survives unsharing: the task is hidden until its item becomes visible again. Followers can open the task detail page. Follows and unfollows belong to the follower's personal backup. Changes on followed tasks do not raise the assignment badge.

On the Tasks page the source is a small button under the text. Under a recording or mail, **Where it was said** shares the assignee and due-date row. Actions appear on hover or keyboard focus with a mouse and stay visible on touch.

### Merging tasks

Use **Merge into another task** for duplicate open tasks. The picker offers compatible open tasks across recordings, mail, own tasks and direct tasks. The dialog previews the server's result: the kept text followed by the other text on a new line, the notes joined in the same order, and the earlier due date. Both items' links and followers stay, and pending proposals move. If the preview fails to load, choose **Try again**. A result over 2,000 characters is refused so no text is lost.

The picker starts with open tasks in the item's folder scope. Under **Outside this folder**, it searches the most recently updated open tasks you can merge into. Unfiled tasks and items show one list of matches. When you type, tasks containing the search words appear first. If similar results are available, **Similar tasks** appears below those matches.

An Organization-shared item task has the highest priority, followed by a direct task. All other item tasks and own tasks have equal priority, including item tasks shared with people or released in a restricted Organization folder. At equal priority, the selected target remains. Only the author can merge away an own or direct task. If you merge away a task without an item, you may keep your own task, a direct task you authored or received, or an item task you own, were assigned, or may edit as a curator. A person share alone gives no merge rights. To merge away an item task into a direct task, you need permission to merge away the item task and must be the direct task’s author or assignee. The preview shows who gains access to the moved text and note and who will lose access to the task. The web asks for confirmation for either change. Merging a proposal during Task review keeps the target’s fields and links the mention. When merging a private proposal into an Organization task, the picker asks for confirmation if the source is mail, has been shared separately, is kept private in an Organization folder, or is in a restricted folder.

A merge is irreversible. Cross-owner merges notify the kept task's owner through the existing proposal inbox.

### Task backups and restore

Personal backups include `tasks/personal.json`, `tasks/follows.json` and notes in the existing item task files. The author’s personal backup carries own and direct tasks, with the direct assignee’s Almanac reference. Organization backups exclude them and members’ follow preferences. To import extracted task data after restoring its items and people, an authenticated session may POST to `/api/tasks/restore` with `{personal, items, follows}`: `personal` is the array of own and direct tasks, `items` contains `{itemId, tasks}` from each recording's `tasks.json` or mail's task array, and `follows` is the preference array. Existing task IDs are kept unchanged; IDs belonging to another owner are refused. Follow references to tasks absent from the installation are skipped. This imports tasks; the app has no general archive restore screen.

Skipped reviews and their changed markers are in `tasks/reviews.json`, one entry per item and view. Pass that array as `reviews` to `/api/tasks/restore` after restoring its items. Old archives without it restore without a skip marker.

Own and direct tasks carry `folderId`. If a direct task’s assignee is missing or is outside the Organization on restore, the importer restores it as an own task and counts the assignment as skipped. After restoring the referenced folders, add `folders: [{id, restoredId}]` to the import request to map each archived folder ID to its restored folder ID. References without a mapping become null, including folders omitted from the archive. A target must be a private subfolder of your own or an Organization folder where you can place items. Organization archives are unchanged.

Next: [Meetings and agendas](meetings.md)
