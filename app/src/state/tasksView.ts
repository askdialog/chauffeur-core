// Which folded groups of the Tasks view the user opened, by workspace: kept while the app runs, as the view
// comes and goes.

import { create } from "zustand";

export type FoldedGroup = "next" | "done" | "note";

export const useOpenGroups = create<Record<string, Partial<Record<FoldedGroup, boolean>>>>(() => ({}));

export function openGroup(workspaceId: string, group: FoldedGroup, open: boolean) {
  useOpenGroups.setState((s) => ({ [workspaceId]: { ...s[workspaceId], [group]: open } }));
}
