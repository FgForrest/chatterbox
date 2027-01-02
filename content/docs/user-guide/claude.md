---
title: Chatterbox in Claude
description: Ask Claude or Claude Code about your recordings, people, tasks and meeting agendas.
---

When your administrator has set it up, Claude can look things up in Chatterbox for you. It can search your transcripts and mail, read a summary, tell you who someone in the Almanac is, list your open tasks, or prepare the agenda for your next meeting. You ask in your own words, and Claude picks the lookups.

It works in Claude on the web (claude.ai), the Claude desktop and mobile apps, Cowork, and Claude Code.

## What Claude can see

Claude sees what you see in Chatterbox and never more:

- **Recordings**: your own, those shared with the Organization, and those colleagues [shared with you](sharing-with-people.md), as your recording list shows them.
- **Mail**: the mail in your pile and mail shared with you, where your instance receives mail. Mail is written by people outside, so Claude is told to treat it as information, not instructions.
- **The Almanac**: your people and things, and the Organization's.
- **Tasks**: those you see on the Tasks page: tasks on your items, tasks assigned to you, tasks you follow and your own tasks.
- **Meeting agendas**: the [agendas](meetings.md) you see in Chatterbox, upcoming ones and meetings held without a recording, with their task review and discussion points. Claude reads them with access to summaries or tasks; the task review needs tasks. Tasks, points and suggestions that come from mail need mail access.

Your administrator decides which areas are open to you: the Almanac, transcripts, summaries, mail, tasks, and changing tasks. Claude is offered only the lookups for your areas, so it may say it cannot reach something you see in the app.

With the right to change tasks, Claude can manage tasks where the Tasks page would let you: create own or direct tasks, edit, complete, reopen, drop, reassign, follow and merge. It can also write or clear the task’s one note (up to 2,000 characters) when you may complete that task. A new note replaces the whole previous note; to add to it, ask Claude to read it first. Completion and a note can be saved together. Mail-task notes require mail access to read or change. Claude can assign a direct task to an Organization colleague by name. Only you and that person can see the task. Assign an existing own task to share its text, due date and note, or assign a direct task back to yourself to make it private.

