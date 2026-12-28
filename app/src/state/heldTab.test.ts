import { expect, spyOn } from "bun:test";
import type { ChatInfo } from "@chauffeur/protocol";
import { domTest } from "@/test/dom";

const chat = (id: string, more: Partial<ChatInfo> = {}): ChatInfo => ({
  id, workspace_id: "w", agent: "claude", model: null, effort: null, fast: false, ultracode: false, permission_mode: "auto", title: null, status: "idle",
  agent_session_id: null, created_at: "2026-12-27T10:00:00Z", running_tasks: 0, closed: false, last_activity_at: null, mcp_servers: [], kind: "chat", ...more,
});
/** Chats an agent delegated a task to, younger than its own. */
const delegated = (id: string, more: Partial<ChatInfo> = {}) => chat(id, { parent_chat: "main", created_at: "2026-12-27T11:00:00Z", ...more });

domTest("a delegated chat that closes before the user keeps its tab until they look at something else", import.meta.path, async () => {
  const { client, closeChat, selectChat, shownChatOf, upsertChats, useApp } = await import("./app");
  const rpc = spyOn(client, "call").mockImplementation((async (_: string, params: { chat: string }) => delegated(params.chat, { closed: true })) as never);
  const shown = () => shownChatOf(useApp.getState(), "w")?.id;
  try {
    useApp.setState({ selectedId: "w" });
    upsertChats([chat("main"), delegated("review")]);
    // It does not take the user's tab for being the newest.
    expect(shown()).toBe("main");

    selectChat("w", "review");
    upsertChats([delegated("review", { closed: true })]);
    expect(shown()).toBe("review");
    selectChat("w", "main");
    selectChat("w", "review");
    expect(shown()).toBe("main");

    // Another workspace is something else too.
    upsertChats([delegated("lint")]);
    selectChat("w", "lint");
    upsertChats([delegated("lint", { closed: true })]);
    expect(shown()).toBe("lint");
    useApp.setState({ selectedId: "x" });
    useApp.setState({ selectedId: "w" });
    expect(shown()).toBe("main");

    // Behind the user's back, or by their own hand, it goes at once; so does a chat that is not delegated.
    upsertChats([delegated("tests")]);
    upsertChats([delegated("tests", { closed: true })]);
    selectChat("w", "tests");
    expect(shown()).toBe("main");
    upsertChats([delegated("docs")]);
    selectChat("w", "docs");
    const closing = closeChat("docs", false);
    // The daemon tells everyone before it answers.
    upsertChats([delegated("docs", { closed: true })]);
    await closing;
    expect(shown()).toBe("main");
    upsertChats([chat("own")]);
    selectChat("w", "own");
    upsertChats([chat("own", { closed: true })]);
    expect(shown()).toBe("main");
  } finally {
    rpc.mockRestore();
  }
});
