import { expect, spyOn } from "bun:test";
import type { WorkspaceInfo } from "@chauffeur/protocol";
import { act, type ReactNode } from "react";
import type { AppState } from "./app";
import { DEFAULT_LAYOUT } from "@/lib/splitLayout";
import { deferred, domTest } from "@/test/dom";

// What an agent finished is read once its conversation is before the user, and only then
// (`conversationInFront`): whatever way it came there, or something went away from over it.

const ws = (id: string, more: Partial<WorkspaceInfo> = {}) =>
  ({ id, slug: id, title: id, state: "ready", activity: "idle", unread: false, pinned: false, parent_id: null, section_id: null, tickets: [], worktrees: [], position: 0, running_tasks: 0, created_at: "2026-12-27T08:00:00Z", ...more }) as unknown as WorkspaceInfo;

type Render = (children: ReactNode) => Promise<void>;

/** The app started on a daemon that says what was read and records what it is asked, its window in front, on workspace `a`. */
async function started(render: Render, given: Partial<AppState> = {}, answers: Record<string, unknown> = {}) {
  Object.assign(globalThis, {
    CSS: window.CSS,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle.bind(window),
  });
  document.hasFocus = () => true;
  const app = await import("./app");
  const { useReadInFront } = await import("./reading");
  const { client, useApp } = app;
  spyOn(client, "start").mockImplementation(() => {});
  const subscribe = spyOn(client, "subscribe").mockReturnValue({ lastSeq: null, close: () => {} } as never);
  const tell = (workspace: WorkspaceInfo) =>
    subscribe.mock.calls[0][1]({ seq: null, ts: "2026-12-27T12:00:00Z", event: { scope: "registry", event: { type: "workspace_upserted", workspace } } });
  const rpc = spyOn(client, "call").mockImplementation((async (method: string, params: { workspace: string }) => {
    if (method === "workspace.seen") tell(ws(params.workspace));
    return answers[method] ?? {};
  }) as never);
  /** What the user or the daemon does, then the window drawn. */
  const go = (what: () => unknown) => act(async () => void (await what()));
  app.startApp();
  /** The window as the app draws it, with `over` it something that takes it whole. */
  function Drawn({ over }: { over: ReactNode }) {
    useReadInFront();
    return over;
  }
  const draw = (over: ReactNode = null) => render(<Drawn over={over} />);
  await draw();
  await go(() => useApp.setState({ connection: { status: "open" } as never, workspacesLoaded: true, workspaces: { a: ws("a"), b: ws("b"), c: ws("c") }, selectedId: "a", ...given }));
  return {
    ...app,
    go,
    draw,
    /** The workspaces read since the last time it was asked. */
    read() {
      const ids = rpc.mock.calls.filter(([method]) => method === "workspace.seen").map(([, params]) => (params as { workspace: string }).workspace);
      rpc.mockClear();
      return ids;
    },
    /** Its agent has finished. */
    finishes: (id: string) => go(() => tell(ws(id, { unread: true }))),
  };
}

domTest("what comes in the workspace before the user is read at once, each time", import.meta.path, async ({ render }) => {
  const { finishes, read } = await started(render);
  await finishes("b");
  expect(read()).toEqual([]);
  await finishes("a");
  expect(read()).toEqual(["a"]);
  await finishes("a");
  expect(read()).toEqual(["a"]);
});

domTest("in the Office, the chat open beside the scene is what is read, not the workspace selected behind", import.meta.path, async ({ render }) => {
  // Left on its files: beside the scene, its chat shows all the same.
  const { finishes, go, openOfficeChat, read, showOffice } = await started(render, { officeEnabled: true, tab: { b: "files" } });
  await go(() => showOffice(true));
  await finishes("a");
  await finishes("b");
  expect(read()).toEqual([]);
  // Opened with its news there already, then as more comes.
  await go(() => openOfficeChat({ workspace: "b" }));
  expect(read()).toEqual(["b"]);
  await finishes("b");
  expect(read()).toEqual(["b"]);
  await go(() => openOfficeChat(null));
  await finishes("b");
  expect(read()).toEqual([]);
  await go(() => showOffice(false));
  expect(read()).toEqual(["a"]);
});

