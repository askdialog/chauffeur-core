import { expect, spyOn } from "bun:test";
import type { ChatInfo, ChatStatus, EventEnvelope, WaitResult, WorkspaceInfo } from "@chauffeur/protocol";
import { domTest } from "@/test/dom";

domTest("a banner says what the agent last wrote or asks, under the workspace's name", import.meta.path, async () => {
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
