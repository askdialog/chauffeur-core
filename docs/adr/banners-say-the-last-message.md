# A Mac banner says the last message, and Chauffeur says when macOS blocks it

- **Date:** 2026-12-23
- **Status:** accepted

## Context

A banner read "Claude finished: <chat title>" under the workspace's folder name. A chat's title is
the start of the user's first message, so every turn of a chat gave the same text. And macOS decides
whether banners show: with Chauffeur's switches on and macOS's off, nothing appeared and nothing said why.

## Decision

Asked by Justin 2026-12-23: a banner describes the last message, not the first; and Chauffeur tells
the user that its notifications must be allowed in macOS, rather than leaving them to find out.

## Consequences

- The banner has the workspace's name as its title, what happened as its subtitle ("Claude
  finished"), and as its text the start of the agent's last message in plain text, or what it waits
  for: the question, the confirmation, the login, the command to approve. The command itself, not
  the agent's sentence about it. A failure keeps the chat's title, as does a chat the daemon cannot
  read at that moment.
- The text comes from the daemon when the banner is sent (`workspace.wait` on the chat, without
  waiting): no new method.
- A conversation's content can now show on the Mac's screen. macOS's own "Show previews" hides it on
  the lock screen, and its setting for shared displays while presenting; Chauffeur adds no switch.
- While banners are on and macOS does not show them, a card at the foot of the sidebar says so, with
  the way out: macOS's question when it was never answered, else System Settings on Chauffeur's
  notifications. Closing it holds until the state changes. Settings › Notifications always says
  where macOS stands. The state is read when they show and when the window comes back to the front.
- A Focus also holds banners back; macOS does not tell applications, so Settings only mentions it.
- A phone's notifications are unchanged: they carry no message ([0023](0023-mobile-companion.md)).
