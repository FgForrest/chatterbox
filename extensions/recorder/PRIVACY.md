# Chatterbox Meeting Recorder privacy policy

Last updated: 20 December 2026 (version 0.12.0)

This policy describes the **Chatterbox Meeting Recorder browser extension**. It does not replace the privacy policy for a Chatterbox server or another service you choose to use.

## What the extension handles

Setup asks for microphone access and briefly opens then stops a test stream. This test audio is not saved or sent. Before recording, missing access requires a decision: allow the microphone or explicitly record without it. The extension reports microphone permission status after data-use consent to the current setup site or paired server using its existing presence/pairing channel; localhost development pages can also receive this status after consent through the declared direct setup channel. Meeting prompts are enabled by default for Meet, Teams and Zoom web unless your saved choice or server settings override them. A prompt never starts recording without your action and acknowledgement of the participant notice.

- When you choose to record, the extension captures microphone audio and either the selected meeting tab's audio or the system audio from Chrome's screen picker.
- On supporting servers, while recording a browser tab, the camera button or screenshot shortcut captures one image of the visible area of the recorded tab. The extension never records video and requests pixels only when you click that button or press the shortcut. Chrome's `activeTab` permission grants temporary access to that tab. The extension encrypts each image before writing it to the same private file system used for audio and sends it only to your paired Chatterbox server, with its time in the recording. The same browser-internals caveat as for audio applies. The capture keeps previews in memory until Stop. The popup and side panel clear their own preview copies when closed. The meeting pill receives a count and time only. You can delete an image before Stop and briefly undo the deletion. Previously uploaded images are included in the recording only if kept at Stop and accepted by the server. An image you delete after its upload stays on your server until the recording is saved, and the server then deletes it.
- At Stop you can save the recording without the screenshots still waiting to upload. If your server is reachable but the screenshots make no upload progress for two minutes, the recording is saved without the missing ones automatically. Screenshots left on the device after the recording is saved remain encrypted in this browser until discarded. The popup, side panel and Options explain what was left out and let you discard remaining local pictures.
- When meeting detection is enabled, it checks browser tab URLs and audible status to identify supported meeting sites and show a recording prompt. It does not upload browsing history or tab URLs.
- It stores the server address, recording preferences, a random installation identifier, and recording state in browser extension storage. The installation identifier is shared after data-use consent only with the current setup site or paired server, including to retire older recorder keys from this installation; localhost development pages can also use the declared direct setup channel. It is not a device fingerprint or a secret. The recorder API token can create recordings and look up folder names to file them, and read and edit visible agendas on supporting servers, but cannot read recordings. It is encrypted before it is stored in `chrome.storage.local`. A non-exportable Web Crypto key is stored in the extension's IndexedDB. This protects against casual reading of local extension storage, but code running in the extension or someone with a copy of the whole browser profile may still use the token.
- When Chrome refuses to record a tab directly and the extension opens Chrome's picker instead, it keeps the last ten refusals in `chrome.storage.local`: the time, Chrome's error text, whether the recording was started from the popup, side panel, icon or shortcut, how long before the refusal the icon, shortcut or popup was used on that tab, whether the page loaded again or a capture of that tab ended since, and the Chrome and extension versions. To measure those times it keeps per-tab timestamps in extension session storage until the tab closes. Refusals contain no page address, title, room, server or account, are never sent anywhere, and stay until you clear them in Options or remove the extension. Options can copy them for a problem report.
- It encrypts each five-second audio segment before writing it to Chrome's private file system. An upgraded server supplies a public key for your account. Every recording on that pairing is encrypted so only your server can decrypt it, even when it is unreachable. Older servers issue a key when the recording starts. It sends the encrypted segments over HTTPS to your selected server. The server decrypts them for normal storage, transcription, and export. Recovery metadata includes the recording's start and stop times, its selected folder, and the selected agenda’s ID. Its title stays in browser session storage. An opaque identifier from your server keeps buffered audio bound to your account. Encrypted segments use space on this device until the server confirms completion or you explicitly discard them. Discarding an unsent recording may ask your server to cancel its session, without sending audio. The extension never expires waiting recordings. Options shows how much space they use. A browser crash or full disk can still interrupt capture; only the verified prefix may be recoverable. Browser media internals may temporarily store data outside the extension's encrypted buffer.
- While a recording runs, the background worker keeps in extension session storage the time the selected audio source was last louder than speech level, taken from the levels it already computes for the meters. A stop within 15 seconds of that time first asks you to confirm, in the recorder controls or in a small extension window. The time belongs only to the current recording's state, contains no audio and is never sent anywhere.
- When you record through Chrome's source picker and press Chrome's **Stop sharing** within those 15 seconds, the microphone keeps recording into the same encrypted recording. The recorder window, a notification, the popup and the in-meeting pill say that only your microphone is recording, and the recorder window offers to share a source again. If you share nothing within 5 minutes, the recording stops and is saved. The time sharing ended is kept with the recording's state in extension session storage and is never sent anywhere. Without a working microphone, after 15 quiet seconds, or in a direct tab recording, **Stop sharing** ends the recording.
- It does not automatically download a playable local copy. Once the server finishes the recording, you can download one from the authenticated Chatterbox recording page. A file you download remains until you delete it.

