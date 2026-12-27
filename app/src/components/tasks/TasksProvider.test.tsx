import { expect, mock } from "bun:test";
import type { Board, ChatEvent, ChatInfo, WorkspaceInfo } from "@chauffeur/protocol";
import { boardDaemon } from "@/test/boardDaemon";
import { domTest } from "@/test/dom";

const file = import.meta.path;
const at = (minute: number) => `2026-12-27T10:${String(minute).padStart(2, "0")}:00Z`;

const workspace = (id: string, fields: Partial<WorkspaceInfo> = {}): WorkspaceInfo => ({
  id, slug: id, title: null, path: `/tmp/${id}`, branch: id, parent_id: null,
  state: "ready", activity: "idle", explore: false, weekly_review: false, tickets: [], port_base: 0, port_count: 0,
  created_at: at(0), archived_at: null, last_error: null, unread: false,
  pinned: false, position: 0, running_tasks: 0, section_id: null, section: null, worktrees: [], ...fields,
});
const own = workspace("ws");
const chat = (id: string, fields: Partial<ChatInfo> = {}): ChatInfo => ({
  id, workspace_id: "ws", agent: "claude", model: null, effort: null, fast: false, ultracode: false, permission_mode: "auto",
  title: null, status: "idle", agent_session_id: "session", created_at: at(0), running_tasks: 0, closed: false,
  last_activity_at: at(5), mcp_servers: [], kind: "chat", ...fields,
});
const delegated = (id: string, fields: Partial<ChatInfo> = {}) => chat(id, { parent_chat: "main", ...fields });

async function start(chats: ChatInfo[], board: Board = { steps: [], note: { text: "", version: 0 } }) {
  const daemon = await boardDaemon(async () => board, undefined, (method, { workspace: id }) =>
    method === "chat.list" ? { chats: [] } : method === "workspace.wait" ? { workspace: workspace(id as string), open_requests: [] } : undefined);
  const { useApp } = await import("@/state/app");
  const { act } = await import("react");
  useApp.setState({ workspaces: { ws: own }, chats: Object.fromEntries(chats.map((c) => [c.id, c])), selectedId: "ws", selectedChat: { ws: "main" } });
  daemon.send({ type: "replayed" });
  const update = (changed: ChatInfo) => act(async () => useApp.setState((s) => ({ chats: { ...s.chats, [changed.id]: changed } })));
  return { ...daemon, useApp, update };
}

domTest("the first task of a delegated chat opens the view beside the chat, once: closed, it stays so", file, async ({ render }) => {
  const { session, update, useApp, restore } = await start([chat("main")]);
  const { TasksOpener, TasksProvider } = await import("./TasksProvider");
  const { closeSplit } = await import("@/state/split");
  const { act } = await import("react");
  const side = () => useApp.getState().split.ws?.side ?? null;
  const show = (room: boolean | null) => render(<TasksProvider workspace={own} session={session}><TasksOpener workspaceId="ws" room={room} /></TasksProvider>);
  try {
    await show(true);
    expect(side()).toBeNull();
    // A task of the chat itself has its panel above the composer already.
    await update(chat("main", { status: "working", running_tasks: 1 }));
    expect(side()).toBeNull();
    await update(delegated("audit", { status: "working" }));
    expect([side(), useApp.getState().split.ws?.position, useApp.getState().tab.ws]).toEqual(["tasks", "right", "chat"]);
    await act(async () => closeSplit("ws"));
    await update(delegated("audit"));
    await update(delegated("audit", { status: "working" }));
    await update(delegated("pay", { status: "working" }));
    expect(side()).toBeNull();
  } finally {
    restore();
  }
});

domTest("a workspace come back to with its tasks under way opens the view as soon as its size is known", file, async ({ render }) => {
  const { session, useApp, restore } = await start([chat("main"), delegated("audit", { status: "working" })]);
  const { TasksOpener, TasksProvider } = await import("./TasksProvider");
  const show = (room: boolean | null) => render(<TasksProvider workspace={own} session={session}><TasksOpener workspaceId="ws" room={room} /></TasksProvider>);
  try {
    await show(null);
    expect(useApp.getState().split.ws?.side ?? null).toBeNull();
    await show(true);
    expect(useApp.getState().split.ws?.side).toBe("tasks");
  } finally {
    restore();
  }
});

