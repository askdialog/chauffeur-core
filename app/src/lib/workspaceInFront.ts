// Which workspace the window shows. Said here only, for whoever depends on it: the sidebar's row that
// stands out, and `conversationInFront` (`state/app.ts`), hence what is read and what a banner tells.

import type { AppState } from "@/state/app";

/** What of the app's state says it. */
export type Screen = Pick<AppState, "selectedId" | "page" | "officeShown" | "officeChat" | "linearMapShown" | "brandEditor" | "sidebarOver" | "covered">;

/** The workspace the main area is on, though something may be over it; in the Office, the one whose chat is open beside the scene. */
export function shownWorkspace(s: Screen): string | null {
  if (s.page) return null;
  return s.officeShown ? (s.officeChat?.workspace ?? null) : s.selectedId;
}

/** The workspace before the user: the one the main area is on, or none while anything is over it. */
export function workspaceInFront(s: Screen): string | null {
  return s.linearMapShown || s.brandEditor || s.sidebarOver || s.covered ? null : shownWorkspace(s);
}
