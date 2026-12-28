import { expect, mock, spyOn } from "bun:test";
import type { ChatInfo, ChatStatus, EventEnvelope, RoutineInfo, RoutineNotification, RoutineRunState, WaitResult, WorkspaceInfo } from "@chauffeur/protocol";
import { DEFAULT_LAYOUT } from "@/lib/splitLayout";
import { domTest } from "@/test/dom";

/** The installed Mac app: gives the banners it sends. */
function mac() {
  const banners: Record<string, unknown>[] = [];
  Object.defineProperty(navigator, "platform", { value: "MacIntel" });
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" } },
    transformCallback: () => 1,
    async invoke(command: string, args: Record<string, unknown>) {
      if (command === "send_banner") banners.push(args);
      if (command === "take_slack_links") return [];
    },
  };
  return banners;
}

domTest("a banner says what the agent last wrote or asks, under the workspace's name", import.meta.path, async () => {
  const banners = mac();
  Object.defineProperty(document, "hasFocus", { value: () => false });
  const { client, startApp } = await import("./app");
  const start = spyOn(client, "start").mockImplementation(() => {});
  const subscribe = spyOn(client, "subscribe");
  let said: Partial<WaitResult> | Error = {};
  const asked: unknown[] = [];
  const rpc = spyOn(client, "call").mockImplementation((async (method: string, params: unknown) => {
    if (method !== "workspace.wait") return {};
    asked.push(params);
    if (said instanceof Error) throw said;
    return { last_text: null, open_requests: [], ...said };
  }) as never);

  try {
    startApp();
    const onRegistry = subscribe.mock.calls[0][1];
    const announce = (event: unknown) =>
      onRegistry({ seq: null, ts: "2026-12-23T10:00:00Z", event: { scope: "registry", event } } as EventEnvelope);
    const settled = async (count: number) => {
      for (let i = 0; i < 100 && banners.length < count; i++) await Bun.sleep(5);
      return banners.at(-1);
    };
    const chat = (status: ChatStatus) =>
      announce({ type: "chat_upserted", chat: { id: "c", workspace_id: "w", agent: "claude", title: "Can you look at this list and…", status, mcp_servers: [] } as unknown as ChatInfo });
    announce({ type: "workspace_upserted", workspace: { id: "w", slug: "quiet-otter", title: "Price filter", state: "ready", activity: "working" } as WorkspaceInfo });

    chat("working");
    said = { last_text: "## Done\n\nThe filter uses the **discounted** price." };
    chat("idle");
    expect(await settled(1)).toMatchObject({ title: "Price filter", subtitle: "Claude finished", body: "The filter uses the discounted price." });
    expect(asked).toEqual([{ workspace: "c", timeout_secs: 0 }]);

    chat("working");
    said = { last_text: "Before I go on", open_requests: [{ chat_id: "c", request: { type: "question", request_id: "r", questions: [{ question: "Reindex staging?" }] } }] } as unknown as WaitResult;
    chat("needs_input");
    expect(await settled(2)).toMatchObject({ subtitle: "Claude needs your input", body: "Reindex staging?" });

    // The daemon cannot say: the banner still goes, as before.
    said = new Error("connection lost");
    chat("working");
    chat("idle");
    expect(await settled(3)).toMatchObject({ subtitle: "Claude finished", body: "Can you look at this list and…" });
  } finally {
    rpc.mockRestore();
    subscribe.mockRestore();
    start.mockRestore();
  }
});