domTest("a workspace chosen, or gone back or forward to, leaves the Linear Map, and is read as it shows", import.meta.path, async ({ render }) => {
  const { finishes, go, goInHistory, goToWorkspace, read, useApp } = await started(render);
  await go(() => goToWorkspace("b"));
  await go(() => goToWorkspace("a"));
  for (const [how, leave, to] of [["chosen", () => goToWorkspace("c"), "c"], ["back", () => goInHistory(-1), "a"], ["forward", () => goInHistory(1), "c"]] as const) {
    await go(() => useApp.setState({ linearMapShown: true }));
    await finishes(to);
    expect([how, read()]).toEqual([how, []]);
    await go(leave);
    expect(useApp.getState()).toMatchObject({ linearMapShown: false, selectedId: to });
    expect([how, read()]).toEqual([how, [to]]);
  }
});

domTest("Check for Updates… goes from a view that takes the window to its card at once: nothing shows in between, nor is read", import.meta.path, async ({ render }) => {
  const update = { current: "0.9.0", available: "0.10.0", phase: "idle", error: null, releases_url: null };
  const { closeSidebarOver, finishes, go, read, useApp } = await started(render, { sidebarFolded: true }, { "update.check": update });
  const { checkForUpdates } = await import("@/lib/checkForUpdates");
  const { workspaceInFront } = await import("@/lib/workspaceInFront");
  for (const view of ["officeShown", "linearMapShown"] as const) {
    await go(() => useApp.setState({ [view]: true }));
    await finishes("a");
    const passed: Array<string | null> = [];
    const stop = useApp.subscribe((s) => passed.push(workspaceInFront(s)));
    await go(checkForUpdates);
    stop();
    expect([view, passed.filter(Boolean), read()]).toEqual([view, [], []]);
    expect(useApp.getState()).toMatchObject({ [view]: false, sidebarOver: { card: "update-card" } });
    await go(closeSidebarOver);
    expect([view, read()]).toEqual([view, ["a"]]);
  }
  // The sidebar open, its card shows beside the workspace, which is back in front.
  await go(() => useApp.setState({ sidebarFolded: false, linearMapShown: true }));
  await finishes("a");
  await go(checkForUpdates);
  expect([useApp.getState().sidebarOver, read()]).toEqual([null, ["a"]]);
});

domTest("behind a brand's editor, nothing is read until it is closed; an archive does not close it", import.meta.path, async ({ render }) => {
  const { closeBrandEditor, finishes, go, openBrandEditor, read, upsertWorkspace, useApp } = await started(render);
  // Its chat lives in a workspace of its own, that no list shows.
  const edit = () => go(() => openBrandEditor({ id: "shop", name: "Shop" }, { id: "brand-chat", workspace_id: "brands", mcp_servers: [] } as never));
  await edit();
  await finishes("a");
  expect(read()).toEqual([]);
  await go(closeBrandEditor);
  expect(read()).toEqual(["a"]);
  await edit();
  await finishes("b");
  await finishes("c");
  await go(() => upsertWorkspace(ws("a", { state: "archiving" })));
  expect(useApp.getState().selectedId).not.toBe("a");
  expect(useApp.getState().brandEditor).not.toBeNull();
  expect(read()).toEqual([]);
});

domTest("behind a dialog of the app, nothing is read until it is closed", import.meta.path, async ({ render }) => {
  // They cover it from the start, what they ask the daemon not answered yet.
  const { draw, finishes, go, openCreate, openSettings, openSwitcher, read, showFindRoutines, showNewRoutine } = await started(render, {}, { "settings.get": new Promise(() => {}) });
  const { CreateWorkspaceDialog } = await import("@/components/CreateWorkspaceDialog");
  const { FindRoutinesDialog } = await import("@/components/FindRoutinesDialog");
  const { NewRoutineDialog } = await import("@/components/NewRoutineDialog");
  const { QuickSwitcher } = await import("@/components/QuickSwitcher");
  const { SettingsDialog } = await import("@/components/SettingsDialog");
  const { SpotlightGuide } = await import("@/components/SpotlightExclusion");
  const { TransferBatch } = await import("@/components/TransferBatch");
  const { useSpotlight } = await import("./spotlight");
  const { openBatch, useTransfers } = await import("./transfers");
  useTransfers.setState({ batch: { machine: "worker", items: [] } });
  await draw(<><CreateWorkspaceDialog /><QuickSwitcher /><SettingsDialog /><FindRoutinesDialog /><NewRoutineDialog /><TransferBatch /><SpotlightGuide /></>);
  const dialogs = {
    "New workspace": openCreate,
    "the search": openSwitcher,
    Settings: openSettings,
    "Find automations": showFindRoutines,
    "a new automation": showNewRoutine,
    "the transfers": openBatch,
    "Spotlight's guide": (guide: boolean) => useSpotlight.setState({ guide }),
  };
  for (const [name, open] of Object.entries(dialogs)) {
    await go(() => open(true));
    await finishes("a");
    expect([name, read()]).toEqual([name, []]);
    await go(() => open(false));
    expect([name, read()]).toEqual([name, ["a"]]);
  }
});

