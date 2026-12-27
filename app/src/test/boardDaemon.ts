// A workspace session on a fake daemon, for the tests of its board and its tasks (inside a `domTest`):
// `board.get` answers what `read` gives, `board.update` what `update` gives, any other call what
// `others` gives; the events of the workspace and of its chats are sent by hand.

import { spyOn } from "bun:test";
import type { Board, BoardUpdateParams, ChatEvent, EventEnvelope, SubscribeParams, WorkspaceEvent } from "@chauffeur/protocol";

const TS = "2026-11-30T10:00:00Z";

export async function boardDaemon(
  read: () => Promise<Board>,
  update?: (params: BoardUpdateParams) => Promise<Board>,
  /** Undefined leaves the call its default answer. */
  others?: (method: string, params: Record<string, unknown>) => unknown,
) {
  const { client } = await import("@/state/app");
  const { WorkspaceSession } = await import("@/state/session");
  const followed: Array<{ params: SubscribeParams; onEvent: (envelope: EventEnvelope) => void; closed: boolean }> = [];
  const subscribe = spyOn(client, "subscribe").mockImplementation((params, onEvent) => {
    const entry = { params, onEvent, closed: false };
    followed.push(entry);
    return { lastSeq: null, close: () => void (entry.closed = true) };
  });
  const call = spyOn(client, "call").mockImplementation(async (method, params) => {
    const given = await others?.(method, params as Record<string, unknown>);
    if (given !== undefined) return given as never;
    if (method === "board.get") return read();
    if (method === "board.update" && update) return update(params as BoardUpdateParams);
    if (method === "files.list") return [];
    return { terminals: [] };
  });
  const session = new WorkspaceSession("ws");
  let seq = 0;
  const chatEvent = (workspaceId: string, chatId: string, event: ChatEvent, ts = TS): EventEnvelope => ({
    seq: ++seq, ts, event: { scope: "chat", workspace_id: workspaceId, chat_id: chatId, event },
  });
  return {
    session,
    followed,
    send: (event: WorkspaceEvent) => followed[0]?.onEvent({ seq: null, ts: TS, event: { scope: "workspace", workspace_id: "ws", event } }),
    /** An event of one of the workspace's chats. */
    chat: (chatId: string, event: ChatEvent, ts?: string) => followed[0]?.onEvent(chatEvent("ws", chatId, event, ts)),
    chatEvent,
    calls: (name: string) => call.mock.calls.filter(([method]) => method === name).map(([, params]) => params as Record<string, unknown>),
    reads: () => call.mock.calls.filter(([method]) => method === "board.get").length,
    updates: () => call.mock.calls.filter(([method]) => method === "board.update").map(([, params]) => params as BoardUpdateParams),
    restore: () => {
      session.close();
      subscribe.mockRestore();
      call.mockRestore();
    },
  };
}
