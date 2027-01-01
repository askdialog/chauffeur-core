# What a share holds, and what its guests read

- **Date:** 2026-12-31
- **Status:** accepted

## Context

Any Google account shares through the service ([share-with-any-email](share-with-any-email.md)), on a disk and with a sender's name that everyone's shares have in common. And a workspace's guests follow its chats: what its agents run and read, with the start of each result ([0038](0038-workspace-shares.md)). The dialog said "never its terminals, diff or files", which let one think that nothing of them shows.

## Decision

Asked by Justin 2026-12-31, from the security audit:

- **A share holds 500 MB at most**, a design's files or a workspace's chats and notes; so do the open shares of an owner who is not a member, together, 100 of them at most. Nothing more is taken while less than 2 GB are left on the disk.
- **An address gets at most 10 invitations a day from owners who are not members**, and those owners send at most 500 a day together, besides the 50 of each.
- **The credentials whose shape tells them read `[redacted]`** in what leaves for a workspace's guests, the notes included: known prefixes, a password in a URL, a private key, a bearer token, a value under a name such as `API_KEY`. A text being written goes by whole lines, so that none passes in two pieces.
- **The dialog says what guests read**: everything said, and what the agents run and read, code included; that passwords and keys are hidden when Chauffeur recognizes them, and that it cannot recognize them all.
- **The service holds nothing of a sender it does not know yet**: a file is read once its sender is known, a daemon's socket says whose it is in its request, and a reader's socket opens from the share's own page only.
- **What a guest writes stays what it is**: the element a comment is on is named on one line and short, and a resolved thread is sent to the agent only when it is sent alone.

## Consequences

- A share that is full says so where its state shows. The owner stops it and shares less.
- A daemon older than 1.0.3 says whose it is in its first message: until then it takes a part of a room all of those have in common.
- What a share held before is counted when the service starts.
- The masking knows shapes, not secrets: a password in a sentence stays. It is kept apart from the reports of errors', which mask more, since nobody reads those as code.
- Not done: signing one session out before its 30 days, for when sharing opens to everyone.
