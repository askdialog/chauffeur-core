# The Inbox: what waits for the user, in one place

- **Date:** 2026-12-27
- **Status:** accepted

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
- **Later** takes an item out until nine the next morning, or until something new happens to it. The daemon keeps what was put off and tells every client, so that the Mac and the phone show the same list. What an item is stays the clients' business (`app/src/lib/inbox.ts`, shared with the phone).
- J and K or the arrows move, ↵ opens, A allows once or marks as seen, D denies, R goes to the answer, L is Later: the keys of the weekly review.
- A key allows nothing the user did not read. A, D and L act only while the list has the keyboard, never behind a menu; A and D answer a permission only when the conversation beside the list shows it, asks for it alone, and has for 400 ms. So every request that comes or is answered is told (`ChatInfo::open_requests`), and not only the first and the last. The conversation reads it too: a background subagent's request outlives the turn it was asked in, and stays open to an answer.
- The conversation beside the list takes the keyboard only when the user goes there. While they are in it, it stays, dealt with or not: what they type next is meant for it. ⌘I goes back to the list.
- The Dock's number, its dot and the tray's count come from the same list. A review's report no longer lights the Dock ([mac-notifications](mac-notifications.md) stands otherwise: a conversation counts once, a question counts until answered).
- A turn that failed leaves its chat idle, so it read as finished everywhere. The daemon now keeps why the last turn failed, or was cut and did not resume (`ChatInfo::last_turn_error`); the Inbox and the banners say it. A failure looked at does not come back with what another conversation of the workspace finishes next (`WorkspaceInfo::seen_at`).
- ⌘I shows the Inbox, and goes back. Under 860 px beside the sidebar, the list stays alone: an item opens where it lives, and no key answers a permission.
