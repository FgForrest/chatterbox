---
title: The Almanac
description: The people and things Chatterbox knows, their nicknames and facts.
---

The Almanac is what Chatterbox knows about the people and things your recordings talk about: who someone is, what they work on, what a project is called and what it is often misheard as. Transcription, Learn, summaries and tasks all use it.

It has **People**, **Things**, **Vocabulary** and **Review** tabs. Organization curators also see **Organization care**.

## People

![People](images/almanac-people.png)

Everyone you have named as a speaker is here, with how many recordings they are heard in. **Add person** adds someone before they speak. While its form is open, the launcher is inactive; use **Add person** or **Cancel** inside the form. People marked **Organization** come from recordings shared with the Organization (see [The Organization](organization.md)).

Chatterbox checks names when you add or rename a person and when you create one from the speaker picker. You can edit a flagged name, confirm it as a person, or choose the suggested thing type.

Click a person to open their page:

![A person](images/almanac-person.png)

- **Also known as**: nicknames and other spellings. While the **Add a nickname** editor is open, its launcher is inactive; use the form’s **Add** or **Cancel**. Search finds a person by any of them, and Learn recognizes them in transcripts.
- **Notes**: anything you want to remember. On Organization people, your notes are your own.
- **What is known**: facts such as *works for Bluefin Logistics* or *has the role Operations director*. **Add a fact** picks a relation and the other side from the Almanac, or takes plain text. Chatterbox refuses facts about health, family, personality, performance or demographics.
- **Recordings**: where this person speaks.
- **This is me** tells Chatterbox which person is you. Learn then knows who made the recording, and your tasks show under **Mine**.
- **Rename**, **Merge into…** (when two entries are the same person) and **Erase**. Before you erase a person, the confirmation shows how many tasks will be unassigned, how many pending task updates will lose their proposed assignee, how many recordings will no longer show the person as a speaker (these counts exclude deleted items), and how many current facts will be erased.

If you can manage this person and Learn has linked a Meet account, the page shows **Google Meet account linked**. Use **Unlink** to remove the link from future suggestions or **Undo Meet unlink** to let Learn use it again.

## Things

![Things](images/almanac-things.png)

Things are organizations, teams, projects, products, terms, locations and documents. Search them, filter by type, or click **Add thing**. While its form is open, the launcher is inactive; use **Add thing** or **Cancel** inside the form.

![A thing](images/almanac-thing.png)

A thing's page has the same parts as a person's: nicknames, a description, facts and recordings, with **Edit**, **Change type**, **Merge into…** and **Erase**.

### Importing a list

**Import a list** on the Things tab adds many names at once. Write one line per type, the type, a colon, and the names separated by commas, with nicknames in parentheses:

```
project: Harbor phase 2
product: Pathfinder Lite (PF Lite)
location: Rotterdam depot, Antwerp depot
```

Types can be written in English or Czech (`projekt`, `produkt`, `místo`), singular or plural.

Click **Preview** to see what will be added before anything is saved.

![Previewing an import](images/almanac-import.png)

For each new person with a warning, edit the list, confirm the person, or choose a suggested thing type. Import skips email addresses in the name field and warnings without a choice.

## Vocabulary

**Vocabulary** is where you create your own kinds of things and relations, beyond the built-in ones, and rename, merge or delete them.

- **Add a kind of thing** creates a kind such as *Supplier*. You can then choose it in **Add thing**.
- **Add a relation** creates a relation such as *mentors*. Name it as it reads between its two sides, then choose who or what it is about, what it relates to (a person, a kind of thing or a text), and whether it holds many values or one at a time. The form shows how it will read. Later you can change only the name. The relation is then offered in **Add a fact** on the page of the person or thing it is about. A curator's fact on an Organization person or thing is the Organization's, so only built-in and Organization relations are offered there.

What you create here is yours alone. When you share a recording that uses it, the Organization gets its own copy. Learn can propose new things of your kinds, but it proposes facts only with some built-in relations and the Organization's. Facts with your own relations you add yourself.

