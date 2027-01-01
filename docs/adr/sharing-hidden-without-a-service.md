# Without a share service, sharing leaves no trace

- **Date:** 2026-12-30
- **Status:** superseded in part by [shared-service-allowance](shared-service-allowance.md)

## Context

Sharing a design, a document or a workspace goes through a hosted service, which Core does not name ([core-open-source-without-dialog-defaults](core-open-source-without-dialog-defaults.md)). The public edition, built from Core, therefore showed its buttons ("Share", "Share workspace…", "Sharing", "Import a shared workspace…") to people for whom none could work: each opened a dialog that only said to set `design_share.url` in `~/.chauffeur/settings.toml`. Version 1.0.0 brings many of them.

## Decision

Decided with Justin 2026-12-30: in a Chauffeur without a share service, hide these buttons in version 1.0.0, until sharing opens to everyone on a service of its own in a following version. An edition that has a service does not change.

## Consequences

Chosen while building:

- One question decides: `sharingOffered` (`app/src/lib/members.ts`), from the `can_share` the daemon already tells. As for the features of members ([members-only-features](members-only-features.md)), what is not offered is hidden, never greyed, and nothing flashes before the daemon answered.
- What only exists for a share goes with it: the questions on a design, for the people it is shared with, and the notifications of mentions and comments. The comments a user leaves for their own agent stay.
- "Import a design…" stays: a public Claude artifact needs no service. It then asks for that link only.
- A link to a shared workspace may still be opened from outside, sent by someone who has a service: the form says that this Chauffeur does not import it, and to read it in the browser. The creation then waits until the import is closed: a link is never left out without a word.
- Someone who runs a service of their own sets `[design_share] url`, and everything shows. The CLI keeps naming that setting. Taken away again, what was shared shows as not shared: the daemon can no longer reach it.
- Opening sharing to everyone needs, first, a limit on what an account stores, a way to block an account and to take a share down, an end to a share, terms of use, and a machine and a domain apart from the team's.
