# After an update, an extension that can no longer run gives way to the one Chauffeur brings

- **Date:** 2026-12-28
- **Status:** accepted

## Context

Justin asked for a 1.0.0 (2026-12-28). An extension accepts the Chauffeur versions below the next major, so 1.0.0 is the first update to leave installed extensions behind. Rehearsed with the extensions published at the time, it left Database and Office stopped: the daemon kept the installed versions, refused to start them and said to update Chauffeur, which had just been updated, then lost that reason at its first check for updates. The newer versions the app brings were not looked at. A Database view open beside a chat, which comes back at each start, also held back the update it was waiting for.

[independent-official-extension-updates](independent-official-extension-updates.md) keeps a compatible newer extension across an update of Chauffeur. It does not say what becomes of one that is no longer compatible.

## Decision

Chosen while building:

- When the daemon starts and the installed version cannot run on this Chauffeur, another takes its place, whatever the choice for automatic updates: the alternative is an extension that does not start. It is the newest that runs of the version the app brings and of one already downloaded, which was waiting for a view to close; one the user chose is kept, however old. One already downloaded counts only while its files are intact. The extension's data, its activation and the choice for automatic updates stay as they are.
- An installed version signed with a key this Chauffeur does not know gives way too: it could not start either, and the version the app brings is trusted as the app is.
- Nothing pins an installed version that does not run, be it refused by this Chauffeur or stopped by a failed start: no view gets a lease, and the views and the Office page open already do not count. A view that comes back at each start would otherwise hold back its fix for good.
- Without a version to take its place (an extension installed from Settings), it stays stopped and says that it does not work with this Chauffeur yet, and how its next version comes: by itself, or with Reinstall when automatic updates are off. The user is told to update Chauffeur only when Chauffeur is the older of the two.
- Why no version runs stays said until one does: that, or why the version that was to take the place did not start. A check or a download that fails is said after it, never in its place.

## Consequences

- An installed version that runs is still kept, be it older or newer than the one the app brings.
- A version that did not start in its place is tried again at the next start of the daemon.
- The version before stays on disk; Restore previous is offered only when it can run.
- An extension that accepts a new major version is best published before it: installed Chauffeurs then have it before they update.
