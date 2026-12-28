import { expect, spyOn } from "bun:test";
import type { ChatInfo, WorkspaceInfo } from "@chauffeur/protocol";
import { act } from "react";
import type { ResultCard } from "@/lib/resultCard";
import { deferred, domTest } from "@/test/dom";

const card: ResultCard = {
  title: "Free shipping yesterday", source: "shop", environment: "Production", tone: "danger", query: "select 1", columns: ["n"], rows: [["1"]],
  truncated: false, read_at: "2026-12-23T08:38:00Z", page: "databases", origin: null,
};
const workspace = (id: string, title: string) => ({ id, slug: id, title, state: "ready", activity: "idle", worktrees: [], created_at: "2026-12-01T00:00:00Z" }) as unknown as WorkspaceInfo;
const chat = (id: string, workspace_id: string, at: string, title: string | null = null) =>
  ({ id, workspace_id, title, closed: false, kind: "chat", created_at: at, last_activity_at: at }) as unknown as ChatInfo;

domTest("a result goes to the conversation the user picks: the one behind the page first, the others by what is typed, from the keyboard", import.meta.path, async ({ render, fill, until }) => {
  const { client, useApp } = await import("@/state/app");
  const { drafts } = await import("@/lib/drafts");
  const { addToChat } = await import("@/state/results");
  const { AddToChatDialog } = await import("./AddToChatDialog");
  // As recent browsers have it: an effect that hands this promise to React as its cleanup takes the whole app down.
  window.Element.prototype.scrollIntoView = (() => Promise.resolve()) as never;
  const search = deferred<{ chats: ChatInfo[] }>();
  const created: string[] = [];
  spyOn(client, "call").mockImplementation((async (method: string, params: { workspace: string }) => {
    if (method === "chat.list") return params.workspace === "search" ? search.promise : { chats: [] };
    if (method === "chat.create") return created.push(params.workspace), chat("new", params.workspace, "2026-12-24T00:00:00Z");
    return {};
  }) as never);
  useApp.setState({
    page: "databases", selectedId: "checkout",
    workspaces: { checkout: workspace("checkout", "Checkout on one page"), search: workspace("search", "Search relevance"), empty: workspace("empty", "Upgrade React") },
    chats: { pay: chat("pay", "checkout", "2026-12-20T00:00:00Z", "Payment form"), tests: chat("tests", "checkout", "2026-12-21T00:00:00Z") },
    selectedChat: { checkout: "pay" },
  });
  await render(<AddToChatDialog />);
  const dialog = () => document.querySelector('[role="dialog"]');
  const options = () => [...document.querySelectorAll('[role="option"]')].map((one) => one.textContent);
  const active = () => document.querySelector('[role="option"][aria-selected="true"]')?.textContent;
  const press = (key: string) => act(async () => void document.activeElement!.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as never));
  expect(dialog()).toBeNull();

  await act(async () => addToChat(card));
  expect(dialog()!.textContent).toContain("Free shipping yesterday");
  // Not told as without a conversation before its list is read.
  await until(() => options().length === 3);
  expect(options()[0]).toContain("Checkout on one pagePayment form");
  expect(options()[1]).toContain("Checkout on one pageChat 2");
  expect(options()[2]).toContain("Upgrade ReactNew chat");
  await act(async () => search.resolve({ chats: [chat("filters", "search", "2026-12-23T00:00:00Z", "Price filter")] }));
  expect(options().map((one) => one!.includes("Price filter"))).toEqual([false, true, false, false]);
  expect(active()).toContain("Payment form");

  await fill('[role="dialog"] input', "react");
  expect(options()).toHaveLength(1);
  await fill('[role="dialog"] input', "nothing like it");
  expect(dialog()!.textContent).toContain("No conversation matches.");
  await press("Enter");
  expect(dialog()).not.toBeNull();
  await fill('[role="dialog"] input', "checkout");
  await press("ArrowDown");
  await press("Enter");
  await until(() => dialog() === null);
  expect(drafts.files("tests").map((file) => file.result?.title)).toEqual(["Free shipping yesterday"]);
  expect(useApp.getState()).toMatchObject({ page: null, selectedId: "checkout" });
  expect(created).toEqual([]);

  // An archived workspace takes nothing.
  const { workspaces } = useApp.getState();
  await act(async () => useApp.setState({ workspaces: { old: { ...workspaces.search, id: "old", state: "archived" } } }));
  await act(async () => addToChat(card));
  expect(dialog()!.textContent).toContain("No workspace to add it to: create one first.");
  await act(async () => useApp.setState({ workspaces }));
  expect(options().length).toBeGreaterThan(0);
  await press("Escape");

  // Put away, it goes nowhere.
  await act(async () => addToChat(card));
  await press("Escape");
  expect(dialog()).toBeNull();
  expect(drafts.files("pay")).toEqual([]);
});
