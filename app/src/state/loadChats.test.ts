import { expect, spyOn } from "bun:test";
import type { ChatInfo, ChatStatus } from "@chauffeur/protocol";
import { deferred, domTest } from "@/test/dom";

const chat = (id: string, status: ChatStatus) => ({ id, workspace_id: "w", agent: "claude", status, last_activity_at: null, mcp_servers: [] }) as unknown as ChatInfo;

domTest("a workspace's chats asked for by several at once are listed once, and what the registry told meanwhile stays", import.meta.path, async () => {
  const { client, loadChats, upsertChats, useApp } = await import("./app");
  const answers = [deferred<{ chats: ChatInfo[] }>(), deferred<{ chats: ChatInfo[] }>()];
  const listed: unknown[] = [];
  const rpc = spyOn(client, "call").mockImplementation((async (_: string, params: unknown) => answers[listed.push(params) - 1].promise) as never);
  const status = () => Object.fromEntries(Object.values(useApp.getState().chats).map((c) => [c.id, c.status]));
  try {
    upsertChats([chat("old", "idle"), chat("moved", "idle")]);
    const both = Promise.all([loadChats("w"), loadChats("w")]);
    upsertChats([chat("moved", "working"), chat("new", "working")]);
    answers[0].resolve({ chats: [chat("old", "error"), chat("moved", "idle"), chat("new", "starting"), chat("closed", "idle")] });
    await both;
    expect(listed).toEqual([{ workspace: "w", all: true }]);
    expect(status()).toEqual({ old: "error", moved: "working", new: "working", closed: "idle" });
    // Asked for again later, they are read again.
    const again = loadChats("w");
    answers[1].resolve({ chats: [chat("moved", "idle")] });
    await again;
    expect([listed.length, status().moved]).toEqual([2, "idle"]);
  } finally {
    rpc.mockRestore();
  }
});
