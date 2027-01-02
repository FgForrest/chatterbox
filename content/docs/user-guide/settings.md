---
title: Settings
description: Processing profiles, AI providers and prices, account defaults, and display.
---

Open **≡ → Settings** from Chatter, Almanac or Tasks, or press `,`. The sections are grouped on the left.

**Help** at the top of Settings opens this guide at the section you have open.

![Help for the Summary section](images/help-drawer-settings.png)

## Profiles

**Settings → Profiles** is where you choose how recordings and mail are transcribed, learned from, titled, summarized, and turned into tasks. Profiles replace the old per-account automation switches and the template picker beside **Summarize**.

Use **New profile for recordings** or **New profile for mail**, or duplicate an existing profile. Use **Run automatically** on the steps you want to run when processing an item. The editor also holds provider, model, language, instructions, output format, and multi-pass choices. Recording profiles have an **Agenda** step in **Advanced** for drafting on request. At the top, set separate defaults for recordings and mail. You can follow the Organization default, select a specific Organization profile, or select one of your profiles. Delete personal profiles you no longer need; profiles referenced by processing history move to **Archived** and can be restored.

If the Organization is enabled, new members follow its defaults and start without personal profiles. Members can use Organization profiles for private items and duplicate them into personal ones. Curators can edit the shared versions. See [Processing and profiles](processing-and-profiles.md).

## AI providers

![AI providers](images/settings-providers.png)

**Settings → Providers** separates **Your providers** from **Organization providers**. Use the **Add provider** button in the card where the key belongs, choose the service, paste its API key, and pick a model. Chatterbox comes with presets for OpenAI, Groq, Together AI, OpenRouter, Google Gemini, ElevenLabs, Speechmatics, LM Studio and Ollama, and **Custom** takes any service with an OpenAI-compatible address. Keys are stored encrypted and never shown again.

![Editing a provider](images/settings-provider-edit.png)

