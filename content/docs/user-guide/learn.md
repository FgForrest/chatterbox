---
title: Learn
description: Let Chatterbox propose speaker names, corrections and facts, and review them.
---

Learn reads a transcript against your [Almanac](almanac.md) and proposes what it found:

- **transcript language** when Learn confidently reads a different language from the transcription provider,
- **speaker names** for speakers nobody named yet,
- **corrections** of names the transcription misheard ("Path finder" for Pathfinder),
- **new people and things** worth adding to the Almanac,
- **facts** that were said ("Marek works on Pathfinder").

Known facts mentioned again are applied automatically when the run finishes. Other proposals wait for your review.

Learn is available on self-hosted instances with an AI provider that can write summaries, on transcripts with timings (see [Which provider to choose](transcripts.md#which-provider-to-choose)).

## Running Learn

When Learn is manual, its widget says it is ready and offers **Learn**. Starting it changes the widget to **Learn is reading the transcript** without opening a window. You can leave the page while it runs. When it finishes, the widget offers **Review**.

When the item's processing profile has **Run automatically** on for Learn, Learn runs after a new transcript. If it finds suggestions, its review appears inline as part of the workflow. The strip says **Review needed** and its **Review Learn** action opens the review and scrolls to it. The title, summary and topics wait up to 72 hours so they can use the corrected transcript. The first Organization share of a recording waits even after that timeout, until its owner finishes or skips Learn. If Learn fails on the preferred transcript, the owner can try again or choose **Skip**. A new preferred transcript or revision needs its own Learn run.

If Learn finds nothing to review and **Correction pass** is on, the Learn step stays **Running** while it reads the transcript again and corrects misheard words. The automatic summary waits up to 20 minutes from when the correction pass enters the queue. The correction can still run after that wait. You can click **Summarize** to start the summary immediately.

## Calendar, Meet and speaker guesses

With Calendar access connected, every audio Learn run, manual or automatic, uses the recording owner's meeting invitees. Meet participants are included when Meet access is granted. This also works after sharing with the Organization. Chatterbox selects the meeting with the strongest time overlap; close matches are left unresolved. On a manual run you can choose an event when several are offered.

Learn combines those names with the transcript and known Almanac roles and facts to suggest likely speakers. Suggestions show **?** and their source: **Named in the transcript**, **Invited in Calendar**, **Joined in Google Meet**, or **Guess**, with a short reason. Guesses start unticked. Tick a correct guess once to accept it; finishing without ticking leaves the speaker unconfirmed. A new attendee can be added to the Almanac at the same time.

Attendee names also help supported transcription providers and the correction pass spell names correctly. This does not name a speaker. Unconfirmed speaker guesses never appear as names in transcript text, summaries, exports or the API. No voice data, voiceprints or biometrics are used for identity. When an attendee’s email matches a primary or extra address in the run’s Almanac, suggestions and spelling use that person’s Almanac name and show **Matched by e-mail**; ambiguous or conflicting matches fall back to names. Attendee addresses stay out of prompts and reviews, and Calendar and Meet are never consulted for mail items.

Repeated speaker confirmations across separate Meet calls can link a Meet account to a person in the same Almanac scope. That link helps Learn suggest the person on future recordings. You still confirm each speaker yourself. See [People](almanac.md#people) for how to unlink an account.

## Reviewing

The review has the same contents inline or in a window. **Review** on the widget and **Review Learn** in the workflow strip open that window explicitly:

![The Learn review](images/learn-review.png)

- **Transcript language**: Learn’s reading is preselected. Keep it, keep the provider’s detected language, or pick another from the language list. **Finish review** confirms the choice for this recording in both private and Organization views. Agreement or uncertainty creates no language item and stores nothing. This check applies to audio recordings; mail keeps its existing language handling.
- **Speakers**: every unanswered label, longest speaking time first, including speakers Learn did not recognise. Each row shows total speaking time and reply count. **Choose a person…** names a speaker without a proposal; **Someone else…** replaces a proposed name. **Unknown** explicitly answers that you do not know. The checkbox stays disabled until there is a person or an unknown answer. Already named labels appear below; change them in the transcript. The proposed recorder starts selected and you can untick it before **Finish review**. Both pickers show the **Likely** group first when there are suggestions, with a short reason for each person, and you can search by name or email. Outside that group, your own Almanac entry comes first when available, marked **You**, followed by other people in surname order.

  **▷** on a speaker chip plays their next turn in order. **Speech samples** offers up to three representative clips, each at most 12 seconds, with a quote while playing. If there is no longer stretch, it offers the longest short replies and says so. **Where the name was heard** plays the evidence turn, at most 15 seconds, with its text. That evidence may be someone else saying the name. Clicking any playback control in the review keeps a collapsed transcript collapsed and never moves the page; an expanded transcript may follow inside its own box.
- **New in the Almanac** shows fewer names so you can focus on entries that help identify people or fix misheard names. Learn proposes a person with a surname or a name with a correction in the review. Mention frequency can qualify up to the three most-mentioned things, each named at least three times. Learn also remembers credible names and proposes an unusual name when it sees it again in a different recording or email in the same private or Organization scope. Re-running the same item does not count as another sighting. Cutting a recording clears the names Learn remembered from it. The next Learn run reads the retained transcript.

  A person named by one word can qualify through a correction. If that name identifies one existing person, Learn uses their existing entry.

  New records start unticked. Correct the name or type before ticking, or choose **It is something known…** to link to a record under another name. A record you leave unticked can return on a later item. Choose **Never propose it** to dismiss it across the scope.
- **Corrections**: misheard names of people, names of new records, and nicknames, with how often and where they were heard. A misheard name of a thing the Almanac already knows is not asked about: Learn corrects it in the transcript right away. See [After the review](#after-the-review).
- **New facts**. Known facts mentioned again are applied automatically and do not appear in the review or its counts. That includes facts about a speaker: once the review names someone the Almanac already knows the fact about, it leaves the review, and finishing links it to the recording; choose another person and it is offered again. A run containing only known facts finishes without opening a review. The summary can still wait for corrections to its transcript or for another open review.

  Learn proposes facts with eight built-in relations: **has the role**, **works for**, **is a member of**, **works on**, **leads**, **is the contact for**, **reports to** and **means**. It can also use relations defined by an Organization curator and available in the current view. When a relation links two records, at least one must be a person, except for definitions using **means**. You can still read and edit facts of every type in the Almanac. They remain available to MCP clients with access.

Tick what is right, then click **Finish review**. **Save and continue later** keeps your ticks without applying anything. Finishing applies your selections and dismisses the other proposals for this item. If you leave a speaker without a name, Learn offers that label again next time. Such rows do not count in selection totals or **Tick all** until you choose a person or **Unknown**. Rows added for speakers Learn did not mention never hold up the review, summary or other automatic processing; a run containing only those rows and known facts finishes automatically. This also applies in the Organization view.

For a quick exit, use **Speakers and summary only** in the band above the sections. It applies your speaker choices and confirms the preselected recorder if you leave it checked and the person is still unassigned to another speaker label. It also uses the selected transcript language. A guess marked **?** needs your confirmation. Other suggestions are skipped without rejection and may return on **Re-learn**.

When **Correction pass** is enabled, quick finish runs the correction pass and the automatic summary can wait up to 20 minutes for it. If the review hold already timed out, the automatic summary can proceed while the pass runs. When the owner uses quick finish and the profile will generate an automatic summary with task detection enabled, quick finish skips that summary’s task review. Mail has **Summary only**, without speakers. When summaries are manual, the band offers **Speakers only** or **Skip Learn** and does not start a summary.

The band disappears after your first change outside Speakers and stays hidden after reloading. Confirming or declining a speaker does not hide it. The inline footer stays visible as you scroll. After quick finish the review disappears; **Undo** in the toast restores it for about eight seconds. Leaving the page commits immediately. This choice applies only to this item.

You do not have to open the review: the proposals also appear in the transcript itself. A proposed correction is highlighted, and a proposed speaker shows as a name with **?**, each with a tick to accept it.

## After the review

![The item Knowledge panel after the review](images/item-knowledge.png)

Finished Learn states leave the detail page. Open the book icon **Knowledge** in the item header to see the result in place of the detail content; **Back** returns. It uses the same panel as folder Knowledge, limited to this item: **Speakers** (recordings only), **People**, **Things**, **Corrections**, **Facts**, and **What the models receive**, with counts. New entries are marked, corrections show their occurrence count, and the latest review's facts distinguish new facts from facts mentioned again. Reviewers can see applied, rejected and skipped proposals in the relevant tabs. The subtitle shows when Learn finished and its applied count when known. **Re-learn** starts another run; **Propose rejected items again** clears the item's rejections first. Running, waiting, failed and stopped states remain on the detail page.

Accepted corrections are kept beside the original text, never in place of it, so they can always be undone. See [Corrected words](transcripts.md#corrected-words).

After a regular or quick finish, if the processing profile has **Correction pass** on, Learn reads the whole transcript once more with the Almanac at hand and fixes other misheard words.

What Learn corrects without asking is underlined in amber. Click the word to undo it. Chatterbox remembers that and does not make the same correction on that recording again, unless you choose **Propose rejected items again**.

When you share a recording or mail whose Learn review you finished for its current content, what you confirmed becomes Organization knowledge without another confirmation. The completed state and available counts appear in the item's **Knowledge** panel. The workflow continues without another Learn review. Curators can use **Re-learn** to review it again, and can merge or delete Organization people and things. If a private Learn run is still open when publication takes place, sharing closes it and its findings stay private.

## Where reviews wait

- The item header's **Knowledge** icon badges suggestions waiting for you. Its panel subtitle offers **Review** to open the existing review.
- The **Needs review** filter above the recording list.
- The badge on **Almanac**, and the **Review** tab there.
- Review lists and badges include only your own items. A curator can open a shared recording and finish Organization-view Learn there, including after a rerun.

## Good to know

- Names are recognized in their inflected forms in the transcript's language, with or without accents: "Dvořákem" finds Dvořák.
- A speaker named only by a first name is marked as such. A shared first name needs distinguishing evidence or an explicitly marked guess.
- Saying a new record is one you already have teaches Chatterbox the misheard form as a nickname, so the next run recognizes it.
- A processing profile can give Learn its own provider and model, for example a stronger one than the summary uses. See [Processing and profiles](processing-and-profiles.md).

Next: [The Organization](organization.md)