Organization curators switch between **Organization vocabulary**, which everyone in the Organization can use, and **Your vocabulary**. Kinds and relations marked **From a share** came with a member's recording or mail: keep, rename, merge or delete them.

When you merge one relation into another, each fact moved keeps the old relation's name as its **Original wording**; facts the other relation cannot hold are deleted, as the confirmation warns.

## Review

![What waits for review](images/almanac-review.png)

**Review** collects [Learn](learn.md) runs and proposed tasks from recordings and mail you own, in the private and Organization views. What concerns the Organization waits for its curators under **Organization care** instead. The badge on **Almanac** counts these item reviews, the facts to check below and the changes your agent proposed. Task changes routed to you because only you may apply them wait under **Tasks → Proposals for you**, with their own navigation badge. See [Routed proposals](summaries-and-tasks.md#routed-proposals).

**Facts to check** lists facts whose source changed after someone confirmed them: the recording was transcribed again and other words stand there now, or another person was named as the speaker. Such a fact is not shown or used anywhere until you decide. A fact that another recording still supports, or that someone entered by hand, stays as it is and does not appear here.

Each fact shows the words it was confirmed from, the words there now, and a link that opens the recording at that time.

- **Keep** accepts the current words as the fact's source, and the fact is shown again. It is offered only while something is said there and, for what people say about themselves, while the speaker is a person in the fact.
- **Drop** removes that source, and the fact with it when no other source is left.

When the fact is true of the person who speaks there now, drop it and add it on that person's page. The list shows the 50 newest; more follow as you decide. Curators see Organization facts from other people's recordings under [Organization care](#care-sharing-and-other-problems).

### Changes your agent proposed

You can ask your AI client, connected over [MCP](../self-hosting/mcp#proposing-changes-to-your-own-almanac), to tidy your own Almanac: merge people or things recorded twice, correct names, descriptions and types, delete or add things, rename, delete or create your own relations or change what they relate, rename or create your own types, add, correct or delete your own facts, delete people or turn records that are no people into things, set e-mails, add or remove your own nicknames, and take back your corrections in transcripts. You do not need to be a curator. The client first only proposes. Decide in the conversation, and the client applies or declines what you agreed to (see [Deciding through the client](../self-hosting/mcp#deciding-through-the-client)), or decide in the app: the changes wait under **Review → Your Almanac, proposed by your agent**, and only you see them. Select the changes you want and choose **Apply selected** or **Decline selected**. Merges, deletions and changes to facts do not start selected and say what they move, replace or delete. What is merged or deleted cannot be brought back.

A fact your agent adds or corrects counts as entered by hand: no recording or mail backs it, so select it only if you know it is true.

A change is checked again when you apply it. If what it is about changed meanwhile, or the record became the Organization's, it is not applied and says why. Things you delete this way may be suggested by Learn again. Your own full backup holds these proposals, and a restore brings them back as history.

### Your recordings and folders, proposed by your agent

Your AI client can also look over your own recordings and propose where to file them, what to call them, and how to arrange your private folders (see [Looking after recordings](../self-hosting/mcp#looking-after-recordings)). Ask it, for example, to file what is in no folder, or to join two folders into one. It can delete only a folder that nothing is in and nothing uses. It can also say who the speakers of a recording are, when something said tells it: you see the quote, who says it and a link to play that moment. It can propose to file a recording into a folder of the Organization too: such changes come last, are never selected for you, and say who will be able to open the recording. The proposals wait under **Review → Your recordings and folders, proposed by your agent**, grouped by the folder the recordings go to, and only you see them. You can also decide in the conversation: the client tells you what each change does and applies what you agree to.

Before you choose **Apply selected**, look at what a change says:

- **Filing it may start its processing**: a new recording waits for a folder before it is processed.
- **Recordings in this folder are exported from the app**: a copy leaves the app. Such a change does not start selected.
- **The folder will be created**: nothing of that name is there yet.
- **Delete the folder**: it never starts selected, and the folder's e-mail address stops working for good. If the same proposal first moves something out of the folder, apply that first.
- **It is exported**: renaming or moving such a folder also changes its copies outside the app, so it does not start selected. Neither does renaming a folder you share, since the others may see the new name.
- A new title does not start selected when you wrote the present one yourself, or when the Organization or people you share the recording with see its title.
- The name of a speaker does not start selected when it replaces a person's answer, when others will see it, or when the recording waits to be shared.

If you renamed the recording meanwhile, it does not get the new title. If you filed it elsewhere, or shared the folder with someone, it is not filed or moved. The change then says why. A speaker is not named if you answered about them meanwhile or the recording was transcribed again. Your agent cannot delete a recording this way, change its audio or share it. One exception is marked and never selected for you: a recording that already waits to be shared with the Organization until its speakers are named may be shared once the last one is.

### Your own records the Organization has too

Once the Organization has the same person or thing as you, your own record is merged into the Organization's by itself, within a few minutes. The same means a person with the same primary email, or a thing with the same name and type. Your nicknames, facts and transcript links move to the Organization's record. Your facts stay private, and your notes or description become your private notes there. This cannot be undone.

**Perhaps the same in the Organization** under **Review** lists your own records whose name only looks like one the Organization has: an inflected form, a nickname or a typo. Only you see this list, and the badge does not count it.

- **Merge** does the same as above, and your name for the record stays as your nickname for it.
- **Not the same** keeps both records and does not offer the pair again. A personal backup holds this decision in `knowledge/duplicate-dismissals.json`; no importer restores it yet.

People named by one word and your own people with an email are not listed, and neither are things of different types. You can merge a record yourself from its page with **Merge into…**; two things must have the same type.

<span id="care-agent-proposals" />

## Organization care: agent proposals

For changes to your own Almanac, see [Changes your agent proposed](#changes-your-agent-proposed).

A curator can ask their AI client, connected over [MCP](../self-hosting/mcp#proposing-changes), to tidy the Organization's Almanac. It can propose to merge, delete, keep or rename relations, to merge, keep or rename types of things, to merge people or things recorded twice, to mark a pair as not duplicates, to correct a person's name or a thing's name, description or type, and to reject things that do not belong there. It can also add, correct or delete facts, settle conflicting facts and corrections, decide the relations members suggested, delete people, turn a record that was never a person into a thing, set e-mails, add and remove other names, and take back corrections in transcripts. And it can create relations, types and things that are missing, change what a relation relates or whether it keeps one value, allow a rejected name again, and take back what sharing a recording or mail added. Ask it what needs tidying: it reads the same lists you see there. The client first only proposes, and applies a change only once you explicitly agree to it in the conversation. You can also decide in the app: proposals wait under **Almanac → Organization care → Agent proposals**, which appears once there is a proposal and opens first while changes wait. Only you see what your client proposed, because it may repeat what it read in your private recordings. Other curators see a change, with its reason and the proposal's title, once you apply it; they can neither see nor decide the rest.

Each proposal lists its changes by kind, with the agent's reason and what the change does to the Organization's facts. **Show the facts** lists them with the recordings and mail they come from, as far as you can open those. Small corrections (new names, descriptions, what stays) and new relations, types and things start selected. Merges, deletions, and changes to facts, conflicts and suggested relations do not: select those you want, or **Select all**, then choose **Apply selected** or **Decline selected**. Deleting a relation deletes its facts, members' facts included, so applying it asks first.

A change is checked again when you apply it. If what it is about, or the Organization's facts a deletion would take, changed since the proposal, or the change no longer fits the Almanac (a name was taken meanwhile), it is not applied and says why. Merging relations loses nothing: every account's facts move to the relation merged into and keep the old name as an earlier wording. Members' private facts are never counted or shown. Decided changes stay as history, which the agent reads too.

Changes to facts say what else happens to them:

- A fact added or corrected counts as entered by hand. No recording or mail is quoted for it.
- Where a relation keeps one value, a new one makes the current value an earlier one, and deleting the current value brings the one before it back. Both are listed.
- A corrected or deleted fact goes with its quotes.
- Settling a conflict marks the value that stays. The others become earlier values; corrections pointing elsewhere are deleted.
- A suggested relation shows what it becomes and how many members suggested it.

Merging people or things does what **Merge…** below does, for up to ten records at once, and cannot be undone. Where the records disagree on something that has one value, the change names it, and **Show the facts** marks the one that stays. Tasks assigned to merged people move as well, and with them the access to tasks assigned directly, so apply it only for records of the same person.

Rejecting a thing is for what should not be in the Almanac at all, such as a misheard word. It deletes the thing with all facts, notes, nicknames and corrections about it, members' included, so applying it asks first. Chatterbox then remembers its name: Learn does not suggest it for the Organization again, and sharing a recording or mail does not add it. Things members keep for themselves stay, and what a shared item says about a rejected thing stays private.

Deleting a person takes everything about them, members' facts, notes and nicknames included. The change lists how many of the Organization's facts, recordings, tasks, other names and corrections it touches. The name is not remembered. What other proposals said of the person is taken out of them.

A record that was never a person, such as a team or a company, can become a thing of the same name. Its facts, nicknames, notes and corrections move, members' included. Facts such a thing cannot have are listed and deleted. It is no longer a speaker and has no tasks or e-mail.

When a relation gets another shape, facts that no longer fit are deleted. The change lists the Organization's; members' own facts may go as well, and the change says only that they may. Taking back what a share added removes only what nobody has edited or used since, and the change lists what goes and how much stays.

Someone with an account in Chatterbox is not deleted, turned into a thing or given another e-mail by an agent's proposal. Do that on their page. If a new e-mail belongs to a member, the change says that the tasks assigned to that person become theirs.

Your decision as a curator also applies to what members keep for themselves about the Organization's people and things: it moves along where it fits and is deleted where it does not. The change says that this may happen, but never what or whose.

**Almanac → Organization care → Rejected things** lists rejected things. **Allow again** lets Learn and sharing bring one back; it does not restore what was deleted. Renaming one of the Organization's things to that name by hand allows it too. An agent can propose to allow the name, but not a thing of that name before you have.

<span id="care-possible-duplicates" />

## Organization care: possible duplicates

Organization curators use **Almanac → Organization care → Possible duplicates** to find the same person or thing recorded twice. The queue covers Organization records only. Each pair shows a high, medium or low match and the reasons: similar names, nicknames, Czech surname forms, heard-as forms or legal company suffixes. Contrary evidence appears in amber, such as two confirmed speakers in the same transcription or different email domains. Missing email is information, not a problem to fix.

A one-word name or a lowercase login that matches a surname can suggest a person when just one full name matches. For things of the same type, Organization care can match a capital-letter abbreviation to the initials of every word in another name or spot two neighboring letters written in reverse order.

**Merge…** opens both records side by side. The proposed survivor has a primary email, then more evidence. You can change it, choose the name, and choose which value stays for each conflicting single-valued fact. Both records' emails, nicknames, heard-as forms and facts are kept; the other name becomes a nickname. Replaced fact values retain their evidence in history. Speakers, tasks and links move to the survivor; the other record redirects to it. For things with different types, the survivor's type stays; facts that would not fit that type must be corrected first.

**Not the same** remembers the ordered pair for the Organization, including when another curator opens the queue. **Later** only hides it for this browser tab's session. The merge picker on a person's or thing's page also puts likely matches first.

Scans check the newest 2,000 live records per kind and their closest matches. Duplicates involving an older record outside this cap are not suggested, even when the other record is new. Reviewing or dismissing pairs does not move the scan past this cap. A notice identifies a limited scan. Shared items and open tasks are shown in the comparison; colleagues' private items remain private.

<span id="care-sharing-and-other-problems" />

## Organization care: other problems

The **Organization care** badge counts open duplicate pairs, conflicting facts, corrections pointing two ways, thin records, suggested relations, facts to check and changes agents proposed. Scans are cached for up to five minutes and checked against changes to the Organization Almanac. Other problem scans check at most 2,000 newest records of each kind, 32,000 current facts and 16,000 heard-as forms. Problems outside these bounds may be absent. Thin detection checks a bounded sample and skips records with more than 64 uses.

- **Suggested relations** lists the relations members suggested, with how many suggested each. Point one at a relation the Organization has, create it, or decline it. It appears once there is a suggestion.
- **Facts to check** lists Organization facts from other people's recordings whose source changed, with the same choices as [your own](#review). The owner of the recording can decide too. It appears while a fact waits.
- **Conflicting facts** finds two current values of a relation that allows one value. Choose **Keep** next to the correct value. The others move to history with their evidence. **Dismiss** remembers this exact problem for the Organization.
- **Corrections pointing two ways** finds a heard-as form targeting different Organization records. Keep the correct target to remove corrections to the others, or dismiss.
- **Thin records** have exactly one item mention, no facts in either direction and no use or edit in 120 days. **Delete** keeps the record if deletion could touch private knowledge or another source. Records with private dependencies, assigned tasks or merge history are excluded; **Keep** dismisses the problem. Missing e-mail is never a problem type.

A dismissed problem returns if its underlying data changes. Organization archives include curator dismissals, rejected things and agent proposals in `knowledge/care-decisions.json`; an importer restores them after the records, facts and usage, matching their content and remapping IDs. Share provenance and share undo history are not included. After restoration, imported knowledge remains without the ability to undo the original shares. Proposals come back as history; a change nobody decided before the backup comes back as not applied. A member's own backup holds the proposals for their own Almanac and recordings in a file of the same name, marked `scope: "personal"`; the same request restores it for whoever sends it.

Restore requests to `/api/knowledge/care/restore` accept at most 32 MiB of UTF-8 JSON, including `archive` and `idMap`. For larger archives, split `duplicates`, `problems`, `rejectedThings`, `proposals` and `recordingProposals` into subsets, each wrapped as a version 1 archive with `provenance: "not-included"`, and send them sequentially. Include only the ID mappings needed by each subset. A single decision at the schema limits fits within this bound. Each request commits independently; retries are idempotent, and response counts apply to that request. A 413 response commits nothing: split that subset and retry.

## Folder knowledge

Open a folder on the dashboard and choose **Knowledge** (the book) in the icon row below its name; click it again to return to the item. Everyone who can see an owned or Organization folder can read its knowledge. It covers items in that folder and all its subfolders, without counting parent folders. People come from confirmed speakers, corrections and fact evidence; things from corrections and evidence. Corrections show heard-as forms used in those items and their use counts. Facts show supported evidence with the item and date, including mail.

Curators also see open-problem flags on Organization records, corrections and facts. Expand a flag to apply the same fixes as in Organization care, directly in the folder. Records and facts a share added in the last 14 days carry a neutral line in the folder’s **Knowledge** panel (for example, **Added by 1 share**); they do not count as problems. Expand it to choose **Delete addition** or **Undo all additions from this share**. Other viewers keep the read-only view.

**What the models receive** reuses the processing pipeline:

- **Transcription:** at most 500 names, aliases and terms. The recorder comes first, then folder usage, owner usage, mishearings and name order. The preview explains the ranking, shows the top terms, the number omitted, the 500-term cut line and a few terms below it. Folders change order, never which Almanac records are eligible.
- **Transcript correction:** at most 500 records, with names, aliases and mishearings, without facts. Records already mentioned by the transcript come first, then folder usage. The preview shows the record count and the exact `ALMANAC (JSON)` representation of the first five records.
- **Learn:** looks knowledge up itself, up to 10 results per lookup; folder usage breaks ties.
- **Summary:** receives the corrected transcript without Almanac context. Speaker names are filled in afterwards.
- **MCP:** reads its authorized Organization and private Almanac without a folder filter.

The preview assumes a new item owned by the viewer, filed only in this folder, with no transcript mentions. It uses the transcription language from the folder’s default audio profile, including an inherited profile. When the profile auto-detects the language, mishearings from all languages are included. Another owner, language, existing transcript or additional placements can change the order. Root folders are excluded as ranking context: an item filed directly there gets no context from that root; descendant folders can still contribute usage. The knowledge tabs still count the whole root tree.

Next: [Learn](learn.md)
