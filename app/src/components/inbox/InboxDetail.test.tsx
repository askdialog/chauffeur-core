import { expect, mock } from "bun:test";
import type { ChatEvent, ChatInfo, EventEnvelope, WorkspaceInfo } from "@chauffeur/protocol";
import { act } from "react";
import { create } from "zustand";
import { buildChatView, type ChatView } from "@/lib/chat";
import type { InboxItem } from "@/lib/inbox";
import { domTest } from "@/test/dom";

// The conversation needs a browser's editor, and its session a daemon: what the detail reads of them.
const useSession = create<{ chats: Record<string, ChatView>; live: boolean; partial: boolean; relay: null }>(() => ({ chats: {}, live: false, partial: false, relay: null }));
void mock.module("../chat/ChatPanel", () => ({ ChatConversation: ({ loading }: { loading: boolean }) => <p>{loading ? "Loading the conversation…" : "The conversation"}</p> }));
void mock.module("@/state/session", () => ({ useWorkspaceSession: () => useSession, useWorkspaceSelector: (_: unknown, select: (s: ReturnType<typeof useSession.getState>) => unknown) => useSession(select as never) }));
void mock.module("@/state/catalog", () => ({ CatalogContext: { Provider: ({ children }: { children: React.ReactNode }) => children }, useWorkspaceCatalog: () => null }));

const envelope = (event: ChatEvent, i: number) => ({ seq: i + 1, ts: "2026-12-27T14:00:00Z", event: { scope: "chat", workspace_id: "a", chat_id: "p", event } }) as unknown as EventEnvelope;
const asks = (request_id: string): ChatEvent => ({ type: "permission_request", request_id, tool_name: "Bash", input: { command: "make reindex" }, title: null });
const ended: ChatEvent = { type: "turn_ended", outcome: "success", duration_ms: null, cost_usd: null, context_tokens: null, error: null } as ChatEvent;

domTest("a permission can be answered from the list once its conversation shows it, alone", import.meta.path, async ({ render }) => {
  const { useApp } = await import("@/state/app");
  const { InboxDetail } = await import("./InboxDetail");
  const workspace = { id: "a", slug: "a", worktrees: [], explore: false } as unknown as WorkspaceInfo;
  const chat = (open_requests: string[]) => ({ id: "p", workspace_id: "a", agent: "claude", status: "needs_input", open_requests }) as unknown as ChatInfo;
  const item = { kind: "request", key: "request:p", at: null, workspace, chat: "p", routine: null, error: null, requests: ["ask-1"] } as InboxItem;
  const heard = { asked: null as string | null };
  const show = (events: ChatEvent[], live: boolean, open: string[]) =>
    act(async () => {
      useApp.setState({ workspaces: { a: workspace }, chats: { p: chat(open) } });
      useSession.setState({ chats: { p: buildChatView(events.map(envelope)) }, live });
    });
  const detail = (ready: boolean) => <InboxDetail item={item} ready={ready} autoFocus={false} onAsked={(request) => (heard.asked = request)} onLater={() => {}} />;

  // The selection only passes by: nothing of the conversation is read.
  await show([asks("ask-1")], true, ["ask-1"]);
  await render(detail(false));
  expect([heard.asked, document.body.textContent!.includes("The conversation")]).toEqual([null, false]);
  // Known to the session before the conversation shows: not read yet.
  await show([asks("ask-1")], false, ["ask-1"]);
  await render(detail(true));
  expect([heard.asked, document.body.textContent!.includes("Loading the conversation…")]).toEqual([null, true]);
  await show([asks("ask-1")], true, ["ask-1"]);
  expect(heard.asked).toBe("ask-1");
  await show([asks("ask-1"), asks("ask-2")], true, ["ask-1", "ask-2"]);
  expect(heard.asked).toBeNull();
  // The turn ended, its background subagent still asks.
  await show([asks("ask-1"), ended], true, ["ask-1"]);
  expect(heard.asked).toBe("ask-1");
  await show([asks("ask-1"), ended], true, []);
  expect(heard.asked).toBeNull();
});
