// Excluding Chauffeur's folder (~/chauffeur: the workspaces and the clones) from Spotlight, guided (docs/adr/spotlight-exclusion-guided.md):
// what each place shows and when. Chauffeur never changes Spotlight's settings itself.

import type { SpotlightState, SpotlightStatus } from "@chauffeur/protocol";

/** Why Chauffeur recommends it, and what it costs: shown wherever the exclusion is offered. */
export const SPOTLIGHT_WHY =
  "Each workspace and repo clone adds tens of thousands of files (dependencies, builds) that Spotlight re-indexes, which uses CPU and battery and heats the Mac.";
export const SPOTLIGHT_COST = "Excluding Chauffeur's folder only means Spotlight search won't find files inside your workspaces and clones. Nothing else changes.";
export const SPOTLIGHT_OPTIONAL = "Optional: skipping is fine, you can do it later in Settings › This Mac.";

/** How often the state is asked again while the guide is open, or while it is still being checked
 *  where it shows. Never in the background. */
export const RECHECK_MS = 3000;
/** How long the guide shows Done before closing. */
export const DONE_MS = 1500;

/** The folder's own name, as Finder shows it. */
export function folderName(path: string): string {
  return path.replace(/\/+$/, "").split("/").pop() || path;
}

/** The steps of the guide, in System Settings › Spotlight as macOS names its controls. */
export function guideSteps(folder: string): string[] {
  return [
    "In System Settings › Spotlight, click Search Privacy… at the bottom.",
    `Drag the “${folderName(folder)}” folder from the Finder window into the list, then confirm.`,
    "Click Done. Chauffeur notices it by itself.",
  ];
}

/** What the Settings line says once there is nothing to do; null while Spotlight indexes the folder, where its button is. */
export function spotlightText(state: SpotlightState): string | null {
  switch (state) {
    case "excluded":
      return "Done: Spotlight leaves your workspaces alone.";
    case "off":
      return "Nothing to do: Spotlight is off on this disk.";
    case "checking":
      return "Checking…";
    case "indexed":
    case "unsupported":
      return null;
  }
}

/** The state is not known yet: ask again in a few seconds while it shows. */
export function stillChecking(status: SpotlightStatus | null): boolean {
  return status?.state === "checking";
}

/** The one-time offer (the onboarding step for a new user, the suggestion after a workspace's
 *  creation for the others): only while Spotlight indexes the folder, and never once made. */
export function offerExclusion(status: SpotlightStatus | null): boolean {
  return status?.state === "indexed" && !status.offered;
}
