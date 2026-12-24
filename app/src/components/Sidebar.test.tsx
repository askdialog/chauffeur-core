import { expect } from "bun:test";
import type { WorkspaceInfo } from "@chauffeur/protocol";
import { act } from "react";
import { domTest } from "@/test/dom";

domTest("the palette marks picked rows together and other rows individually", import.meta.path, async ({ render, click }) => {
  const { useApp } = await import("@/state/app");
  const { useTransfers } = await import("@/state/transfers");
  const { Sidebar } = await import("./Sidebar");
  function workspace(id: string): WorkspaceInfo {
    return {
      id, slug: id, title: null, path: id, branch: id, parent_id: null, state: "ready", activity: "idle",
      explore: false, weekly_review: false, tickets: [], worktrees: [], port_base: 0, port_count: 0,
      created_at: "2026-01-01", archived_at: null, last_error: null, unread: false, pinned: false,
      position: 0, running_tasks: 0, section_id: null, section: null,
    };
  }
  useApp.setState({ workspacesLoaded: true, workspaces: { a: workspace("a"), b: workspace("b"), c: workspace("c") } });
  useTransfers.setState({ picked: ["a", "b"] });
  await render(<Sidebar />);
  async function open(id: string) {
    await act(async () => {
      document.querySelector('[data-workspace="' + id + '"]')?.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true }));
    });
  }
  await open("a");
  const blue = document.querySelector<HTMLElement>('[title$=": Blue"]');
  blue?.focus();
  await act(async () => {
    blue?.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  expect(document.activeElement?.getAttribute("title")).toBe("Set color for 2 workspaces: Violet");
  await click('[title$=": Violet"]');
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(document.querySelectorAll('[aria-label="Violet workspace"]')).toHaveLength(2);
  await open("c");
  await click('[title$=": Blue"]');
  await open("b");
  expect(document.querySelector('[title$=": Violet"]')?.getAttribute("aria-current")).toBe("true");
  await click('[title="Clear color for 2 workspaces"]');
  expect(useApp.getState().workspaceColors).toEqual({ c: "Blue" });
});

domTest("the search of every workspace is a field at the top of the sidebar", import.meta.path, async ({ render, click }) => {
  const { useApp } = await import("@/state/app");
  const { Sidebar } = await import("./Sidebar");
  useApp.setState({ workspacesLoaded: true, workspaces: {} });
  await render(<Sidebar />);
  expect(document.querySelector('[data-testid="sidebar-search"]')?.textContent).toStartWith("Search everything");
  await click('[data-testid="sidebar-search"]');
  expect(useApp.getState().switcherOpen).toBe(true);
});

domTest("a workspace whose subagent works after the turn shows working, on its row and folded", import.meta.path, async ({ render }) => {
  const { useApp } = await import("@/state/app");
  const { Sidebar } = await import("./Sidebar");
  function workspace(id: string, more: Partial<WorkspaceInfo> = {}): WorkspaceInfo {
    return {
      id, slug: id, title: null, path: id, branch: id, parent_id: null, state: "ready", activity: "idle",
      explore: false, weekly_review: false, tickets: [], worktrees: [], port_base: 0, port_count: 0,
      created_at: "2026-01-01", archived_at: null, last_error: null, unread: false, pinned: false,
      position: 0, running_tasks: 0, section_id: null, section: null, ...more,
    };
  }
  useApp.setState({
    workspacesLoaded: true,
    sections: [{ id: "s", name: "API", folded: true }],
    workspaces: {
      background: workspace("background", { running_tasks: 1 }),
      resting: workspace("resting"),
      folded: workspace("folded", { section_id: "s", section: "API", running_tasks: 1 }),
    },
  });
  await render(<Sidebar />);
  const signs = (id: string) => [...document.querySelectorAll(`[data-workspace="${id}"] [title="Working"]`)].length;
  // The dot and the spinner, as during a turn.
  expect(signs("background")).toBe(2);
  expect(signs("resting")).toBe(0);
  expect(document.querySelector('[data-workspace="resting"] [title="Idle"]')).not.toBeNull();
  expect(document.querySelector('[title="A workspace in it is working"]')).not.toBeNull();
});