## Optional in-meeting banner

Only after you turn on **In-meeting prompt** and grant Chrome's optional site
access, an isolated banner script runs on Google Meet (`meet.google.com`), Zoom
web (`zoom.us`), Microsoft Teams (`teams.microsoft.com`, `teams.live.com`,
`teams.cloud.microsoft`), Webex (`webex.com`) and Whereby (`whereby.com`),
including their subdomains. For these seven origins, Chrome shows the generic
warning **Read and change your data on a number of websites**, rather than a
per-site list. It displays UI only in supported meeting rooms.
It reads no page content, makes no network requests, and sends no page content
anywhere. It communicates only with this extension's
background worker for recording controls and folder selection. While the recording pill is
expanded and the tab that started the recording is visible, the worker sends
its isolated script the overall level and four frequency-band levels for the
microphone and selected audio source of the recording in progress. The pill
shows those levels even if you selected another tab, window or screen. The
script receives no audio samples
and sends no levels to the meeting site or the paired server. Folder searches
use your existing paired server; no recorder key is exposed to the meeting page. Turning the switch off removes access to those meeting sites, unregisters
the script and hides its UI. Without this optional access, the existing system
notification remains available. On agenda tabs the icon toggles the side panel. For a manual recording, the
popup or side panel's record button acknowledges the participant notice.
The notice also shows any assigned shortcut for confirming consent and starting
directly. You are responsible for obtaining any required participant consent.

The meeting page can observe keystrokes typed into the pill's folder search through its capture-phase keyboard listeners.

## Meeting agendas

On servers that advertise agenda support, the extension reads visible meeting titles,
planned times, folder names, discussion points and notes, invitee and author names,
task texts, assignees and task notes from your paired server. This agenda content is
stored only in extension session storage. It caches the next 24 hours of timed agendas in extension session storage for
reminders, and displays an agenda in Chrome's side panel or a small extension window.
The side panel is enabled per tab after you click to open an agenda. Join in Meet from the popup or panel opens the agenda on its new meeting tab; other tabs keep their own panels. Calendar notification Join opens and binds the meeting tab; its agenda opens when you click the toolbar icon.
The reminder and banner switches are independent. Servers without support retain the
existing recording behavior and receive no agenda calls.

To match a supported meeting, the background worker sends only the canonical room
identifier derived from the tab URL and the current time to your paired server.
The identifier includes the platform and its room ID, for example `zoom:01234567890`.
The worker sends it in the match query and may keep it in extension session
storage for room matching and for the current capture. The server may keep the
identifier in the agenda's encrypted Calendar snapshot.
On older servers the worker sends a room code for Meet and uses time for other platforms. Calendar
meeting join links are received only through the scoped Calendar feature described below. No page content or additional audio
is collected. The isolated banner displays server-provided agenda information and sends
only control messages to the worker; the recorder key stays outside the meeting page.
Ticking points, adding notes and checking or unchecking task completion saves those
changes to your server. Task changes affect the actual task under your existing access
rights. A selected agenda’s ID is kept with upload recovery metadata until the recording is completed or discarded; the ID is sent on completion.
Cached agendas and choices are cleared on disconnect or a new pairing. Reminder titles
may be visible in your operating system's notifications; turn reminders off in Options
to prevent them.

## Room agendas and sharing from the panel

On servers advertising canonical room support, a live recording session on any
supported meeting platform can include the validated room identifier. The open
recorder panel sends that identifier and includes an agenda ID only for a choice
made explicitly in that panel or through Join.
Automatically discovered or followed agendas send no agenda ID. Presence is sent on opening, on selection
changes and every minute. The worker derives the identifier from that tab and omits
the full URL. Session and presence records store an HMAC-SHA256 keyed hash of the identifier, using a key
derived from its existing server secret. Presence expires from matching and people
lists within about three minutes after the last update. Closing the panel or leaving the meeting
stops updates; presence may remain visible until it expires. A separate write timestamp preserves
the twenty-second per-user refresh cap; hourly housekeeping removes stale rows.