domTest("nor behind anything else over the whole window: what the user leaves from there stays to be read", import.meta.path, async ({ render, click, until }) => {
  const slide = { file: "01.html", title: "Title", notes: "", skip: false, url: "http://slides.test/01.html", version: "1" };
  const { draw, finishes, go, goToWorkspace, read } = await started(render, {}, {
    "deck.read": { path: "deck.json", title: "Q3", width: 1920, height: 1080, brand_changed: false, slides: [slide] },
    "deliverables.versions": [],
    "files.comments": { path: "", comments: [], author: { name: "Me", email: "me@x" } },
  });
  const { DeckReader } = await import("@/components/deck/DeckReader");
  const { FullScreenSection, PresentScreens } = await import("@/components/design/CanvasOverlays");
  const { Lightbox } = await import("@/components/Lightbox");
  const { Modal } = await import("@/components/ui");
  const none = () => {};
  const screen = { file: "home.html", label: "Home", width: 390, height: 844, url: "http://screens.test/home.html", version: "1" } as never;
  const covers: Array<[string, ReactNode, (() => Promise<void>)?]> = [
    ["a workspace's dialog", <Modal open onClose={none} title="Create the pull request">Title</Modal>],
    ["a picture", <Lightbox images={[{ src: "data:,", name: "Shot" }]} onClose={none} />],
    ["screens, full screen", <FullScreenSection section={{ title: "Checkout", screens: [screen], unsorted: false }} onClose={none} />],
    ["screens, presented", <PresentScreens steps={[{ section: "Checkout", screen }]} start={0} published={{}} onClose={none} />],
    [
      "a deck, presented",
      <DeckReader workspaceId="a" chat={null} document={{ title: "Q3", path: "deck.json", exports: [], kind: "deck" }} revision={0} expanded={false} onExpand={none} onClose={none} />,
      async () => {
        await until(() => !!document.querySelector('[data-testid="deck-present"]:not(:disabled)'));
        await click('[data-testid="deck-present"]');
      },
    ],
  ];
  for (const [name, view, present] of covers) {
    await go(() => goToWorkspace("a"));
    await draw(view);
    await present?.();
    read();
    await finishes("a");
    await finishes("b");
    // ⌘2 acts from there.
    await go(() => goToWorkspace("b"));
    expect([name, read()]).toEqual([name, []]);
    await draw();
    expect([name, read()]).toEqual([name, ["b"]]);
  }
});

domTest("a conversation is read in whichever pane shows it, not while other views hide it", import.meta.path, async ({ render }) => {
  const { finishes, go, read, setTab, useApp } = await started(render);
  const beside = { ...DEFAULT_LAYOUT, side: "chat" } as const;
  for (const [where, given, reads] of [
    ["beside a terminal", { tab: { a: "terminal" }, split: { a: beside } }, ["a"]],
    ["waiting for room beside a terminal", { tab: { a: "terminal" }, split: { a: beside }, splitNarrow: { a: true } }, []],
    ["behind the files", { tab: { a: "files" } }, []],
    ["behind two other views", { tab: { a: "files" }, split: { a: { ...DEFAULT_LAYOUT, side: "terminal" } } }, []],
  ] as Array<[string, Partial<AppState>, string[]]>) {
    await go(() => useApp.setState({ tab: {}, split: {}, splitNarrow: {}, ...given }));
    await finishes("a");
    expect([where, read()]).toEqual([where, reads]);
  }
  await go(() => setTab("a", "chat"));
  expect(read()).toEqual(["a"]);
});