domTest("what became of a run is told under its automation's name, in its agent's words, and a login once", import.meta.path, async () => {
  const banners = mac();
  Object.defineProperty(document, "hasFocus", { value: () => false });
  const { client, startApp } = await import("./app");
  spyOn(client, "start").mockImplementation(() => {});
  const subscribe = spyOn(client, "subscribe");
  spyOn(client, "call").mockImplementation((async (method: string) => (method === "workspace.wait" ? { last_text: "I read the **tickets**.", open_requests: [] } : {})) as never);
  startApp();
  const announce = (event: unknown) => subscribe.mock.calls[0]![1]({ seq: null, ts: "2026-12-27T10:00:00Z", event: { scope: "registry", event } } as EventEnvelope);
  announce({ type: "workspace_upserted", workspace: { id: "w", slug: "routine-triage", title: null, state: "ready", activity: "working" } as WorkspaceInfo });
  /** The daemon tells of the routine, then of its run's chat. */
  const ends = async (state: RoutineRunState, told: RoutineNotification, summary?: string) => {
    const before = banners.length;
    const chat = (status: ChatStatus, routine_notification?: RoutineNotification) =>
      announce({ type: "chat_upserted", chat: { id: "c", workspace_id: "w", agent: "claude", status, routine_notification, mcp_servers: [] } as unknown as ChatInfo });
    chat("working");
    announce({ type: "routine_upserted", routine: { id: "r", workspace_id: "w", spec: { name: "Morning triage" }, last_run: { chat_id: "c", state, summary } } as unknown as RoutineInfo });
    chat("idle", told);
    for (let i = 0; i < 40 && banners.length === before; i++) await Bun.sleep(5);
    return banners.slice(before);
  };
  expect(await ends("done", "finished", "Three tickets sorted.")).toMatchObject([{ title: "Morning triage", subtitle: "Done", body: "Three tickets sorted." }]);
  expect(await ends("partial", "partial", "Sorted, not the costs.")).toMatchObject([{ subtitle: "Partly done", body: "Sorted, not the costs." }]);
  expect(await ends("blocked", "blocked", "The tickets cannot be read.")).toMatchObject([{ subtitle: "Blocked", body: "The tickets cannot be read." }]);
  expect(await ends("undeclared", "undeclared")).toMatchObject([{ title: "Morning triage", subtitle: "Result not declared", body: "I read the tickets." }]);
  expect(await ends("retries", "silent")).toEqual([]);

  const login = (routine_notification?: RoutineNotification) => {
    const last_run = { chat_id: "c", state: "works", logins: [{ name: "aws", label: "AWS (staging)" }] };
    announce({ type: "routine_upserted", routine: { id: "r", workspace_id: "w", spec: { name: "Morning triage" }, last_run } as unknown as RoutineInfo, routine_notification });
  };
  const before = banners.length;
  login("login");
  login();
  await Bun.sleep(40);
  expect(banners.slice(before)).toMatchObject([{ title: "Morning triage", subtitle: "Waits for a login", body: "It goes on without AWS (staging) until you log in" }]);
});

/** The Mac app with its window in front, on workspace `a`, whose agent works in chat `c`. */
async function inFront() {
  const banners = mac();
  document.hasFocus = () => true;
  const { client, startApp, useApp } = await import("./app");
  // Loaded by the first banner otherwise, which would come later than the others.
  await import("@tauri-apps/api/core");
  spyOn(client, "start").mockImplementation(() => {});
  const subscribe = spyOn(client, "subscribe");
  spyOn(client, "call").mockImplementation((async (method: string) => (method === "workspace.wait" ? { last_text: "Done.", open_requests: [] } : {})) as never);
  startApp();
  const ws = (id: string) => ({ id, slug: id, title: id, state: "ready", activity: "idle" }) as WorkspaceInfo;
  useApp.setState({ workspaces: { a: ws("a"), b: ws("b") }, selectedId: "a" });
  /** The daemon tells what that chat is at. */
  const tell = (status: ChatStatus) => {
    const chat = { id: "c", workspace_id: "a", agent: "claude", title: "Fix it", status, mcp_servers: [], created_at: "2026-12-27T08:00:00Z" } as unknown as ChatInfo;
    subscribe.mock.calls[0][1]({ seq: null, ts: "2026-12-27T10:00:00Z", event: { scope: "registry", event: { type: "chat_upserted", chat } } } as EventEnvelope);
  };
  return {
    useApp,
    tell,
    /** How many banners the end of its turn sends. */
    async ends() {
      const before = banners.length;
      tell("working");
      tell("idle");
      await Bun.sleep(20);
      return banners.length - before;
    },
  };
}

domTest("with the app in front, a banner tells what ends out of the user's sight, and only that", import.meta.path, async () => {
  const { ends, useApp } = await inFront();
  const { coverWindow } = await import("@/lib/windowCover");
  expect(await ends()).toBe(0);
  // Behind a dialog, or a picture full screen.
  const uncover = coverWindow();
  expect(await ends()).toBe(1);
  uncover();
  useApp.setState({ selectedId: "b" });
  expect(await ends()).toBe(1);
  // Open beside the Office's scene, though the other is still selected, and its workspace left on its files.
  useApp.setState({ officeShown: true, officeChat: { workspace: "a" }, tab: { a: "files" } });
  expect(await ends()).toBe(0);
});

domTest("a chat in the side pane is in sight as one in the middle; behind other views, it is not", import.meta.path, async () => {
  const { ends, useApp } = await inFront();
  useApp.setState({ tab: { a: "terminal" }, split: { a: { ...DEFAULT_LAYOUT, side: "chat" } } });
  expect(await ends()).toBe(0);
  // The side pane waits for room.
  useApp.setState({ splitNarrow: { a: true } });
  expect(await ends()).toBe(1);
  useApp.setState({ splitNarrow: {}, split: {} });
  expect(await ends()).toBe(1);
});

domTest("an agent at work is told of at each step: what is on screen is looked up only once there is something to tell", import.meta.path, async () => {
  const { shownChat, ...tabs } = await import("@/lib/chatTabs");
  const lookup = mock(shownChat);
  void mock.module("@/lib/chatTabs", () => ({ ...tabs, shownChat: lookup }));
  const { tell } = await inFront();
  for (let step = 0; step < 20; step++) tell("working");
  expect(lookup).toHaveBeenCalledTimes(0);
  tell("idle");
  expect(lookup).toHaveBeenCalledTimes(1);
});