domTest("without room as the first task comes the view stays closed, even once the window is wide enough; it opens at the next one", file, async ({ render }) => {
  const { session, update, useApp, restore } = await start([chat("main"), delegated("audit", { status: "working" })]);
  const { TasksOpener, TasksProvider } = await import("./TasksProvider");
  const side = () => useApp.getState().split.ws?.side ?? null;
  const show = (room: boolean | null) => render(<TasksProvider workspace={own} session={session}><TasksOpener workspaceId="ws" room={room} /></TasksProvider>);
  try {
    // The size of the view area is read after the first drawing.
    await show(null);
    await show(false);
    await show(true);
    expect(side()).toBeNull();
    await update(delegated("audit"));
    await update(delegated("audit", { status: "working" }));
    expect(side()).toBe("tasks");
  } finally {
    restore();
  }
});

domTest("the tokens of an answer draw no line again; a step only the line it is of", file, async ({ render, until }) => {
  // Each line of the view draws its agent's icon once each time it is drawn.
  const drawn: Record<string, number> = {};
  function AgentIcon({ agent }: { agent: string }) {
    drawn[agent] = (drawn[agent] ?? 0) + 1;
    return null;
  }
  mock.module("../AgentIcon", () => ({ AgentIcon }));
  const { session, chat: say, restore } = await start([chat("main", { status: "working" }), delegated("audit", { agent: "codex", status: "working" }), delegated("pay", { agent: "vibe", status: "working" })]);
  const { TasksProvider } = await import("./TasksProvider");
  const { TasksView } = await import("./TasksView");
  const { act } = await import("react");
  let told = 0;
  session.subscribe(() => told++);
  const lines = () => [...document.querySelectorAll('[data-group="working"] li')].map((line) => line.textContent);
  const send = (id: string, event: ChatEvent) => act(async () => {
    say(id, event);
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  try {
    await render(<TasksProvider workspace={own} session={session}><TasksView workspace={own} session={session} /></TasksProvider>);
    await until(() => lines().length === 2);
    const [before, toldBefore] = [{ ...drawn }, told];
    for (const text of ["First, ", "I ", "read ", "how "]) {
      for (const id of ["main", "audit"]) await send(id, { type: "text_delta", message_id: "m", text });
    }
    expect(told).toBeGreaterThan(toldBefore + 4);
    expect(drawn).toEqual(before);
    await send("audit", { type: "assistant_text", message_id: "m", text: "I read how the total is computed.", parent_tool_use_id: null });
    await until(() => !!lines()[0]?.includes("I read how the total is computed."));
    expect(drawn).toEqual({ codex: before.codex + 1, vibe: before.vibe });
  } finally {
    restore();
  }
});

domTest("the tasks are not even gathered again at the tokens of an answer", file, async ({ render }) => {
  const { session, chat: say, restore } = await start([chat("main", { status: "working" }), delegated("audit", { status: "working" })]);
  const { TasksProvider } = await import("./TasksProvider");
  const { act, Profiler } = await import("react");
  let gathered = 0;
  const token = (id: string, text: string) => act(async () => {
    say(id, { type: "text_delta", message_id: "m", text });
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  try {
    await render(<Profiler id="tasks" onRender={() => gathered++}><TasksProvider workspace={own} session={session}><div /></TasksProvider></Profiler>);
    for (const id of ["main", "audit"]) await token(id, "First, ");
    const before = gathered;
    for (const text of ["I ", "read ", "how "]) for (const id of ["main", "audit"]) await token(id, text);
    expect(gathered).toBe(before);
  } finally {
    restore();
  }
});

domTest("each child's chats are read once, as it comes, whether it waits already or not, and not again for the others", file, async ({ render }) => {
  const { session, calls, useApp, restore } = await start([chat("main")]);
  const { TasksProvider } = await import("./TasksProvider");
  const { act } = await import("react");
  const children = (...ids: string[]) => act(async () => useApp.setState({ workspaces: Object.fromEntries([own, ...ids.map((id) => workspace(id, { parent_id: "ws", activity: id === "fees" ? "needs_input" : "idle" }))].map((w) => [w.id, w])) }));
  try {
    await children("promo");
    await render(<TasksProvider workspace={own} session={session}><div /></TasksProvider>);
    await children("promo", "fees");
    await children("fees");
    expect(calls("chat.list").map((params) => params.workspace)).toEqual(["promo", "fees"]);
  } finally {
    restore();
  }
});