In self-hosted Organization mode, the agenda's owner can see the names of active members who have
the recorder panel open in the same meeting and cannot see the agenda, only when the agenda
is tied to that meeting’s own Google Calendar event, read through the owner’s
connected Google account. With canonical room support, that event must identify a
single supported room. Legacy lookups use the event's original Meet code.
Only the owner receives that list and can send invitations
from the panel. An active member without access learns only that a restricted agenda exists,
without its title, ID, owner or list of people recording that agenda. An invitation discloses its
agenda title, planned time and sharer's name to its receiver. Accepting uses the chosen
private folder and the same access and filing rules as the web app; declining grants
no access. Invitation and people data stay in panel memory or extension session storage.
With legacy room support, session and presence requests send a room code for Meet.
Calendar matching may send the Meet code on servers with basic agenda support.

## Who is recording this meeting

On a supporting self-hosted Chatterbox server with an Organization, while you
record a supported meeting tab, the extension tells your paired server about
the live capture and its room every 20 seconds. It sends the room identifier
derived from the tab address. The server stores it as a one-way keyed hash.
When another Organization member opens the extension popup or side panel with
that meeting tab active, their extension sends the room identifier to look up
who is recording, including while they record. While the capture is live, this
notice shares only your display name. The extension counts the lookup time
against the shortest lease lifetime reported by the server and caps the cache
at 30 seconds. If updates stop, the lease expires within one minute of the last
update. Captures started through Chrome's source picker do not share room presence.

## Calendar meetings and live collaboration

On supporting servers, the extension receives the title, start/end time, validated Meet join link and connected Google account email for your next own primary-calendar Meet event (organizer or invited, not declined). The link selects that account with `authuser`. This information stays in extension session storage and is cleared when pairing or consent changes. The extension checks Calendar at most every five minutes in the background, and on opening its popup or panel only when the cache is older than one minute. Join opens Meet; it never starts recording. The new tab is bound to its agenda ID, meeting end and validated room code in session storage with the current pairing identity. The binding is removed when that tab leaves the room, closes, the event ends or pairing/consent changes. The optional system notification may expose the meeting title. Its lead time and switch are in Options. A room already open suppresses the notification.

While an agenda panel is open, an authenticated event stream refreshes visible edits. Collaborative text updates and the names of colleagues recording that agenda are exchanged only with your paired server under existing access rights. Text documents live in the panel's memory, not persistent extension storage. Choosing an agenda at recording start or editing it during capture can announce that agenda to other viewers and select it for the recording; Change agenda also offers No agenda. The extension remembers recent folder IDs and notification occurrence IDs locally. No remote code is loaded.

## Where data goes

The extension sends recording audio and session details directly to the **Chatterbox server address you authorize during pairing**, using the recorder API key. It requests recorder settings from the same server. Remote servers must use HTTPS; local development on `localhost` can use HTTP. The extension does not send recordings to a server selected by the extension publisher, and it does not use recordings for advertising, analytics, or sale.

The server operator controls the recording after receipt, including storage, retention, transcription, use of AI or storage providers, access, export, and deletion. If you operate your own server, you are responsible for its configuration and for providing a privacy notice or policy required for that server. If someone else operates it, review that operator's privacy policy before pairing. A self-hosted server may send data to other services according to its operator's configuration; this extension cannot control those transfers.

## Recording other people

You decide when to start a recording and which server receives it. Inform meeting participants and obtain any consent required by applicable law or meeting rules. Clicking **Consent confirmed · Record** acknowledges the reminder; it does not obtain consent from other participants.

## Your choices

You can stop a recording, change the destination server, revoke the recorder key on your server, discard an encrypted browser buffer, and remove the extension. A pending buffer is tied to the server and recorder account that created it; changing servers cannot make that buffer readable elsewhere. Deleting a downloaded file or browser buffer does not delete a copy already received by the server; use that server's controls or contact its operator for server-side deletion. Removing the extension removes its extension storage under normal browser behavior, but downloaded files and server copies remain.

## Policy updates and contact

We will update this policy when the extension's data handling changes and ask for renewed agreement when required. For questions about this extension, contact the publisher from whom you obtained it. For questions about a self-hosted server's handling of recordings, contact that server's operator.
