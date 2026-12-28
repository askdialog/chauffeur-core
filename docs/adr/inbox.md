# The Inbox: what waits for the user, in one place

- **Date:** 2026-12-27
- **Status:** single weekly line superseded by [review-proposals-in-the-inbox](review-proposals-in-the-inbox.md)

## Context

An agent's question, a turn that failed, a finished piece of work, the weekly review and a colleague's mention each showed somewhere else: a dot among a hundred sidebar rows, a badge in a folded section, the foot of the sidebar. The user had to go round their workspaces to know what waited for them, and opened each one to answer it. Over 30 days, near one of a user's messages in four only served to unblock an agent, and 61% of the time their next message went to another conversation.

## Decision

Mockups A1, A7 and A9 validated by Justin 2026-12-27: an **Inbox** at the top of the sidebar gathers what waits for the user in every workspace, in three groups: waiting for you, to decide, to look at. An item is answered on the spot, beside the list, and leaves once it is dealt with; the next one takes its place.

## Consequences

- Nothing enters without something to do about it, and the normal state is empty:

  | Group | What enters | How it leaves |
  |---|---|---|
  | Waiting for you | a conversation asking a question or a permission, an agent stopped by an error, an automation that could not start | answered, resumed or seen |
  | To decide | a change an automation proposes ([automations-propose](automations-propose.md)); the weekly review, one item for all its open proposals | answered; each proposal decided |
  | To look at | work finished and not seen, a mention not read | opened, or marked as seen |

- A daily or weekly review's report is never "to look at": Reviews holds it. A question of theirs waits as any other. A fix an agent prepared for a proposal is decided with it.
- **Later** takes an item out until a moment the user chooses ([below](#reminders-2026-12-27)), or until something new happens to it. The daemon keeps what was put off and tells every client, so that the Mac and the phone show the same list. What an item is stays the clients' business (`app/src/lib/inbox.ts`, shared with the phone).
- J and K or the arrows move, ↵ opens, A allows once or marks as seen, D denies, R goes to the answer, L is Later: the keys of the weekly review.
- A key allows nothing the user did not read. A, D and L act only while the list has the keyboard, never behind a menu; A and D answer a permission only when the conversation beside the list shows it, asks for it alone, and has for 400 ms. So every request that comes or is answered is told (`ChatInfo::open_requests`), and not only the first and the last. The conversation reads it too: a background subagent's request outlives the turn it was asked in, and stays open to an answer.
- The conversation beside the list takes the keyboard only when the user goes there. While they are in it, it stays, dealt with or not: what they type next is meant for it. ⌘I goes back to the list.
- The Dock says the Inbox's own number, neither more nor less, or a dot for who wants no number. A count of its own sent the user looking for what the Inbox does not show, a review's report, or kept quiet about what it does. The tray's count comes from the same list.
- A turn that failed leaves its chat idle, so it read as finished everywhere. The daemon now keeps why the last turn failed, or was cut and did not resume (`ChatInfo::last_turn_error`); the Inbox and the banners say it. A failure looked at does not come back with what another conversation of the workspace finishes next (`WorkspaceInfo::seen_at`).
- With no workspace selected, the app shows the Inbox; the very first launch keeps its welcome.
- What an agent wrote reads as plain text in a line, as in a banner (`bannerText.ts`); a command stays as it runs.
- ⌘I shows the Inbox, and goes back to what showed before it. Under 860 px beside the sidebar, the list stays alone: an item opens where it lives, and no key answers a permission.
- Esc goes back a step (asked by Justin 2026-12-27): from the conversation to the list, then from the list to what showed before the Inbox, if anything did. It deals with no item and lets go of none: the one selected is what the keys act on. An Esc that closes something, interrupts the agent, or comes while a message is being written stops there, and so does one typed right after another.

## Reminders (2026-12-27)

Asked by Justin 2026-12-27: as Slack did, put something off for 30 minutes or until tomorrow, and be told then. Later only took an item away until the next morning, and brought it back without a word.

- Later, by its button or L, asks when: in 30 minutes, 1 hour or 3 hours, tomorrow or Monday at nine (once when they are the same day), or a moment of the user's own, within the 31 days the daemon keeps one. Before five it is still the night: the first of the two is that very morning, and says so (`This morning at 9:00 AM`), for someone up at two means the morning after they slept. Each says its exact hour, written as the Mac writes hours: the app asks macOS, for its web view follows the language alone (11:10 PM on a Mac in English set to France). The native field for a date does too, so the moment picked is said in words under it. The keyboard starts on the last one offered that the user took, and first on tomorrow: L then ↵ does what L did.
- At its moment the item is back on top of its group, marked `Reminder`, and the user is told as they were the first time: the banner's words, click and switches on the Mac, the kind of push on the phone. Nothing is told of what was dealt with meanwhile. Something new still brings it back at once, told as any news, and its moment then says nothing.
- **Remind me…**, in the menu of a workspace or of a chat's tab, is for a conversation where nothing waits: it comes to "To look at" at that moment ("You asked to be reminded"). A conversation keeps a single line: when something waits there, that line carries the mark. A reminder to come shows in the same menu, which cancels it.
- One that came leaves when the user opens its conversation, marks it as seen or answers the change it proposes, or when its agent goes back to work, whose end comes to the Inbox by itself. The window coming back in front is no visit. In front of that very conversation, the app says it in a message rather than a banner, and the line stays.
- Of Later and a reminder on the same conversation, the last one asked for holds: it keeps the item away, or brings it back. Two reminders of it, from its workspace and from its tab, each come at their moment, on its one line. An Undo undoes the request it was shown for, and no later one.
- The daemon keeps the time and still only compares keys. It names each request, says when its moment came, late when the Mac slept or when it was stopped itself, and keeps where the user is still to be told: on the computer, and on their phone when one takes notifications at that moment. Whoever tells asks it what is left, and has it kept as told (`inbox.told`). A clock set back, a slow read or a restart, of the daemon, of the app or of the phone's host, repeats none and loses none; only a crash in the instant between saying one and having it kept could.
- Each looks for what is left on its own, by the same rules (`app/src/lib/comeBack.ts`): on a machine that does not answer, what is known to wait is told without its last words; what is not known stays to be told, and holds back no other. The app takes a reminder, then says it: opened twice, it says it once. The phone's host sends it, then has it kept: when the relay is away, or forgot the phone overnight, it is sent later.
- The app tells as it opens what came while it was closed. Banners are the app's: meanwhile only the phone is told in time.
- The host sends nothing of what it reads. The relay says a fixed sentence for each kind of push, and a new kind would need it deployed again: a reminder of a conversation at rest goes as `completed`, whose sentence says that the agent has finished. The relay takes one push a second for a phone, and several things come back at nine: they go one after the other.

## What was put off stays in sight (2026-12-28)

Justin asked on 2026-12-28 to find what he put off as he could in Slack. At the foot of the Mac's Inbox, even when nothing waits, **Later** lists postponed items and upcoming reminders in the order they will return. It starts folded and remembers the choice on this Mac. Reading a conversation there leaves its time alone. The user can change the time, bring an item back or cancel a reminder. Only the group counts these rows. They add nothing to the Inbox, Dock or menu bar counts.