domTest("an item of the Inbox opens on its conversation, known yet or not", import.meta.path, async ({ render }) => {
  const { finishes, go, read, useApp } = await started(render, { page: "inbox", tab: { b: "files" } });
  const { openItem } = await import("./inbox");
  await finishes("b");
  await go(() => openItem({ kind: "finished", workspace: useApp.getState().workspaces.b, chat: null } as never));
  expect(useApp.getState().tab.b).toBe("chat");
  expect(read()).toEqual(["b"]);
});

/** A view that crashes while `broken`, as the app draws it. */
async function fragile() {
  const { create } = await import("zustand");
  const state = create(() => ({ broken: false }));
  // React tells the console of each crash.
  spyOn(console, "error").mockImplementation(() => {});
  return {
    breaks: (broken: boolean) => state.setState({ broken }),
    View() {
      if (state((s) => s.broken)) throw new Error("no such step");
      return null;
    },
  };
}
const again = 'button:not([disabled])';

domTest("where a view crashed, nothing is read until it is back", import.meta.path, async ({ render, click }) => {
  const { draw, finishes, go, read } = await started(render);
  const { ErrorBoundary } = await import("@/components/ErrorBoundary");
  const { breaks, View } = await fragile();
  await draw(<ErrorBoundary><View /></ErrorBoundary>);
  await go(() => breaks(true));
  await finishes("a");
  expect(read()).toEqual([]);
  // Tried again too early.
  await click(again);
  expect(read()).toEqual([]);
  breaks(false);
  await click(again);
  expect(read()).toEqual(["a"]);
});

/** An extension's views, from a package that the app has installed. */
async function installed(id: "office" | "database", views: Record<string, unknown>) {
  const { setRegistryClient, setUiLoader } = await import("@/extensions/registry");
  const tag = { remove() {} };
  setUiLoader({ stylesheet: async () => tag, script: async () => ({ element: tag, contribution: views }) });
  setRegistryClient({
    call: async () => null,
    watch: (_id: unknown, _onEvent: unknown, onState: (state: unknown) => void) => {
      queueMicrotask(() => onState({ held: true, error: null }));
      return { close() {}, retry() {} };
    },
  } as never);
  // A version of Database that still has a tab in each workspace, rather than its page.
  return [{ id, name: id, version: "0.32.2", enabled: true, package: { phase: "installed", desired_installed: true, ui: { revision: "1", base_url: `http://${id}.test/`, script: "a.js", stylesheet: null, assets: "a" } } }] as never as NonNullable<AppState["extensions"]>;
}

domTest("the chat beside the Office's scene is read once the Office shows: not while it loads, nor where it crashed", import.meta.path, async ({ render, click, until }) => {
  const { breaks, View } = await fragile();
  const extensions = await installed("office", { global: View });
  const loading = deferred<unknown>();
  const { draw, finishes, go, read } = await started(
    render,
    { identity: { member: true } as never, extensions, officeEnabled: true, officeShown: true, officeChat: { workspace: "b" } },
    { "extensions.list": loading.promise, "office.state": { configured: true } },
  );
  const { GlobalExtensionView } = await import("@/extensions");
  await draw(<GlobalExtensionView id="office" />);
  expect(document.body.textContent).toContain("Loading Office");
  await finishes("b");
  expect(read()).toEqual([]);
  loading.resolve(extensions);
  await until(() => !document.body.textContent!.includes("Loading Office"));
  expect(read()).toEqual(["b"]);
  await go(() => breaks(true));
  expect(document.body.textContent).toContain("This view crashed");
  await finishes("b");
  expect(read()).toEqual([]);
  breaks(false);
  await click(again);
  expect(read()).toEqual(["b"]);
});

domTest("a view that crashed in the other pane hides nothing of the conversation beside it", import.meta.path, async ({ render, until }) => {
  const { breaks, View } = await fragile();
  breaks(true);
  const extensions = await installed("database", { workspace: View });
  const { draw, finishes, read } = await started(render, { extensions, tab: { a: "database" }, split: { a: { ...DEFAULT_LAYOUT, side: "chat" } } }, { "extensions.list": extensions });
  const { WorkspaceExtensionViews } = await import("@/extensions");
  await draw(<WorkspaceExtensionViews extensions={extensions} workspace={ws("a")} main="database" side="chat" slot={(_view, content) => content} />);
  await until(() => document.body.textContent!.includes("This view crashed"));
  await finishes("a");
  expect(read()).toEqual(["a"]);
});

