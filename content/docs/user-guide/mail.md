---
title: Mail
description: Sending mail into your Chatter pile.
---

When your administrator has set it up, mail can join your recordings. Mail sent to your addresses lands in your **Chatter** pile, encrypted, beside your recordings. The filter and sort menu above the list lets you include **Recordings**, **Mail**, or both.

When mail arrives while the dashboard is open, a **New email** notice shows its subject, sender and time. It leaves your selection and folder in place. **Open** opens the message; Back returns. You can close the notice and read the mail later in **Recent**. A newer arrival replaces the notice. Mail colleagues share to the Organization does not trigger it.

Mail needs single sign-on: you get addresses once you sign in with your organization's account. They pause if you have not signed in that way for a long time, and resume at your next sign-in.

## Your addresses

**Settings → Mail** lists them.

- Your **mailbox** (`zorven@…`) puts mail in your pile, unfiled. Its workflow strip starts with **Receive** as **Done** and **Categorize** as **Next**. The inline **Categorize email** card asks for **Folder** and **Profile**, or **Nothing automatic**. No paid AI step runs until you click **Categorize email**.
- Every folder has an address (`zorven+weekly@…`) that files mail straight into it. The mail skips the wait and uses the folder's default mail profile.

Only mail you send yourself, from the account you sign in with, is accepted on these addresses: forward a mail to one, or put it in **To**, **Cc** or **Bcc** when you write. Chatterbox checks the mail's signature, so nobody can send in your name.

## Folder addresses

Open **Folder settings** from the folder name or **⋯** to see its addresses under **Mail to folder**, with a copy button and the time of the last mail. Copy the current address, or give the folder an address of your own: the old one keeps working as a secondary address until you remove it. An address that was ever given out is never given to anyone else. Mail to any of these addresses is filed and can start the profile automatically.

Deleting a folder stops its addresses, and its subfolders', for good. Chatterbox shows when each last received mail before you confirm.

## Organization folders

Organization folders have addresses that start with the organization's name (`acme-weekly@…`). Any colleague may send to them, in **To** or **Cc** (not **Bcc**). The mail stays private at first, with that folder as its intended Organization placement. Its Organization profile runs in the private view. If automatic Learn holds processing, automatic filing waits for the Learn review for up to 72 hours. Mail has no share gate. Filing it by hand into an open Organization folder shares it immediately and closes any unfinished private Learn review. An automatic share also closes a private review that is still open at publication. Only the mail owner can review its task proposals. With **Nothing automatic**, the folder row offers **Share now** instead and the workflow strip waits for you.

You can also share any of your mail by filing it into an Organization folder. Colleagues read a shared mail, its attachments and its formatted version; only you delete it or download the original message.

## Secret addresses

For mail you do not send yourself, create a **secret address** in **Settings → Mail**. It extends your mailbox or a folder address with a random part (`zorven.k3x9…@…`) and files mail the same way, from any sender. A secret address extending the mailbox leaves mail waiting for filing; one extending a folder skips the wait. Anyone who knows it can send to it, so give it a name you recognize, and use **Replace** or **Stop address** if it leaks.

### Gmail filters and automatic forwarding

Automatic forwarding keeps the original sender, so it needs a secret address.

1. Create a secret address and copy it.
2. In Gmail, open **Settings → Forwarding and POP/IMAP → Add a forwarding address** and enter it.
3. Gmail sends a confirmation code to the address. It arrives in your Chatter pile as a mail from Google: open it and enter the code in Gmail.
4. Create a Gmail filter whose action forwards to that address.

## Reading mail

A mail shows who sent it, with **Verified** when the sender's domain signed it, the recipients and the date. Quoted and forwarded messages are folded under their author. The chevron beside **Message** collapses and expands its text. The formatted-view icon (**Show formatted** / **Show text**) switches between plain text and the mail as it was designed, with nothing loaded from the internet. The download and copy icons give every reader the message as Markdown (subject, sender, recipients, date and text, including quoted messages), even while the formatted view is shown. At narrow widths, these two actions are in **Message actions** (⋯). The separate **Download the original message** icon downloads the original `.eml` file and is available only to you, the owner. Attachments download only.

Search in Chatter also finds words in forwarded and quoted messages. When an original is in the searched library, its quoted text can match the original instead of the reply. Search skips signatures and disclaimers.

As processing advances, the Learn review, **Summary**, and **Task review** widgets appear inline in that order. Running steps and reviews remain in place. Finished Learn results move to **Knowledge**, the book icon in the item header. It opens the same knowledge panel as recordings and folders, with mail evidence and no Speakers tab. **Back** returns to the message. The summary uses the same header icons, footer profile pencil and key-point section as a recording summary.

![A mail with its summary and the tasks found in it](images/mail-item.png)

The workflow explains that mail sent by machines (auto-replies, mailing lists, notices) is kept without processing. No AI step runs for it.

## The delivery log

**Settings → Mail → Delivery log** lists what became of mail sent to your addresses in the last 30 days: received, already received, or refused and why. Refused mail is not kept.

Next: [Exports, backups and retention](exports-backups-retention.md)
