# An update of the Mac app is installed only when the same team signed it

- **Date:** 2026-12-30
- **Status:** proposed, awaiting Justin

## Context

The updater (story 50) checks a downloaded disk image against the SHA-256 published beside it, which tells a broken download. Who made the app is told by its signature: since [developer-id-signing-and-notarization](developer-id-signing-and-notarization.md) a released app can carry a Developer ID, which only its maker has.

## Decision

For 1.0.0 (2026-12-30):

- **An app signed by a team is replaced only by an app of that team.** The daemon reads the team of the app it runs from, then has `codesign` check the copy it is about to put in place: every file as it was signed, the programs inside included, Apple's certificate chain, and that same team. It does so before the quarantine flag goes and before anything is replaced.
- **Refused, nothing changes**: the copy is deleted, the installed app stays, and the update card says in one sentence that the new version is not signed by the maker of this Chauffeur. A signature that cannot be read is refused too.
- **An app without a team keeps updating as before**, on the checksum alone: built from source or signed ad hoc, it has nobody to be compared with. The log says so.

## Consequences

- An app first signed by another team, or no longer signed, can only be installed by hand: a distribution that changes its Apple team says so to its users.
