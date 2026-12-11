---
title: Sharing with people
description: Invite a colleague to read a private recording or email without publishing it to the Organization.
---

On a self-hosted instance showing the Organization, you can share a private recording or email with individual colleagues. This is unavailable on hosted instances and installations without the Organization scope. The organization account cannot receive invitations.

## Invite a colleague

Open your item and choose **Share**, or **Share…** from its row menu. Search by name or email and choose **Add**. The list sorts by surname. The dialog lists each recipient as **Waiting for acceptance**, **Accepted**, **Declined** or **Removed**. Everyone must accept their invitation. Waiting invitations do not expire.

You can cancel a waiting invitation, remove an accepted receiver, or invite again after a decline or removal. The plum names on the **Visible to** line under the item's folder chips open this list. Sharing keeps the item private to you and its accepted receivers; curators and other Organization members gain no access.

The link button explains who can open a private link before copying it. A waiting recipient must first accept. If you later share the item into the Organization, person shares and recipients' filing stay in place. The Organization library then uses your usual member or curator permissions; the received copy and your filing remain in your private tree. After withdrawal from the Organization, receiver permissions apply again. Open the names on the **Visible to** line or **Manage sharing** to review existing shares, including declined and removed invitations.

## Accept and file

New invitations appear in a corner notice and under **Invitations** at the top of the folder tree. Email is sent only if you enabled email notifications in Settings. Before acceptance, the invitation shows the title and owner, without access to its content.

Choose **Accept…**, then pick or create a private folder and click **Accept**. If you already have access through a shared folder, **Accept** keeps the item there and **File elsewhere too…** adds a private placement. Accepted items appear there and in **Recent**, marked **Shared by** the owner. The folder chip changes your filing only; it does not change the owner's folders or processing profile. The owner's folder names remain hidden.

You can read the item, play audio and download audio, transcripts and summaries. The owner's confirmed speaker names appear as text without Almanac links. Renaming, erasing, processing, speaker changes, Learn and further sharing remain the owner's actions. An assigned task whose person's primary email matches your login email appears in **Tasks → Mine** and can be closed or reopened. Other tasks are read-only.

Choose **Remove and end sharing** from the row menu to give up access. Removing the item keeps the owner's original. The owner may invite you again.

## AI clients and backups

Your [MCP tools](../self-hosting/mcp) can read accepted items with the same content permissions, and close or reopen your assigned tasks. Person sharing publishes no Almanac knowledge and never feeds your Learn runs.

Received items stay out of your backups and folder exports. The owner's archive includes `sharing/people.json`, containing their direct share list without your filing. Share metadata can be restored after importing the owner's content by posting that list and the old-to-new item ID map to `/api/shares/restore`. Existing target accounts are matched by email; active shares become pending invitations. The result reports missing receivers, missing items, inactive entries and existing shares skipped. Items already visible to the Organization and inactive accounts are also skipped. A general archive importer is not available yet.

## Share a folder

Choose **Share folder…** from a private folder's menu, or open **Folder settings** and use its sharing section. Invite colleagues and manage waiting, accepted, declined and removed invitations as for individual items. A folder shared by you carries a plum outgoing-folder arrow.

A folder shared with people has no subfolders: move any subfolders elsewhere before inviting people, and while any invitation is waiting or accepted you cannot create or move subfolders into it. Existing subfolders stay in place and are marked **not shared**; they do not inherit access.

Sharing is live and covers only recordings and emails directly in the folder. Subfolders never inherit access. Adding an item shares it with accepted recipients immediately; removing or moving it out stops that access. An item shared both individually and through a folder appears once in Recent, lists, search and MCP.

To accept a folder invitation, choose **Accept…**. **Attach shared folder** asks for **Name in your tree**, prefilled with the owner's folder name, and **Place in**, limited to your private tree with its root allowed. Click **Attach** to confirm. The incoming-folder arrow and tooltip identify the owner and original name. Renaming the original does not change your chosen name; no other owner folder names become visible.

The attachment has no subfolders. Its menu offers **Rename for me**, **Move**, the owner's name and **Remove and end sharing**, with confirmation. You can file your own recordings and mail into the attached folder. Its owner and everyone who accepted the folder can read them. The attachment stays in your private tree. You can select it through the tree, folder search, recently used navigation and the command palette.

Moving the original within its owner's private tree keeps sharing. Deleting it ends the invitations and removes receiver attachments. Private folders cannot move or be filed into the Organization. An owner can remove a person share at any time. The plum outgoing marker on an item shows that it has a direct invitation or is directly in a shared folder; subfolder items do not inherit that marker or access.

The owner's backup also carries `sharing/folders.json`. Receiver backups carry neither the received items nor attachment rows. After importing the owner's folders, post the folder share list and old-to-new folder ID map to `/api/folder-shares/restore`. Existing recipients receive pending invitations and choose their attachment again; missing or inactive accounts and unavailable folders are reported as skipped.
