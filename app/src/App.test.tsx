import { expect, mock, spyOn } from "bun:test";
import type { WorkspaceInfo } from "@chauffeur/protocol";
import { act } from "react";
import type { AppState } from "@/state/app";
import { domTest } from "@/test/dom";

domTest("without a workspace to show, the app opens on the Inbox", import.meta.path, async ({ render }) => {
  Object.assign(globalThis, {
    CSS: window.CSS,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  });
  // Each domTest runs in a process of its own, the only one these mocks reach.
  void mock.module("@/components/WorkspaceView", () => ({ WorkspaceView: () => <p>The workspace</p> }));
  const { client, useApp } = await import("@/state/app");
  spyOn(client, "start").mockImplementation(() => {});
  spyOn(client, "subscribe").mockReturnValue({ lastSeq: null, close: () => {} } as never);
  spyOn(client, "call").mockImplementation((async () => ({ shares: [], agents: [], workspaces: [], later: [] })) as never);
  const { App } = await import("@/App");
  const { isMac } = await import("@/lib/keys");
  const shop = { id: "shop", slug: "shop", title: "Shop", state: "ready", activity: "idle", unread: false, running_tasks: 0, tickets: [], worktrees: [], position: 0, created_at: "2026-12-27T08:00:00Z" } as unknown as WorkspaceInfo;
  const show = (given: Partial<AppState>) => act(async () => useApp.setState(given));
  const main = () => document.querySelector("main")!.textContent!;
  const entry = () => document.querySelector('[data-testid="inbox-entry"]')!.className;

  useApp.setState({ workspacesLoaded: true, workspaces: { shop }, selectedId: null, page: null, connection: { status: "open" } as never });
  await render(<App />);
  expect(main()).toContain("Nothing waits for you");
  expect(main()).not.toContain("No workspace selected");
  const lit = entry();
  await show({ selectedId: "shop" });
  expect(main()).toBe("The workspace");
  // The sidebar says where the user is, as when they open the Inbox themselves.
  expect(entry()).not.toBe(lit);
  await show({ page: "inbox" });
  expect(entry()).toBe(lit);

  // The Inbox's own key goes back to what it was opened from.
  const inboxKey = () => act(async () => void window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "i", code: "KeyI", metaKey: isMac, ctrlKey: !isMac, cancelable: true })));
  await show({ page: "sharing" });
  await inboxKey();
  expect(useApp.getState().page).toBe("inbox");
  await inboxKey();
  expect(useApp.getState().page).toBe("sharing");

  // Its workspace archived with no other to show.
  await show({ page: null, selectedId: null });
  expect(main()).toContain("Nothing waits for you");
  // The very first launch keeps its welcome, and an app whose list is not read says so.
  await show({ workspaces: {} });
  expect(main()).toContain("Welcome to Chauffeur");
  await show({ workspacesLoaded: false, connection: { status: "connecting", attempt: 3 } as never });
  expect(main()).toContain("Workspaces unavailable while disconnected");
});

domTest("Connect Phone… in the menu opens the pairing page with a key, or the settings while no phone can connect", import.meta.path, async ({ render, until }) => {
  Object.assign(globalThis, {
    CSS: window.CSS,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  });
  void mock.module("@/components/WorkspaceView", () => ({ WorkspaceView: () => null }));
  void mock.module("@/components/SettingsDialog", () => ({ SettingsDialog: () => null }));
  const native = await import("@/lib/native");
  let choose = (_: string) => {};
  spyOn(native, "onMenuAction").mockImplementation((handler) => { choose = handler; return () => {}; });
  const opened = spyOn(native, "openMobileConnection").mockResolvedValue(undefined);
  const { client, useApp } = await import("@/state/app");
  spyOn(client, "start").mockImplementation(() => {});
  spyOn(client, "subscribe").mockReturnValue({ lastSeq: null, close: () => {} } as never);
  let phase = "ready";
  spyOn(client, "call").mockImplementation((async (method: string) => {
    if (method === "mobile.pairing_key") return { key: "one-key" };
    return { phase, shares: [], agents: [], workspaces: [], later: [] };
  }) as never);
  const { App } = await import("@/App");
  await render(<App />);
  choose("mobile-connection");
  await until(() => opened.mock.calls.length === 1);
  expect(opened.mock.calls).toEqual([["one-key"]]);
  expect(useApp.getState().settingsOpen).toBe(false);
  phase = "connecting";
  choose("mobile-connection");
  await until(() => useApp.getState().settingsOpen);
  expect(opened).toHaveBeenCalledTimes(1);
});

domTest("an empty Chauffeur opens on the first steps, over the whole window, until there is a workspace", import.meta.path, async ({ render, until }) => {
  Object.assign(globalThis, {
    CSS: window.CSS,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  });
  void mock.module("@/components/WorkspaceView", () => ({ WorkspaceView: () => <p>The conversation</p> }));
  const { firstRunDaemon } = await import("@/test/firstRunDaemon");
  const { daemon, useApp } = await firstRunDaemon();
  const { client } = await import("@/state/app");
  spyOn(client, "start").mockImplementation(() => {});
  spyOn(client, "subscribe").mockReturnValue({ lastSeq: null, close: () => {} } as never);
  const { App } = await import("@/App");
  const main = () => document.querySelector("main")!.textContent!;
  const sidebar = () => document.querySelector("[data-sidebar]");
  await render(<App />);
  await until(() => main().includes("Which agent works for you?"));
  expect(sidebar()).toBeNull();

  // Put off, the app is there, with the way back.
  daemon.state = { ...daemon.state, phase: "later" };
  const { loadFirstRun } = await import("@/state/firstRun");
  await act(async () => void loadFirstRun());
  await until(() => !!sidebar());
  expect(main()).toContain("Welcome to Chauffeur");
  expect(main()).toContain("Finish setting up");
  expect(main()).not.toContain("worktree");
  // Taken up again from a folded sidebar opened over the page, they are in reach.
  await act(async () => useApp.setState({ sidebarFolded: true, sidebarOver: "list" }));
  await act(async () => document.querySelector<HTMLElement>('[data-testid="finish-setup"]')!.click());
  await until(() => main().includes("Which agent works for you?"));
  expect(document.querySelector("main")!.inert).toBe(false);
  await act(async () => useApp.setState({ sidebarFolded: false }));

  // A first workspace, whoever made it: the steps are over, and the daemon is asked by the app itself.
  daemon.state = { ...daemon.state, phase: "steps" };
  await act(async () => void loadFirstRun());
  await until(() => !sidebar());
  daemon.state = { ...daemon.state, phase: "tips" };
  const first = { id: "first", slug: "first", title: null, state: "ready", activity: "idle", unread: false, running_tasks: 0, tickets: [], worktrees: [], position: 0, created_at: "2026-12-27T08:00:00Z" } as unknown as WorkspaceInfo;
  await act(async () => useApp.setState({ workspaces: { first }, selectedId: "first" }));
  await until(() => main() === "The conversation");
  expect(sidebar()).not.toBeNull();
});
