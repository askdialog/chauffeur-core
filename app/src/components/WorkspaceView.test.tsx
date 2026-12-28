import { expect, mock, spyOn } from "bun:test";
import type { PrInfo, ProcessInfo, WorkspaceInfo } from "@chauffeur/protocol";
import { act } from "react";
import type { WorkspaceSession } from "@/state/session";
import { domTest } from "@/test/dom";
import { processOf } from "@/test/liveSession";

domTest("asked for by hand, a forge that does not answer is said until it does, whatever is read meanwhile", import.meta.path, async ({ render, click }) => {
  const { client } = await import("@/state/app");
  const { usePrStatus } = await import("./WorkspaceView");
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  let cut = true;
  spyOn(client, "call").mockImplementation(async () => ({
    prs: [{ repo: "web", read_failure: cut ? { error: "no network", since: new Date().toISOString() } : undefined } as PrInfo],
  }));
  let readAgain = () => {};
  const later = globalThis.setTimeout;
  spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms = 0) => (ms < 10_000 ? later(run, ms) : ((readAgain = run), 0))) as typeof setTimeout);
  const workspace = { id: "w", state: "ready", explore: false } as WorkspaceInfo;
  const session = { state: { turnsEnded: 0 }, subscribe: () => () => {} } as unknown as WorkspaceSession;
  function Header() {
    const { error, refresh } = usePrStatus(workspace, session);
    return <button onClick={refresh}>{error ?? "nothing"}</button>;
  }
  const says = () => document.querySelector("button")!.textContent;
  await render(<Header />);
  expect(says()).toBe("nothing");
  await click("button");
  expect(says()).toBe("no network");
  await act(async () => readAgain());
  expect(says()).toBe("no network");
  cut = false;
  await act(async () => readAgain());
  expect(says()).toBe("nothing");
  cut = true;
  await act(async () => readAgain());
  expect(says()).toBe("nothing");
});

const WEB = { id: "web", repo: "web", path: "/w/web", origin: "workspace", removed: false };

domTest("a header short of room keeps Repo and Archive in a menu, and each view of it has them once", import.meta.path, async ({ render, click }) => {
  void mock.module("./WorkspaceViews", () => ({ WorkspaceViews: () => null }));
  const { client, useApp } = await import("@/state/app");
  const { WorkspaceView } = await import("./WorkspaceView");
  const workspace = { id: "w", slug: "w", title: "Faster images", state: "ready", activity: "idle", explore: false, tickets: [], worktrees: [WEB], branch: "b", port_base: 41300, port_count: 10, running_tasks: 0, failed_setups: [] } as unknown as WorkspaceInfo;
  const asked: string[] = [];
  spyOn(client, "call").mockImplementation((async (method: string) => {
    asked.push(method);
    if (method === "workspace.archive") return { ...workspace, state: "archiving" };
    return { apps: [{ id: "cursor", name: "Cursor", kind: "editor", is_default: true }], prs: [], repos: [], terminals: [], sessions: [], transfer: null };
  }) as never);
  useApp.setState({ workspaces: { w: workspace }, selectedId: "w" });
  await render(<WorkspaceView workspace={workspace} />);
  const byText = (text: string) => [...document.querySelectorAll("button")].find((button) => button.textContent!.trim() === text)!;
  // Either the two buttons or their menu: the header's width says which. A plain `hidden` would lose to a button's own `inline-flex`.
  const classes = (button: Element) => button.className.split(" ");
  for (const button of [byText("Repo"), byText("Archive")]) {
    expect(classes(button)).toContain("@max-[960px]:hidden");
    expect(classes(button)).not.toContain("hidden");
  }
  expect(classes(document.querySelector('[data-testid="workspace-more"]')!)).toContain("@min-[960px]:hidden");
  // Shorter still, the editor is its icon: the title keeps some room.
  expect(classes(document.querySelector('[data-testid="open-workspace"] span')!)).toContain("@max-[760px]:hidden");
  expect(byText("Run").className).not.toContain("hidden");
  const items = () => [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent);
  await click('[data-testid="workspace-more"]');
  expect(items()).toEqual(["Add a repo", "Archive"]);
  await click('[role="menuitem"]');
  expect(document.querySelector('[role="dialog"]')!.textContent).toContain("Add a repo");
  await click('[role="dialog"] [title="Close"]');
  await click('[data-testid="workspace-more"]');
  await click('[role="menuitem"]:last-child');
  expect(asked).toContain("workspace.archive");
});

domTest("a workspace whose setup failed says so while nothing else goes on in it, and shows what it said; an exploration, or a design without repos, has nothing to run", import.meta.path, async ({ render, click }) => {
  void mock.module("./WorkspaceViews", () => ({ WorkspaceViews: () => null }));
  const { client } = await import("@/state/app");
  const { WorkspaceView } = await import("./WorkspaceView");
  spyOn(client, "call").mockImplementation((async () => ({ apps: [], prs: [], repos: [], terminals: [], sessions: [], transfer: null })) as never);
  const show = (more: object) => render(<WorkspaceView workspace={{ id: "w", slug: "w", state: "ready", activity: "idle", explore: false, tickets: [], worktrees: [WEB], branch: "b", port_base: 0, port_count: 0, running_tasks: 0, failed_setups: [{ process_id: "s1" }], ...more } as unknown as WorkspaceInfo} />);
  const header = () => document.querySelector("header")!.textContent!;
  await show({});
  expect(header()).toContain("Setup failed");
  expect(document.querySelector('[data-testid="run"]') !== null).toBe(true);
  await click('[data-testid="setup-failed"]');
  expect(document.querySelector("[role=dialog]")!.textContent).toContain("Workspace log");
  await click('[role="dialog"] [title="Close"]');
  await show({ activity: "working" });
  expect(header()).not.toContain("Setup failed");
  for (const none of [{ explore: true }, { worktrees: [] }]) {
    await show({ ...none, failed_setups: undefined });
    expect(document.querySelector('[data-testid="run"]') === null).toBe(true);
  }
});

domTest("the log's button says that a setup or a clean-up runs, from where it can be stopped", import.meta.path, async ({ render }) => {
  void mock.module("./WorkspaceViews", () => ({ WorkspaceViews: () => null }));
  const { client } = await import("@/state/app");
  const { WorkspaceView } = await import("./WorkspaceView");
  const { getSession } = await import("@/state/session");
  spyOn(client, "call").mockImplementation((async () => ({ apps: [], prs: [], repos: [], terminals: [], sessions: [], processes: [], commands: [], scripts: [], transfer: null })) as never);
  await render(<WorkspaceView workspace={{ id: "w", slug: "w", state: "ready", activity: "idle", explore: false, tickets: [], worktrees: [WEB], branch: "b", port_base: 0, port_count: 0, running_tasks: 0 } as unknown as WorkspaceInfo} />);
  const log = () => document.querySelector('[data-testid="workspace-log-button"]')!.getAttribute("title");
  const has = (...processes: ProcessInfo[]) => act(async () => getSession("w")!.mergeProcesses(processes));
  expect(log()).toBe("Workspace log");
  await has(processOf("dev"));
  expect(log()).toBe("Workspace log");
  await has(processOf("setup", { kind: "setup", name: "setup web" }));
  expect(log()).toBe("Workspace log: setup web runs");
  await has(processOf("setup", { kind: "setup", name: "setup web", running: false, exit_code: 0 }));
  expect(log()).toBe("Workspace log");
});
