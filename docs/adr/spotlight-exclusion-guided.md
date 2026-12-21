# Excluding Chauffeur's folder from Spotlight: guided, never automatic

- **Date:** 2026-12-12
- **Status:** accepted

## Context

Measured on several Macs: Spotlight (`mds_stores`, `mdworker`) re-indexes the tens of thousands of files each workspace writes (dependencies, `target/`, builds), up to about 200 % CPU and a busy `fseventsd` after each workspace's creation or build. Adding `~/chauffeur` to System Settings › Spotlight › Search Privacy stops it. macOS lets no app add a folder to that list: it is a protected system file that needs root.

## Decision

Decided with Justin on 2026-12-12. Chauffeur does not exclude the folder itself: no rename to `.noindex`, no administrator password, no edit of a system file. It offers the exclusion in about one click and guides the user through it:

- **Which folder (Justin, 2026-12-12).** The user is guided to exclude Chauffeur's whole folder, `~/chauffeur`: the folder holding the workspaces and the repos folders as configured. It also covers the clones in `repos/`, with their dependencies and builds.
- **Detection.** Chauffeur asks Spotlight's index about files it knows exist under the workspaces folder, and tells three states apart: indexed, excluded, Spotlight off on that disk. An exclusion of the workspaces folder alone, or of any folder holding it, reads as excluded. It is cheap, and asked only while the app shows it, never in a background loop.
- **Exclude.** One button opens System Settings directly on the Spotlight pane (System Settings alone when that fails) and shows Chauffeur's folder selected in Finder, so the user drags it into Search Privacy.
- **Guide.** Meanwhile a small panel gives two or three short steps, re-checks every few seconds while it is open, shows Done and closes once the folder is excluded. "Not now" is always there.
- **Where.** Settings › General always has a Spotlight row with the state ("Indexes your workspaces" and Exclude, or Excluded). New users get one optional onboarding step, only if the folder is indexed. Users past the onboarding get one dismissible suggestion, once, after a workspace's creation, only if the folder is indexed; "Not now" never shows it again. Nothing more.
- **Copy (Justin, 2026-12-12).** Each place that offers it says why, in one or two plain sentences (each workspace and clone adds tens of thousands of files that Spotlight re-indexes, which uses CPU and battery and heats the Mac; excluding it only means Spotlight search won't find files inside the workspaces and clones), and that it is optional: a visible Skip or Not now next to the main button, saying that skipping is fine and it can be done later from Settings.

## Consequences

- The daemon keeps a probe file, `.chauffeur-spotlight`, at the root of the workspaces folder, written once and never touched again. The daemon searches for the probe and the oldest workspaces' `CLAUDE.md` files with `mdfind` because `mdls` can still return their names after exclusion. A matching path means indexed. An empty result means excluded once this daemon has seen a match or the probe is at least 10 minutes old. Until then the state is "checking". Spotlight off on the disk comes from `mdutil -s` on the folder's volume.
- A fresh install can show "checking" for a few seconds to a few minutes, until Spotlight indexes the probe; the onboarding step appears as soon as it is.
- The one-time offer is one flag in the daemon's store (`spotlight.offered`), set when the onboarding step or the suggestion shows: a new user who saw the step gets no suggestion later.
- The folder to exclude is the closest one holding both `CHAUFFEUR_WORKSPACES_DIR` and `CHAUFFEUR_REPOS_DIR` (`~/chauffeur` by default). When they share no folder but the home folder, one above it or the disk's root, the guide names the workspaces folder alone: Chauffeur never leads the user to hide their own files from Spotlight.
- **Accepted limit (Justin, 2026-12-12).** Chauffeur cannot read the Search Privacy list itself (it needs root): an exclusion is only seen through the index. A folder Spotlight never indexed for another reason therefore shows "Excluded" after 10 minutes. This is accepted.
- On Linux there is no Spotlight: nothing shows.
