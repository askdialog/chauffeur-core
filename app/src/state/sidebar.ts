// What the sidebar lists, the same whether it is open or folded to its rail (docs/adr/sidebar-rail.md).

import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { type SidebarGroup, sidebarGroups, visibleRows } from "@/lib/workspaceOrder";
import { useApp } from "./app";

export type SidebarList = {
  groups: SidebarGroup[];
  /** The parents whose child workspaces are folded. */
  collapsed: ReadonlySet<string>;
  /** The workspaces the open sidebar shows a row for, in order: folded sections and folded children are skipped. */
  visible: string[];
  /** The number each one answers to with ⌘: that of its row in the open sidebar, folded or not. */
  shortcuts: ReadonlyMap<string, number>;
};

export function useSidebarList(): SidebarList {
  const workspaces = useApp(useShallow((s) => s.workspaces));
  const sections = useApp((s) => s.sections);
  const routines = useApp((s) => s.routines);
  const collapsedParents = useApp((s) => s.collapsedParents);
  return useMemo(() => {
    const groups = sidebarGroups(workspaces, sections, routines);
    const collapsed = new Set(collapsedParents);
    const visible = visibleRows(groups, collapsed).map((row) => row.workspace.id);
    return { groups, collapsed, visible, shortcuts: new Map(visible.slice(0, 9).map((id, index) => [id, index + 1])) };
  }, [workspaces, sections, routines, collapsedParents]);
}
