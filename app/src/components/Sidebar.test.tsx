import { expect } from "bun:test";
import type { PrInfo, RoutineInfo, WorkspaceInfo } from "@chauffeur/protocol";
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

domTest("the automations and the reviews are behind one entry, which says when one could not start", import.meta.path, async ({ render, click }) => {
  const { useApp } = await import("@/state/app");
  const { Sidebar } = await import("./Sidebar");
  const workspace = (id: string, more: Partial<WorkspaceInfo> = {}) =>
    ({ id, slug: id, title: null, path: id, branch: id, parent_id: null, state: "ready", activity: "idle", tickets: [], worktrees: [], created_at: "2026-01-01", pinned: false, position: 0, running_tasks: 0, section_id: null, ...more }) as WorkspaceInfo;
  const routine = (id: string, more: Partial<RoutineInfo> = {}) =>
    ({ id, workspace_id: id, state: "active", error: null, pending: false, next_run_at: null, spec: { name: id, schedule: { days: [], times: [] } }, ...more }) as RoutineInfo;
  useApp.setState({
    workspacesLoaded: true,
    sections: [{ id: "auto", name: "Routines", folded: false }, { id: "daily", name: "Daily reviews", folded: false, reviews: true }],
    routines: { triage: routine("triage"), digest: routine("digest") },
    workspaces: {
      shop: workspace("shop"),
      triage: workspace("triage", { section_id: "auto" }),
      digest: workspace("digest", { section_id: "auto", pinned: true }),
      review: workspace("review", { section_id: "daily", daily_review_date: "2026-12-26" }),
    },
  });
  await render(<Sidebar />);
  const rows = () => [...document.querySelectorAll("[data-workspace]")].map((row) => row.getAttribute("data-workspace"));
  const entry = () => document.querySelector('[data-testid="automations-entry"]')!;
  const current = () => [...document.querySelectorAll('[aria-current="page"]')].map((one) => one.getAttribute("data-testid") ?? one.getAttribute("data-workspace"));
  const show = (state: object) => act(async () => useApp.setState(state));
  expect(rows()).toEqual(["digest", "shop"]);
  expect(document.querySelectorAll("[data-section]")).toHaveLength(0);
  expect(document.querySelector("nav")!.textContent).not.toMatch(/routines|reviews/i);
  expect(entry().querySelector("[aria-label]")).toBeNull();

  await click('[data-testid="automations-entry"]');
  expect(useApp.getState().page).toBe("automations");
  expect(current()).toEqual(["automations-entry"]);
  await show({ page: "reviews" });
  expect(current()).toEqual(["automations-entry"]);
  // Of what has no row, the entry is where the user is; a pinned automation has its own.
  for (const [selectedId, where] of [["triage", "automations-entry"], ["review", "automations-entry"], ["digest", "digest"], ["shop", "shop"]] as const) {
    await show({ page: null, selectedId });
    expect(current()).toEqual([where]);
  }
  // In the Office, only the workspace whose chat is open beside the scene.
  await show({ selectedId: "triage", officeShown: true, officeChat: null });
  expect(current()).toEqual([]);
  await show({ selectedId: "shop", officeChat: { workspace: "triage" } });
  expect(current()).toEqual(["automations-entry"]);
  await show({ officeShown: false, officeChat: null });
  await show({ routines: { triage: routine("triage", { error: "Log in to Linear" }) } });
  expect(entry().querySelector("[aria-label]")!.getAttribute("aria-label")).toBe("An automation could not start");
});

domTest("a workspace is moved only to a section the sidebar shows, and told which one it is in", import.meta.path, async ({ render }) => {
  const { useApp } = await import("@/state/app");
  const { Sidebar } = await import("./Sidebar");
  const workspace = (id: string, more: Partial<WorkspaceInfo> = {}) =>
    ({ id, slug: id, title: null, path: id, branch: id, parent_id: null, state: "ready", activity: "idle", tickets: [], worktrees: [], created_at: "2026-01-01", pinned: false, position: 0, running_tasks: 0, section_id: null, ...more }) as WorkspaceInfo;
  const section = (id: string, name: string, more = {}) => ({ id, name, folded: false, ...more });
  useApp.setState({
    workspacesLoaded: true,
    sections: [section("web", "Checkout"), section("auto", "Routines"), section("daily", "Daily reviews", { reviews: true })],
    routines: { triage: { id: "triage", workspace_id: "triage", state: "active", error: null, spec: { name: "triage", schedule: { days: [], times: [] } } } as unknown as RoutineInfo },
    workspaces: { shop: workspace("shop"), triage: workspace("triage", { section_id: "auto", pinned: true }) },
  });
  await render(<Sidebar />);
  const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  /** The sections its menu lists, the one it is in marked. */
  const sectionsOf = async (id: string) => {
    await act(async () => void document.querySelector(`[data-workspace="${id}"]`)!.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    await act(async () => items().find((one) => one.textContent!.startsWith("Move to section"))!.click());
    const listed = items().map((one) => one.textContent! + (one.getAttribute("aria-current") ? " (current)" : ""));
    await act(async () => void document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    return listed.filter((one) => /Checkout|Routines|Daily reviews|No section/.test(one));
  };
  expect(await sectionsOf("shop")).toEqual(["Checkout", "No section (current)"]);
  await render(null);
  await render(<Sidebar />);
  // Pinned, it is still filed in a section that does not show.
  expect(await sectionsOf("triage")).toEqual(["Checkout", "Routines (current)", "No section"]);
});

domTest("a row tells pull requests that could not be read from none, once GitHub is cut for more than a moment", import.meta.path, async ({ render }) => {
  const { useApp } = await import("@/state/app");
  const { recordPrs } = await import("@/state/workspacePrs");
  const { Sidebar } = await import("./Sidebar");
  const workspace = (id: string) =>
    ({ id, slug: id, title: null, path: id, branch: id, parent_id: null, state: "ready", activity: "idle", tickets: [], worktrees: [], created_at: "2026-01-01", pinned: false, position: 0, running_tasks: 0, section_id: null }) as unknown as WorkspaceInfo;
  const pr = (more: Partial<PrInfo> = {}) => ({ repo: "web", group: null, branch: "b", number: null, url: null, state: null, title: null, merge_methods: [], ...more }) as PrInfo;
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const cut = (minutes: number, read_at?: string) => ({ error: "no network", since: ago(minutes), read_at });
  useApp.setState({
    workspacesLoaded: true,
    appearance: { sidebar_pr_status: true } as never,
    workspaces: Object.fromEntries(["none", "moment", "unknown", "known"].map((id) => [id, workspace(id)])),
  });
  recordPrs("none", [pr()]);
  recordPrs("moment", [pr({ read_failure: cut(1) })]);
  recordPrs("unknown", [pr({ read_failure: cut(5) })]);
  recordPrs("known", [pr({ number: 7n, url: "https://example.com/7", state: "OPEN", checks: "SUCCESS", read_failure: cut(5, ago(6)) })]);
  await render(<Sidebar />);
  const mark = (id: string, testId: string) => document.querySelector<HTMLElement>(`[data-workspace="${id}"] [data-testid="${testId}"]`);
  expect(["none", "moment", "unknown", "known"].filter((id) => mark(id, "row-prs-unread"))).toEqual(["unknown"]);
  expect(mark("unknown", "row-prs-unread")?.title).toBe("Its PRs could not be read: no network");
  // What GitHub last said stands, and its tooltip says as of when.
  expect(mark("known", "row-prs")?.textContent).toBe("#7");
  expect(mark("known", "row-prs")?.title).toContain("not read since: no network");
});
