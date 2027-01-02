---
title: Processing and profiles
description: Filing new items, choosing a processing recipe, and reading the workflow.
---

New recordings and mail wait for you to file them before Chatterbox starts any paid AI step. This lets the folder choose the right processing recipe and prevents unwanted transcription or summaries.

## Categorize a new item

Open the item. Its first workflow step is an inline **Categorize recording** or **Categorize email** card. Under **Folder**, type to search by folder name or any part of its path and choose one folder, or choose **New folder…** to create a first-level folder under **Private** or **Organization**. Under **Profile**, choose **Organization default**, a specific Organization or personal profile, or **Nothing automatic**.

![Categorizing a recording and choosing its processing profile](images/categorize-card.png)

The card shows the profile's description and says what will run by itself, for example transcription, Learn, summary, title and topics. With **Nothing automatic**, it says **Nothing runs automatically. You start each step yourself.** Click **Categorize recording** or **Categorize email** to save. Audio also offers **Transcribe now** when you need the transcript before categorizing.

**Transcribe now** uses the transcription provider pinned in the item’s assigned profile. Before a profile is assigned, it uses the one selected on the card. With **Nothing automatic** or no available selection on the card before filing, it uses your default profile. A profile without a transcription pin uses your usual transcription provider. If a pinned provider is unavailable, the run fails. This action uses your account’s transcription language. First filing keeps the completed transcript when the audio, profile revision, pinned provider and effective language match.

You can also drag an item onto a folder in the folder tree. Items addressed or uploaded directly to a folder skip this wait. This includes mail sent to a folder address and Meeting Recorder sessions or uploads created with a folder selected.

After categorizing, the row under the title shows the folder chips, **Add to folder**, any intended Organization folders, and the profile chip on the right. Open the profile chip to change the profile or choose **Nothing automatic**.

Choosing an Organization folder records an intended placement. A recording stays private until it has a transcript with named or unknown speakers, the owner has finished or skipped the required Learn review, the automatic summary is no longer due or running, and the owner has reviewed or skipped the task proposals. The **Share** step explains what is still waiting and links to the reviews. Intended sharing also waits while trim is running or awaiting your decision, and during a cut. Declining, the four-hour timeout or a completed cut releases that wait. Already-shared recordings stay shared. With **Nothing automatic**, the intended folder offers **Share now** and a cancel button.

Mail has no share gate. Automatic filing still waits up to 72 hours when Learn holds processing. Filing mail by hand into an open Organization folder shares it immediately. Organization publication closes any open private Learn run. Only the mail owner can review its task proposals.

<span id="profiles-are-processing-recipes" />

## Profiles are processing recipes

A processing profile is a recipe for one kind of item. Open **Settings → Profiles** to see and edit them. A new account without Organization access starts with two personal profiles: **Recordings** for audio and **Mail** for mail. A new Organization member follows the Organization defaults instead and starts without personal profiles. An upgraded account keeps its existing personal defaults and can have extra profiles copied from its earlier templates.

![The processing profiles list](images/profiles.png)

Each profile contains the steps that apply to that kind of item. Recording profiles can transcribe, propose an edge trim, Learn, generate a title, write a summary, find topics, and find tasks. Mail profiles start with Learn and the summary steps. Processing steps can be run by hand or set to **Run automatically** where the switch is offered. An automatic title is generated once, from the first completed summary. Re-summarizing, re-transcribing, correcting with Learn, changing the profile, or choosing **Re-process** does not replace it.

