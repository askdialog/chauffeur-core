# Packaging for macOS

`scripts/package.sh` builds `target/release/Chauffeur-<version>.dmg` and its `.sha256`, signed ad
hoc. This does not provide Developer ID signing or Apple notarization. The image opens on a window of its own
(Chauffeur's icon on the disk, the app and Applications on a background, an arrow between them),
laid out by [dmgbuild](https://github.com/dmgbuild/dmgbuild) without driving the Finder: the build
needs Python 3.10 or later and installs dmgbuild's pinned version into `target/dmgbuild`. The
background's source and how to render it again are in [scripts/dmg/](../scripts/dmg/background.svg). To sign it with your Developer ID instead,
and have Apple notarize it so that it opens without a warning, give the build an identity of your
keychain and an App Store Connect API key:

```sh
CHAUFFEUR_CODESIGN_IDENTITY="Developer ID Application: <name> (<team id>)" \
CHAUFFEUR_NOTARY_KEY=<path to AuthKey_<key id>.p8> CHAUFFEUR_NOTARY_KEY_ID=<key id> \
CHAUFFEUR_NOTARY_ISSUER=<issuer id> scripts/package.sh
```

Without the `CHAUFFEUR_NOTARY_*` values the image is signed but not notarized
([scripts/sign-macos.sh](../scripts/sign-macos.sh), [decision](adr/developer-id-signing-and-notarization.md)).

## Chauffeur Staging, a second app beside yours

`scripts/staging-app.sh` builds the checkout it is run from into `~/Applications/Chauffeur Staging.app`,
a second Chauffeur that runs at the same time as the installed one, to try a version for real before
publishing it. The first build takes about five minutes and 4.5 GB in `target/`, the next ones less
than a minute; `CARGO_BUILD_JOBS=6` leaves processor time to the agents at work.

```sh
scripts/staging-app.sh --open      # build it, install it over the one there (its data stays), open it
scripts/staging-app.sh --dry-run   # only say what it would do
scripts/staging-app.sh --remove    # remove it and, once you confirm, its data and what it built
```

Its icon has a yellow band, and its window's title says the branch and the commit it was built from.
It starts empty, on settings of its own (`~/.chauffeur-staging/settings.toml`, written once): your
GitHub organization and default repos, and Linear, the daily review, the notes in the repos' memory,
Codex updates and search by meaning turned off. Its workspaces and clones are in
`~/chauffeur-staging`, and its CLI is `~/.chauffeur-staging/cli/chauffeur`. As with the installed one,
quitting the app leaves its daemon and its agents running; that CLI's `daemon stop` stops them.

It does not open `chauffeur://` links, link its CLI into `~/.local/bin`, look for updates or start at
login. API keys and sign-ins are its own too, in files of its state folder rather than the Keychain:
sign in again there. macOS may ask for its permissions again after a build, since it is signed ad hoc.
What it shares with the installed Chauffeur belongs to you or to the Mac:

- **The agents' accounts and folders** (`~/.claude`, `~/.codex`, `~/.vibe`): the logins, the plans'
  usage, and the global instructions, which its settings window edits for both. Removing it deletes
  the transcripts of its Claude Code chats, not those of Codex and Vibe.
- **GitHub and git**: it pushes and opens pull requests as you, for real, on `chauffeur-staging/…`
  branches, and disconnecting GitHub in its settings signs `gh` out everywhere.
- **Codex and Ollama**: updating Codex from its settings updates the one both run.
- **Docker**: a compose project started in both under the same name (often the repo folder's) is one
  project. The second takes its containers over, and archiving its workspace deletes them with their
  volumes, as between two workspaces of one Chauffeur.
- **The Mac's sleep**: keep its "Even with the lid closed" setting off. It is one switch for the whole
  Mac, which it would turn back while the installed one's agents work.
