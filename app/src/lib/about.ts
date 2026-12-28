// What Chauffeur says of itself. Settings › About Chauffeur: the app's version, the daemon's, and a
// newer published one; the app and its daemon differ after a partial install or a daemon left
// running from an older build. The About window: this build, and where to read more.

import type { UpdateStatus } from "@chauffeur/protocol";

/** What to do when the daemon runs another version than the app; null when they match or the daemon is unknown. */
export function daemonMismatch(app: string, daemon: string | undefined): string | null {
  if (!daemon || daemon === app) return null;
  return `The daemon runs ${daemon}: restart it to run ${app} ("chauffeur daemon stop", then reopen Chauffeur).`;
}

/** The newer published version, as the update card at the foot of the sidebar offers it; null when there is none. */
export function updateNote(status: UpdateStatus | null): string | null {
  if (!status?.available) return null;
  return `Chauffeur ${status.available} is available: update it from the card at the foot of the sidebar.`;
}

export type AboutShown = {
  name: string;
  version: string;
  /** The commit it was built from. */
  commit: string | null;
  builtOn: Date | null;
  /** The release notes of this version. */
  notes: string | null;
};

/** `version+commit.date`, as scripts/package.sh names a build; the date and the commit may lack. */
const BUILD = /^[^+]+\+([0-9a-f]{7,40})(?:\.dirty)?(?:\.(\d{4})(\d{2})(\d{2})\d{6})?$/;

/** What the About window shows, from its address (src-tauri/src/about_window.rs). */
export function aboutShown(hash: string): AboutShown {
  const given = new URLSearchParams(hash.replace(/^#/, ""));
  const [, commit, year, month, day] = BUILD.exec(given.get("build") ?? "") ?? [];
  const notes = given.get("notes");
  return {
    name: given.get("name") || "Chauffeur",
    version: given.get("version") ?? "",
    commit: commit ?? null,
    builtOn: year ? new Date(Number(year), Number(month) - 1, Number(day)) : null,
    notes: notes?.startsWith("https://") ? notes : null,
  };
}