domTest("a banner clicked while Settings is open leads to its chat, and reads nothing of the workspace left behind it", import.meta.path, async ({ render, until }) => {
  // The installed Mac app, whose banners are clicked outside of its window.
  const handlers: Array<(event: unknown) => void> = [];
  const heard: Record<string, (event: unknown) => void> = {};
  let clicked: string | null = null;
  Object.defineProperty(navigator, "platform", { value: "MacIntel" });
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" } },
    transformCallback: (handler: (event: unknown) => void) => handlers.push(handler) - 1,
    async invoke(command: string, args: { event: string; handler: number }) {
      if (command === "plugin:event|listen") heard[args.event] = handlers[args.handler];
      if (command === "take_slack_links") return [];
      return command === "take_banner_target" ? clicked : null;
    },
  };
  const chat = { id: "done", workspace_id: "b", agent: "claude", title: "Fix it", status: "idle", closed: false, mcp_servers: [], created_at: "2026-12-27T08:00:00Z" };
  const { draw, finishes, go, openSettings, read, useApp } = await started(render, {}, { "settings.get": new Promise(() => {}), "workspace.get": ws("b"), "chat.list": { chats: [chat] } });
  const { SettingsDialog } = await import("@/components/SettingsDialog");
  await draw(<SettingsDialog />);
  await go(() => openSettings());
  await finishes("a");
  clicked = JSON.stringify({ workspace: "b", chat: "done" });
  await go(() => heard["banner-click"]({}));
  await until(() => !useApp.getState().settingsOpen);
  expect(useApp.getState().selectedId).toBe("b");
  expect(read()).toEqual([]);
});

domTest("a workspace archived gives way to its neighbour, read where it shows, not behind a page or the Linear Map", import.meta.path, async ({ render }) => {
  const { go, read, upsertWorkspace, useApp } = await started(render);
  for (const [over, reads] of [[{ page: "inbox" }, []], [{ linearMapShown: true }, []], [{}, ["b"]]] as const) {
    const workspaces = { a: ws("a", { position: 2 }), b: ws("b", { position: 1, unread: true }) };
    await go(() => useApp.setState({ page: null, linearMapShown: false, selectedId: "a", workspaces, ...over }));
    await go(() => upsertWorkspace(ws("a", { position: 2, state: "archiving" })));
    expect(useApp.getState()).toMatchObject({ ...over, selectedId: "b" });
    expect([over, read()]).toEqual([over, [...reads]]);
  }
});

domTest("kept unread by the user, the workspace in front stays so until it is chosen again", import.meta.path, async ({ render }) => {
  const { finishes, go, openOfficeChat, read, selectWorkspace, setUnread, showOffice } = await started(render, { officeEnabled: true }, { "workspace.mark_unread": ws("a", { unread: true }) });
  const keep = async () => {
    await go(() => setUnread("a", true));
    await finishes("a");
    expect(read()).toEqual([]);
  };
  await keep();
  await go(() => selectWorkspace("a"));
  expect(read()).toEqual(["a"]);
  // Marked as read by hand, what comes next is read as before.
  await keep();
  await go(() => setUnread("a", false));
  read();
  await finishes("a");
  expect(read()).toEqual(["a"]);
  // Another's chat in the Office is not it.
  await keep();
  await go(() => showOffice(true));
  await go(() => openOfficeChat({ workspace: "b" }));
  await go(() => openOfficeChat(null));
  await go(() => showOffice(false));
  expect(read()).toEqual([]);
  await go(() => showOffice(true));
  await go(() => openOfficeChat({ workspace: "a" }));
  expect(read()).toEqual(["a"]);
});

domTest("behind another app's window, nothing is read; it is as the window comes back", import.meta.path, async ({ render }) => {
  const { finishes, go, read } = await started(render);
  document.hasFocus = () => false;
  await finishes("a");
  expect(read()).toEqual([]);
  document.hasFocus = () => true;
  await go(() => window.dispatchEvent(new window.Event("focus")));
  expect(read()).toEqual(["a"]);
});
