import { expect, spyOn } from "bun:test";
import type { ChatInfo, WorkspaceInfo } from "@chauffeur/protocol";
import type { ResultCard } from "@/lib/resultCard";
import { domTest } from "@/test/dom";

const card = (title: string, more: Partial<ResultCard> = {}): ResultCard => ({
  title, source: "shop", environment: "Staging", tone: "attention", query: `select '${title}'`, columns: ["n"], rows: [["1"]],
  truncated: false, read_at: "2026-12-23T08:38:00Z", page: "databases", origin: null, ...more,
});
const workspace = { id: "w", slug: "w", title: "Checkout", state: "ready", created_at: "2026-12-01T00:00:00Z", worktrees: [] } as unknown as WorkspaceInfo;
const chat = { id: "c", workspace_id: "w", title: "Pay", closed: false, kind: "chat", created_at: "2026-12-01T00:00:00Z" } as unknown as ChatInfo;

domTest("the last results stay at hand, each once, the newest first", import.meta.path, async () => {
  const { keepResult, useResults } = await import("./results");
  for (const title of ["a", "b", "c", "d", "e", "f", "g"]) keepResult(card(title));
  keepResult(card("c", { rows: [["2"]] }));
  expect(useResults.getState().recent.map((one) => [one.title, one.rows[0]![0]])).toEqual([["c", "2"], ["g", "1"], ["f", "1"], ["e", "1"], ["d", "1"]]);
});

domTest("a result given to a chat waits in its composer, after what was attached there, and the chat shows: nothing is sent", import.meta.path, async () => {
  const { client, useApp } = await import("./app");
  const { addToChat, resultTo, useResults } = await import("./results");
  const { drafts } = await import("@/lib/drafts");
  const sent: string[] = [];
  spyOn(client, "call").mockImplementation((async (method: string) => void sent.push(method)) as never);
  useApp.setState({ page: "databases", workspaces: { w: workspace }, chats: { c: chat }, selectedId: null, tab: { w: "files" } });
  drafts.setText("c", "Start with these.");
  addToChat(card("a"));
  expect(useResults.getState().adding?.title).toBe("a");
  await resultTo({ workspace, chat, at: "" });
  addToChat(card("b"));
  await resultTo({ workspace, chat, at: "" });
  expect(drafts.files("c").map((file) => file.name)).toEqual(["a.result", "b.result"]);
  expect(drafts.text("c")).toBe("Start with these.");
  expect(useApp.getState()).toMatchObject({ page: null, selectedId: "w", selectedChat: { w: "c" }, tab: { w: "chat" } });
  expect(useResults.getState().adding).toBeNull();
  expect(sent).not.toContain("chat.send");
});

domTest("a workspace without a conversation gets one for the result; when it cannot, the result is still to add", import.meta.path, async () => {
  const { client, useApp } = await import("./app");
  const { addToChat, resultTo, useResults } = await import("./results");
  const { drafts } = await import("@/lib/drafts");
  let refuse = true;
  spyOn(client, "call").mockImplementation((async (method: string) => {
    if (method !== "chat.create") return undefined;
    if (refuse) throw new Error("the workspace is archived");
    return chat;
  }) as never);
  useApp.setState({ page: "databases", workspaces: { w: workspace }, chats: {} });
  addToChat(card("a"));
  await resultTo({ workspace, chat: null, at: "" });
  expect(useResults.getState().adding?.title).toBe("a");
  expect(useApp.getState().page).toBe("databases");
  refuse = false;
  await resultTo({ workspace, chat: null, at: "" });
  expect(drafts.files("c").map((file) => file.name)).toEqual(["a.result"]);
  expect(useApp.getState()).toMatchObject({ page: null, selectedId: "w", selectedChat: { w: "c" } });
});

domTest("a card opens the page it came from on that very result, which the sidebar's entry does not", import.meta.path, async () => {
  const { showPage, useApp } = await import("./app");
  const { openResult } = await import("./results");
  openResult(card("a"));
  expect(useApp.getState()).toMatchObject({ page: "databases", opened: { title: "a" } });
  showPage("databases");
  expect(useApp.getState()).toMatchObject({ page: "databases", opened: null });
});

domTest("a page goes with its extension", import.meta.path, async () => {
  const { applyExtensions, client, showPage, useApp } = await import("./app");
  spyOn(client, "call").mockImplementation((async () => ({ configured: false })) as never);
  const database = (enabled: boolean) => [{ id: "database", name: "Database", description: "", publisher: "", version: "0.33.0", enabled, capabilities: [], package: { desired_installed: true } }] as never;
  applyExtensions(database(true));
  showPage("databases");
  applyExtensions(database(true));
  expect(useApp.getState().page).toBe("databases");
  applyExtensions(database(false));
  expect(useApp.getState().page).toBeNull();
  // The app's own pages stay.
  showPage("automations");
  applyExtensions(database(false));
  expect(useApp.getState().page).toBe("automations");
});

domTest("forgetting a source removes its results from the menu and the chat picker", import.meta.path, async () => {
  const { forgetResults, useResults } = await import("./results");
  const old = card("old", { origin: "before" });
  const current = card("current", { origin: "after" });
  useResults.setState({ recent: [old, current], adding: old });
  forgetResults((origin) => origin === "before", "database");
  expect(useResults.getState()).toMatchObject({ recent: [current], adding: null });
});

domTest("forgetting results never exposes another extension's origins", import.meta.path, async () => {
  const { forgetResults, useResults } = await import("./results");
  useResults.setState({ recent: [card("old")], adding: null });
  const seen: unknown[] = [];
  forgetResults((origin) => !!seen.push(origin), "office");
  expect(seen).toEqual([]);
});

domTest("leaving the Inbox restores the result on its page", import.meta.path, async () => {
  const { showPage, leaveInbox, useApp } = await import("./app");
  const result = card("before");
  showPage("databases", null, result);
  showPage("inbox");
  leaveInbox();
  expect(useApp.getState().opened).toEqual(result);
});

domTest("an unavailable page explains why an old result cannot open", import.meta.path, async ({ render }) => {
  const { useApp } = await import("./app");
  const { openResult } = await import("./results");
  const { ExtensionPageView } = await import("@/extensions");
  const { createElement } = await import("react");
  useApp.setState({ extensions: [] });
  openResult(card("old"));
  await render(createElement(ExtensionPageView, { page: "databases" }));
  expect(document.body.textContent).toContain("unavailable");
});

domTest("extension questions follow the daemon's agent overrides", import.meta.path, async () => {
  const { applySettings, useApp } = await import("./app");
  const { appSettings } = await import("@/test/settings");
  applySettings(appSettings({ default_agent: "codex" }));
  expect(useApp.getState().agentOverride).toBe("codex");
  applySettings(appSettings({ default_model: "custom", chat_default: { agent: "codex", model: "", fast: false } }));
  expect(useApp.getState().agentOverride).toBe("claude");
  applySettings(appSettings());
  expect(useApp.getState().agentOverride).toBeUndefined();
});
