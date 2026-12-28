// The memory guard's warning (docs/adr/memory-guard.md): what Chauffeur's processes use past the
// limit set in Settings › Agents & models, and who uses the most, in the words the card and the
// notification show.

import type { MemoryCulprit, MemoryWarning } from "@chauffeur/protocol";

/** Megabytes as gigabytes with one decimal: `4.9 GB`. */
export function gigabytes(mb: number): string {
  return `${(mb / 1024).toFixed(1)} GB`;
}

/** `rustc in my-workspace: 4.9 GB`, the workspace named by `nameOf` (its id when unknown). */
export function culpritText(culprit: MemoryCulprit, nameOf: (workspaceId: string) => string | undefined): string {
  const place = culprit.workspace_id ? ` in ${nameOf(culprit.workspace_id) ?? culprit.workspace_id}` : "";
  return `${culprit.what}${place}: ${gigabytes(culprit.memory_mb)}`;
}

/** The card's heading: what Chauffeur uses against the machine's memory. */
export function warningTitle(warning: MemoryWarning): string {
  return `Chauffeur uses ${gigabytes(warning.used_mb)} of ${gigabytes(warning.total_mb)}`;
}

/** What the guard did first, under the heading. */
export function warningDetail(warning: MemoryWarning): string {
  const closed = warning.closed_sessions;
  const freed = closed === 0
    ? "No idle agent to close"
    : `${closed} idle agent${closed === 1 ? "" : "s"} closed`;
  return `${freed}; still past the limit of ${gigabytes(warning.limit_mb)}. Working agents, run scripts and terminals are left running.`;
}

/** The notification's text when the window is not in front: the heading and the two heaviest. */
export function warningNotification(warning: MemoryWarning, nameOf: (workspaceId: string) => string | undefined): string {
  const top = warning.culprits.slice(0, 2).map((c) => culpritText(c, nameOf));
  return top.length ? `${warningTitle(warning)}. Most: ${top.join(", ")}` : warningTitle(warning);
}

/**
 * The warning to show once connected, from `memory_guard.state`: the standing one, unless the user
 * already closed that very warning (a reconnection does not bring a closed card back).
 */
export function standingWarning(standing: MemoryWarning | null, dismissed: MemoryWarning | null): MemoryWarning | null {
  if (!standing) return null;
  return dismissed && JSON.stringify(dismissed) === JSON.stringify(standing) ? null : standing;
}
