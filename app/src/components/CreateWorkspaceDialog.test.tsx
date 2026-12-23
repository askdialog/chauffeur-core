import { expect, spyOn } from "bun:test";
import type { ChatInfo, WorkspaceInfo } from "@chauffeur/protocol";
import { act } from "react";
import { deferred, domTest } from "@/test/dom";
import { repo } from "@/test/repos";

const workspace: WorkspaceInfo = {
  id: "ws", slug: "ws", title: null, path: "/tmp/ws", branch: "ws", parent_id: null,
  state: "ready", activity: "idle", explore: false, weekly_review: false, tickets: [], port_base: 0, port_count: 0,
  created_at: "2026-11-16T00:00:00Z", archived_at: null, last_error: null, unread: false,
  pinned: false, position: 0, running_tasks: 0, section_id: null, section: null, worktrees: [],
};
const chat: ChatInfo = {
  id: "source", workspace_id: workspace.id, kind: "chat", agent: "claude", model: "claude-opus-5-5", effort: null,
  fast: false, ultracode: false, permission_mode: "auto", title: null, status: "idle", agent_session_id: null,
  created_at: workspace.created_at, running_tasks: 0, closed: false, last_activity_at: null, mcp_servers: [],
};
const rule = { parent_agent: "claude", parent_model: "opus", child_agent: "codex", child_model: "gpt" };
const settings = { linear: { enabled: false }, workspaces: {}, child_models: { enabled: true, rules: [rule] } };
const submit = '[data-testid="create-workspace"]';

domTest("a retry keeps its initiating chat and distinguishes a rule from an explicit pick", import.meta.path, async ({ render, click, until }) => {
  const { client, useApp, openCreate } = await import("@/state/app");
  const { CreateWorkspaceDialog } = await import("./CreateWorkspaceDialog");
  const loaded = deferred<typeof settings>();
  const tabs = deferred<ChatInfo[]>();
  const catalog = [{ agent: "claude" as const, error: null, models: [{
    id: "opus", resolved: "claude-opus-5-5", name: "Opus", is_default: true,
    description: "", supports_fast: false, efforts: [], default_effort: null,
  }] }];
  const catalogLoaded = deferred<typeof catalog>();
  const favorite = { agent: "claude" as const, model: "sonnet", effort: "high", fast: true };
  useApp.setState({
    workspaces: { ws: workspace }, selectedId: "ws", chats: {}, repos: [repo("shop", true)],
    loadout: [favorite], selectedChat: { ws: "source" }, models: null,
  });
  const call = spyOn(client, "call").mockImplementation(async (method) => {
    if (method === "chat.list") return { chats: await tabs.promise };
    if (method === "settings.get") return loaded.promise;
    if (method === "workspace.create") return { workspace: { ...workspace, id: "child" }, chat: null };
    if (method === "models.list") return { agents: await catalogLoaded.promise };
    if (method === "commands.list") return { commands: [] };
    return {};
  });
  try {
    openCreate(true, false, "ws");
    await render(<CreateWorkspaceDialog />);
    expect(document.querySelector<HTMLButtonElement>(submit)?.disabled).toBe(true);
    await act(async () => loaded.resolve(settings));
    expect(document.querySelector<HTMLButtonElement>(submit)?.disabled).toBe(true);
    await act(async () => tabs.resolve([chat]));
    expect(document.querySelector<HTMLButtonElement>(submit)?.disabled).toBe(true);
    await act(async () => catalogLoaded.resolve(catalog));
    await until(() => document.body.textContent?.includes("Parent exception: Claude · Opus") === true);
    expect(document.querySelector('[data-testid="model-picker"]')?.textContent).toContain("gpt");
    await click(submit);
    const params = () => call.mock.calls.filter(([method]) => method === "workspace.create").at(-1)?.[1];
    expect(params()).toMatchObject({ parent: "ws", parent_chat_id: "source" });
    expect(params()).not.toHaveProperty("agent");
    const draft = useApp.getState().creations.child;
    expect(draft.choice).toBeNull();
    await act(async () => useApp.setState({ createRetry: { draft, error: "setup failed" }, createOpen: true }));
    await until(() => document.body.textContent?.includes("Parent exception: Claude · Opus") === true);
    await click('[data-testid="model-picker"]');
    await click('[data-popover] [role="option"]');
    await click(submit);
    expect(params()).toMatchObject({ parent_chat_id: "source", ...favorite });
    const overridden = useApp.getState().creations.child;
    expect(overridden.choice).toEqual(favorite);
    await act(async () => useApp.setState({ createRetry: { draft: overridden, error: "setup failed" }, createOpen: true }));
    await until(() => document.body.textContent?.includes("Model overridden") === true);
    await click(submit);
    expect(params()).toMatchObject({ parent_chat_id: "source", ...favorite });

    await act(async () => openCreate(true, false, "ws"));
    await click(submit);
    expect(params()).toMatchObject({ ...favorite });
    expect(params()).toMatchObject({ parent_chat_id: undefined });
  } finally { call.mockRestore(); }
});

domTest("a child without a selected parent chat previews its own default and leaves fallbacks to the daemon", import.meta.path, async ({ render, click, until }) => {
  const { client, useApp, openCreate } = await import("@/state/app");
  const { CreateWorkspaceDialog } = await import("./CreateWorkspaceDialog");
  const primary = { agent: "codex", model: "sol", effort: "medium", fast: true };
  const chatDefault = { agent: "claude" as const, model: "sonnet", fast: false };
  useApp.setState({ workspaces: { ws: workspace }, selectedId: null, chats: {}, models: [], loadout: [chatDefault], repos: [repo("shop", true)] });
  const call = spyOn(client, "call").mockImplementation(async (method) => {
    if (method === "settings.get") return {
      ...settings, chat_default: chatDefault,
      child_models: { enabled: true, rules: [], default: primary, fallbacks: [chatDefault] },
    };
    if (method === "workspace.create") return { workspace: { ...workspace, id: "child" }, chat: null };
    if (method === "commands.list") return { commands: [] };
    return {};
  });
  try {
    openCreate(true, false, "ws");
    await render(<CreateWorkspaceDialog />);
    await until(() => document.body.textContent?.includes("Fallbacks enabled") === true);
    expect(document.querySelector('[data-testid="model-picker"]')?.textContent).toContain("sol");
    await click(submit);
    const params = call.mock.calls.find(([method]) => method === "workspace.create")?.[1];
    expect(params).toMatchObject({ parent: "ws" });
    for (const key of ["agent", "model", "effort", "fast"]) expect(params).not.toHaveProperty(key);
  } finally { call.mockRestore(); }
});