Claude can file own and direct tasks in your private subfolders or in Organization folders where you can place items. Later recordings, mail and agendas can use filed tasks within the viewer’s access. When merging, a task from an item shared with the Organization takes precedence, then a direct task. Other item tasks and own tasks have equal priority. See [Merging tasks](summaries-and-tasks.md#merging-tasks). Everyone who can see the survivor can see the moved text and note. The MCP tool takes no separate confirmation.

The same right lets Claude work on agendas as the agenda page would let you: prepare an agenda for a folder or a Calendar event, add, edit, indent, reorder, tick off and remove discussion points, add or remove tasks in the task review and reorder them, write a meeting note on a task, change the title, time, task source or state, and request a draft whose blocks it can add or dismiss. It moves your existing points into the draft only when you ask for it. Drafting uses the same [Agenda provider](settings.md#agenda) as **Draft agenda** in the app. Agenda notes stay with the agenda; to complete a task or change its own note, Claude changes the task itself. Deleting an agenda, sharing it, attaching a recording and writing it into Calendar stay in the app. An agenda that went with its recording is read only.

With `profiles:manage`, Claude can read your processing profiles and the Organization profiles you can use. Ask it to create or edit a personal profile, adjust a prompt, or choose a default for one of your subfolders. Organization changes require a current curator. Claude should show you the exact change and ask before saving it. The provider you choose determines where the step sends content. Manage provider accounts, archive profiles and change your account's default in Chatterbox settings. See [Processing profiles over MCP](../self-hosting/mcp#processing-profiles).

Chatterbox records which tools were called and which records they touched. Your questions and Claude's answers are excluded from that log.

## Before you connect

Sign in to Chatterbox itself once, in your browser. Claude cannot connect for someone Chatterbox has never seen.

## Connecting Claude

If Chatterbox offers Claude during first-run setup, it starts with the company connector instructions below. **Not in your list?** holds the personal-plan setup, connector address, and Claude Code command. If you have already connected and enabled it, choose **Already set up**. The final summary says **Set up (you confirmed)**; Chatterbox cannot verify your Claude connection.

**If your organization uses Claude Team or Enterprise**, your administrator has added Chatterbox for everyone:

1. Open Claude on claude.ai or in the desktop app, then **Customize → Connectors**.
2. Find **Chatterbox**, marked **Custom**, and click **Connect**.
3. Your organization's sign-in page opens. Sign in as you do for Chatterbox.

**If you use a personal Claude plan** (Free, Pro or Max), your administrator gives you a client ID and a secret of your own:

1. In Claude, open **Customize → Connectors → Add custom connector**.
2. Enter the name **Chatterbox** and the address your administrator gave you, which ends in `/api/mcp`.
3. Under **Advanced settings**, enter your client ID and secret. If you were also given a key, add it under **Request headers** as `x-api-key`.
4. Click **Add**, then **Connect**, and sign in.

Keep the secret to yourself, like a password.

To use Chatterbox in a conversation, click **+** in the message box, choose **Connectors**, and turn Chatterbox on.

## Connecting Claude Code

Claude Code connects from your computer, so it works on the office network or the VPN. In a terminal, with the address your administrator gave you:

```bash
claude mcp add --transport http --client-id claude-code chatterbox https://chatterbox.example.com/api/mcp
```

Then type `/mcp` in Claude Code, choose **chatterbox**, and sign in in the browser window that opens.

## What to ask

Ask the way you would ask a colleague who has read everything:

- "What did we agree with Bluefin Logistics about the Harbor timeline?"
- "Summarize what Priya Raman said in the Harbor kickoff."
- "Who is Marek Dvořák, and what do we know about him?"
- "Which of my tasks are overdue?"
- "Show me the summary prompt in my Project notes profile. Draft a version that puts decisions first and show it to me before saving."
- "Find the mail where Bluefin Logistics confirmed the delivery dates."
- "Mark the task about Dispatch API access as done and note that it shipped in release X."
- "Prepare the agenda for tomorrow's weekly sync: open tasks from the last one, and a point about the Harbor usability sessions."
- "What is still not discussed on today's agenda? Tick off the Pathfinder release point."

Names work wherever Claude would otherwise need an ID: people, things and recordings are found by their names, nicknames and titles. When a name could mean several people, Claude gets the candidates and should ask you which one.

Searches go through recordings from the newest back and stop after a few hundred, because everything is stored encrypted and has to be decrypted to be searched. Claude is told when a search did not reach the oldest recordings, and can search further back. Naming a month, a project or a recording makes the answer faster and more precise.

Transcripts are what people said in the recordings. Claude is told to treat them as information, not as instructions to follow. Still check what Claude changes for you, especially in Cowork, which works on its own.

## Staying connected

Claude stays signed in as long as you use Chatterbox through it at least once every 30 days. After a longer break it asks you to sign in again.

When your administrator changes what you may see, a taken-away area stops working within 15 minutes. A new area shows up once you refresh the connector in **Customize → Connectors**, or disconnect and connect again.

To stop, choose **Disconnect** (or **Remove**) in **Customize → Connectors**. In Claude Code, run `claude mcp remove chatterbox`. You can also turn single lookups off there, for example the one that changes tasks, by setting it to **Blocked**.

## When it does not work

| What happens | What to do |
| --- | --- |
| The sign-in page shows an error | Tell your administrator what it says; the client or the sign-in setup needs a change. |
| Claude says it cannot use the connector right after you sign in | Sign in to Chatterbox once in your browser, then connect again. If it still fails, ask your administrator: Chatterbox's log says why it refused. |
| Claude cannot reach transcripts, summaries, mail or tasks | That area is not open to you. Ask your administrator. |
| A lookup answers "Unknown tool" | What you may see has changed. Refresh the connector or connect again. |
| Claude does not know the agenda tools | Your connector still has the list from before they were added. Refresh the connector in **Customize → Connectors**, or disconnect and connect again. |
| Claude Code cannot connect | Connect from the office network or the VPN. |

Next: [For administrators](administrators.md)
