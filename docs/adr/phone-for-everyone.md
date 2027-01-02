# The phone is for everyone

- **Date:** 2026-12-28
- **Status:** superseded in part by [shared-service-allowance](shared-service-allowance.md)

## Context

The phone app goes to the App Store and Google Play, where anyone can download it. The relay it needs admitted one company's Google Workspace and invited addresses ([mobile-beta-access](mobile-beta-access.md)), and all its limits were global: one person could take the whole of it. Asked by Justin 2026-12-28: the app must not be reserved to one company.

## Decision

Decided with Justin 2026-12-28:

- **Two relays.** The team's does not change: members and invited addresses, on the machine that also carries the shares. A second one, public, on a machine of its own, admits every Google account with a verified address. What is done to the second never reaches the first. The operator pays for both.
- **Each account has a share** of the public one: phones, pairing codes, connections, notifications, data, dictations.
- **Dictation is open to everyone**, with a Mistral key of its own and a maximum budget.
- The Office and Slack stay their members' ([members-only-features](members-only-features.md)).

## Consequences

Chosen while building:

- `MOBILE_ACCESS=everyone` opens a relay; without it, a relay is what it was. The operator's credential opens nothing on an open one.
- An account is counted by Google's identifier, in memory. The log counts and names nobody; the operator alone can list the accounts, to block one. The list of blocked accounts is a file read when it changes: blocking restarts nothing, and holds at the next renewal, within twenty minutes.
- A refusal is a code, alone in the answer, for the Mac to say in a sentence. Google out of reach is one of its own: nobody is told that their account is refused because it could not be checked.
- A pairing never holds more than ten connections, on any relay: its phone, its Mac, and what a lost network leaves behind. Connections that say nothing count for their account, so that they shut the door on nobody else.
- **The wall of the dictation budget is Mistral's spending limit**, on a workspace of its own: a token can be used again until it expires, so that the relay's counts, by account and for all, only keep honest use within it. Both say `voice_budget` once spent.
- A deployment names its machine, and everything of its own after it. The scripts refuse another relay's secret, and an upgrade refuses a machine that is not the one described.
- A public relay goes by a hostname: phones keep its address, and changing it has them all paired again.
- What an attacker can still do, and what the machine costs, is in the [relay's README](../../relay/README.md#what-stays-possible).
- The site offers the public edition with its own Google client and relay. Everyone sees Connect Phone… and can use a personal relay instead, including in builds that offer none.