- **Price.** Chatterbox knows the published prices of common models. For any other model, or if you pay a different price, enter it here. The [AI spend](recordings.md#what-the-ai-cost) of new requests uses it; costs already recorded keep their price.
- **The model reads images** lets summaries send the provider the [meeting screenshots](transcripts.md#meeting-screenshots), so the model can use them and put the important ones in the summary. It is off by default. Turn it on only for a model that accepts images. For Claude Code and Codex, your administrator must first rebuild an older bridge. See [What gets sent to the provider](../guides/ai-providers#what-gets-sent-to-the-provider).
- **Duplicate** makes a second personal or Organization provider from the same key, for example a stronger model for Learn. The key is reused without being shown.
- **Disable** keeps the key saved but removes the provider from new selections. A profile or account role that explicitly points to it stops with an error until you enable it or choose another provider.
- **Claude Code** and **Codex** run on a Claude or ChatGPT subscription instead of an API key, through a bridge your administrator sets up. See [For administrators](administrators.md#claude-code-and-codex-subscriptions).

Some providers only transcribe (ElevenLabs, Speechmatics). Summary steps then need a second provider.

Members inspect **Organization providers** as **Read-only** and may choose any enabled one as an account default. People with `access.manage` can add, duplicate, edit, disable, enable, and delete them, choose Organization defaults, and see usage per member in the same card. An Organization default applies to every member, including private items, until that member chooses a provider for the same role. See [Organization providers](organization.md#organization-providers).

If a provider you chose is disabled or deleted, the selector keeps that choice visible as unavailable. Processing for that role stops until you choose another provider. Before an Organization provider is disabled or deleted, the confirmation shows how many members selected it as their own default.

Without an explicit choice, members can use the Organization’s oldest enabled suitable provider even when no Organization default is set. Disabled providers are skipped for automatic selection. Managers see a notice for missing transcription and summary defaults with an action to make the fallback the default. Members see which fallback they use. The Organization pays for its providers, including private processing.

## Transcription

**Transcription** now holds account defaults for **Transcribe**, generated titles when a profile does not pin a provider, and imported recorder content. It includes:

- the default transcription and title providers,
- **Import Plaud transcripts and summaries** and **Sync titles to Plaud**,
- **Primary transcript** when both Plaud and your provider have made one,
- **Default transcription language**, used when you transcribe now.

Without a profile pin, transcription uses your transcription choice, the Organization transcription default, then its oldest enabled provider that can transcribe. Claude Code and Codex bridge providers cannot transcribe.

Automatic transcription, title generation, and their profile-specific providers are set under **Profiles**. Without a profile pin, titles use your title choice, your summary choice, the Organization title default, the Organization summary default, then your first enabled chat provider, then the Organization’s oldest enabled chat provider. Title templates you created or edited before profiles remain under **Templates from before profiles** and can be copied into a profile.

## Trim proposal provider

The **Trim proposal** role in **Transcription** chooses a provider card's Default Model. Resolution is: the Trim profile pin; your trim default; the Title profile pin and your title default; the Summary profile pin and your summary default; Organization trim, title and summary defaults; your oldest suitable enabled chat card; the Organization's oldest suitable enabled chat card. Title and Summary providers remain eligible even when their automatic steps are off. An explicit unavailable choice skips trim instead of trying another provider. Local OpenAI-compatible providers work without any cloud fallback. The call appears separately as **Trim proposal** in spending.

## Topics

This section keeps the account-level topics provider default. A profile that
does not pin a topics provider uses your topics choice, your summary choice,
the Organization topics default, the Organization summary default, then your
first enabled chat provider, then the Organization’s oldest enabled chat provider. Automatic topic detection is set under
**Profiles**. Topic templates you created or edited before profiles remain
read-only under **Templates from before profiles**; use **Copy into a profile**
to keep editing one.

## Agenda

**Agenda provider** sets the default for **Draft agenda**. A provider pinned in the recording profile's **Agenda** step takes precedence, followed by your Agenda choice, the Organization's Agenda default, and the provider the profile uses for summaries. In **Agenda** under **Advanced** in the recording profile, edit the English or Czech editorial prompt or enter a full prompt that replaces both. The app always adds its answer format and source rules. See [Meetings and agendas](meetings.md#draft-an-agenda).

## Learning

This section keeps the account-level Learn provider default. A profile that
does not pin a Learn provider uses your Learn choice, your summary choice, the
Organization Learn default, the Organization summary default, then your first
enabled chat provider, then the Organization’s oldest enabled chat provider. Automatic Learn and transcript
correction are set under **Profiles**.

## Summary

This section keeps the account-level summary provider and multi-pass defaults.
A profile without a pinned summary provider uses your summary choice, the
Organization summary default, then your first enabled chat provider, then the Organization’s oldest enabled chat provider. Automatic titles and
summaries, output language and format, and profile-specific multi-pass behavior
are set under **Profiles**. Summary templates you created or edited before
profiles remain read-only under **Templates from before profiles**; use **Copy
into a profile** to keep editing one.

## Display

![Display settings](images/settings-display.png)

**Language** (English or Čeština), how dates are shown, the order of the recording list, how many recordings a page shows, and the theme.

**Time zone** uses **Automatic (from your browser)** until you select an IANA zone from the searchable list. People with `access.manage` can set **Organization time zone** here too. Page times use your explicit choice, then your browser's zone, then the Organization default, then UTC. Work without a browser uses your choice, the Organization default, then UTC. Agenda Markdown and Calendar exports use the exporting person's resolved zone.

## The other sections

- **Plaud Account**: connect, reconnect or disconnect your recorder account.
- **Sync**: automatic sync and how often it runs.
- **Playback**: default speed and volume, playing the next recording automatically, waveform or progress bar.
- **Notifications**: browser, email and Bark notifications for new recordings.
- **Storage**: space used, and [Auto-delete old data](exports-backups-retention.md#deleting-old-data-automatically).
- **Export/Backup**: [exports and backups](exports-backups-retention.md#backups).
- **Mail** (where your instance receives mail): your addresses, secret addresses and the delivery log. See [Mail](mail.md).
- **Meeting Recorder**: install the browser extension from the Chrome Web Store and connect it, or generate a recorder key for manual pairing. See [Meeting Recorder](../guides/meeting-recorder.mdx).
- **API Keys** and **Webhooks**: connect Chatterbox to other tools.
- **Google Account**: connect the Google account used for [Google Drive exports](exports-backups-retention.md#to-google-drive) and for Calendar and Meet.
- **Access** (people who manage access, with access from the identity provider): who may use Chatterbox, curate the Organization or manage access. See [For administrators](administrators.md#access-from-the-identity-provider).

Calendar and Meet access is optional and read-only. When connected, every manual and automatic audio Learn run uses the owner's meeting attendees for **?** speaker suggestions, and supported transcription providers and the correction pass use their names for spelling. Confirm suggestions yourself; unticked guesses stay unconfirmed. The review shows invitations, Meet attendance, transcript evidence or a guess with its reason. No attendee emails or voice data are used.

An **agenda** is the item you prepare in Chatterbox for an **event** or meeting. **Prepare an agenda**, **Agenda settings** and **Delete agenda** act on that item. Deleting an agenda removes its points and notes; the Google Calendar event and any agenda already exported into it stay as they are. Task changes made during the meeting remain. Writing an agenda into Calendar is a separate organizer action with explicit write consent.

An agenda can be filed in several folders with **Add to folder**, moved, or removed from a folder with the **×** on its chip, like a recording. Preparation combines activity from all its folders. Removing the last placement keeps the agenda in your library. An agenda already absorbed into a recording is read-only.

Next: [Chatterbox in Claude](claude.md)