The **Agenda** step in an advanced recording profile runs when you click **Draft agenda**. Pin a provider or use the [Agenda default](settings.md#agenda). On the **Basic** tab, **AI for text steps** sets the Agenda provider along with the other text steps. The prompt initially shows the built-in editorial text in your app language. You can edit and restore the default for each language, or set a full prompt for both. The app adds the answer format and source rules to every draft.

A profile also holds the choices for that work: provider and model, transcription language, summary instructions, output language and output format, and multi-pass settings. **Auto (match content)** keeps the output in the item's language. Editing a profile creates a new revision; items already in progress keep the revision they started with.

![Editing the Recordings processing profile](images/profile-editor.png)

At the top of the list, choose separate defaults for recordings and mail. Each can follow the current Organization default, use a specific Organization profile, or use one of your profiles. You can create, duplicate, delete, archive, and restore personal profiles. Deleting an unused profile removes it permanently; if processing history or a queued run refers to it, Chatterbox removes it from the lists but keeps it under **Archived** so that work can finish and history remains intact. A manual summary can use any available profile for the same kind of item. If a folder chose the item’s profile or you picked it yourself, the summary picker starts with that profile. A different choice applies to one run. Otherwise the picker remembers your last choice for that profile in this browser.

**Organization profiles** are shared recipes. Members can use them on private items and duplicate them into a personal profile. **Your default** marks the profile you currently use; **Organization default** marks the Organization's choice. When you follow the Organization default, both labels appear on that profile. Curators can create and edit the Organization versions.

If a specific Organization profile you selected is archived or you lose access to it, Chatterbox keeps your choice and marks it unavailable in Profiles, folder settings, and Categorize. New processing stops until you choose another default. Before archiving an Organization profile, the curator sees how many members selected it and the same warning.

## Trim before Learn

**Trim proposal** is on for every audio profile, including existing profiles whose old revision has no trim switch. Save a new revision to switch it off. **Nothing automatic** suppresses it, and mail never uses it. Updating does not revisit old recordings: new arrivals, new transcripts and explicit **Re-process** are evaluated.

One AI request reads the whole preferred transcript, including corrections, and can propose only a prefix, a suffix, or both. It never cuts automatically. The Learn position shows **Assessing trim…**, then **Waiting for trim** when an amber decision card needs you. There is no extra workflow circle. An empty result continues immediately; unsupported timing, a context limit or an unusable answer shows a non-blocking skip. Choosing a longer-context model and explicitly processing again retries the whole input.

A proposal waits for four hours from its creation. **Do not trim** or timeout continues without a cut. **Cut selected…** opens the existing irreversible confirmation; **Adjust in transcript** prefills the cut panel without accepting anything. Opening, editing or cancelling does not renew the deadline. Starting Learn or a summary manually bypasses the wait uncut. A curator's manual work does not decide for the owner.

<span id="folder-default-profiles" />

## Folder default profiles

Open **Folder settings** from a folder’s name or **⋯**, then use **Change** beside **Default processing profile**. The row shows the current profile names or inherited settings. Recordings and mail have separate defaults:

![Choosing a folder's default profiles](images/folder-default-profiles.png)

- **Inherit** uses the nearest ancestor with a choice. If none has one, Chatterbox uses your default profile for that item type.
- Choosing a profile assigns that recipe to items filed there.
- **Nothing automatic** keeps the steps manual. It uses the usual default profile, or the only usable profile when there is no default.

If you delete a personal profile selected as a folder default, that folder returns to **Inherit**.

When an item's folders suggest different defaults, the inline Categorize card asks you to choose the profile. In a restricted Organization folder, the folder’s own or inherited choice also applies when you can read the folder. The item stays on your private view while it is withheld. Restricted folders use Organization profiles. **Nothing automatic** uses the Organization default or the only usable Organization profile and turns off automatic steps.

When you share or move an item into an Organization folder, that folder’s own or inherited choice applies to future steps. If the destination has no choice, the item keeps any Organization profile and automation policy that a previous folder selected. A personal folder profile gives way to the Organization’s profile. A profile you picked by hand stays with the item. If it is an Organization profile, it also applies when a curator starts a run on the shared item.

Changing a folder’s default applies to future filings. Restricting or lifting a folder keeps an existing folder-chosen profile. If an item still has a restricted placement you can no longer access, its existing profile stays assigned. Removing the last withheld placement resolves the profile from the remaining folders and your defaults.

When the assignment changes, queued automatic steps use the new profile revision if it still runs them automatically. **Nothing automatic** cancels every queued automatic step. Cancelling queued Learn releases the summary from waiting for that run. Running work finishes on its original revision, and manually started work stays queued.

<span id="the-workflow-indicator" />

## The workflow strip

The strip under an item's title shows every step in one row and what needs attention:

![The workflow strip on an item waiting for review](images/workflow-strip.png)

| Phase | What it does |
| --- | --- |
| **Record** or **Receive** | Shows that the recording or email arrived. |
| **Categorize** | Waits for folders and resolves the profile. |
| **Transcribe** | Produces the recording's transcript. Mail does not show this phase. |
| **Learn** | First assesses a trim proposal for audio, then finds names, corrections, and facts for review. |
| **Summarize** | Generates the summary and topics selected by the profile. The first completed summary can generate the item's one automatic title. |
| **Task review** | Waits for proposed tasks and changes to be reviewed. |
| **Share** | Shares an intended Organization placement after its gates pass. |

Each step says **Done**, **Next**, **Review needed**, **Running**, **Queued**, **Waiting**, **Failed**, **Outdated**, **Manual**, or **Skipped**. **Manual** means the profile does not run that step automatically. **Outdated** means an input changed after the result was made. On a narrow screen the strip keeps one row of circles and names only the current step underneath.

One sentence below the steps begins **Your turn.**, **Working.**, **Queued.**, **Problem.**, or **Waiting for someone else.** It explains what happens next and shows the one action expected from you, such as **Review Learn**, **Review tasks**, or **Share now**.

Widgets appear in order as the workflow reaches them: transcription, the Learn review, the summary, and Task review. Completed Learn results move to **Knowledge**, the book icon in the item header; finished transcription and summary cards are folded when you open an item whose workflow still runs, and then stay as they are until you fold or open them. Running, waiting, failed and stopped Learn states remain in the detail. A manually started step shows progress in place. **Review** and the strip's review actions open the existing review only when you click. The chevron left of the title collapses transcription and summary cards.

For a **Nothing automatic** item, the workflow ends after **Categorize** and the strip disappears. The exception is an intended Organization placement, which keeps the strip visible until you use **Share now** or cancel it.

When a newer profile revision or changed input leaves automatic work to repeat, **Re-process** starts the pending work. Old items that predate profiles show **Processed before profiles** instead of pretending they followed a recipe. They do not run again unless their content changes or you request it.

Next: [Recordings](recordings.md)
