# The phone keeps several Macs, one session at a time

- **Date:** 2026-12-27
- **Status:** accepted

## Context

The phone kept one saved Mac ([0023](0023-mobile-companion.md)): who has one for work and one at home had to forget the first to pair the second. Asked by Justin 2026-12-27: two Macs connected to the phone, one for work and one of one's own for instance, and an easy switch between them.

## Decision

- The phone keeps **several paired Macs** and shows one at a time. With two or more, its header names the one on screen; a press lists them, and another puts one on screen.
- **One session at a time.** Changing Mac ends the session with the first, which is not forgotten, and opens the other's. An Inbox of all of them would hold two sessions for good: it is left for later.
- **Nothing goes from one Mac to another**, neither what was read, nor what was typed, nor an answer on its way: a call belongs to the Mac it was made for. What was read last of each stays in the phone's memory, so that a Mac that is off still shows it, dated.
- **A notification opens the Mac it comes from.** The phone gives each Mac a tag, drawn at random, which that Mac's notifications carry.
- **The user names their Macs.** Until then, one is called as macOS calls it.

## Consequences

- This replaces only "it keeps one saved Mac" in [0023](0023-mobile-companion.md). Encryption, the approval of each phone on each Mac, and notifications without content stand.
- `push.configure` takes `mac`: the tag, and the name the user gave. The daemon keeps both with the phone's grant while its notifications are on, the host sends them with each notification, and the relay takes only a tag of 16 characters and a name of 40 at most. The relay must be redeployed to pass them on. The daemon, the host or the relay of an earlier version drops them in silence: a tap then opens the Mac on screen, and the phone offers the others when that one does not know the workspace.
- The tag tells the relay's operator, Apple and Google which notifications come from the same Mac, and nothing else. The Mac's name goes through them only from a phone that has two Macs or more, and only while it lets workspace names show on its lock screen: the same setting.
- A notification never replaces another Mac's, not even their weekly reviews.
- `mac.name`, which the host answers itself, tells an approved phone what macOS calls this Mac.
- Forgetting a Mac on the phone withdraws the phone's notifications from that Mac alone. One that is off cannot be told: it keeps its grant until the phone is removed there, in Settings › Mobile.
