---
title: Transcripts
description: Speakers, topics, playing a sentence, corrected words, copying and downloading.
---

## Getting a transcript

A recording without a transcript offers two buttons:

- **Transcribe** sends the audio to your account's transcription provider (Settings → Transcription). It also works while the recording is still waiting to be filed.
- **Transcribe in browser** runs Whisper inside your browser. It is free and nothing leaves your computer, but it is slower.

**Re-transcribe** on a recording that has a transcript asks for confirmation, then runs it again with your current provider. This is a paid provider call. It replaces the transcript and refreshes generated results according to the processing profile. A hand-edited summary is kept, and an existing title is not replaced automatically. See [Summary edits](summaries-and-tasks.md#edit-a-summary). Speaker names you gave are carried over to the new transcript as suggestions, to confirm with one click.

A recording is transcribed automatically only after it is filed and its [processing profile](processing-and-profiles.md) has **Run automatically** on for transcription. The profile can choose a different provider and language from the account defaults used by **Transcribe**.

### Which provider to choose

Any service that speaks the OpenAI API works, and three more are built in. What you choose decides what you get:

| Provider | Speakers told apart | Timings | Notes |
| --- | --- | --- | --- |
| ElevenLabs Scribe (**speaker labels**) | Yes | Yes | Hears the names in your Almanac. |
| Speechmatics (**speaker labels**) | Yes | Yes | Hears the names in your Almanac. `melia-1` handles several languages in one recording. |
| OpenAI `gpt-4o-transcribe-diarize` | Yes | Yes | |
| OpenAI `whisper-1`, Groq, local Whisper | No | Yes | Long talks are split into paragraphs. |
| OpenAI `gpt-4o-transcribe`, Google Gemini | Depends | No | |

**Timings matter.** Topics, Learn, playing a sentence and following along all need to know when each line was said. A transcript without timings is shown as plain text.

**Names from the Almanac.** ElevenLabs Scribe v3, v2, v2 Medical, and Speechmatics are sent up to 500 names from your [Almanac](almanac.md) with each recording: your own first, then meeting attendees from Calendar and Meet when connected, then people and things mentioned recently. They spell those names right much more often. The names are sent for every recording, including people who are not in it.

**Recorder transcripts.** If your recorder's service made its own transcript and summary, Chatterbox can import them (Settings → Transcription → **Import Plaud transcripts and summaries**). A recording with both shows a switch between **Plaud** and **Custom**. With **Prefer Plaud with speaker labels** in the recording profile, a newly filed private recording with a timed Plaud transcript but no speaker labels goes through your provider when automatic transcription is enabled.

## Reading a transcript

![A transcript with speakers, topics and Learn's proposals](images/transcript-speakers.png)

A transcript with speakers reads as a conversation, one coloured block per turn, with the speaker's name and the time it started. The chevron to the left of **Transcription** collapses or expands the card. On the right, the circular arrow **Re-transcribe** asks for confirmation; download and copy follow it. Hover or focus an icon to see its label. The footer shows which provider and model made it, its language and its length.

### Recording language

The footer shows the language in effect: for example **Czech (detected)** until you confirm it, then **Czech**. The pencil beside it opens the language list. Choosing a language saves it; Escape or closing the list leaves it unchanged. The owner, or a curator in the Organization view, can change it. Read-only viewers see only the text. The choice belongs to the recording and survives re-transcription. Choose **Automatic** to clear the confirmation.

An explicit output language in the profile or account settings takes precedence. Otherwise, the confirmed language guides summaries, titles and topics, and supplies language context for Learn, corrections and spelling. Without a confirmation, automatic output follows the transcript’s predominant language.

Changing the language does not rerun anything. If existing output differs, the control offers **Re-summarize** using the existing summary action. When provider detection differs from your confirmation, a button such as **Re-transcribe in Czech** asks for the usual replacement confirmation and applies that language to this run. Ordinary transcription keeps its existing profile or account language choice. Exports and backups preserve the confirmed language separately from provider detection.

### Naming speakers

The chips above the transcript are the speakers.

- Click the name on a chip such as **Speaker 2** and choose who it is from your [Almanac](almanac.md), create a new person, or mark the speaker **Unknown**.
- Search the speaker picker by name or email. When available, your own Almanac entry appears first outside any **Likely** group and is marked **You**. Other people are sorted by surname.
- A dashed chip ending in **?**, such as **Priya Raman?**, is a suggestion. Click **✓** to confirm it or **×** to reject it; a rejected name is never suggested for that speaker again. **▶** plays the moment the suggestion is based on, or the speaker’s next turn if there is no evidence clip.
- Every chip has a coloured **▶**, including an unanswered one. Click it to hear that speaker’s next turn. Right-click remains a shortcut. Click a confirmed name to choose another person or **Open in Almanac**, or **×** to unlink it. An unknown speaker’s name opens the same picker.

Names you give appear everywhere the transcript does: in the summary, in exports, in copied Markdown and in the API.

When you name a colleague whose person record carries their primary email, their AI client can list this recording's title, start and duration for reporting time, even without access to the recording, only if it started at or after their first single sign-on. Adding the email later also lists recordings where the person is already named, but never those from before their first sign-in.

Speaker suggestions show their source and, for a guess, the model's reason in the tooltip. Calendar and Meet are used on automatic and manual runs. Confirm a **?** suggestion with one click; leaving it unticked never names the speaker. Identity uses invitations, attendance and transcript clues, never voice data.

### Topics

![The topics menu](images/topics-menu.png)

**Topics** splits a long transcript into chapters with titles. Click **Detect topics** to make them, then click the chapter bar pinned above the text. It shows the current topic’s number, the total and its title as you scroll or follow playback. Pick a topic to scroll the transcript to its heading just below the pinned bar and move the player to the topic's start. A processing profile with **Run automatically** on for topics detects them after each new transcript. **Re-detect topics** stays in the list when you can run it. The bar remains available when the transcript is collapsed; choosing a topic expands it. While Learn needs a review, the bar says **Topics follow the Learn review**.

### Long talks

![A lecture read in paragraphs](images/transcript-lecture.png)

A lecture or a long monologue is split into paragraphs of about half a minute, at the end of a sentence, and wherever a new topic starts. Each paragraph shows when it begins.

### Meeting screenshots

When a recording contains screenshots, they appear at the matching points in
the timed transcript. Recordings with untimed or missing text show a separate
screenshot strip. Select a thumbnail or the screenshot count to open the
gallery. Use the arrow keys to browse, **Download** to save an original, and
**Play from here** to start playback at that time when audio is available.

Readers can view and download screenshots in a recording they can access.
Only the recording owner can delete a screenshot. After choosing **Delete
screenshot**, you have five seconds to undo the deletion.

In a recording’s summary, `![Diagram](#screenshot-3)` shows screenshot 3
when it is still attached. A Markdown download links to the image in
Chatterbox, so opening it needs access to the recording. A
[folder export](exports-backups-retention.md#folder-exports) keeps the image
itself next to the summary. The description stays readable if the screenshot
is removed.

If the summary's provider has [**The model reads images**](settings.md#ai-providers)
turned on, the model gets the screenshots and can add up to five of them to the
summary this way. Other models only learn when a screenshot was taken and never add
one. Anyone who can read the summary can see the screenshots in it.

## Playing from the transcript

![A highlighted sentence with its play button](images/sentence-playback.png)

- **Click a sentence** to play the recording from it. Click again to pause.
- **Click a timestamp** to move the player there without playing.
- **While it plays,** the sentence being spoken is highlighted and the transcript scrolls along. If you scroll the transcript yourself, playback moves to the sentence you are reading.

## Cutting the start and end

Only the owner can cut a recording. Open the scissors beside Re-transcribe in the transcript to open the cut panel. Type a start or end time, which snaps to the nearest sentence start, or hover or focus a paragraph gap and choose **Start here** or **End here**.

Faded, struck-through turns and shaded ends of the scrubber show what will be deleted. Reset an edge with **×**, or choose **Cancel** to leave everything unchanged. **Cut…** opens the deletion confirmation. A shared recording stays in its Organization folders. Colleagues see the cut version, and its summary in the Organization is generated again. An intended share waits until the cut finishes and the regenerated summary is ready. If cutting is refused or fails, the bar keeps your chosen range and shows the reason.

The cut is permanent: it deletes audio and transcript turns, and the remaining recording starts at 0:00. Screenshots outside the kept interval are deleted. The remaining screenshots move with the audio timeline and keep their original numbers. If retention already removed the audio, the cut still applies to transcripts and screenshots. Summaries, generated titles, topics, task proposals and Learn results are refreshed through the processing profile, without another transcription. Accepted tasks, confirmed Almanac knowledge, summary remarks, manually set titles and corrections on retained turns stay. Cutting is unavailable during transcription, while another cut is running, or when any transcript lacks turn times.

The original remains in Plaud and in exports and backups made earlier. Chatterbox never imports the original audio, transcript or summary from Plaud again after a cut, including through Restore audio.

### AI trim proposal

Before Learn, an enabled audio profile reads the whole transcript and may offer **Trim off-topic talk?**. Amber marks show proposed removals while ordinary cut mode is closed; the text is still present and playable. Uncheck an edge to keep it. **Cut selected…** opens the same destructive confirmation with the reviewed transcript revisions. **Adjust in transcript** opens the panel with those edges; **Do not trim** continues uncut. Cancelling the panel leaves the original four-hour decision deadline in effect. A changed transcript invalidates the proposal. A completed manual or proposed cut settles trim on the retained input and does not propose another trim of that slice.

## Corrected words

When Learn has corrected a misheard name, the transcript reads corrected. Corrected words have a dotted underline.

| Corrected | Original |
| --- | --- |
| ![Corrected transcript](images/transcript-corrected.png) | ![Original transcript](images/transcript-original.png) |

- Turn on **Original text** at the end of the chapter bar to read what the provider heard; turn it off to return to the corrected text. The switch appears only when Learn has corrections, even if there are no topics. On a narrow card its label is **Original**, and the header keeps download and copy as direct icon buttons.
- Click a corrected word to undo that one correction. An automatic correction (underlined in amber) you undo is not made again on that recording.
- Summaries, topics, search, exports and the API all use the corrected text.

See [Learn](learn.md) for where corrections come from.

## Copying and downloading

The two icons in the transcript header copy it to the clipboard or download it as a Markdown file, with speaker names and corrections applied. The summary has the same two icons.

Next: [Summaries and tasks](summaries-and-tasks.md)
