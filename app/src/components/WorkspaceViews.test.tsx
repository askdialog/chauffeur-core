import { expect } from "bun:test";
import type { ChatInfo, WorkspaceInfo } from "@chauffeur/protocol";
import { boardDaemon } from "@/test/boardDaemon";
import { domTest } from "@/test/dom";

const file = import.meta.path;
const at = (minute: number) => `2026-12-27T10:0${minute}:00Z`;
const workspace: WorkspaceInfo = {
  id: "ws", slug: "ws", title: null, path: "/tmp/ws", branch: "ws", parent_id: null,
  state: "ready", activity: "idle", explore: false, weekly_review: false, tickets: [], port_base: 0, port_count: 0,
  created_at: at(0), archived_at: null, last_error: null, unread: false,
  pinned: false, position: 0, running_tasks: 0, section_id: null, section: null, worktrees: [],
};
const chat = (id: string, fields: Partial<ChatInfo> = {}): ChatInfo => ({
  id, workspace_id: "ws", agent: "claude", model: null, effort: null, fast: false, ultracode: false, permission_mode: "auto",
  title: null, status: "idle", agent_session_id: "session", created_at: at(0), running_tasks: 0, closed: false,
  last_activity_at: at(5), mcp_servers: [], kind: "chat", ...fields,
});

domTest("the Tasks tab counts what waits for the user, else all that is open, and nothing when all is done", file, async ({ render, until }) => {
  const step = (id: string, status: "pending" | "done") => ({ id, text: id, status, created_at: at(0) });
  const daemon = await boardDaemon(
    async () => ({ steps: [step("s1", "done"), step("s2", "pending"), step("s3", "pending")], note: { text: "", version: 0 } }),
    undefined,
    (method) => (method === "chat.list" ? { chats: [] } : undefined),
  );
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: window.ResizeObserver });
  const { useApp } = await import("@/state/app");
  const { act } = await import("react");
  const { TasksProvider } = await import("./tasks/TasksProvider");
  const { WorkspaceViews } = await import("./WorkspaceViews");
  const chats = (audit: Partial<ChatInfo>) => ({ main: chat("main"), audit: chat("audit", { parent_chat: "main", ...audit }) });
  useApp.setState({ workspaces: { ws: workspace }, chats: chats({ status: "working" }), selectedChat: { ws: "main" }, tab: { ws: "tasks" } });
  const tab = () => document.querySelector('[data-view-tab="tasks"]');
  const attention = () => tab()?.querySelector('[data-testid="tasks-attention"]')?.getAttribute("title") ?? null;
  try {
    await render(<TasksProvider workspace={workspace} session={daemon.session}><WorkspaceViews workspace={workspace} session={daemon.session} setup={null} /></TasksProvider>);
    expect([...document.querySelectorAll("[data-view-tab]")].map((t) => t.getAttribute("data-view-tab")).slice(0, 2)).toEqual(["chat", "tasks"]);
    daemon.send({ type: "replayed" });
    await until(() => tab()?.textContent === "Tasks3");
    expect(attention()).toBeNull();
    daemon.chat("audit", { type: "permission_request", request_id: "p1", tool_name: "Bash", input: { command: "ls" }, title: null });
    daemon.chat("audit", { type: "status_changed", status: "needs_input" });
    await act(async () => useApp.setState({ chats: chats({ status: "needs_input" }) }));
    await until(() => tab()?.textContent === "Tasks1");
    expect(attention()).toBe("1 waiting for you");
    daemon.send({ type: "board_updated", board: { steps: [step("s1", "done")], note: { text: "", version: 0 } } });
    await act(async () => useApp.setState({ chats: chats({}) }));
    await until(() => tab()?.textContent === "Tasks");
  } finally {
    daemon.restore();
    Reflect.deleteProperty(globalThis, "ResizeObserver");
  }
});
