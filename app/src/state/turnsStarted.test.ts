import { expect, spyOn } from "bun:test";
import type { ChatInfo, ChatStatus, EventEnvelope } from "@chauffeur/protocol";
import { domTest } from "@/test/dom";

const chat = (id: string, status: ChatStatus): ChatInfo => ({
  id, workspace_id: "w", agent: "claude", model: null, effort: null, fast: false, ultracode: false, permission_mode: "auto", title: null, status,
  agent_session_id: null, created_at: "2026-12-27T10:00:00Z", running_tasks: 0, closed: false, last_activity_at: null, mcp_servers: [], kind: "chat",
});

domTest("the store knows since when a chat works, whatever told it, and forgets it with the chat", import.meta.path, async () => {
  const { client, removeChat, startApp, upsertChats, useApp } = await import("./app");
  const start = spyOn(client, "start").mockImplementation(() => {});
  const subscribe = spyOn(client, "subscribe");
  const rpc = spyOn(client, "call").mockImplementation((async () => ({})) as never);
  try {
    startApp();
    const onRegistry = subscribe.mock.calls[0][1];
    const announce = (minute: number, status: ChatStatus) =>
      onRegistry({ seq: null, ts: `2026-12-27T10:0${minute}:00Z`, event: { scope: "registry", event: { type: "chat_upserted", chat: chat("c", status) } } } as EventEnvelope);
    const started = () => useApp.getState().turnsStarted;
    // The daemon's time, not this window's: events missed while it was away come later.
    announce(1, "idle");
    announce(2, "working");
    announce(3, "needs_input");
    expect(started()).toEqual({ c: "2026-12-27T10:02:00Z" });
    // A call's answer names the chat too, at rest or not.
    upsertChats([chat("c", "working"), chat("d", "working")]);
    expect(started()).toEqual({ c: "2026-12-27T10:02:00Z" });
    announce(4, "idle");
    expect(started()).toEqual({});
    upsertChats([chat("c", "working")]);
    expect(Object.keys(started())).toEqual(["c"]);
    removeChat("c");
    expect(started()).toEqual({});
  } finally {
    rpc.mockRestore();
    subscribe.mockRestore();
    start.mockRestore();
  }
});

domTest("the chat on screen is the Chat view's tab, in either pane, and none while other views hide it", import.meta.path, async () => {
  const { chatOnScreen, setTab, upsertChats, useApp } = await import("./app");
  const { closeSplit, openOnSide, setSplitNarrow } = await import("./split");
  upsertChats([chat("c", "idle")]);
  const shown = () => chatOnScreen(useApp.getState(), "w");
  expect(shown()).toBe("c");
  setTab("w", "tasks");
  expect(shown()).toBeNull();
  openOnSide("w", "chat", "right");
  expect(shown()).toBe("c");
  // A window too small for the split shows the main pane alone.
  setSplitNarrow("w", true);
  expect(shown()).toBeNull();
  setSplitNarrow("w", false);
  closeSplit("w");
  expect(shown()).toBeNull();
});
